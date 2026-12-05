/**
 * Most Played 기준일 — 수집기(is_new_entry_mp 판정)와 S1(new_entry_mp 신호)이 같은 기준을 쓰도록 한 곳에서 정의
 * (PR #13 위시리스트 기준일과 같은 원칙)
 *
 * 기준일: 오늘 이전에 Most Played 순위가 MIN_ROWS(기본 50) 이상 채워진 가장 최근 날
 *  - 실행이 빠진 날(예: 12/02)은 자동으로 건너뜀
 *  - 일부만 수집된 날은 기준에서 제외 (그날과 비교하면 대부분이 '신규 진입'이 됨)
 *  - 기준일이 오늘-1이 아니면 gapDays ≥ 2 (예: 12/03 기준 12/01 → 2)
 */
const pool = require('./pool');
const { daysBetween } = require('./wishlistBaseline');

const MP_BASELINE_MIN_ROWS = parseInt(process.env.MP_BASELINE_MIN_ROWS) || 50;

/**
 * 반환: { date: 'YYYY-MM-DD', gapDays } | null (기준일 없음 — 첫 실행 등)
 */
async function loadMostPlayedBaseline(today, db = pool) {
  const { rows } = await db.query(`
    SELECT snapshot_date::text AS date
    FROM game_snapshots
    WHERE snapshot_date < $1::date
      AND most_played_rank IS NOT NULL
    GROUP BY snapshot_date
    HAVING COUNT(*) >= $2
    ORDER BY snapshot_date DESC
    LIMIT 1
  `, [today, MP_BASELINE_MIN_ROWS]);
  const row = rows[0];
  if (!row) return null;
  return { date: row.date, gapDays: daysBetween(row.date, today) };
}

/**
 * 기준일 Most Played Top N appid (순위순) — 수집 검증용 (오늘 이 게임들이 대량으로 미수집이면 저장 안 함)
 */
async function loadBaselineTopIds(date, n = 50, db = pool) {
  const { rows } = await db.query(`
    SELECT app_id FROM game_snapshots
    WHERE snapshot_date = $1::date AND most_played_rank IS NOT NULL AND most_played_rank <= $2
    ORDER BY most_played_rank
  `, [date, n]);
  return rows.map((r) => Number(r.app_id));
}

module.exports = { loadMostPlayedBaseline, loadBaselineTopIds, MP_BASELINE_MIN_ROWS };
