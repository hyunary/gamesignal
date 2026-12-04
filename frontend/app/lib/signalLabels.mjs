/**
 * 대시보드 신호 라벨 — priority가 아니라 signal_type 기준
 *
 * 12/04부터 신규 진입 신호는 역대 첫 진입이 P0, 14일 넘게 빠졌다 돌아온 재진입이 P1.
 * 예전처럼 priority로 라벨을 붙이면 재진입(P1)이 '긍정 리뷰 급상승'으로 보이므로
 * 카드 라벨은 signal_type으로 정한다 ('긍정 리뷰 급상승'은 review_spike만).
 *
 * 순수 함수만 둠 — tests/unit/signalLabels.test.js 에서 node로 테스트.
 * s: { signal_type, payload, signal_date, is_first_ever_entry_mp?, last_entry_date? }
 */

const TYPE_LABELS = {
  traffic_revival: '트래픽 부활',
  wishlist_surge: 'Wish List 급상승',
  review_spike: '긍정 리뷰 급상승',
  composite: '복합 신호',
};

const SHORT_LABELS = {
  traffic_revival: 'REVIVAL',
  wishlist_surge: 'WL SURGE',
  review_spike: 'REVIEW ↑',
};

/**
 * 역대 첫 진입 여부
 *  - payload.is_first_ever가 true/false면 그 값 (S1이 저장, Discord 문구와 같은 기준)
 *  - 없으면 MP는 스냅샷 is_first_ever_entry_mp, WL은 첫 진입으로 봄 (예전 WL payload — Discord도 '처음 등장')
 */
export function isFirstEntry(s) {
  const flag = s?.payload?.is_first_ever;
  if (typeof flag === 'boolean') return flag;
  if (s?.signal_type === 'new_entry_mp') return Boolean(s.is_first_ever_entry_mp);
  return true;
}

/**
 * 재진입 일수
 *  - payload.absent_days가 있으면 그 값 (마지막 기록 이후 일수 — Discord 'N일 만에 재진입'과 같음)
 *  - 없으면(예전 신호) 기존 계산: 직전 new_entry_mp 신호일(last_entry_date)과의 차이 (MP만)
 *  - 둘 다 없으면 null
 */
export function reentryDays(s) {
  const raw = s?.payload?.absent_days;
  if (raw !== null && raw !== undefined && raw !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return n;
  }
  if (s?.signal_type === 'new_entry_mp' && s.last_entry_date && s.signal_date) {
    const days = Math.round(
      (new Date(s.signal_date).getTime() - new Date(s.last_entry_date).getTime())
      / (1000 * 60 * 60 * 24)
    );
    return days > 0 ? days : null;
  }
  return null;
}

/** 카드 상단 라벨 (예전 tierLabel 자리) */
export function signalTypeLabel(s) {
  switch (s?.signal_type) {
    case 'new_entry_mp':
      return isFirstEntry(s) ? 'Most Played Top 100 신규 진입' : 'Most Played Top 100 재진입';
    case 'new_entry_wl':
      return isFirstEntry(s) ? 'Wish List 신규 진입' : 'Wish List 재진입';
    default:
      return TYPE_LABELS[s?.signal_type] ?? s?.signal_type ?? '';
  }
}

/** 카드 오른쪽 짧은 라벨 (예전 getLabel) */
export function shortSignalLabel(s) {
  if (s?.signal_type === 'new_entry_mp' || s?.signal_type === 'new_entry_wl') {
    const prefix = s.signal_type === 'new_entry_wl' ? 'WL ' : '';
    if (isFirstEntry(s)) return s.signal_type === 'new_entry_mp' ? '첫 진입' : 'WL 진입';
    const days = reentryDays(s);
    return days ? `${prefix}${days}일만에 재진입` : `${prefix}재진입`;
  }
  return SHORT_LABELS[s?.signal_type] ?? s?.signal_type ?? '';
}
