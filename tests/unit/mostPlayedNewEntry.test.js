// Most Played 신규 진입 판정 — 날짜 공백 대응 단위 테스트 (DB·Discord 없음, node --test)
// 별도 프로세스로 실행되므로 require 캐시 스텁이 다른 테스트에 영향 없음
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const root = path.resolve(__dirname, '../..');
function stub(rel, exports) {
  const file = require.resolve(path.join(root, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}

// ── 가짜 DB: SQL 패턴으로 응답 ───────────────────────────────────────
const db = { baselineDate: null, s1Rows: [], inserts: [], baselineQueries: [], recentIds: [] };
stub('src/db/pool.js', {
  query: async (sql, params = []) => {
    if (/most_played_rank IS NOT NULL\s+GROUP BY snapshot_date/.test(sql)) {
      db.baselineQueries.push({ sql, params });
      return { rows: db.baselineDate ? [{ date: db.baselineDate }] : [] };
    }
    if (/AND \(s\.is_new_entry_mp = TRUE/.test(sql)) return { rows: db.s1Rows };
    // 최근 14일 이력: recentIds에 든 게임은 최근 기록 있음(생략), 나머지는 기록 전무(첫 진입)
    if (/COUNT\(\*\) FILTER/.test(sql)) {
      return { rows: params[0].filter((id) => db.recentIds.includes(id)).map((id) => ({ app_id: id, recent_count: 3, last_seen_date: '2026-12-01' })) };
    }
    if (/SELECT COUNT\(\*\) as cnt/.test(sql)) return { rows: [{ cnt: '1' }] };
    if (/INSERT INTO game_snapshots/.test(sql)) { db.inserts.push({ sql, params }); return { rows: [] }; }
    return { rows: [] };
  },
  end: async () => {},
});
const emitted = [];
const alerts = [];
stub('src/signals/filters.js', { shouldSuppress: async () => null });
stub('src/signals/emit.js', { emitSignal: async (appId, d, type) => { emitted.push({ appId, type }); return true; } });
stub('src/notifications/discord.js', { sendPipelineAlert: async (src, msg) => { alerts.push({ src, msg }); } });

const { detectNewEntry, mpEntryGate, mpBaselineMaxGap } = require('../../src/signals/signal1');
const { loadMostPlayedBaseline } = require('../../src/db/mostPlayedBaseline');
const { upsertSnapshot } = require('../../src/db/queries');

const mpRows = (n, start = 1) => Array.from({ length: n }, (_, i) => ({
  app_id: start + i, title: `Game ${start + i}`, most_played_rank: i + 1, concurrent_users: 50000,
  wishlist_rank: null, is_new_entry_mp: true, is_new_entry_wl: false, is_first_ever_entry_mp: false, genres: ['Action'],
}));
const wlRow = { app_id: 900, title: 'WL Game', most_played_rank: null, concurrent_users: null, wishlist_rank: 5,
  is_new_entry_mp: false, is_new_entry_wl: true, is_first_ever_entry_mp: false, genres: ['RPG'] };

async function runS1(today, { baselineDate, rows, recentIds = [] }) {
  Object.assign(db, { baselineDate, s1Rows: rows, recentIds });
  emitted.length = 0; alerts.length = 0;
  const logs = []; const o = console.log;
  console.log = (...a) => logs.push(a.join(' '));
  try { await detectNewEntry(today); } finally { console.log = o; }
  return { logs: logs.join('\n'), mp: emitted.filter((e) => e.type === 'new_entry_mp').length, wl: emitted.filter((e) => e.type === 'new_entry_wl').length };
}

// ── 기준일 조회 ──────────────────────────────────────────────────────
test('loadMostPlayedBaseline: 가장 최근 Most Played 날짜와 간격 계산 (12/01 → 12/03 = 2일)', async () => {
  db.baselineDate = '2026-12-01'; db.baselineQueries.length = 0;
  assert.deepEqual(await loadMostPlayedBaseline('2026-12-03'), { date: '2026-12-01', gapDays: 2 });
  const q = db.baselineQueries[0];
  assert.match(q.sql, /snapshot_date < \$1::date/);
  assert.match(q.sql, /HAVING COUNT\(\*\) >= \$2/);
  assert.deepEqual(q.params, ['2026-12-03', 50], '일부만 수집된 날은 기준에서 제외 (기본 50행)');
  db.baselineDate = null;
  assert.equal(await loadMostPlayedBaseline('2026-12-03'), null);
});

// ── upsertSnapshot: 전날 고정 → 기준일 비교 ───────────────────────────
test('upsertSnapshot: is_new_entry_mp를 전날이 아니라 기준일과 비교', async () => {
  db.inserts.length = 0;
  await upsertSnapshot(10, 3, 1000, 1200, '2026-12-03', '2026-12-01');
  const { sql, params } = db.inserts[0];
  assert.match(sql, /snapshot_date = \$7::date/);
  assert.doesNotMatch(sql, /\$2::date - 1/, '전날 고정 비교 제거');
  assert.equal(params[6], '2026-12-01');
});
test('upsertSnapshot: 기준일 없음(첫 실행) → null 전달, SQL은 TRUE로 처리', async () => {
  db.inserts.length = 0;
  await upsertSnapshot(10, 3, 1000, 1200, '2026-12-01');
  assert.equal(db.inserts[0].params[6], null);
  assert.match(db.inserts[0].sql, /CASE WHEN \$7::date IS NULL THEN TRUE/);
});

// ── S1 동작 ──────────────────────────────────────────────────────────
test('간격 2일(12/01 → 12/03, 실행 하루 누락): 이제 판정 진행 — 14일 기준 통과분만 발송', async () => {
  // 플래그 98건 중 95건은 최근 14일 기록 있음 → 생략, 3건만 발송 (상한은 판정 후 수로 적용 → 알림 없음)
  const rows = [...mpRows(98), wlRow];
  const r = await runS1('2026-12-03', { baselineDate: '2026-12-01', rows, recentIds: rows.slice(3, 98).map((x) => x.app_id) });
  assert.equal(r.mp, 3);
  assert.equal(r.wl, 1);
  assert.match(r.logs, /기준일 간격 2일 \(기준 12\/1\) — 판정 진행/);
  assert.doesNotMatch(r.logs, /BASELINE_GAP|TOO_MANY/);
  assert.equal(alerts.length, 0);
});
test('간격 7일: 판정 진행 (경계)', async () => {
  const r = await runS1('2026-12-08', { baselineDate: '2026-12-01', rows: mpRows(2) });
  assert.equal(r.mp, 2);
});
test('간격 8일: new_entry_mp 건너뛰고 BASELINE_GAP 사유, new_entry_wl은 그대로', async () => {
  const r = await runS1('2026-12-09', { baselineDate: '2026-12-01', rows: [...mpRows(3), wlRow] });
  assert.equal(r.mp, 0);
  assert.equal(r.wl, 1);
  assert.match(r.logs, /new_entry_mp SKIP\(BASELINE_GAP\): 기준일 간격 8일 > 7일 \(기준 12\/1\)/);
  assert.equal(alerts.length, 0, '공백은 알림 없이 건너뜀');
});
test('MP_BASELINE_MAX_GAP=1: 간격 2일이면 건너뜀 (env로 조정)', async () => {
  process.env.MP_BASELINE_MAX_GAP = '1';
  try {
    const r = await runS1('2026-12-03', { baselineDate: '2026-12-01', rows: mpRows(2) });
    assert.equal(r.mp, 0);
    assert.match(r.logs, /SKIP\(BASELINE_GAP\): 기준일 간격 2일 > 1일/);
  } finally { delete process.env.MP_BASELINE_MAX_GAP; }
});
test('연속일(간격 1일): 정상 발송', async () => {
  const r = await runS1('2026-12-03', { baselineDate: '2026-12-02', rows: mpRows(3) });
  assert.equal(r.mp, 3);
  assert.doesNotMatch(r.logs, /SKIP/);
});
test('첫 실행(기준일 없음): new_entry_mp 건너뛰고 SKIP 사유', async () => {
  const r = await runS1('2026-12-01', { baselineDate: null, rows: [...mpRows(100), wlRow] });
  assert.equal(r.mp, 0);
  assert.equal(r.wl, 1);
  assert.match(r.logs, /new_entry_mp SKIP\(NO_BASELINE\)/);
});
test('14일 기준 적용 후 31개(상한 30 초과): 신호 생성 중단 + 파이프라인 알림 1회, WL 영향 없음', async () => {
  const rows = [...mpRows(40), wlRow];
  // 40건 중 9건은 최근 기록 → 생략, 남은 31건 > 30
  const r = await runS1('2026-12-03', { baselineDate: '2026-12-02', rows, recentIds: rows.slice(0, 9).map((x) => x.app_id) });
  assert.equal(r.mp, 0);
  assert.equal(r.wl, 1, 'WL 신호는 영향 없음');
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].src, 'S1 new_entry_mp');
  assert.match(alerts[0].msg, /신호 31개 > 상한 30개 \(최근 14일 부재 기준 적용 후/);
});
test('플래그 40개라도 14일 기준 후 30개면 정상 발송 (상한은 판정 후 수 기준, 경계)', async () => {
  const rows = mpRows(40);
  const r = await runS1('2026-12-03', { baselineDate: '2026-12-02', rows, recentIds: rows.slice(0, 10).map((x) => x.app_id) });
  assert.equal(r.mp, 30);
  assert.equal(alerts.length, 0);
});

test('mpEntryGate: 순수 판정', () => {
  assert.equal(mpEntryGate(null).reason, 'NO_BASELINE');
  assert.equal(mpEntryGate({ date: '2026-12-01', gapDays: 2 }).ok, true, '간격 2일은 진행');
  assert.equal(mpEntryGate({ date: '2026-12-01', gapDays: 7 }).ok, true);
  assert.equal(mpEntryGate({ date: '2026-12-01', gapDays: 8 }).reason, 'BASELINE_GAP');
  assert.equal(mpEntryGate({ date: '2026-12-01', gapDays: 8 }, 98).alert, false, '공백이 우선 — 알림 없음');
  assert.equal(mpEntryGate({ date: '2026-12-02', gapDays: 1 }, 31).reason, 'TOO_MANY');
  assert.equal(mpEntryGate({ date: '2026-12-02', gapDays: 1 }, 30).ok, true);
  assert.equal(mpEntryGate({ date: '2026-12-02', gapDays: 3 }, 5, { maxGap: 2 }).reason, 'BASELINE_GAP');
});
test('mpBaselineMaxGap: 기본 7, env 값, 잘못된 값은 7', () => {
  assert.equal(mpBaselineMaxGap(undefined), 7);
  assert.equal(mpBaselineMaxGap('3'), 3);
  const w = console.warn; console.warn = () => {};
  try { for (const bad of ['0', 'x', '-1', '1.5']) assert.equal(mpBaselineMaxGap(bad), 7, bad); } finally { console.warn = w; }
});
