const pool = require('../db/pool');
const { loadMostPlayedBaseline } = require('../db/mostPlayedBaseline');
const { shortDate } = require('../db/wishlistBaseline');
const { shouldSuppress } = require('./filters');
const { emitSignal } = require('./emit');
const { sendPipelineAlert } = require('../notifications/discord');

// 하루 new_entry_mp 후보가 이 수를 넘으면 비정상으로 보고 신호를 만들지 않음 (평소 하루 몇 개 수준)
// 12/03: 12/02 실행 누락으로 Top 100 전부(98건)가 신규 진입으로 판정돼 가짜 P0 알림 발송
const MP_NEW_ENTRY_MAX = parseInt(process.env.MP_NEW_ENTRY_MAX) || 30;

/**
 * new_entry_mp 신호를 만들어도 되는지 판단 (순수 함수 — 테스트 대상)
 *  - 기준일 없음(첫 실행) → SKIP
 *  - 기준일 간격 2일 이상 → SKIP (여러 날 누적 변동을 '신규 진입'으로 볼 수 없음, PR #13 S3와 같은 원칙)
 *  - 후보 수 > MP_NEW_ENTRY_MAX → 중단 + 파이프라인 알림
 * 반환: { ok: true } | { ok: false, reason, message, alert }
 */
function mpEntryGate(baseline, candidateCount, max = MP_NEW_ENTRY_MAX) {
  if (!baseline) {
    return { ok: false, reason: 'NO_BASELINE', message: '비교할 이전 Most Played 기록 없음 (첫 실행)', alert: false };
  }
  if (baseline.gapDays >= 2) {
    return {
      ok: false, reason: 'BASELINE_GAP', alert: false,
      message: `기준일 간격 ${baseline.gapDays}일 (기준 ${shortDate(baseline.date)}) — 실행이 빠진 날이 있어 신규 진입 판정 보류`,
    };
  }
  if (candidateCount > max) {
    return {
      ok: false, reason: 'TOO_MANY', alert: true,
      message: `new_entry_mp 후보 ${candidateCount}개 > 상한 ${max}개 (기준 ${shortDate(baseline.date)}) — 비정상으로 보고 신호 생성 중단`,
    };
  }
  return { ok: true };
}

// skipWishlist: 당일 wishlist 단계가 failed면 new_entry_wl은 감지하지 않음 (Most Played만)
async function detectNewEntry(today, { skipWishlist = false } = {}) {
  console.log(`  [S1] 신규 진입 감지 중...${skipWishlist ? ' (wishlist failed → new_entry_wl 건너뜀)' : ''}`);
  // 오늘 신규 진입한 게임 조회
  const wlCondition = skipWishlist ? '' : ' OR s.is_new_entry_wl = TRUE';
  const { rows } = await pool.query(`
    SELECT
      s.app_id, g.title,
      s.most_played_rank, s.concurrent_users,
      s.wishlist_rank, s.is_new_entry_mp, s.is_new_entry_wl,
      s.is_first_ever_entry_mp,
      g.genres
    FROM game_snapshots s
    JOIN games g USING(app_id)
    WHERE s.snapshot_date = $1
      AND (s.is_new_entry_mp = TRUE${wlCondition})
  `, [today]);
  console.log(`  [S1] 후보: ${rows.length}개`);

  // Most Played 신규 진입: 기준일·후보 수 확인
  const mpCount = rows.filter((r) => r.is_new_entry_mp).length;
  const baseline = await loadMostPlayedBaseline(today);
  const gate = mpEntryGate(baseline, mpCount);
  if (!gate.ok) {
    console.log(`  [S1] new_entry_mp SKIP(${gate.reason}): ${gate.message}`);
    if (gate.alert) {
      await sendPipelineAlert('S1 new_entry_mp', gate.message).catch((e) =>
        console.error(`  ⚠️ 파이프라인 알림 실패: ${e.message}`));
    }
  }

  let emitted = 0;
  for (const row of rows) {
    // Most Played 신규 진입
    if (row.is_new_entry_mp && gate.ok) {
      const suppress = await shouldSuppress(
        row.app_id, 'new_entry_mp', row.concurrent_users, today
      );
      if (suppress) {
        console.log(`    SUPPRESS(${suppress}): ${row.title}`);
        continue; // 기존 동작 유지: MP 억제 시 같은 게임의 WL 처리도 건너뜀
      }
      const ok = await emitSignal(row.app_id, today, 'new_entry_mp', 'P0', {
        rank: row.most_played_rank,
        concurrent_users: row.concurrent_users,
        genres: row.genres,
        is_first_ever: row.is_first_ever_entry_mp
      });
      if (ok) {
        console.log(`    ✅ new_entry_mp: ${row.title} (${row.most_played_rank}위)`);
        emitted++;
      }
    }
    // Wishlist 신규 진입
    if (row.is_new_entry_wl && !skipWishlist) {
      const suppress = await shouldSuppress(
        row.app_id, 'new_entry_wl', row.concurrent_users, today
      );
      if (suppress) continue;
      const ok = await emitSignal(row.app_id, today, 'new_entry_wl', 'P0', {
        wishlist_rank: row.wishlist_rank,
        genres: row.genres
      });
      if (ok) {
        console.log(`    ✅ new_entry_wl: ${row.title} (위시리스트 ${row.wishlist_rank}위)`);
        emitted++;
      }
    }
  }
  console.log(`  [S1] 완료: ${emitted}개 신호 생성`);
  return emitted;
}
module.exports = { detectNewEntry, mpEntryGate, MP_NEW_ENTRY_MAX };
