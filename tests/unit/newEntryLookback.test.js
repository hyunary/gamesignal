// 신규 진입 '최근 N일 부재' 기준 — 재진입 노이즈 제거 단위 테스트 (DB·Discord 없음, node --test)
// 별도 프로세스로 실행되므로 require 캐시 스텁이 다른 테스트에 영향 없음
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const root = path.resolve(__dirname, '../..');
function stub(rel, exports) {
  const file = require.resolve(path.join(root, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}

const TODAY = '2026-12-04';
// 'YYYY-MM-DD'에서 n일 전
const ago = (n, from = TODAY) => new Date(Date.parse(`${from}T00:00:00Z`) - n * 86400000).toISOString().slice(0, 10);

// ── 가짜 DB: 스냅샷 기록(history)으로 이력 조회 SQL을 흉내 ─────────────────
// history: [{ app_id, date, mp: bool, wl: bool }] — 실행이 빠진 날은 아무 행도 없음
const db = { s1Rows: [], history: [], baselineDate: ago(1), historyQueries: [] };
stub('src/db/pool.js', {
  query: async (sql, params = []) => {
    if (/most_played_rank IS NOT NULL\s+GROUP BY snapshot_date/.test(sql)) {
      return { rows: db.baselineDate ? [{ date: db.baselineDate }] : [] };
    }
    if (/AND \(s\.is_new_entry_mp = TRUE/.test(sql)) return { rows: db.s1Rows };
    if (/COUNT\(\*\) FILTER/.test(sql)) {
      db.historyQueries.push({ sql, params });
      const [ids, today, lookback] = params;
      const key = /most_played_rank IS NOT NULL/.test(sql) ? 'mp' : 'wl';
      const since = ago(lookback, today);
      const by = new Map();
      for (const h of db.history) {
        if (!ids.includes(h.app_id) || h.date >= today || !h[key]) continue;
        const cur = by.get(h.app_id) || { app_id: h.app_id, recent_count: 0, last_seen_date: null };
        if (h.date >= since) cur.recent_count++;
        if (!cur.last_seen_date || h.date > cur.last_seen_date) cur.last_seen_date = h.date;
        by.set(h.app_id, cur);
      }
      return { rows: [...by.values()] };
    }
    return { rows: [] };
  },
  end: async () => {},
});
const emitted = [];
const suppressed = new Set();
stub('src/signals/filters.js', { shouldSuppress: async (appId) => (suppressed.has(appId) ? 'LAUNCH_WINDOW' : null) });
stub('src/signals/emit.js', {
  emitSignal: async (appId, d, type, priority, payload) => { emitted.push({ appId, type, priority, payload }); return true; },
});
stub('src/notifications/discord.js', { sendPipelineAlert: async () => {} });

const { classifyEntry, lookbackDays, loadEntryHistory } = require('../../src/db/entryHistory');
const { detectNewEntry } = require('../../src/signals/signal1');

const mp = (app_id, extra = {}) => ({
  app_id, title: `MP ${app_id}`, most_played_rank: 12, concurrent_users: 50000, wishlist_rank: null,
  is_new_entry_mp: true, is_new_entry_wl: false, is_first_ever_entry_mp: false, genres: ['Action'], ...extra,
});
const wl = (app_id, extra = {}) => ({
  app_id, title: `WL ${app_id}`, most_played_rank: null, concurrent_users: null, wishlist_rank: 7,
  is_new_entry_mp: false, is_new_entry_wl: true, is_first_ever_entry_mp: false, genres: ['RPG'], ...extra,
});
const seen = (app_id, daysAgo, list = 'mp') => ({ app_id, date: ago(daysAgo), mp: list === 'mp', wl: list === 'wl' });

async function runS1({ rows, history, env }) {
  Object.assign(db, { s1Rows: rows, history });
  emitted.length = 0; db.historyQueries.length = 0;
  const old = process.env.NEW_ENTRY_LOOKBACK_DAYS;
  if (env !== undefined) process.env.NEW_ENTRY_LOOKBACK_DAYS = env; else delete process.env.NEW_ENTRY_LOOKBACK_DAYS;
  const logs = []; const o = console.log;
  console.log = (...a) => logs.push(a.join(' '));
  try { await detectNewEntry(TODAY); } finally {
    console.log = o;
    if (old === undefined) delete process.env.NEW_ENTRY_LOOKBACK_DAYS; else process.env.NEW_ENTRY_LOOKBACK_DAYS = old;
  }
  return { logs: logs.join('\n'), emitted: [...emitted] };
}

// ── 순수 분류 ─────────────────────────────────────────────────────────
test('classifyEntry: 기록 전무 → 역대 첫 진입 P0 (absent_days null)', () => {
  assert.deepEqual(classifyEntry(undefined, TODAY, 14),
    { emit: true, priority: 'P0', firstEver: true, lastSeenDate: null, absentDays: null });
});
test('classifyEntry: 15일 부재 후 재진입 → P1, absent_days=15', () => {
  const c = classifyEntry({ recentCount: 0, lastSeenDate: ago(15) }, TODAY, 14);
  assert.deepEqual(c, { emit: true, priority: 'P1', firstEver: false, lastSeenDate: '2026-11-19', absentDays: 15 });
});
test('classifyEntry: 3일 전 기록 있음 → 생략 (RECENT_PRESENT)', () => {
  const c = classifyEntry({ recentCount: 1, lastSeenDate: ago(3) }, TODAY, 14);
  assert.equal(c.emit, false);
  assert.equal(c.reason, 'RECENT_PRESENT');
});
test('lookbackDays: 기본 14, env 값 사용, 잘못된 값은 기본 14', () => {
  assert.equal(lookbackDays(undefined), 14);
  assert.equal(lookbackDays(''), 14);
  assert.equal(lookbackDays('7'), 7);
  const w = console.warn; console.warn = () => {};
  try { for (const bad of ['0', '-3', 'abc', '2.5']) assert.equal(lookbackDays(bad), 14, bad); } finally { console.warn = w; }
});
test('loadEntryHistory: 오늘 이전·기간 필터 SQL, 목록 컬럼은 표에 있는 것만', async () => {
  const calls = [];
  const fake = { query: async (sql, params) => { calls.push({ sql, params }); return { rows: [{ app_id: '5', recent_count: 2, last_seen_date: '2026-12-01' }] }; } };
  const m = await loadEntryHistory([5], TODAY, 'wl', 14, fake);
  assert.deepEqual(m.get(5), { recentCount: 2, lastSeenDate: '2026-12-01' });
  assert.match(calls[0].sql, /snapshot_date < \$2::date/);
  assert.match(calls[0].sql, /FILTER \(WHERE snapshot_date >= \$2::date - \$3::int\)/);
  assert.match(calls[0].sql, /AND wishlist_rank IS NOT NULL/);
  assert.deepEqual(calls[0].params, [[5], TODAY, 14]);
  await assert.rejects(loadEntryHistory([5], TODAY, 'x; DROP', 14, fake), /알 수 없는 목록/);
  assert.equal((await loadEntryHistory([], TODAY, 'mp', 14, fake)).size, 0);
  assert.equal(calls.length, 1, '후보 없으면 조회 안 함');
});

// ── S1 흐름 (요청된 4가지 + α) ──────────────────────────────────────────
test('S1: 역대 첫 진입 → new_entry_mp P0, payload에 is_first_ever·last_seen_date null·absent_days null', async () => {
  const r = await runS1({ rows: [mp(1, { is_first_ever_entry_mp: true })], history: [] });
  assert.equal(r.emitted.length, 1);
  assert.equal(r.emitted[0].priority, 'P0');
  assert.deepEqual(
    { is_first_ever: r.emitted[0].payload.is_first_ever, last_seen_date: r.emitted[0].payload.last_seen_date, absent_days: r.emitted[0].payload.absent_days },
    { is_first_ever: true, last_seen_date: null, absent_days: null });
  assert.doesNotMatch(r.logs, /⚠️ is_first_ever_entry_mp/);
});
test('S1: 15일 부재 후 재진입 → P1, absent_days=15, last_seen_date=11/19', async () => {
  const r = await runS1({ rows: [mp(2)], history: [seen(2, 15), seen(2, 30)] });
  assert.equal(r.emitted.length, 1);
  assert.equal(r.emitted[0].priority, 'P1');
  assert.equal(r.emitted[0].payload.absent_days, 15);
  assert.equal(r.emitted[0].payload.last_seen_date, '2026-11-19');
  assert.equal(r.emitted[0].payload.is_first_ever, false);
  assert.match(r.logs, /✅ new_entry_mp \[P1\]: MP 2 \(12위, 15일 만에 재진입\)/);
});
test('S1: 3일 전 기록 있음 → 생략, 로그에 RECENT_PRESENT 사유와 건수', async () => {
  const r = await runS1({ rows: [mp(3), mp(4)], history: [seen(3, 3), seen(3, 5), seen(4, 1)] });
  assert.equal(r.emitted.length, 0);
  assert.match(r.logs, /SKIP\(RECENT_PRESENT\): new_entry_mp MP 3 — 최근 14일 중 2일 기록, 마지막 12\/1/);
  assert.match(r.logs, /new_entry_mp: 최근 14일 안에 기록이 있어 생략 2건 \(RECENT_PRESENT\)/);
});
test('S1: 실행 누락일 섞임 — 12/2 실행 누락·12/1 기록 있음 → 생략 (누락일을 부재로 세지 않음)', async () => {
  // 11/22 ~ 12/03 중 12/02만 실행이 빠짐(행 없음). 게임은 12/01까지 목록에 있었고 오늘 다시 진입 플래그
  const history = [];
  for (let d = 2; d <= 12; d++) history.push(seen(5, d)); // 12/02(ago 2)는 아래서 제거
  const r = await runS1({ rows: [mp(5)], history: history.filter((h) => h.date !== '2026-12-02') });
  assert.equal(r.emitted.length, 0);
  assert.match(r.logs, /SKIP\(RECENT_PRESENT\): new_entry_mp MP 5/);
});
test('S1: 실행 누락일 섞임 — 기간 안 기록은 누락 사이 하루뿐이어도 생략, 기간 밖이면 재진입', async () => {
  // 기간(11/20~12/03) 중 11/25 하루만 기록(나머지 날은 실행 누락이든 부재든 구분하지 않음)
  let r = await runS1({ rows: [mp(6)], history: [seen(6, 9)] });
  assert.equal(r.emitted.length, 0);
  // 기간 바로 밖(11/19)이 마지막 기록 → 재진입 P1 15일
  r = await runS1({ rows: [mp(6)], history: [seen(6, 15)] });
  assert.equal(r.emitted[0].priority, 'P1');
  assert.equal(r.emitted[0].payload.absent_days, 15);
  // 경계: 14일 전(11/20)은 기간 안 → 생략
  r = await runS1({ rows: [mp(6)], history: [seen(6, 14)] });
  assert.equal(r.emitted.length, 0);
});
test('S1: new_entry_wl도 같은 기준 (wishlist_rank) — 첫 진입 P0 / 재진입 P1 / 최근 기록 생략', async () => {
  const r = await runS1({
    rows: [wl(10), wl(11), wl(12)],
    history: [seen(11, 40, 'wl'), seen(12, 2, 'wl'), seen(10, 1, 'mp') /* MP 기록은 WL 판정과 무관 */],
  });
  const byId = Object.fromEntries(r.emitted.map((e) => [e.appId, e]));
  assert.equal(byId[10].priority, 'P0');
  assert.equal(byId[10].payload.is_first_ever, true);
  assert.equal(byId[11].priority, 'P1');
  assert.equal(byId[11].payload.absent_days, 40);
  assert.equal(byId[12], undefined);
  assert.match(r.logs, /SKIP\(RECENT_PRESENT\): new_entry_wl WL 12/);
  const wlQuery = db.historyQueries.find((q) => /wishlist_rank IS NOT NULL/.test(q.sql));
  assert.deepEqual(wlQuery.params[0].sort(), [10, 11, 12]);
});
test('S1: MP 최근 기록으로 생략돼도 같은 게임의 WL 판정은 계속 (억제 필터와 다름)', async () => {
  const both = mp(20, { is_new_entry_wl: true, wishlist_rank: 3 });
  const r = await runS1({ rows: [both], history: [seen(20, 2, 'mp')] });
  assert.deepEqual(r.emitted.map((e) => `${e.type}:${e.priority}`), ['new_entry_wl:P0']);
});
test('S1: MP 억제 필터에 걸리면 같은 게임 WL도 건너뜀 (기존 동작 유지)', async () => {
  suppressed.add(21);
  try {
    const r = await runS1({ rows: [mp(21, { is_new_entry_wl: true, wishlist_rank: 3 })], history: [] });
    assert.equal(r.emitted.length, 0);
  } finally { suppressed.delete(21); }
});
test('S1: NEW_ENTRY_LOOKBACK_DAYS=7 → 10일 전 기록은 기간 밖이라 재진입 P1(10일)', async () => {
  const r = await runS1({ rows: [mp(30)], history: [seen(30, 10)], env: '7' });
  assert.equal(r.emitted[0].priority, 'P1');
  assert.equal(r.emitted[0].payload.absent_days, 10);
  assert.equal(db.historyQueries[0].params[2], 7);
});
test('S1: 기준일 공백(BASELINE_GAP)이면 MP 이력 조회 없이 기존대로 건너뜀', async () => {
  db.baselineDate = ago(3);
  try {
    const r = await runS1({ rows: [mp(40)], history: [] });
    assert.equal(r.emitted.length, 0);
    assert.match(r.logs, /SKIP\(BASELINE_GAP\)/);
    assert.equal(db.historyQueries.filter((q) => /most_played_rank IS NOT NULL/.test(q.sql)).length, 0);
  } finally { db.baselineDate = ago(1); }
});
