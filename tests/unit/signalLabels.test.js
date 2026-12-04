// 대시보드 신호 라벨 (frontend/app/lib/signalLabels.mjs) — signal_type 기준, 재진입 일수는 payload.absent_days 우선
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { pathToFileURL } = require('url');

const mod = () => import(pathToFileURL(path.resolve(__dirname, '../../frontend/app/lib/signalLabels.mjs')).href);

const mpReentry = { signal_type: 'new_entry_mp', priority: 'P1', signal_date: '2026-12-03', payload: { rank: 56, is_first_ever: false, last_seen_date: '2026-08-05', absent_days: 120 } };

test('P1 재진입은 긍정 리뷰 라벨이 아니라 재진입 라벨', async () => {
  const { signalTypeLabel, shortSignalLabel } = await mod();
  assert.equal(signalTypeLabel(mpReentry), 'Most Played Top 100 재진입');
  assert.equal(shortSignalLabel(mpReentry), '120일만에 재진입');
  const wl = { signal_type: 'new_entry_wl', priority: 'P1', payload: { is_first_ever: false, absent_days: 23 } };
  assert.equal(signalTypeLabel(wl), 'Wish List 재진입');
  assert.equal(shortSignalLabel(wl), 'WL 23일만에 재진입');
});
test('첫 진입은 P0·P1 관계없이 신규 진입 라벨', async () => {
  const { signalTypeLabel, shortSignalLabel } = await mod();
  const mp = { signal_type: 'new_entry_mp', priority: 'P0', payload: { is_first_ever: true, absent_days: null } };
  assert.equal(signalTypeLabel(mp), 'Most Played Top 100 신규 진입');
  assert.equal(shortSignalLabel(mp), '첫 진입');
  const wl = { signal_type: 'new_entry_wl', priority: 'P0', payload: { is_first_ever: true } };
  assert.equal(signalTypeLabel(wl), 'Wish List 신규 진입');
  assert.equal(shortSignalLabel(wl), 'WL 진입');
});
test('긍정 리뷰 급상승은 review_spike만, 다른 종류는 각자 라벨', async () => {
  const { signalTypeLabel } = await mod();
  assert.equal(signalTypeLabel({ signal_type: 'review_spike', priority: 'P1', payload: {} }), '긍정 리뷰 급상승');
  assert.equal(signalTypeLabel({ signal_type: 'traffic_revival', priority: 'P0', payload: {} }), '트래픽 부활');
  assert.equal(signalTypeLabel({ signal_type: 'wishlist_surge', priority: 'P0', payload: {} }), 'Wish List 급상승');
  for (const t of ['new_entry_mp', 'new_entry_wl', 'traffic_revival', 'wishlist_surge', 'composite']) {
    for (const p of ['P0', 'P1']) {
      assert.notEqual(signalTypeLabel({ signal_type: t, priority: p, payload: {} }), '긍정 리뷰 급상승', `${t}/${p}`);
    }
  }
});
test('재진입 일수: absent_days가 있으면 그 값, 없으면 직전 신호일 계산(queries.ts last_entry_date) 유지', async () => {
  const { reentryDays, shortSignalLabel } = await mod();
  // absent_days가 직전 신호일 계산보다 우선 (Discord 문구와 일치)
  assert.equal(reentryDays({ ...mpReentry, last_entry_date: '2026-11-20' }), 120);
  // 예전 신호: payload에 absent_days 없음 → 기존 계산 (12/03 - 11/20 = 13일)
  const old = { signal_type: 'new_entry_mp', signal_date: '2026-12-03', last_entry_date: '2026-11-20', payload: { is_first_ever: false } };
  assert.equal(reentryDays(old), 13);
  assert.equal(shortSignalLabel(old), '13일만에 재진입');
  // 둘 다 없음 → '재진입'
  assert.equal(shortSignalLabel({ signal_type: 'new_entry_mp', signal_date: '2026-12-03', payload: { is_first_ever: false } }), '재진입');
  assert.equal(reentryDays({ signal_type: 'new_entry_mp', payload: { absent_days: null } }), null);
});
test('예전 payload: MP는 스냅샷 is_first_ever_entry_mp, WL은 첫 진입(처음 등장)으로', async () => {
  const { isFirstEntry, signalTypeLabel } = await mod();
  assert.equal(isFirstEntry({ signal_type: 'new_entry_mp', payload: {}, is_first_ever_entry_mp: true }), true);
  assert.equal(isFirstEntry({ signal_type: 'new_entry_mp', payload: {}, is_first_ever_entry_mp: null }), false);
  assert.equal(signalTypeLabel({ signal_type: 'new_entry_wl', payload: { wishlist_rank: 7 } }), 'Wish List 신규 진입');
  assert.equal(signalTypeLabel({ signal_type: 'new_entry_wl', payload: null }), 'Wish List 신규 진입');
});
