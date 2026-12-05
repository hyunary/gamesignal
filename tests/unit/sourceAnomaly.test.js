// SteamSpy 소스 이상으로 Wishlist만 저장을 건너뛴 날 — 파이프라인은 성공(exit 0) + 경고 1건, 코드 예외는 exit 1
// (실제 Discord·SteamSpy·DB 호출 없음: 경고 전송은 주입, 수집기 프로세스는 --require 프리로드로 axios·pool 대체)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.resolve(__dirname, '../..');
const {
  EXIT_SOURCE_ANOMALY, isSourceAnomalyRun, countSourceAnomalyStreak, buildSourceWarningEmbed,
} = require('../../src/utils/sourceAnomaly');
const { runStep, finish, warnSourceSkips, STEPS } = require('../../pipeline/run');
const { exitCodeFor } = require('../../src/collectors/wishlist');

const quiet = (fn) => async (...a) => {
  const o = { log: console.log, warn: console.warn, error: console.error };
  console.log = () => {}; console.warn = () => {}; console.error = () => {};
  try { return await fn(...a); } finally { Object.assign(console, o); }
};
const run = (date, status, error_message = null) => ({ run_date: date, status, error_message });
// 실제 12/05 기록 형식
const LIST_CHANGED_MSG = 'LIST_CHANGED · 목록 급변: 기준일 2026-12-04 Top 50과 겹침 9개 (<15) · 오늘 상위 5: 1:A, 2:B';

// ── 연속 일수 ────────────────────────────────────────────────────────
test('isSourceAnomalyRun: 소스 이상 사유 코드로 시작하는 failed만', () => {
  for (const m of [LIST_CHANGED_MSG, 'HTTP_503 · HTTP 503 · 시도 2회 · 본문: x', 'NON_JSON · HTTP 200', 'BLOCKED · HTTP 429',
    'EMPTY · HTTP 200', 'INVALID_ITEMS (불량 60/100) · HTTP 200', 'NETWORK_ECONNABORTED · HTTP - · 시도 2회', 'NOT_OBJECT · HTTP 200']) {
    assert.equal(isSourceAnomalyRun(run('2026-12-05', 'failed', m)), true, m);
  }
  assert.equal(isSourceAnomalyRun(run('2026-12-05', 'failed', 'relation "games" does not exist')), false, '코드·DB 오류');
  assert.equal(isSourceAnomalyRun(run('2026-12-05', 'failed', '2/5 Wishlist: 단계 상한 8분 초과로 강제 종료')), false, 'timeout');
  assert.equal(isSourceAnomalyRun(run('2026-12-05', 'success', null)), false);
  assert.equal(isSourceAnomalyRun(run('2026-12-05', 'partial', LIST_CHANGED_MSG)), false);
});
test('countSourceAnomalyStreak: 오늘부터 이어진 소스 이상 일수, 성공·코드 오류에서 멈춤, 실행 없던 날은 건너뜀', () => {
  assert.equal(countSourceAnomalyStreak([run('2026-12-05', 'failed', LIST_CHANGED_MSG), run('2026-12-04', 'success')]), 1);
  assert.equal(countSourceAnomalyStreak([
    run('2026-12-07', 'failed', 'HTTP_503 · x'), run('2026-12-06', 'failed', LIST_CHANGED_MSG),
    run('2026-12-05', 'failed', LIST_CHANGED_MSG), run('2026-12-04', 'success'), run('2026-12-03', 'failed', LIST_CHANGED_MSG),
  ]), 3);
  // 12/06 실행 자체가 없었음(행 없음) → 건너뛰고 이어서 셈
  assert.equal(countSourceAnomalyStreak([run('2026-12-07', 'failed', LIST_CHANGED_MSG), run('2026-12-05', 'failed', LIST_CHANGED_MSG)]), 2);
  // 어제는 코드 오류 → 멈춤
  assert.equal(countSourceAnomalyStreak([run('2026-12-07', 'failed', LIST_CHANGED_MSG), run('2026-12-06', 'failed', 'TypeError: x is undefined')]), 1);
  assert.equal(countSourceAnomalyStreak([]), 0);
});

// ── 경고 문구 ────────────────────────────────────────────────────────
test('buildSourceWarningEmbed: N일째, 3일 이상이면 소스 점검 필요', () => {
  const e1 = buildSourceWarningEmbed({ days: 1, reason: 'LIST_CHANGED', detail: LIST_CHANGED_MSG, today: '2026-12-05' });
  assert.equal(e1.title, '⚠️ SteamSpy 이상 — 위시리스트 수집 건너뜀 (1일째)');
  assert.match(e1.description, /\*\*사유:\*\* LIST_CHANGED/);
  assert.match(e1.description, /new_entry_wl·S3\(위시리스트 급상승\)는 건너뜁니다/);
  assert.doesNotMatch(e1.title + e1.description, /소스 점검 필요/);
  assert.equal(buildSourceWarningEmbed({ days: 2, today: 'x' }).title, '⚠️ SteamSpy 이상 — 위시리스트 수집 건너뜀 (2일째)');
  const e3 = buildSourceWarningEmbed({ days: 3, reason: 'HTTP_503', today: '2026-12-07' });
  assert.equal(e3.title, '⚠️ SteamSpy 이상 — 위시리스트 수집 건너뜀 (3일째) · 소스 점검 필요');
  assert.match(e3.description, /\*\*소스 점검 필요\*\* — 3일 연속 SteamSpy 이상/);
  assert.match(buildSourceWarningEmbed({ days: null, today: 'x' }).title, /\(일수 확인 실패\)$/);
});

// ── run.js: 단계 결과·종료 코드 ─────────────────────────────────────
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-src-'));
const script = (code) => { const p = path.join(tmpDir, `s${Math.random().toString(36).slice(2)}.js`); fs.writeFileSync(p, code); return p; };
function stepDeps() {
  const stale = []; const alerts = [];
  return { stale, alerts, deps: { today: '2026-12-05', failStaleRuns: async (...a) => { stale.push(a); return 0; }, alert: async (...a) => { alerts.push(a); } } };
}
const wishlistStep = STEPS.find((s) => s.source === 'wishlist');

test('STEPS: Wishlist 단계만 소스 이상 종료 코드를 인정', () => {
  assert.equal(wishlistStep.sourceAnomalyExit, true);
  assert.deepEqual(STEPS.filter((s) => s.sourceAnomalyExit).map((s) => s.source), ['wishlist']);
  assert.equal(EXIT_SOURCE_ANOMALY, 3);
});
test('runStep: Wishlist exit 3 → source_skipped (실패 알림·마감 없음)', quiet(async () => {
  const d = stepDeps();
  const r = await runStep({ ...wishlistStep, script: script(`process.exit(${EXIT_SOURCE_ANOMALY})`), timeoutMs: 5000 }, d.deps);
  assert.equal(r.outcome, 'source_skipped');
  assert.equal(d.alerts.length, 0);
  assert.equal(d.stale.length, 0);
}));
test('runStep: Wishlist 코드 예외(exit 1) → failed + 실패 알림 (지금처럼)', quiet(async () => {
  const d = stepDeps();
  const r = await runStep({ ...wishlistStep, script: script('throw new Error("TypeError in collector")'), timeoutMs: 5000 }, d.deps);
  assert.equal(r.outcome, 'failed');
  assert.equal(d.alerts.length, 1);
}));
test('runStep: 다른 단계의 exit 3은 소스 이상으로 보지 않음 → failed', quiet(async () => {
  const d = stepDeps();
  const r = await runStep({ label: '3/5 리뷰', script: script('process.exit(3)'), source: 'reviews', timeoutMs: 5000 }, d.deps);
  assert.equal(r.outcome, 'failed');
  assert.equal(d.alerts.length, 1);
}));
test('finish: 소스 이상만 있으면 exit 0, 요약 표에 ⚠️ skipped(소스 이상)', () => {
  const lines = [];
  const o = console.log; console.log = (m) => lines.push(String(m));
  let code;
  try {
    code = finish('2026-12-05', [
      { label: '1/5 Most Played', outcome: 'ok', durationSec: 90, message: null },
      { label: '2/5 Wishlist', outcome: 'source_skipped', durationSec: 130, message: 'LIST_CHANGED · 1일째' },
      { label: '5/5 신호 엔진', outcome: 'ok', durationSec: 20, message: '신호 2개' },
    ], Date.now());
  } finally { console.log = o; }
  assert.equal(code, 0);
  const out = lines.join('\n');
  assert.match(out, /\| 2\/5 Wishlist \| ⚠️ skipped\(소스 이상\) \| 130 \| LIST_CHANGED · 1일째 \|/);
  assert.match(out, /✅ 전체 파이프라인 완료 .* · 소스 이상으로 건너뜀: 2\/5 Wishlist/);
});
test('finish: 소스 이상 + 다른 단계 실패 → exit 1', quiet(async () => {
  assert.equal(finish('2026-12-05', [
    { label: '2/5 Wishlist', outcome: 'source_skipped', durationSec: 1 },
    { label: '3/5 리뷰', outcome: 'failed', durationSec: 1, message: 'exit code 1' },
  ], Date.now()), 1);
}));

// ── 경고 전송 ────────────────────────────────────────────────────────
test('warnSourceSkips: 소스 이상 단계마다 경고 1건, 연속 일수·사유를 요약 메모에', quiet(async () => {
  const sent = [];
  const results = [
    { label: '1/5 Most Played', source: 'most_played', outcome: 'ok' },
    { label: '2/5 Wishlist', source: 'wishlist', outcome: 'source_skipped', message: '소스 이상으로 저장 건너뜀' },
  ];
  const calls = [];
  await warnSourceSkips(results, {
    today: '2026-12-07',
    loadRecentRuns: async (...a) => { calls.push(a); return [run('2026-12-07', 'failed', 'HTTP_503 · HTTP 503 · 시도 2회'), run('2026-12-06', 'failed', LIST_CHANGED_MSG), run('2026-12-05', 'failed', LIST_CHANGED_MSG), run('2026-12-04', 'success')]; },
    warn: async (e) => { sent.push(e); },
  });
  assert.deepEqual(calls, [['wishlist', '2026-12-07', 30]]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].title, '⚠️ SteamSpy 이상 — 위시리스트 수집 건너뜀 (3일째) · 소스 점검 필요');
  assert.equal(results[1].message, 'HTTP_503 · 3일째');
}));
test('warnSourceSkips: 소스 이상 없으면 조회·전송 없음', quiet(async () => {
  let called = 0;
  await warnSourceSkips([{ source: 'wishlist', outcome: 'ok' }, { source: 'reviews', outcome: 'failed' }],
    { today: 'x', loadRecentRuns: async () => { called++; return []; }, warn: async () => { called++; } });
  assert.equal(called, 0);
}));
test('warnSourceSkips: 일수 조회 실패·전송 실패여도 throw 없이 진행 (일수 확인 실패로 표기)', quiet(async () => {
  const results = [{ label: '2/5 Wishlist', source: 'wishlist', outcome: 'source_skipped' }];
  await warnSourceSkips(results, {
    today: '2026-12-05',
    loadRecentRuns: async () => { throw new Error('DB down'); },
    warn: async () => { throw new Error('webhook 429'); },
  });
  assert.equal(results[0].message, '일수 확인 실패');
}));

// ── 수집기 프로세스 종료 코드 (프리로드로 axios·pool 대체 — 실제 SteamSpy·DB 없음) ──
test('wishlist exitCodeFor: 검증 실패(소스 이상) → 3, 정상 → 0', () => {
  assert.equal(exitCodeFor({ status: 'failed', reason: 'LIST_CHANGED' }), EXIT_SOURCE_ANOMALY);
  assert.equal(exitCodeFor({ status: 'ok' }), 0);
});
function preload(mode) {
  const file = path.join(tmpDir, `preload-${mode}.js`);
  const runsLog = path.join(tmpDir, `runs-${mode}.json`);
  fs.writeFileSync(file, `
const path = require('path');
const root = ${JSON.stringify(root)};
const put = (abs, exports) => { require.cache[abs] = { id: abs, filename: abs, loaded: true, exports }; };
const axiosPath = require.resolve('axios', { paths: [path.join(root, 'src/collectors')] });
// SteamSpy: 항상 HTML(NON_JSON) — 응답 이상
put(axiosPath, { get: async () => ({ status: 200, data: '<html>maintenance</html>' }) });
const runs = [];
put(path.join(root, 'src/db/pool.js'), {
  query: async (sql, params) => {
    if (${JSON.stringify(mode)} === 'dberror') throw new Error('relation "pipeline_runs" does not exist');
    if (/INSERT INTO pipeline_runs/.test(sql)) return { rows: [{ run_id: 'r1' }] };
    if (/UPDATE pipeline_runs/.test(sql)) { runs.push(params); require('fs').writeFileSync(${JSON.stringify(runsLog)}, JSON.stringify(runs)); }
    return { rows: [], rowCount: 0 };
  },
  end: async () => {},
});
`);
  return { file, runsLog };
}
function runWishlist(mode) {
  const { spawnSync } = require('child_process');
  const p = preload(mode);
  const r = spawnSync(process.execPath, ['--require', p.file, path.join(root, 'src/collectors/wishlist.js')], {
    encoding: 'utf8', env: { ...process.env, WISHLIST_RETRY_DELAY_MS: '1', NODE_ENV: 'test', DATABASE_URL: 'postgresql://localhost/none' },
  });
  return { ...r, runs: fs.existsSync(p.runsLog) ? JSON.parse(fs.readFileSync(p.runsLog, 'utf8')) : [] };
}
test('wishlist.js 프로세스: SteamSpy 응답 이상 → pipeline_runs failed(사유 기록) + exit 3', () => {
  const r = runWishlist('source');
  assert.equal(r.status, EXIT_SOURCE_ANOMALY, r.stderr);
  assert.match(r.stderr, /소스 이상\(NON_JSON\)으로 저장 건너뜀 \(exit 3\)/);
  const last = JSON.stringify(r.runs.at(-1));
  assert.match(last, /failed/);
  assert.match(last, /NON_JSON · HTTP 200 · 시도 2회/);
});
test('wishlist.js 프로세스: 코드·DB 예외 → exit 1 (지금처럼)', () => {
  const r = runWishlist('dberror');
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /relation "pipeline_runs" does not exist/);
});
test('runStep + 실제 wishlist.js: 소스 이상 → source_skipped, 파이프라인 exit 0', quiet(async () => {
  const d = stepDeps();
  const p = preload('source');
  const old = process.env.NODE_OPTIONS; const oldDelay = process.env.WISHLIST_RETRY_DELAY_MS;
  process.env.NODE_OPTIONS = `--require ${p.file}`; process.env.WISHLIST_RETRY_DELAY_MS = '1';
  let r;
  try {
    r = await runStep({ ...wishlistStep, script: path.join(root, wishlistStep.script), timeoutMs: 20000 }, d.deps);
  } finally {
    if (old === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = old;
    if (oldDelay === undefined) delete process.env.WISHLIST_RETRY_DELAY_MS; else process.env.WISHLIST_RETRY_DELAY_MS = oldDelay;
  }
  assert.equal(r.outcome, 'source_skipped');
  assert.equal(d.alerts.length, 0);
  assert.equal(finish('2026-12-05', [r], Date.now()), 0);
}));

// ── run.js 전체 (PIPELINE_STEPS=wishlist): 소스 이상 → exit 0 + 경고 1건, 코드 예외 → exit 1 + 실패 알림 ──
function pipelinePreload(mode) {
  const file = path.join(tmpDir, `pipe-${mode}.js`);
  const out = path.join(tmpDir, `pipe-${mode}.out.json`);
  fs.writeFileSync(file, `
const path = require('path');
const fs = require('fs');
const root = ${JSON.stringify(root)};
const OUT = ${JSON.stringify(out)};
const rec = (k, v) => { const o = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : {}; (o[k] = o[k] || []).push(v); fs.writeFileSync(OUT, JSON.stringify(o)); };
const put = (abs, exports) => { require.cache[abs] = { id: abs, filename: abs, loaded: true, exports }; };
put(require.resolve('axios', { paths: [path.join(root, 'src/collectors')] }), { get: async () => ({ status: 200, data: '<html>maintenance</html>' }) });
put(path.join(root, 'src/db/pool.js'), {
  query: async (sql, params) => {
    if (${JSON.stringify(mode)} === 'dberror' && /INSERT INTO pipeline_runs/.test(sql)) throw new Error('relation "pipeline_runs" does not exist');
    if (/INSERT INTO pipeline_runs/.test(sql)) return { rows: [{ run_id: 'r1' }] };
    if (/FROM pipeline_runs\\s+WHERE source = \\$1/.test(sql)) {
      return { rows: [
        { run_date: params[1], status: 'failed', error_message: 'NON_JSON · HTTP 200 · 시도 2회 · 본문: <html>' },
        { run_date: '2000-01-01', status: 'failed', error_message: 'LIST_CHANGED · x' },
      ] };
    }
    return { rows: [], rowCount: 0 };
  },
  end: async () => {},
});
put(path.join(root, 'src/notifications/discord.js'), {
  sendPipelineWarning: async (e) => rec('warn', e.title),
  sendPipelineAlert: async (l, m) => rec('alert', l + ': ' + m),
  sendSignalAlert: async () => {}, sendPipelineSuccess: async () => {},
});
`);
  return { file, out };
}
function runPipelineWith(mode) {
  const { spawnSync } = require('child_process');
  const p = pipelinePreload(mode);
  const r = spawnSync(process.execPath, [path.join(root, 'pipeline/run.js')], {
    cwd: root, encoding: 'utf8',
    env: { ...process.env, NODE_OPTIONS: `--require ${p.file}`, PIPELINE_STEPS: 'wishlist', WISHLIST_RETRY_DELAY_MS: '1', NODE_ENV: 'test', DATABASE_URL: 'postgresql://localhost/none', GITHUB_STEP_SUMMARY: '' },
  });
  return { ...r, out: fs.existsSync(p.out) ? JSON.parse(fs.readFileSync(p.out, 'utf8')) : {} };
}
test('run.js: Wishlist 소스 이상 → 파이프라인 exit 0 + 경고 1건(2일째), 실패 알림 없음', () => {
  const r = runPipelineWith('source');
  assert.equal(r.status, 0, r.stdout.slice(-1500) + r.stderr.slice(-1500));
  assert.deepEqual(r.out.warn, ['⚠️ SteamSpy 이상 — 위시리스트 수집 건너뜀 (2일째)']);
  assert.equal(r.out.alert, undefined);
  assert.match(r.stdout, /\| 2\/5 Wishlist \| ⚠️ skipped\(소스 이상\) \| \d+ \| NON_JSON · 2일째 \|/);
});
test('run.js: Wishlist 코드·DB 예외 → 파이프라인 exit 1 + 실패 알림, 경고 없음', () => {
  const r = runPipelineWith('dberror');
  assert.equal(r.status, 1);
  assert.equal(r.out.warn, undefined);
  assert.equal(r.out.alert.length, 1);
  assert.match(r.out.alert[0], /^2\/5 Wishlist: exit code 1$/);
});
