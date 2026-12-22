const axios = require('axios');
const pool = require('../db/pool');
const { upsertSnapshot, clearStaleMostPlayed } = require('../db/queries');
const { loadMostPlayedBaseline, loadBaselineTopIds } = require('../db/mostPlayedBaseline');
const { retryWithBackoff } = require('../utils/retry');
const { withPipelineRun } = require('../utils/pipelineRun');
const { sleep } = require('../utils/sleep');
require('../utils/env').loadEnv();

// ── 설정 (환경변수로 조정 가능) ──────────────────────────────────────
const envNum = (key, def) => {
  const v = Number(process.env[key]);
  return process.env[key] !== undefined && process.env[key] !== '' && Number.isFinite(v) ? v : def;
};
// 저장 전 검증 (Wishlist PR #12와 같은 원칙 — 이상하면 저장하지 않고 failed)
//  12/05 06:00: 후보 290개 중 106개가 실시간 동접 null/0으로 조용히 빠져 Top 100의 32개가 101~132위로 채워짐
//  → 가짜 신규 진입 15건 발송. 같은 날 10:11 재수집은 285/290 정상 (Steam API 일시 장애)
const MIN_COLLECT_RATE = envNum('MOST_PLAYED_MIN_RATE', 0.9);            // 수집 ÷ 후보가 이보다 낮으면 저장 안 함
const MAX_MISSING_TOP50 = envNum('MOST_PLAYED_MAX_MISSING_TOP50', 5);    // 기준일 Top 50 중 미수집이 이 수 이상이면 저장 안 함
const EMPTY_REQUERY_DELAY_MS = envNum('MOST_PLAYED_EMPTY_REQUERY_DELAY_MS', 30 * 1000); // 빈 응답 재조회 대기
const RETRY_DELAY_MS = envNum('MOST_PLAYED_RETRY_DELAY_MS', 2 * 60 * 1000);             // 검증 실패 시 전체 재시도 대기
// 단계 전체 상한 — run.js 프로세스 상한(STEP_TIMEOUT_MOST_PLAYED_MS 15분)보다 짧게 잡아 kill 전에 failed로 마감
const BUDGET_MS = envNum('MOST_PLAYED_BUDGET_MS', 13 * 60 * 1000);
const CALL_GAP_MS = 200; // 동접 조회 호출 간격
const TOP_N = 100;

const STEAM_API_KEY = process.env.STEAM_API_KEY;

// 1) 주간 Most Played 차트 — 신규 등장 게임 발굴용 (주 단위 갱신)
const MOST_PLAYED_URL =
  'https://api.steampowered.com/ISteamChartsService/GetMostPlayedGames/v1/';
// 2) 실시간 현재 동접 — 매일 변하는 CCU 소스 (키 불필요, 공개)
const CURRENT_PLAYERS_URL =
  'https://api.steampowered.com/ISteamUserStats/GetNumberOfCurrentPlayers/v1/';

// 주간 차트에서 Top 100 appid 목록 (신규 게임 발굴용)
async function fetchChartAppIds() {
  if (!STEAM_API_KEY) {
    throw new Error('STEAM_API_KEY 환경변수가 설정되지 않았습니다.');
  }
  const { data } = await axios.get(MOST_PLAYED_URL, {
    params: { key: STEAM_API_KEY },
    timeout: 15000,
  });
  const ranks = data?.response?.ranks;
  if (!Array.isArray(ranks) || ranks.length === 0) {
    throw new Error('Most Played API 응답에 ranks 배열이 없음 — 구조 변경 의심');
  }
  return ranks.map((r) => r.appid).filter((id) => Number.isInteger(id));
}

// DB에 누적된 추적 게임 appid (후보 풀 확장용)
async function fetchTrackedAppIds() {
  const { rows } = await pool.query(`
    SELECT app_id FROM games
    WHERE is_dlc = FALSE AND is_software = FALSE AND is_adult_only = FALSE
  `);
  return rows.map((r) => r.app_id);
}

// 후보군 = 주간 차트 ∪ DB 누적 추적 게임 (중복 제거) — 차트 호출은 일시 오류 대비 3회까지
async function loadCandidates(log = console) {
  const [chartIds, trackedIds] = await Promise.all([
    retryWithBackoff(fetchChartAppIds, { label: 'most_played_chart', maxRetries: 3, baseMs: 2000 }),
    fetchTrackedAppIds(),
  ]);
  const candidates = [...new Set([...chartIds, ...trackedIds])];
  log.log(`✅ 후보 ${candidates.length}개 (주간 ${chartIds.length} + DB ${trackedIds.length}, 중복 제거)`);
  return candidates;
}

/**
 * 동접 응답 판정 (순수 함수 — 테스트 대상)
 * 반환: { ccu } | { ccu: null, reason } — reason은 '빈 응답' 사유 코드
 *   HTTP_404_RESULT_42 : 4xx 응답 (본문 result 포함)
 *   NO_RESPONSE        : response 객체 없음
 *   RESULT_x           : result가 1이 아님 (RESULT_NONE = result 필드 없음)
 *   NO_PLAYER_COUNT    : player_count 필드 없음
 *   ZERO               : player_count가 0 (또는 숫자가 아님)
 */
function classifyPlayersResponse(status, data) {
  const r = data?.response;
  if (status !== 200) {
    return { ccu: null, reason: `HTTP_${status}${r?.result !== undefined ? `_RESULT_${r.result}` : ''}` };
  }
  if (!r || typeof r !== 'object') return { ccu: null, reason: 'NO_RESPONSE' };
  if (r.result !== 1) return { ccu: null, reason: `RESULT_${r.result ?? 'NONE'}` };
  if (r.player_count === undefined || r.player_count === null) return { ccu: null, reason: 'NO_PLAYER_COUNT' };
  const n = Number(r.player_count);
  if (!(n > 0)) return { ccu: null, reason: 'ZERO' };
  return { ccu: n };
}

// appid의 실시간 현재 동접 1회 조회 — 4xx는 '빈 응답'으로 판정, 네트워크 오류·5xx·429는 throw('실패')
async function fetchCurrentPlayers(appId) {
  const res = await axios.get(CURRENT_PLAYERS_URL, {
    params: { appid: appId },
    timeout: 10000,
    validateStatus: (s) => s < 500 && s !== 429,
  });
  return classifyPlayersResponse(res.status, res.data);
}

// 사유별 건수 요약: "ZERO 100, RESULT_42 6"
function reasonSummary(items, key = 'reason') {
  const counts = new Map();
  for (const it of items) counts.set(it[key], (counts.get(it[key]) || 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]))).map(([k, n]) => `${k} ${n}`).join(', ');
}

/**
 * 후보 전체 동접 조회 1회 (+ 빈 응답만 emptyRequeryDelayMs 뒤 1회 재조회)
 * 반환: { candidates, collected: [{appId, ccu}], empty: [{appId, reason}], failed: [{appId, error}], recovered }
 */
async function collectOnce(candidates, deps) {
  const { fetchPlayers, wait, log, emptyRequeryDelayMs, gapMs = CALL_GAP_MS } = deps;
  const results = new Map();
  const query = async (appIds) => {
    for (const appId of appIds) {
      try {
        results.set(appId, await fetchPlayers(appId));
      } catch (err) {
        results.set(appId, { ccu: null, error: err.response?.status ? `HTTP_${err.response.status}` : (err.code || err.message) });
      }
      if (gapMs) await wait(gapMs);
    }
  };
  await query(candidates);

  // 빈 응답만 1회 재조회 (실패=예외는 호출 단위 재시도로 이미 처리)
  const firstEmpty = candidates.filter((id) => results.get(id).reason);
  let recovered = 0;
  if (firstEmpty.length) {
    log.warn(`⚠️ 빈 응답 ${firstEmpty.length}개 (${reasonSummary(firstEmpty.map((id) => results.get(id)))}) — ${Math.round(emptyRequeryDelayMs / 1000)}초 뒤 이 게임들만 1회 재조회`);
    await wait(emptyRequeryDelayMs);
    await query(firstEmpty);
    recovered = firstEmpty.filter((id) => results.get(id).ccu).length;
    log.log(`   재조회로 ${recovered}개 회복`);
  }

  const collected = [];
  const empty = [];
  const failed = [];
  for (const appId of candidates) {
    const r = results.get(appId);
    if (r.ccu) collected.push({ appId, ccu: r.ccu });
    else if (r.reason) empty.push({ appId, reason: r.reason });
    else failed.push({ appId, error: r.error });
  }
  return { candidates: candidates.length, collected, empty, failed, recovered };
}

/**
 * 저장 전 검증 (순수 함수 — 테스트 대상)
 *  - 수집률(수집 ÷ 후보) < minRate → COLLECT_RATE_LOW
 *  - 기준일 Top 50 중 오늘 수집되지 않은(빈 응답·실패·후보 아님) 게임 ≥ maxMissingTop50 → TOP50_MISSING
 * 반환: { ok, reason?, rate, missingTop50: [appId], message }
 */
function validateCollection(summary, baselineTopIds, { minRate = MIN_COLLECT_RATE, maxMissingTop50 = MAX_MISSING_TOP50 } = {}) {
  const rate = summary.candidates ? summary.collected.length / summary.candidates : 0;
  const have = new Set(summary.collected.map((g) => g.appId));
  const missingTop50 = (baselineTopIds || []).filter((id) => !have.has(id));
  const ratePct = `${(rate * 100).toFixed(1)}%`;
  const base = `수집률 ${ratePct} (최소 ${Math.round(minRate * 100)}%) · 기준일 Top ${baselineTopIds?.length ?? 0} 중 미수집 ${missingTop50.length}개 (${maxMissingTop50}개 이상이면 실패)`;
  if (!summary.candidates) return { ok: false, reason: 'NO_CANDIDATES', rate, missingTop50, message: '후보 0개' };
  if (rate < minRate) return { ok: false, reason: 'COLLECT_RATE_LOW', rate, missingTop50, message: base };
  if (missingTop50.length >= maxMissingTop50) return { ok: false, reason: 'TOP50_MISSING', rate, missingTop50, message: base };
  return { ok: true, rate, missingTop50, message: base };
}

// 수집 결과 → 오늘의 Top 100 (실시간 CCU 내림차순)
function rankTop100(collected) {
  return [...collected]
    .sort((a, b) => b.ccu - a.ccu)
    .slice(0, TOP_N)
    .map((g, i) => ({ rank: i + 1, appId: g.appId, ccu: g.ccu, peak: g.ccu }));
}

// 요약 줄: '후보 N / 수집 M / 빈 응답 E / 실패 F'
function summaryLine(s) {
  const reasons = s.empty.length ? ` (빈 응답 사유: ${reasonSummary(s.empty)})` : '';
  const errs = s.failed.length ? ` (실패: ${reasonSummary(s.failed, 'error')})` : '';
  return `후보 ${s.candidates} / 수집 ${s.collected.length} / 빈 응답 ${s.empty.length} / 실패 ${s.failed.length}${reasons}${errs}`;
}

/**
 * 수집 본체 (후보·동접 조회·기준일·저장·시계 주입 가능 — 테스트 대상)
 *  1) 후보 전체 동접 조회 → 빈 응답만 30초 뒤 1회 재조회
 *  2) 저장 전 검증 — 걸리면 2분 뒤 전체 1회 재시도 (단계 상한 안에서만)
 *  3) 통과했을 때만 저장 (같은 날 재저장이면 이번 Top 100에 없는 그날 행의 Most Played 값 정리)
 * 반환: { status: 'failed'|'ok', reason?, error?, attempts, summary, games?, saved?, failed?, cleared? }
 * failed면 save는 호출되지 않는다.
 */
async function runMostPlayedCollection(deps) {
  const {
    loadCandidates: getCandidates,
    fetchPlayers = fetchCurrentPlayers,
    loadBaseline,
    save,
    now = Date.now,
    wait = sleep,
    log = console,
    budgetMs = BUDGET_MS,
    retryDelayMs = RETRY_DELAY_MS,
    emptyRequeryDelayMs = EMPTY_REQUERY_DELAY_MS,
    gapMs = CALL_GAP_MS,
    minRate = MIN_COLLECT_RATE,
    maxMissingTop50 = MAX_MISSING_TOP50,
  } = deps;
  const deadline = now() + budgetMs;

  // 기준일과 그날 Top 50 (신규 진입 비교·검증 공용)
  const { baseline, topIds } = await loadBaseline();
  log.log(`   기준일: ${baseline ? `${baseline.date} (간격 ${baseline.gapDays}일, Top ${topIds.length})` : '없음 (첫 실행 — Top 50 검사 생략)'}`);

  let attempts = 0;
  let summary;
  let verdict;
  while (true) {
    attempts++;
    const started = now();
    const candidates = await getCandidates(log);
    log.log(`📡 실시간 CCU 조회 (시도 ${attempts}) — 후보 ${candidates.length}개`);
    summary = await collectOnce(candidates, { fetchPlayers, wait, log, emptyRequeryDelayMs, gapMs });
    log.log(`📊 ${summaryLine(summary)}`);
    verdict = validateCollection(summary, topIds, { minRate, maxMissingTop50 });
    log.log(`🔎 검증 ${verdict.ok ? '통과' : `실패 ${verdict.reason}`}: ${verdict.message}`);
    if (verdict.ok || attempts >= 2) break;
    // 전체 재시도는 1회만, 단계 상한 안에 다시 한 번 돌 시간이 있을 때만
    const passMs = now() - started;
    if (now() + retryDelayMs + passMs > deadline) {
      log.warn(`   → 단계 상한 안에 재시도할 시간이 없어 재시도 생략 (1회 소요 ${Math.round(passMs / 1000)}초)`);
      break;
    }
    log.warn(`   → ${Math.round(retryDelayMs / 1000)}초 뒤 전체 1회 재시도`);
    await wait(retryDelayMs);
  }

  if (!verdict.ok) {
    const missing = verdict.missingTop50.slice(0, 10).join(',');
    return {
      status: 'failed', reason: verdict.reason, attempts, summary,
      error: `${verdict.reason} · ${verdict.message} · 시도 ${attempts}회 · ${summaryLine(summary)}${missing ? ` · 미수집 Top50 예: ${missing}` : ''}`.slice(0, 2000),
    };
  }

  const games = rankTop100(summary.collected);
  const { saved, failed, cleared } = await save(games, baseline);
  return { status: 'ok', attempts, summary, games, saved, failed, cleared };
}

// 기준일과 그날 Top 50
async function loadBaselineWithTop(today) {
  const baseline = await loadMostPlayedBaseline(today);
  const topIds = baseline ? await loadBaselineTopIds(baseline.date, 50) : [];
  return { baseline, topIds };
}

/**
 * DB 저장 — games 행 보장 + 스냅샷 upsert (is_new_entry_mp는 기준일과 비교)
 * 이후 같은 날 재저장 정리: 이번 Top 100에 없는 그날 행의 Most Played 값을 비움
 */
async function saveMostPlayed(games, today, baseline) {
  let saved = 0;
  let failed = 0;
  for (const game of games) {
    try {
      // 이름은 건드리지 않고 row만 보장 (기존 이름 보존, steamApi.js가 정식 이름 관리)
      await pool.query(
        `INSERT INTO games (app_id, title)
         VALUES ($1, $2)
         ON CONFLICT (app_id) DO NOTHING`,
        [game.appId, `Game_${game.appId}`]
      );
      await upsertSnapshot(game.appId, game.rank, game.ccu, game.peak, today, baseline?.date ?? null);
      saved++;
    } catch (err) {
      failed++;
      console.error(`⚠️ 저장 실패 (appId ${game.appId}):`, err.message);
    }
  }
  if (saved === 0) throw new Error(`Most Played 저장 0건 (저장 실패 ${failed}건)`);
  console.log(`✅ ${saved}개 게임 DB 저장 완료`);

  const cleared = await clearStaleMostPlayed(today, games.map((g) => g.appId));
  if (cleared) console.log(`🧹 같은 날 이전 수집에서 Top 100이었지만 이번엔 아닌 ${cleared}행의 Most Played 값 정리`);
  return { saved, failed, cleared };
}

/**
 * 메인: withPipelineRun으로 어떤 경로로 끝나든 pipeline_runs 마감
 * 검증 실패 시 저장 없이 failed + 사유 기록 → exit 1 (run.js가 실패 알림)
 * (기존 fallbackToPreviousDay는 CURRENT_DATE(UTC)로 전날 pipeline_runs 행을 덮어쓰고
 *  전날 값을 오늘로 복사해 이 경로에서 제거 — Wishlist PR #12와 같음)
 */
// overrides: 테스트·점검용 주입 (fetchPlayers, loadCandidates, wait, now …) — 운영에서는 비워 둠
async function collectMostPlayed(overrides = {}) {
  console.log('🎮 Steam Most Played 수집 시작 (후보 풀 + 실시간 CCU)...');
  console.log(`   (상한 ${Math.round(BUDGET_MS / 1000)}초 · 빈 응답 ${Math.round(EMPTY_REQUERY_DELAY_MS / 1000)}초 뒤 재조회 · 검증: 수집률 ≥${Math.round(MIN_COLLECT_RATE * 100)}%, 기준일 Top 50 미수집 <${MAX_MISSING_TOP50} · 실패 시 ${Math.round(RETRY_DELAY_MS / 1000)}초 뒤 1회 재시도)`);
  // KST 기준 오늘 날짜 (UTC+9)
  const today = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().split('T')[0];

  let result = null;
  await withPipelineRun('most_played', async (run) => {
    result = await runMostPlayedCollection({
      loadCandidates,
      loadBaseline: () => loadBaselineWithTop(today),
      save: (games, baseline) => saveMostPlayed(games, today, baseline),
      ...overrides,
    });
    if (result.status === 'failed') {
      run.status = 'failed';
      run.failed = result.summary ? result.summary.empty.length + result.summary.failed.length : 0;
      run.error  = result.error;
      console.error(`❌ Most Played 저장 안 함 — ${result.error}`);
      return;
    }
    run.collected = result.saved;
    run.failed    = result.failed + result.summary.failed.length; // 저장 실패 + 조회 실패(예외). 빈 응답은 제외
    run.expected  = result.games.length;
    console.log('\n📊 상위 10개 미리보기:');
    result.games.slice(0, 10).forEach((g) =>
      console.log(`${String(g.rank).padStart(3)}위 | ${g.appId} | ${g.ccu.toLocaleString()}명`));
  });
  return result;
}

module.exports = {
  classifyPlayersResponse, fetchCurrentPlayers, collectOnce, validateCollection, rankTop100, summaryLine,
  runMostPlayedCollection, collectMostPlayed, saveMostPlayed,
};

if (require.main === module) {
  collectMostPlayed()
    .then(async (r) => {
      await pool.end().catch(() => {});
      if (r?.status === 'failed') {
        console.error('\n❌ Most Played 단계 failed');
        process.exit(1);
      }
      console.log(`\n🎉 완료! Most Played ${r.games.length}개 선정, ${r.saved}개 저장됨`);
      process.exit(0);
    })
    .catch(async (err) => {
      console.error('❌ 파이프라인 실패:', err.message);
      await pool.end().catch(() => {});
      process.exit(1);
    });
}
