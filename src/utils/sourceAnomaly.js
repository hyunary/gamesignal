/**
 * 소스 이상(외부 데이터 소스 문제)으로 저장을 건너뛴 단계 처리
 *
 * 12/05: SteamSpy top100in2weeks가 시간마다 바뀌고 CS2·Dota 2가 목록에서 빠져 Wishlist 검증(LIST_CHANGED) 실패
 * → 파이프라인 전체 exit 1 → 실패 알림 + '오늘 성공 없음'으로 늦은 cron이 11:50에 전체 재실행
 * → Most Played를 낮 데이터로 덮어씀.
 * 이제 Wishlist가 소스 이상으로 저장을 건너뛴 날은 pipeline_runs[wishlist]=failed는 유지하되
 * 파이프라인은 성공(exit 0)으로 끝내고 Discord 경고 1건만 보낸다. 코드 오류는 지금처럼 exit 1.
 */

// 수집기 → run.js: '소스 이상으로 저장 건너뜀' 종료 코드 (코드 예외·일반 실패는 1)
const EXIT_SOURCE_ANOMALY = 3;

// 이 일수 이상 연속이면 경고에 '소스 점검 필요' 추가
const SOURCE_CHECK_DAYS = 3;

// pipeline_runs.error_message 앞머리의 Wishlist 소스 이상 사유 코드 (src/collectors/wishlist.js runWishlistCollection)
//  BLOCKED·HTTP_x·NON_JSON·NOT_OBJECT·EMPTY·INVALID_ITEMS·NETWORK_x: 응답 이상 / LIST_CHANGED: 목록 급변
const WISHLIST_SOURCE_REASON_RE = /^(BLOCKED|HTTP_\d{3}|NON_JSON|NOT_OBJECT|EMPTY|INVALID_ITEMS|NETWORK_[A-Z0-9_]+|LIST_CHANGED)\b/;

/** pipeline_runs 한 행이 '소스 이상으로 실패'인지 */
function isSourceAnomalyRun(row) {
  return row?.status === 'failed' && WISHLIST_SOURCE_REASON_RE.test(String(row.error_message ?? ''));
}

/** 사유 코드 (없으면 null) */
function sourceReason(row) {
  const m = String(row?.error_message ?? '').match(WISHLIST_SOURCE_REASON_RE);
  return m ? m[1] : null;
}

/**
 * 연속 소스 이상 일수 (순수 함수)
 * rows: 해당 source의 pipeline_runs (run_date 내림차순, 오늘 포함). 기록이 있는 날을 이어서 센다 —
 * 실행 자체가 없었던 날(행 없음)은 건너뛰고, 소스 이상이 아닌 날(성공·코드 오류 등)에서 멈춘다.
 */
function countSourceAnomalyStreak(rows) {
  let n = 0;
  for (const row of rows) {
    if (!isSourceAnomalyRun(row)) break;
    n++;
  }
  return n;
}

/**
 * Discord 경고 embed (순수 함수)
 *  제목: '⚠️ SteamSpy 이상 — 위시리스트 수집 건너뜀 (N일째)' (+ 3일 이상이면 ' · 소스 점검 필요')
 */
function buildSourceWarningEmbed({ days, reason, detail, today }) {
  const dayText = days ? `${days}일째` : '일수 확인 실패';
  const needCheck = days >= SOURCE_CHECK_DAYS;
  const lines = [
    `**기준일:** ${today}`,
    reason ? `**사유:** ${reason}` : null,
    detail ? `**내용:** ${String(detail).replace(/\s+/g, ' ').slice(0, 300)}` : null,
    '위시리스트는 저장하지 않았고, 오늘 new_entry_wl·S3(위시리스트 급상승)는 건너뜁니다. 나머지 단계는 정상 진행.',
    needCheck ? `**소스 점검 필요** — ${days}일 연속 SteamSpy 이상` : null,
  ].filter(Boolean);
  return {
    title: `⚠️ SteamSpy 이상 — 위시리스트 수집 건너뜀 (${dayText})${needCheck ? ' · 소스 점검 필요' : ''}`,
    description: lines.join('\n'),
    color: 0xf0a020,
    footer: { text: 'GameSignal • 경고 (파이프라인은 성공 처리)' },
  };
}

module.exports = {
  EXIT_SOURCE_ANOMALY, SOURCE_CHECK_DAYS, WISHLIST_SOURCE_REASON_RE,
  isSourceAnomalyRun, sourceReason, countSourceAnomalyStreak, buildSourceWarningEmbed,
};
