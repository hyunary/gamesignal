const pool = require('../db/pool');
const { loadMostPlayedBaseline } = require('../db/mostPlayedBaseline');
const { shortDate } = require('../db/wishlistBaseline');
const { loadEntryHistory, classifyEntry, lookbackDays } = require('../db/entryHistory');
const { shouldSuppress } = require('./filters');
const { emitSignal } = require('./emit');
const { sendPipelineAlert } = require('../notifications/discord');

// 하루 new_entry_mp 신호가 이 수를 넘으면 비정상으로 보고 신호를 만들지 않음 (14일 기준 적용 후 평소 하루 0~6개)
// 12/03: 12/02 실행 누락으로 Top 100 전부(98건)가 신규 진입으로 판정돼 가짜 P0 알림 발송
const MP_NEW_ENTRY_MAX = parseInt(process.env.MP_NEW_ENTRY_MAX) || 30;
const DEFAULT_MP_BASELINE_MAX_GAP = 7;

/**
 * 기준일 최대 간격(일) — env MP_BASELINE_MAX_GAP, 기본 7. 1 이상 정수가 아니면 기본값 + 경고
 * 실행이 하루 빠져도(간격 2일) 판정은 진행 — 재진입 노이즈는 최근 14일 부재 기준이 거름.
 * 간격이 이보다 크면 비교 기준이 너무 오래돼 판정 보류.
 */
function mpBaselineMaxGap(raw = process.env.MP_BASELINE_MAX_GAP) {
  if (raw === undefined || raw === '') return DEFAULT_MP_BASELINE_MAX_GAP;
  const n = Number(raw);
  if (Number.isInteger(n) && n >= 1) return n;
  console.warn(`  ⚠️ MP_BASELINE_MAX_GAP 값이 잘못됨(${raw}) — 기본 ${DEFAULT_MP_BASELINE_MAX_GAP}일 사용`);
  return DEFAULT_MP_BASELINE_MAX_GAP;
}

/**
 * new_entry_mp 판정 게이트 (순수 함수 — 테스트 대상)
 *  - 기준일 없음(첫 실행) → SKIP
 *  - 기준일 간격 > maxGap(기본 7일) → SKIP
 *  - signalCount(최근 14일 부재 기준·억제 필터를 거친 뒤 남은 MP 신호 수) > max → 중단 + 파이프라인 알림
 *    signalCount를 넘기지 않으면(null) 기준일만 판단 — 이력 조회 전에 쓰는 1단계
 * 반환: { ok: true } | { ok: false, reason, message, alert }
 */
function mpEntryGate(baseline, signalCount = null, { max = MP_NEW_ENTRY_MAX, maxGap = mpBaselineMaxGap() } = {}) {
  if (!baseline) {
    return { ok: false, reason: 'NO_BASELINE', message: '비교할 이전 Most Played 기록 없음 (첫 실행)', alert: false };
  }
  if (baseline.gapDays > maxGap) {
    return {
      ok: false, reason: 'BASELINE_GAP', alert: false,
      message: `기준일 간격 ${baseline.gapDays}일 > ${maxGap}일 (기준 ${shortDate(baseline.date)}) — 비교 기준이 너무 오래돼 신규 진입 판정 보류`,
    };
  }
  if (signalCount !== null && signalCount > max) {
    return {
      ok: false, reason: 'TOO_MANY', alert: true,
      message: `new_entry_mp 신호 ${signalCount}개 > 상한 ${max}개 (최근 14일 부재 기준 적용 후, 기준 ${shortDate(baseline.date)}) — 비정상으로 보고 신호 생성 중단`,
    };
  }
  return { ok: true };
}

// '최근 N일 기록 있음' 로그 한 줄
function recentPresentLog(type, title, c) {
  const last = c.lastSeenDate ? `, 마지막 ${shortDate(c.lastSeenDate)}` : '';
  return `    SKIP(RECENT_PRESENT): ${type} ${title} — 최근 ${c.lookback}일 중 ${c.recentCount}일 기록${last}`;
}

/**
 * 오늘 보낼 신규 진입 신호 계획 (DB 읽기만 — 신호 저장·알림 없음)
 * detectNewEntry와 시뮬레이션 스크립트(scripts/simulateNewEntry.js)가 같은 판정을 쓰도록 분리.
 *
 * 순서 (게임별): MP 게이트 → MP 억제 필터 → MP 최근 N일 부재 → WL 억제 필터 → WL 최근 N일 부재
 *  - MP 억제 필터에 걸리면 같은 게임의 WL도 건너뜀 (기존 동작 유지)
 *  - 최근 N일 기록 있음(RECENT_PRESENT)은 억제가 아니라 '신규 아님' — 같은 게임의 WL 판정은 계속
 *  - game_snapshots의 is_new_entry_mp / is_new_entry_wl 은 바꾸지 않음 (신호 단계에서만 거름)
 * 반환: { candidates, mpCount, gate, lookback, signals: [{ row, type, priority, payload }], skips: [{ row, type, reason, detail }] }
 */
// skipMostPlayed: 당일 most_played 단계가 failed면 new_entry_mp 판정 안 함 (그날 Most Played 값을 믿을 수 없음)
async function planNewEntries(today, { skipWishlist = false, skipMostPlayed = false, db = pool, log = console.log } = {}) {
  // 오늘 신규 진입 플래그가 선 게임 조회
  const wlCondition = skipWishlist ? '' : ' OR s.is_new_entry_wl = TRUE';
  const { rows } = await db.query(`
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
  log(`  [S1] 후보: ${rows.length}개`);

  // Most Played 신규 진입 1단계: 당일 수집 상태·기준일 확인 (신호 수 상한은 판정 뒤 2단계)
  const mpCount = rows.filter((r) => r.is_new_entry_mp).length;
  let baseline = null;
  let gate;
  if (skipMostPlayed) {
    gate = { ok: false, reason: 'MOST_PLAYED_FAILED', message: '당일 most_played 단계 failed — Most Played 값을 믿을 수 없어 판정 안 함', alert: false };
  } else {
    baseline = await loadMostPlayedBaseline(today, db);
    gate = mpEntryGate(baseline);
  }
  if (!gate.ok) log(`  [S1] new_entry_mp SKIP(${gate.reason}): ${gate.message}`);
  else if (baseline.gapDays >= 2) log(`  [S1] 기준일 간격 ${baseline.gapDays}일 (기준 ${shortDate(baseline.date)}) — 판정 진행`);

  // 최근 N일 기록 (후보 전체를 목록별로 한 번에 조회)
  const lookback = lookbackDays();
  const mpIds = gate.ok ? rows.filter((r) => r.is_new_entry_mp).map((r) => Number(r.app_id)) : [];
  const wlIds = skipWishlist ? [] : rows.filter((r) => r.is_new_entry_wl).map((r) => Number(r.app_id));
  const mpHist = await loadEntryHistory(mpIds, today, 'mp', lookback, db);
  const wlHist = await loadEntryHistory(wlIds, today, 'wl', lookback, db);

  const signals = [];
  const skips = [];
  for (const row of rows) {
    const appId = Number(row.app_id);
    // Most Played 신규 진입
    if (row.is_new_entry_mp && gate.ok) {
      const suppress = await shouldSuppress(row.app_id, 'new_entry_mp', row.concurrent_users, today, db);
      if (suppress) {
        log(`    SUPPRESS(${suppress}): ${row.title}`);
        skips.push({ row, type: 'new_entry_mp', reason: suppress });
        continue; // 기존 동작 유지: MP 억제 시 같은 게임의 WL 처리도 건너뜀
      }
      const c = classifyEntry(mpHist.get(appId), today, lookback);
      if (!c.emit) {
        log(recentPresentLog('new_entry_mp', row.title, c));
        skips.push({ row, type: 'new_entry_mp', reason: c.reason, detail: c });
      } else {
        // is_first_ever_entry_mp와 이력 조회는 같은 정의(오늘 이전 MP 기록 없음) — 어긋나면 기록만 남김
        if (Boolean(row.is_first_ever_entry_mp) !== c.firstEver) {
          log(`    ⚠️ is_first_ever_entry_mp(${row.is_first_ever_entry_mp})와 이력 조회(첫 진입 ${c.firstEver})가 다름: ${row.title} — 이력 기준 사용`);
        }
        signals.push({
          row, type: 'new_entry_mp', priority: c.priority,
          payload: {
            rank: row.most_played_rank,
            concurrent_users: row.concurrent_users,
            genres: row.genres,
            is_first_ever: c.firstEver,
            last_seen_date: c.lastSeenDate,
            absent_days: c.absentDays,
          },
        });
      }
    }
    // Wishlist 신규 진입
    if (row.is_new_entry_wl && !skipWishlist) {
      const suppress = await shouldSuppress(row.app_id, 'new_entry_wl', row.concurrent_users, today, db);
      if (suppress) {
        skips.push({ row, type: 'new_entry_wl', reason: suppress });
        continue;
      }
      const c = classifyEntry(wlHist.get(appId), today, lookback);
      if (!c.emit) {
        log(recentPresentLog('new_entry_wl', row.title, c));
        skips.push({ row, type: 'new_entry_wl', reason: c.reason, detail: c });
        continue;
      }
      signals.push({
        row, type: 'new_entry_wl', priority: c.priority,
        payload: {
          wishlist_rank: row.wishlist_rank,
          genres: row.genres,
          is_first_ever: c.firstEver,
          last_seen_date: c.lastSeenDate,
          absent_days: c.absentDays,
        },
      });
    }
  }

  // Most Played 신규 진입 2단계: 최근 14일 부재 기준·억제 필터를 거친 뒤 남은 신호 수 상한
  if (gate.ok) {
    const mpSignals = signals.filter((x) => x.type === 'new_entry_mp');
    gate = mpEntryGate(baseline, mpSignals.length);
    if (!gate.ok) {
      log(`  [S1] new_entry_mp SKIP(${gate.reason}): ${gate.message}`);
      for (const x of mpSignals) skips.push({ row: x.row, type: x.type, reason: gate.reason });
      for (let i = signals.length - 1; i >= 0; i--) if (signals[i].type === 'new_entry_mp') signals.splice(i, 1);
    }
  }

  // 사유별 건수 요약
  for (const type of ['new_entry_mp', 'new_entry_wl']) {
    const n = skips.filter((s) => s.type === type && s.reason === 'RECENT_PRESENT').length;
    if (n) log(`  [S1] ${type}: 최근 ${lookback}일 안에 기록이 있어 생략 ${n}건 (RECENT_PRESENT)`);
  }
  return { candidates: rows, mpCount, gate, baselineGapDays: baseline?.gapDays ?? null, lookback, signals, skips };
}

// skipWishlist: 당일 wishlist 단계가 failed면 new_entry_wl은 감지하지 않음
// skipMostPlayed: 당일 most_played 단계가 failed면 new_entry_mp는 감지하지 않음
async function detectNewEntry(today, { skipWishlist = false, skipMostPlayed = false } = {}) {
  const notes = [
    skipMostPlayed ? 'most_played failed → new_entry_mp 건너뜀' : null,
    skipWishlist ? 'wishlist failed → new_entry_wl 건너뜀' : null,
  ].filter(Boolean);
  console.log(`  [S1] 신규 진입 감지 중...${notes.length ? ` (${notes.join(', ')})` : ''}`);
  const plan = await planNewEntries(today, { skipWishlist, skipMostPlayed });
  if (plan.gate.alert) {
    await sendPipelineAlert('S1 new_entry_mp', plan.gate.message).catch((e) =>
      console.error(`  ⚠️ 파이프라인 알림 실패: ${e.message}`));
  }

  let emitted = 0;
  for (const s of plan.signals) {
    const ok = await emitSignal(s.row.app_id, today, s.type, s.priority, s.payload);
    if (!ok) continue;
    emitted++;
    const again = s.payload.absent_days ? `, ${s.payload.absent_days}일 만에 재진입` : (s.payload.is_first_ever ? ', 역대 첫 진입' : '');
    if (s.type === 'new_entry_mp') {
      console.log(`    ✅ new_entry_mp [${s.priority}]: ${s.row.title} (${s.row.most_played_rank}위${again})`);
    } else {
      console.log(`    ✅ new_entry_wl [${s.priority}]: ${s.row.title} (위시리스트 ${s.row.wishlist_rank}위${again})`);
    }
  }
  console.log(`  [S1] 완료: ${emitted}개 신호 생성`);
  return emitted;
}
module.exports = { detectNewEntry, planNewEntries, mpEntryGate, mpBaselineMaxGap, MP_NEW_ENTRY_MAX };
