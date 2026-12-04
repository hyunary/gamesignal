/**
 * 신규 진입 이력 — S1(new_entry_mp / new_entry_wl)이 '최근 N일 부재' 기준으로 재진입 노이즈를 거를 때 사용
 *
 * 배경: SteamSpy 목록 출렁임·Top 100 경계 오르내림으로 오래된 인기작이 하루 빠졌다 돌아와도
 * is_new_entry_* 가 TRUE가 돼 P0 신규 진입 알림이 나갔다. 스냅샷 플래그(is_new_entry_*)는 그대로 두고
 * 신호 단계에서만 거른다.
 *
 * 부재 판정은 '그 기간에 기록이 있느냐'로만 한다 — 실행이 빠진 날은 부재로 치지 않음.
 */
const pool = require('./pool');
const { daysBetween } = require('./wishlistBaseline');

const DEFAULT_LOOKBACK_DAYS = 14;

// 목록별 순위 컬럼 (SQL에 직접 넣으므로 이 표에 있는 값만 허용)
const LIST_COLUMNS = {
  mp: 'most_played_rank',
  wl: 'wishlist_rank',
};

/**
 * 기간(일) — env NEW_ENTRY_LOOKBACK_DAYS, 기본 14. 1 이상 정수가 아니면 기본값 + 경고
 */
function lookbackDays(raw = process.env.NEW_ENTRY_LOOKBACK_DAYS) {
  if (raw === undefined || raw === '') return DEFAULT_LOOKBACK_DAYS;
  const n = Number(raw);
  if (Number.isInteger(n) && n >= 1) return n;
  console.warn(`  ⚠️ NEW_ENTRY_LOOKBACK_DAYS 값이 잘못됨(${raw}) — 기본 ${DEFAULT_LOOKBACK_DAYS}일 사용`);
  return DEFAULT_LOOKBACK_DAYS;
}

/**
 * 후보 게임들의 목록 기록 조회 (오늘 이전만)
 *  - recentCount: today-lookback ~ today-1 에 해당 목록 순위가 있는 스냅샷 수
 *  - lastSeenDate: 오늘 이전 마지막으로 해당 목록에 있었던 날 (없으면 null = 역대 첫 진입)
 * 반환: Map<app_id, { recentCount, lastSeenDate }> — 기록이 전혀 없는 게임은 Map에 없음
 */
async function loadEntryHistory(appIds, today, list, lookback, db = pool) {
  const column = LIST_COLUMNS[list];
  if (!column) throw new Error(`알 수 없는 목록: ${list}`);
  const result = new Map();
  if (!appIds.length) return result;
  const { rows } = await db.query(`
    SELECT app_id,
      COUNT(*) FILTER (WHERE snapshot_date >= $2::date - $3::int)::int AS recent_count,
      MAX(snapshot_date)::text AS last_seen_date
    FROM game_snapshots
    WHERE app_id = ANY($1::int[])
      AND snapshot_date < $2::date
      AND ${column} IS NOT NULL
    GROUP BY app_id
  `, [appIds, today, lookback]);
  for (const r of rows) {
    result.set(Number(r.app_id), { recentCount: Number(r.recent_count), lastSeenDate: r.last_seen_date });
  }
  return result;
}

/**
 * 신규 진입 분류 (순수 함수 — 테스트 대상)
 *  - 최근 lookback일 안에 기록 있음 → 신호 생략 (RECENT_PRESENT)
 *  - 기록 전무 → 역대 첫 진입, P0
 *  - lookback일 넘게 빠졌다 돌아옴 → 재진입, P1 (absent_days = 마지막 기록 이후 일수)
 * history: loadEntryHistory 결과의 한 항목 (없으면 undefined/null)
 */
function classifyEntry(history, today, lookback) {
  const recentCount = history?.recentCount ?? 0;
  const lastSeenDate = history?.lastSeenDate ?? null;
  if (recentCount > 0) {
    return { emit: false, reason: 'RECENT_PRESENT', recentCount, lastSeenDate, lookback };
  }
  if (!lastSeenDate) {
    return { emit: true, priority: 'P0', firstEver: true, lastSeenDate: null, absentDays: null };
  }
  return {
    emit: true, priority: 'P1', firstEver: false,
    lastSeenDate, absentDays: daysBetween(lastSeenDate, today),
  };
}

module.exports = { loadEntryHistory, classifyEntry, lookbackDays, DEFAULT_LOOKBACK_DAYS, LIST_COLUMNS };
