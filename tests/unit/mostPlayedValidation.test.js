// Most Played 실시간 동접 수집 검증 — 빈 응답 집계·재조회·저장 전 검증·재시도·같은 날 재저장 정리
// (가짜 동접 조회·가짜 시계, 실제 Steam·DB 호출 없음)
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const root = path.resolve(__dirname, '../..');
function stub(rel, exports) {
  const file = require.resolve(path.join(root, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}
const dbCalls = [];
stub('src/db/pool.js', { query: async (sql, params) => { dbCalls.push({ sql, params }); return { rows: [], rowCount: 0 }; }, end: async () => {} });
const saveCalls = { upsert: [], clear: [] };
stub('src/db/queries.js', {
  upsertSnapshot: async (...a) => { saveCalls.upsert.push(a); },
  clearStaleMostPlayed: async (date, ids) => { saveCalls.clear.push({ date, ids }); return 32; },
  startPipelineRun: async () => 'run', finishPipelineRun: async () => {}, getRunStatus: async () => null,
});

const {
  classifyPlayersResponse, collectOnce, validateCollection, runMostPlayedCollection, saveMostPlayed,
} = require('../../src/collectors/mostPlayed');
const { clearStaleMostPlayed } = requireActual('src/db/queries.js');

// queries.js 실제 구현(clearStaleMostPlayed SQL 확인용) — 스텁을 잠시 비우고 로드
function requireActual(rel) {
  const file = require.resolve(path.join(root, rel));
  const saved = require.cache[file];
  delete require.cache[file];
  try { return require(file); } finally { require.cache[file] = saved; }
}

// ── 가짜 환경 ─────────────────────────────────────────────────────────
const IDS = Array.from({ length: 290 }, (_, i) => i + 1);        // 후보 290개 (id가 작을수록 동접 큼)
const TOP50 = IDS.slice(0, 50);                                     // 기준일 Top 50
const ccuOf = (id) => 1_000_000 - id * 1000;

/**
 * plan: (appId, n) => 응답 — n은 그 게임의 몇 번째 조회인지(1=1차, 2=빈 응답 재조회, 3=전체 재시도…)
 */
function harness(plan, opts = {}) {
  const counts = new Map();
  const waits = [];
  let clock = 0;
  const logs = [];
  const log = { log: (m) => logs.push(m), warn: (m) => logs.push(m) };
  const saves = [];
  const deps = {
    loadCandidates: async () => IDS,
    fetchPlayers: async (appId) => {
      const n = (counts.get(appId) || 0) + 1;
      counts.set(appId, n);
      clock += 300; // 호출 1회 0.3초
      const r = plan(appId, n);
      if (r instanceof Error) throw r;
      return r;
    },
    loadBaseline: async () => ({ baseline: { date: '2026-12-04', gapDays: 1 }, topIds: TOP50 }),
    save: async (games, baseline) => { saves.push({ games, baseline }); return { saved: games.length, failed: 0, cleared: 0 }; },
    now: () => clock,
    wait: async (ms) => { waits.push(ms); clock += ms; },
    log,
    gapMs: 0,
    budgetMs: 13 * 60 * 1000,
    retryDelayMs: 120000,
    emptyRequeryDelayMs: 30000,
    ...opts,
  };
  return { deps, waits, saves, logs, counts };
}
const ok = (id) => ({ ccu: ccuOf(id) });
const empty = (reason = 'ZERO') => ({ ccu: null, reason });
// 12/05 06:00 재현: 290개 중 106개 빈 응답 — 전날 Top 100 중 32개(Top 50 중 20개 포함) 포함
const BAD = new Set([...IDS.slice(0, 20), ...IDS.slice(50, 62), ...IDS.slice(200, 274)]);

// ── 응답 판정 ─────────────────────────────────────────────────────────
test('classifyPlayersResponse: 정상·빈 응답 사유 코드', () => {
  assert.deepEqual(classifyPlayersResponse(200, { response: { result: 1, player_count: 1234 } }), { ccu: 1234 });
  assert.deepEqual(classifyPlayersResponse(200, { response: { result: 1, player_count: 0 } }), { ccu: null, reason: 'ZERO' });
  assert.deepEqual(classifyPlayersResponse(200, { response: { result: 1 } }), { ccu: null, reason: 'NO_PLAYER_COUNT' });
  assert.deepEqual(classifyPlayersResponse(200, { response: { result: 42 } }), { ccu: null, reason: 'RESULT_42' });
  assert.deepEqual(classifyPlayersResponse(200, { response: {} }), { ccu: null, reason: 'RESULT_NONE' });
  assert.deepEqual(classifyPlayersResponse(200, '<html>'), { ccu: null, reason: 'NO_RESPONSE' });
  assert.deepEqual(classifyPlayersResponse(404, { response: { result: 42 } }), { ccu: null, reason: 'HTTP_404_RESULT_42' });
});

// ── 요청된 케이스 ─────────────────────────────────────────────────────
test('빈 응답 106/290 (재조회·재시도해도 그대로) → 저장 안 함, 2분 뒤 전체 1회 재시도 후 failed', async () => {
  const h = harness((id) => (BAD.has(id) ? empty(id % 2 ? 'ZERO' : 'RESULT_42') : ok(id)));
  const r = await runMostPlayedCollection(h.deps);
  assert.equal(r.status, 'failed');
  assert.equal(r.reason, 'COLLECT_RATE_LOW');
  assert.equal(r.attempts, 2);
  assert.equal(h.saves.length, 0, '저장 안 함');
  assert.deepEqual(h.waits, [30000, 120000, 30000], '빈 응답 재조회 30초 → 전체 재시도 2분 → 재조회 30초');
  assert.match(r.error, /COLLECT_RATE_LOW · 수집률 63\.4% \(최소 90%\) · 기준일 Top 50 중 미수집 20개/);
  // 요약 줄 — 예외만 세지 않고 빈 응답을 따로 집계
  assert.ok(h.logs.includes('📊 후보 290 / 수집 184 / 빈 응답 106 / 실패 0 (빈 응답 사유: RESULT_42 53, ZERO 53)'), h.logs.join('\n'));
  assert.ok(h.logs.some((l) => /빈 응답 106개 \(.*\) — 30초 뒤 이 게임들만 1회 재조회/.test(l)));
});
test('빈 응답 재조회로 회복 → 검증 통과 후 저장 (재시도 없음)', async () => {
  const h = harness((id, n) => (BAD.has(id) && n === 1 ? empty() : ok(id)));
  const r = await runMostPlayedCollection(h.deps);
  assert.equal(r.status, 'ok');
  assert.equal(r.attempts, 1);
  assert.equal(r.summary.recovered, 106);
  assert.deepEqual(h.waits, [30000]);
  assert.equal(h.saves.length, 1);
  assert.equal(h.saves[0].games.length, 100);
  assert.deepEqual(h.saves[0].games.slice(0, 3).map((g) => g.appId), [1, 2, 3], '회복된 상위 게임이 제자리');
  assert.equal(h.counts.get(150), 1, '정상 응답 게임은 재조회 안 함');
});
test('수집률은 충분해도 기준일 Top 50 중 5개 미수집 → 저장 안 함 (TOP50_MISSING)', async () => {
  const miss = new Set([3, 9, 17, 28, 44]);
  const h = harness((id) => (miss.has(id) ? empty() : ok(id)));
  const r = await runMostPlayedCollection(h.deps);
  assert.equal(r.status, 'failed');
  assert.equal(r.reason, 'TOP50_MISSING');
  assert.equal(h.saves.length, 0);
  assert.match(r.error, /수집률 98\.3%.*미수집 5개 \(5개 이상이면 실패\).*미수집 Top50 예: 3,9,17,28,44/);
});
test('기준일 Top 50 중 4개 미수집 → 저장 (경계)', async () => {
  const miss = new Set([3, 9, 17, 28]);
  const h = harness((id) => (miss.has(id) ? empty() : ok(id)));
  const r = await runMostPlayedCollection(h.deps);
  assert.equal(r.status, 'ok');
  assert.equal(h.saves.length, 1);
});
test('정상 (285/290, Top 50 전부 수집) → 저장', async () => {
  const miss = new Set([281, 283, 285, 287, 289]);
  const h = harness((id) => (miss.has(id) ? empty() : ok(id)));
  const r = await runMostPlayedCollection(h.deps);
  assert.equal(r.status, 'ok');
  assert.equal(r.attempts, 1);
  assert.equal(r.summary.collected.length, 285);
  assert.equal(h.saves.length, 1);
  assert.ok(h.logs.includes('🔎 검증 통과: 수집률 98.3% (최소 90%) · 기준일 Top 50 중 미수집 0개 (5개 이상이면 실패)'));
});
test('1차 검증 실패 → 2분 뒤 전체 재시도에서 정상 → 저장', async () => {
  // 처음 두 번(1차·빈 응답 재조회)은 빈 응답, 전체 재시도(3번째 조회)부터 정상
  const h = harness((id, n) => (BAD.has(id) && n <= 2 ? empty() : ok(id)));
  const r = await runMostPlayedCollection(h.deps);
  assert.equal(r.status, 'ok');
  assert.equal(r.attempts, 2);
  assert.deepEqual(h.waits, [30000, 120000]);
  assert.equal(h.saves.length, 1);
});
test('단계 상한 안에 재시도할 시간이 없으면 재시도 생략하고 failed', async () => {
  const h = harness((id) => (BAD.has(id) ? empty() : ok(id)), { budgetMs: 3 * 60 * 1000 });
  const r = await runMostPlayedCollection(h.deps);
  assert.equal(r.status, 'failed');
  assert.equal(r.attempts, 1);
  assert.ok(!h.waits.includes(120000));
  assert.ok(h.logs.some((l) => /재시도할 시간이 없어 재시도 생략/.test(l)));
});
test('예외(네트워크·5xx)는 실패로 따로 집계, 빈 응답 재조회 대상 아님', async () => {
  const h = harness((id) => (id > 287 ? Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }) : id === 286 ? empty('NO_PLAYER_COUNT') : ok(id)));
  const r = await runMostPlayedCollection(h.deps);
  assert.equal(r.status, 'ok');
  assert.ok(h.logs.includes('📊 후보 290 / 수집 286 / 빈 응답 1 / 실패 3 (빈 응답 사유: NO_PLAYER_COUNT 1) (실패: ECONNABORTED 3)'), h.logs.join('\n'));
  assert.equal(h.counts.get(289), 1, '실패는 재조회 안 함');
  assert.equal(h.counts.get(286), 2, '빈 응답은 재조회');
});
test('기준일 없음(첫 실행) → Top 50 검사 생략, 수집률만 판정', () => {
  const s = { candidates: 100, collected: IDS.slice(0, 95).map((id) => ({ appId: id, ccu: 1 })), empty: [], failed: [] };
  assert.equal(validateCollection(s, []).ok, true);
  assert.equal(validateCollection({ ...s, collected: s.collected.slice(0, 89) }, []).reason, 'COLLECT_RATE_LOW');
  assert.equal(validateCollection({ candidates: 0, collected: [], empty: [], failed: [] }, []).reason, 'NO_CANDIDATES');
});

// ── 같은 날 재저장 정리 ───────────────────────────────────────────────
test('saveMostPlayed: Top 100 저장 후 그날 나머지 행 정리 호출 (오늘 날짜·이번 Top 100 id)', async () => {
  saveCalls.upsert.length = 0; saveCalls.clear.length = 0;
  const games = IDS.slice(0, 100).map((id, i) => ({ rank: i + 1, appId: id, ccu: ccuOf(id), peak: ccuOf(id) }));
  const o = console.log; console.log = () => {};
  let r;
  try { r = await saveMostPlayed(games, '2026-12-05', { date: '2026-12-04', gapDays: 1 }); } finally { console.log = o; }
  assert.deepEqual(r, { saved: 100, failed: 0, cleared: 32 });
  assert.equal(saveCalls.upsert.length, 100);
  assert.deepEqual(saveCalls.upsert[0], [1, 1, ccuOf(1), ccuOf(1), '2026-12-05', '2026-12-04']);
  assert.deepEqual(saveCalls.clear, [{ date: '2026-12-05', ids: IDS.slice(0, 100) }]);
});
test('clearStaleMostPlayed: Most Played 값만 비우고 이번 Top 100은 제외하는 SQL', async () => {
  const calls = [];
  const fake = { query: async (sql, params) => { calls.push({ sql, params }); return { rowCount: 32 }; } };
  assert.equal(await clearStaleMostPlayed('2026-12-05', [1, 2, 3], fake), 32);
  const { sql, params } = calls[0];
  assert.deepEqual(params, ['2026-12-05', [1, 2, 3]]);
  for (const col of ['most_played_rank       = NULL', 'concurrent_users       = NULL', 'peak_users_today       = NULL',
    'is_new_entry_mp        = FALSE', 'is_first_ever_entry_mp = FALSE']) assert.ok(sql.includes(col), col);
  assert.match(sql, /WHERE snapshot_date = \$1::date\s+AND NOT \(app_id = ANY\(\$2::int\[\]\)\)/);
  assert.doesNotMatch(sql, /wishlist_rank\s*=/, '위시리스트 컬럼은 건드리지 않음');
});
