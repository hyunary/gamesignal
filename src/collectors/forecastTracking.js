const pool = require('../db/pool');
const { fetchCurrentPlayers } = require('./mostPlayed');
const { fetchWithRetry } = require('./reviews');
const { withPipelineRun, deriveStatus } = require('../utils/pipelineRun');
const { sleep } = require('../utils/sleep');
require('../utils/env').loadEnv();

/**
 * 예측 대상 게임 매일 추적 (동접·리뷰) → forecast_snapshots
 * 예측 게임이 Most Played Top 100 밖으로 나가면 수집이 끊기는 문제 보완.
 * game_snapshots에 넣으면 신호 엔진의 신규 진입·리뷰 급증 판정에 섞이므로 별도 테이블을 쓴다.
 */

// 내부 상한 — run.js 프로세스 상한(STEP_TIMEOUT_FORECAST_TRACKING_MS 4분)보다 짧게 잡아 kill 전에 마감
const BUDGET_MS = parseInt(process.env.FORECAST_TRACKING_BUDGET_MS) || 3 * 60 * 1000;
// Steam Web API 호출 간격 (동접·리뷰 호출 모두에 적용)
const INTERVAL_MS = parseInt(process.env.FORECAST_TRACKING_INTERVAL_MS) || 1600;
// 출시 후 이 일수까지 추적 (D+365 최종 채점 + 여유)
const TRACK_DAYS = 400;

// KST 기준 오늘 날짜 (UTC+9)
function kstToday() {
  return new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().split('T')[0];
}

// 추적 대상 — app_id가 0/NULL인 예측(콘솔 독점·상점 페이지 없음)은 제외
async function loadTargets(today, db = pool) {
  const { rows } = await db.query(`
    SELECT id AS forecast_id, app_id, game_title AS title, release_date::text AS release_date
    FROM forecasts
    WHERE status = 'active'
      AND app_id > 0
      AND (release_date IS NULL OR release_date >= $1::date - $2::int)
    ORDER BY id
  `, [today, TRACK_DAYS]);
  return rows;
}

// 실패한 칸은 NULL로 넘어온다 — 같은 날 재실행 때 기존 값을 NULL로 덮지 않음
async function saveSnapshot(today, target, values, db = pool) {
  await db.query(`
    INSERT INTO forecast_snapshots
      (forecast_id, app_id, snapshot_date, concurrent_users, review_total, review_positive)
    VALUES ($1, $2, $3::date, $4, $5, $6)
    ON CONFLICT (forecast_id, snapshot_date) DO UPDATE SET
      app_id           = EXCLUDED.app_id,
      concurrent_users = COALESCE(EXCLUDED.concurrent_users, forecast_snapshots.concurrent_users),
      review_total     = COALESCE(EXCLUDED.review_total, forecast_snapshots.review_total),
      review_positive  = COALESCE(EXCLUDED.review_positive, forecast_snapshots.review_positive),
      collected_at     = NOW()
  `, [target.forecast_id, target.app_id, today, values.ccu, values.reviewTotal, values.reviewPositive]);
}

// 출시일 미정이거나 오늘(KST) 이후면 미출시. 출시 당일도 포함 — 06:00 KST 실행 때는 아직 풀리지 않은 경우가 많음
function isUnreleased(target, today) {
  return !target.release_date || target.release_date >= today; // 둘 다 'YYYY-MM-DD'
}

/**
 * 수집 루프 본체 (DB·네트워크·시계 주입 가능 — 테스트 대상)
 * 동접·리뷰 중 한쪽이 실패해도 성공한 값은 저장한다. 둘 다 없으면 저장하지 않는다.
 * 반환: { saved, failed, skipped, aborted, errors }
 *   failed: 실패가 하나라도 있는 게임 수 (일부만 저장된 게임은 saved에도 포함)
 */
async function trackForecasts(targets, today, deps = {}) {
  const {
    fetchPlayers = fetchCurrentPlayers,
    fetchReviews = (id) => fetchWithRetry(id),
    save = (target, values) => saveSnapshot(today, target, values),
    now = Date.now,
    wait = sleep,
    budgetMs = BUDGET_MS,
    intervalMs = INTERVAL_MS,
    log = console,
  } = deps;
  const deadline = now() + budgetMs;
  const stats = { saved: 0, failed: 0, skipped: 0, aborted: null, errors: [] };

  for (let i = 0; i < targets.length; i++) {
    const target = targets[i];
    if (now() >= deadline) {
      stats.aborted = 'BUDGET';
      stats.skipped = targets.length - i;
      log.warn(`  ⏱️ 시간 상한(${Math.round(budgetMs / 1000)}초) 도달 → 남은 ${stats.skipped}개 건너뜀`);
      break;
    }
    if (i > 0) await wait(intervalMs);

    const values = { ccu: null, reviewTotal: null, reviewPositive: null };
    const problems = [];

    try {
      const { ccu, reason } = await fetchPlayers(target.app_id);
      if (ccu) values.ccu = ccu;
      else if (isUnreleased(target, today) && /^HTTP_404(_|$)/.test(reason)) {
        log.log(`  ℹ️ ${target.title}: 미출시 — 동접 없음(${reason})`);
      } else problems.push(`동접 ${reason}`);
    } catch (err) {
      problems.push(`동접 ${err.response?.status ? `HTTP_${err.response.status}` : (err.code || err.message)}`);
    }

    await wait(intervalMs);
    try {
      const r = await fetchReviews(target.app_id);
      values.reviewTotal = r.reviewTotal;
      values.reviewPositive = r.reviewPositive;
    } catch (err) {
      problems.push(`리뷰 ${err.reason || err.message}`);
    }

    if (values.ccu !== null || values.reviewTotal !== null) {
      try {
        await save(target, values);
        stats.saved++;
        log.log(`  ✅ ${target.title}: 동접 ${values.ccu?.toLocaleString() ?? '-'} · 리뷰 ${values.reviewTotal?.toLocaleString() ?? '-'}`);
      } catch (err) {
        problems.push(`저장 ${err.message}`);
      }
    }
    if (problems.length) {
      stats.failed++;
      stats.errors.push(`${target.title}(${target.app_id}): ${problems.join(', ')}`);
      log.warn(`  ⚠️ ${target.title}: ${problems.join(', ')}`);
    }
  }
  return stats;
}

async function collectForecastTracking() {
  const today = kstToday();
  console.log('📌 예측 대상 게임 추적 시작...');
  let result = null;
  await withPipelineRun('forecast_tracking', async (run) => {
    const targets = await loadTargets(today);
    console.log(`📋 추적 대상: ${targets.length}개 게임 (시간 상한 ${Math.round(BUDGET_MS / 1000)}초 · 호출 간격 ${INTERVAL_MS}ms)`);
    const stats = await trackForecasts(targets, today);

    run.expected  = targets.length;
    run.collected = stats.saved;
    run.failed    = stats.failed;
    run.skipped   = stats.skipped;
    run.status    = deriveStatus(run);
    if (run.status !== 'success') {
      run.error = [`${stats.saved}/${targets.length} 저장`, ...stats.errors, stats.aborted && `중단: ${stats.aborted}`].filter(Boolean).join(' · ');
    }
    result = { ...stats, total: targets.length, status: run.status };
  });
  return result;
}

module.exports = { collectForecastTracking, trackForecasts, loadTargets, saveSnapshot, isUnreleased };

if (require.main === module) {
  collectForecastTracking()
    .then(async (r) => {
      await pool.end().catch(() => {});
      if (r.status === 'failed') {
        console.error('\n❌ 예측 추적 실패 (저장 0건)');
        process.exit(1);
      }
      console.log(`\n🎉 예측 추적 완료! ${r.saved}/${r.total}개 저장`);
      process.exit(0);
    })
    .catch(async (err) => {
      console.error('❌ 실패:', err.message);
      await pool.end().catch(() => {});
      process.exit(1);
    });
}
