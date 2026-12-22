// 예측 대상 게임 추적 + 점검일 알림 — 실제 Steam·DB·Discord 호출 없음 (주입 또는 --require 프리로드로 대체)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '../..');
const { trackForecasts, loadTargets, saveSnapshot, isUnreleased } = require('../../src/collectors/forecastTracking');
const { notifyDueSchedules, loadDueSchedules, buildDueEmbed } = require('../../src/notifications/forecastDue');
const { runStep, finish, parseSteps, STEPS } = require('../../pipeline/run');

const TODAY = '2026-12-22';
const quietLog = { log() {}, warn() {}, error() {} };
const quiet = (fn) => async (...a) => {
  const o = { log: console.log, warn: console.warn, error: console.error };
  console.log = () => {}; console.warn = () => {}; console.error = () => {};
  try { return await fn(...a); } finally { Object.assign(console, o); }
};
const released = { forecast_id: 17, app_id: 5246700, title: 'Defilade', release_date: '2026-12-15' };
const upcoming = { forecast_id: 16, app_id: 3073940, title: 'God Save Birmingham', release_date: '2027-06-30' };
const reviews = { reviewTotal: 120, reviewPositive: 100, reviewNegative: 20 };

async function track(targets, deps = {}) {
  const saved = [];
  const waits = [];
  const stats = await trackForecasts(targets, TODAY, {
    fetchPlayers: async () => ({ ccu: 5000 }),
    fetchReviews: async () => reviews,
    save: async (t, v) => { saved.push([t.forecast_id, v]); },
    wait: async (ms) => { waits.push(ms); },
    log: quietLog,
    ...deps,
  });
  return { stats, saved, waits };
}

// ── 수집 ─────────────────────────────────────────────────────────────
test('track: 둘 다 성공 → 저장, 모든 호출 사이 1.6초 간격', async () => {
  const { stats, saved, waits } = await track([released, upcoming]);
  assert.deepEqual(saved[0], [17, { ccu: 5000, reviewTotal: 120, reviewPositive: 100 }]);
  assert.equal(stats.saved, 2);
  assert.equal(stats.failed, 0);
  assert.deepEqual(waits, [1600, 1600, 1600], '호출 4번 사이 간격 3번');
});
test('track: 리뷰만 실패 → 동접 저장, 리뷰 칸은 NULL, 실패로 셈', async () => {
  const { stats, saved } = await track([released], {
    fetchReviews: async () => { throw Object.assign(new Error('x'), { reason: 'BLOCKED' }); },
  });
  assert.deepEqual(saved, [[17, { ccu: 5000, reviewTotal: null, reviewPositive: null }]]);
  assert.equal(stats.failed, 1);
  assert.deepEqual(stats.errors, ['Defilade(5246700): 리뷰 BLOCKED']);
});
test('track: 동접만 실패(예외·빈 응답) → 리뷰 저장, 동접 칸은 NULL', async () => {
  for (const fetchPlayers of [
    async () => { throw Object.assign(new Error('x'), { response: { status: 503 } }); },
    async () => ({ ccu: null, reason: 'ZERO' }),
  ]) {
    const { stats, saved } = await track([released], { fetchPlayers });
    assert.deepEqual(saved, [[17, { ccu: null, reviewTotal: 120, reviewPositive: 100 }]]);
    assert.equal(stats.failed, 1);
  }
});
test('track: 둘 다 실패 → 빈 행을 만들지 않고 다음 게임 계속', async () => {
  const { stats, saved } = await track([released, upcoming], {
    fetchPlayers: async (id) => { if (id === released.app_id) throw new Error('net'); return { ccu: 1 }; },
    fetchReviews: async (id) => { if (id === released.app_id) throw new Error('net'); return reviews; },
  });
  assert.deepEqual(saved.map(([id]) => id), [16]);
  assert.equal(stats.saved, 1);
  assert.equal(stats.failed, 1);
});
test('track: 미출시 게임의 동접 404는 실패로 세지 않음, 출시된 게임의 404는 실패', async () => {
  const fetchPlayers = async () => ({ ccu: null, reason: 'HTTP_404_RESULT_42' });
  const a = await track([upcoming, { ...upcoming, forecast_id: 99, release_date: null }], { fetchPlayers });
  assert.equal(a.stats.failed, 0);
  assert.equal(a.stats.saved, 2);
  assert.equal(a.saved[0][1].ccu, null);
  const b = await track([released], { fetchPlayers });
  assert.equal(b.stats.failed, 1);
  // 미출시라도 404가 아닌 오류는 실패
  const c = await track([upcoming], { fetchPlayers: async () => ({ ccu: null, reason: 'HTTP_403' }) });
  assert.equal(c.stats.failed, 1);
});
test('isUnreleased: 미정·미래·출시 당일은 미출시, 어제는 출시', () => {
  assert.equal(isUnreleased({ release_date: null }, TODAY), true);
  assert.equal(isUnreleased({ release_date: '2026-12-23' }, TODAY), true);
  assert.equal(isUnreleased({ release_date: TODAY }, TODAY), true);
  assert.equal(isUnreleased({ release_date: '2026-12-21' }, TODAY), false);
});
test('track: 시간 상한 도달 → 남은 게임 건너뜀', async () => {
  let t = 0;
  const { stats } = await track([released, upcoming, released], {
    now: () => t, budgetMs: 100, fetchPlayers: async () => { t += 100; return { ccu: 1 }; },
  });
  assert.equal(stats.aborted, 'BUDGET');
  assert.equal(stats.saved, 1);
  assert.equal(stats.skipped, 2);
});
test('track: 저장 실패는 해당 게임만 실패로 세고 계속', async () => {
  let n = 0;
  const { stats } = await track([released, upcoming], { save: async () => { if (n++ === 0) throw new Error('FK'); } });
  assert.equal(stats.saved, 1);
  assert.equal(stats.failed, 1);
});

// ── SQL ──────────────────────────────────────────────────────────────
const fakeDb = (rows = []) => { const calls = []; return { calls, query: async (sql, params) => { calls.push({ sql: sql.replace(/\s+/g, ' '), params }); return { rows }; } }; };

test('loadTargets: active, app_id 0/NULL 제외, 출시 400일 이내 또는 미정', async () => {
  const db = fakeDb();
  await loadTargets(TODAY, db);
  const { sql, params } = db.calls[0];
  assert.match(sql, /status = 'active'/);
  assert.match(sql, /AND app_id > 0/); // NULL > 0 은 NULL → 제외
  assert.match(sql, /\(release_date IS NULL OR release_date >= \$1::date - \$2::int\)/);
  assert.deepEqual(params, [TODAY, 400]);
});
test('saveSnapshot: forecast_snapshots에만 쓰고, 재실행 때 NULL로 덮지 않음', async () => {
  const db = fakeDb();
  await saveSnapshot(TODAY, released, { ccu: null, reviewTotal: 120, reviewPositive: 100 }, db);
  const { sql, params } = db.calls[0];
  assert.match(sql, /INSERT INTO forecast_snapshots/);
  assert.doesNotMatch(sql, /game_snapshots/);
  for (const c of ['concurrent_users', 'review_total', 'review_positive']) {
    assert.ok(sql.includes(`COALESCE(EXCLUDED.${c}, forecast_snapshots.${c})`), c);
  }
  assert.deepEqual(params, [17, 5246700, TODAY, null, 120, 100]);
});

// ── 점검일 알림 ──────────────────────────────────────────────────────
const due = [
  { game_title: 'Defilade', action_label: '둘째 주말 동접 유지율 확인', days_overdue: 2 },
  { game_title: 'Fable (2027)', action_label: 'D-30 점검', days_overdue: 0 },
];
function alertDeps(rows, over = {}) {
  const sent = []; const recorded = [];
  return {
    sent, recorded,
    deps: {
      loadDue: async () => rows,
      alreadySent: async () => false,
      record: async (source, body) => { recorded.push(source); await body({}); },
      warn: async (e) => { sent.push(e); },
      ...over,
    },
  };
}
test('점검일: 대상 0건 → 미발송·기록 없음', async () => {
  const a = alertDeps([]);
  assert.equal(await notifyDueSchedules(TODAY, a.deps), 'none');
  assert.equal(a.sent.length, 0);
  assert.equal(a.recorded.length, 0);
});
test('점검일: 여러 건 → 1건으로 묶어 전송', async () => {
  const a = alertDeps(due);
  assert.equal(await notifyDueSchedules(TODAY, a.deps), 'sent');
  assert.equal(a.sent.length, 1);
  assert.equal(a.sent[0].description,
    '📌 예측 점검일 — Defilade · 둘째 주말 동접 유지율 확인 · 2일 지남\n📌 예측 점검일 — Fable (2027) · D-30 점검 · 0일 지남');
  assert.deepEqual(a.recorded, ['forecast_due_alert']);
});
test('점검일: 같은 날 이미 보냈으면 다시 보내지 않음', async () => {
  const a = alertDeps(due, { alreadySent: async () => true });
  assert.equal(await notifyDueSchedules(TODAY, a.deps), 'already_sent');
  assert.equal(a.sent.length, 0);
});
test('점검일: 매우 많아도 Discord 한도 안에서 잘리고 남은 건수 표시', () => {
  const rows = Array.from({ length: 200 }, () => ({ ...due[0] }));
  const e = buildDueEmbed(rows, TODAY);
  assert.ok(e.description.length <= 4096);
  assert.match(e.description, /…외 \d+건$/);
});
test('점검일 조회: pending·기한 도래분만, SELECT만 실행(status 변경 없음)', async () => {
  const db = fakeDb();
  await loadDueSchedules(TODAY, db);
  assert.equal(db.calls.length, 1);
  assert.match(db.calls[0].sql, /^ ?SELECT/);
  assert.match(db.calls[0].sql, /s\.status = 'pending' AND s\.due_date <= \$1::date/);
});

// ── run.js 연결 ──────────────────────────────────────────────────────
const step = STEPS.find((s) => s.source === 'forecast_tracking');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-fc-'));

test('STEPS: 수집 마지막 단계, 상한 4분, 이 단계만 nonFatal. 단독 선택 시 신호 엔진 건너뜀', () => {
  assert.equal(STEPS.at(-1), step);
  assert.equal(step.timeoutMs, 4 * 60 * 1000);
  assert.deepEqual(STEPS.filter((s) => s.nonFatal).map((s) => s.source), ['forecast_tracking']);
  const sel = parseSteps('forecast_tracking');
  assert.deepEqual(sel.steps, [step]);
  assert.equal(sel.runEngine, false);
});
test('runStep: 예측 추적 실패·timeout → 경고만(실패 알림 없음), 종료 코드 0', quiet(async () => {
  const fail = path.join(tmpDir, 'fail.js'); fs.writeFileSync(fail, 'process.exit(1)');
  const hang = path.join(tmpDir, 'hang.js'); fs.writeFileSync(hang, 'setTimeout(() => {}, 60000)');
  for (const [script, timeoutMs, outcome] of [[fail, 5000, 'failed'], [hang, 300, 'timeout']]) {
    const warns = []; const alerts = [];
    const r = await runStep({ ...step, script, timeoutMs }, {
      today: TODAY, failStaleRuns: async () => 0,
      alert: async (...a) => { alerts.push(a); }, warn: async (e) => { warns.push(e.title); },
    });
    assert.equal(r.outcome, outcome);
    assert.equal(alerts.length, 0);
    assert.deepEqual(warns, ['⚠️ 5/6 예측 추적 실패 — 나머지 단계는 정상 진행']);
    assert.equal(finish(TODAY, [r], Date.now()), 0);
    assert.equal(finish(TODAY, [r, { label: '3/6 리뷰', outcome: 'failed', durationSec: 1 }], Date.now()), 1);
  }
}));

// run.js 전체 실행 — 자식 수집기까지 같은 프리로드 적용 (NODE_OPTIONS)
function runPipelineWith(name, steps, { trackingFails = false, dueRows = [] } = {}) {
  const file = path.join(tmpDir, `${name}.js`);
  const out = path.join(tmpDir, `${name}.jsonl`);
  fs.writeFileSync(file, `
const path = require('path');
const fs = require('fs');
const root = ${JSON.stringify(root)};
const rec = (k, v) => fs.appendFileSync(${JSON.stringify(out)}, JSON.stringify([k, v]) + '\\n');
const put = (abs, exports) => { require.cache[abs] = { id: abs, filename: abs, loaded: true, exports }; };
put(require.resolve('axios', { paths: [path.join(root, 'src/collectors')] }), {
  get: async (url) => /GetNumberOfCurrentPlayers/.test(url)
    ? { status: 200, data: { response: { result: 1, player_count: 4321 } } }
    : { status: 200, data: JSON.stringify({ response: { query_summary: { total_reviews: 10, total_positive: 9 }, reviews: [{}] } }) },
});
put(path.join(root, 'src/db/pool.js'), {
  query: async (sql, params) => {
    if (/INSERT INTO pipeline_runs/.test(sql)) {
      if (params[1] === 'reviews') throw new Error('reviews down');
      return { rows: [{ run_id: params[1] }] };
    }
    if (/FROM forecasts\\s+WHERE status = 'active'/.test(sql)) {
      if (${trackingFails}) throw new Error('tracking down');
      return { rows: [${JSON.stringify(released)}] };
    }
    if (/FROM forecast_schedule/.test(sql)) return { rows: ${JSON.stringify(dueRows)} };
    if (/INSERT INTO (forecast|game)_snapshots/.test(sql)) rec('save', [sql.match(/INSERT INTO (\\w+)/)[1], ...params]);
    return { rows: [], rowCount: 0 };
  },
  end: async () => {},
});
put(path.join(root, 'src/notifications/discord.js'), {
  sendPipelineWarning: async (e) => rec('warn', e.title || e.description),
  sendPipelineAlert: async (l, m) => rec('alert', l + ': ' + m),
  sendSignalAlert: async () => {}, sendPipelineSuccess: async () => {},
});
`);
  const r = spawnSync(process.execPath, [path.join(root, 'pipeline/run.js')], {
    cwd: root, encoding: 'utf8', timeout: 60000,
    env: {
      ...process.env, NODE_OPTIONS: `--require ${file}`, PIPELINE_STEPS: steps, FORECAST_TRACKING_INTERVAL_MS: '1',
      NODE_ENV: 'test', DATABASE_URL: 'postgresql://localhost/none', GITHUB_STEP_SUMMARY: '',
    },
  });
  const events = fs.existsSync(out) ? fs.readFileSync(out, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  return { status: r.status, text: r.stdout + r.stderr, get: (k) => events.filter(([x]) => x === k).map(([, v]) => v) };
}
test('run.js: forecast_tracking 단독 → 저장 + 점검일 알림 1건, 신호 엔진 건너뜀, exit 0', () => {
  const r = runPipelineWith('ok', 'forecast_tracking', { dueRows: due });
  assert.equal(r.status, 0, r.text);
  assert.equal(r.get('save').length, 1);
  assert.deepEqual(r.get('save')[0].filter((_, i) => i !== 3), ['forecast_snapshots', 17, 5246700, 4321, 10, 9]);
  assert.equal(r.get('warn').length, 1);
  assert.equal(r.get('alert').length, 0);
  assert.match(r.text, /\[6\/6\] 신호 엔진 건너뜀/);
});
test('run.js: 예측 추적만 실패 → exit 0 + 경고, 점검일 알림은 그대로 전송', () => {
  const r = runPipelineWith('trackfail', 'forecast_tracking', { trackingFails: true, dueRows: due });
  assert.equal(r.status, 0, r.text);
  assert.equal(r.get('alert').length, 0);
  assert.equal(r.get('warn').length, 2);
  assert.match(r.get('warn')[0], /5\/6 예측 추적 실패/);
  assert.match(r.text, /\| 5\/6 예측 추적 \| ❌ failed \|/);
});
test('run.js: 다른 단계(리뷰) 실패 → exit 1 유지 + 실패 알림', () => {
  const r = runPipelineWith('reviewfail', 'reviews,forecast_tracking');
  assert.equal(r.status, 1, r.text);
  assert.equal(r.get('alert').length, 1);
  assert.equal(r.get('save').length, 1, '리뷰가 실패해도 예측 추적은 실행');
});
