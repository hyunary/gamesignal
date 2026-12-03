// 예약 실행 건너뛰기 판정·Mac Mini 실행 요청 스크립트 테스트 (가짜 gh·로컬 서버, 실제 GitHub·Discord 요청 없음)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync, spawn } = require('child_process');

const root = path.resolve(__dirname, '../..');
const GATE = path.join(root, '.github/scripts/skip-if-succeeded-today.sh');
const TRIGGER = path.join(root, 'ops/macmini/trigger.sh');
const FULL = 'GameSignal Daily Pipeline';

// 가짜 gh: 인자를 기록하고, 응답·종료코드는 파일로 지정 (호출 순서별)
function fakeGh(dir, responses) {
  const bin = path.join(dir, 'gh');
  fs.writeFileSync(path.join(dir, 'responses.json'), JSON.stringify(responses));
  fs.writeFileSync(bin, `#!/bin/bash
n=$(cat "${dir}/count" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${dir}/count"
printf '%s\\n' "$*" >> "${dir}/calls"
node -e '
  const r = require("${dir}/responses.json"); const n = Number(process.argv[1]);
  const x = r[Math.min(n - 1, r.length - 1)];
  process.stdout.write(x.out || ""); process.exit(x.code || 0);' "$n"
`, { mode: 0o755 });
  return bin;
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gs-ops-'));
const calls = (dir) => (fs.existsSync(path.join(dir, 'calls')) ? fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n') : []);
const runsJson = (runs) => JSON.stringify({ total_count: runs.length, workflow_runs: runs });
const run = (title, extra = {}) => ({ display_title: title, event: 'workflow_dispatch', run_number: 101, created_at: '2026-12-02T21:00:05Z', ...extra });

function gate(env, responses = []) {
  const dir = tmp();
  fakeGh(dir, responses);
  const out = path.join(dir, 'gh_output');
  const r = spawnSync('bash', [GATE], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: out,
      REPO: 'hyunary/gamesignal', WORKFLOW_FILE: 'pipeline.yml', BRANCH: 'main', FULL_RUN_TITLE: FULL,
      SCHEDULED_HOUR_KST: '6', NOW_UTC: '2026-12-02T21:30:00Z', ...env },
  });
  return { ...r, dir, calls: calls(dir), output: fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : '' };
}

// ── 1) 건너뛰기 판정 ────────────────────────────────────────────────
test('gate: schedule + 오늘 성공한 전체 실행 있음 → skip=true, 사유 notice', () => {
  const r = gate({ EVENT_NAME: 'schedule' }, [{ out: runsJson([run(FULL)]) }]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.output.trim(), 'skip=true');
  assert.match(r.stdout, /::notice::오늘\(KST 2026-12-03\) 이미 성공한 실행이 있어 예약 실행을 건너뜁니다: workflow_dispatch 실행 #101/);
});
test('gate: schedule + 오늘 성공 실행 없음 → skip=false', () => {
  const r = gate({ EVENT_NAME: 'schedule' }, [{ out: runsJson([]) }]);
  assert.equal(r.output.trim(), 'skip=false');
});
test('gate: 부분 실행(steps≠all)·check-model 성공만 있으면 세지 않음 → skip=false', () => {
  const r = gate({ EVENT_NAME: 'schedule' }, [{ out: runsJson([run(`${FULL} (steps: reviews)`), run('Daily News Pipeline (check-model)')]) }]);
  assert.equal(r.output.trim(), 'skip=false');
});
test('gate: 수동 실행(workflow_dispatch)은 조회 없이 항상 실행', () => {
  const r = gate({ EVENT_NAME: 'workflow_dispatch' }, [{ out: runsJson([run(FULL)]) }]);
  assert.equal(r.output.trim(), 'skip=false');
  assert.equal(r.calls.length, 0, 'gh 호출 없음');
});
test('gate: 조회 조건 — 성공·기본 브랜치·KST 하루(UTC 전날 15:00 ~ 당일 14:59:59)', () => {
  const r = gate({ EVENT_NAME: 'schedule' }, [{ out: runsJson([]) }]);
  assert.match(r.calls[0], /^api repos\/hyunary\/gamesignal\/actions\/workflows\/pipeline\.yml\/runs\?status=success&branch=main&created=2026-12-02T15:00:00Z\.\.2026-12-03T14:59:59Z&per_page=50$/);
});
test('gate: KST 날짜 경계 — KST 12/02 23:59 실행이면 12/02 자정(UTC 12/01 15:00) 기준', () => {
  const r = gate({ EVENT_NAME: 'schedule', NOW_UTC: '2026-12-02T14:59:00Z' }, [{ out: runsJson([]) }]);
  assert.match(r.calls[0], /created=2026-12-01T15:00:00Z\.\.2026-12-02T14:59:59Z&/);
  assert.match(r.stdout, /KST 기준일 2026-12-02/);
});
test('gate: 조회 실패 → 건너뛰지 않고 실행 + 경고', () => {
  const r = gate({ EVENT_NAME: 'schedule' }, [{ out: '', code: 1 }]);
  assert.equal(r.output.trim(), 'skip=false');
  assert.match(r.stdout, /::warning::오늘 성공 실행 조회 실패/);
});

// 자정 넘은 cron (예정 06:00 KST)
test('gate: 01:40 KST 시작 schedule → 전날 cron 지연으로 보고 skip (조회 없음)', () => {
  const r = gate({ EVENT_NAME: 'schedule', NOW_UTC: '2026-12-02T16:40:13Z' }, [{ out: runsJson([]) }]);
  assert.equal(r.output.trim(), 'skip=true');
  assert.equal(r.calls.length, 0, 'gh 호출 없음');
  assert.match(r.stdout, /::notice::KST 2026-12-03 01:40 시작 — 예정 시각\(06:00\) 이전이라 전날\(KST 2026-12-02\) 예약 실행이 늦게 도는 것으로 보고 건너뜁니다/);
});
test('gate: 06:30 KST 시작 + 오늘 성공 없음 → 실행', () => {
  const r = gate({ EVENT_NAME: 'schedule', NOW_UTC: '2026-12-02T21:30:00Z' }, [{ out: runsJson([]) }]);
  assert.equal(r.output.trim(), 'skip=false');
  assert.equal(r.calls.length, 1);
});
test('gate: 06:30 KST 시작 + 오늘 성공 있음 → skip', () => {
  const r = gate({ EVENT_NAME: 'schedule', NOW_UTC: '2026-12-02T21:30:00Z' }, [{ out: runsJson([run(FULL)]) }]);
  assert.equal(r.output.trim(), 'skip=true');
  assert.match(r.stdout, /이미 성공한 실행이 있어/);
});
test('gate: workflow_dispatch는 예정 시각 이전(01:40)이어도 항상 실행', () => {
  const r = gate({ EVENT_NAME: 'workflow_dispatch', NOW_UTC: '2026-12-02T16:40:13Z' }, [{ out: runsJson([run(FULL)]) }]);
  assert.equal(r.output.trim(), 'skip=false');
  assert.equal(r.calls.length, 0);
});
test('gate: 경계 — 05:59 KST는 skip, 06:00 KST는 오늘 성공 조회', () => {
  assert.equal(gate({ EVENT_NAME: 'schedule', NOW_UTC: '2026-12-02T20:59:59Z' }, [{ out: runsJson([]) }]).output.trim(), 'skip=true');
  const r = gate({ EVENT_NAME: 'schedule', NOW_UTC: '2026-12-02T21:00:00Z' }, [{ out: runsJson([]) }]);
  assert.equal(r.output.trim(), 'skip=false');
  assert.equal(r.calls.length, 1);
});
test('gate: 뉴스 예정 08:00 — 07:10 KST 시작 skip, 08:05 KST는 조회', () => {
  const env = { EVENT_NAME: 'schedule', SCHEDULED_HOUR_KST: '8' };
  assert.equal(gate({ ...env, NOW_UTC: '2026-12-02T22:10:00Z' }, [{ out: runsJson([]) }]).output.trim(), 'skip=true');
  assert.equal(gate({ ...env, NOW_UTC: '2026-12-02T23:05:00Z' }, [{ out: runsJson([]) }]).output.trim(), 'skip=false');
});
test('gate: SCHEDULED_HOUR_KST 없음·잘못된 값 → 경고 후 오늘 성공 판정만', () => {
  for (const v of ['', 'abc', '24']) {
    const r = gate({ EVENT_NAME: 'schedule', SCHEDULED_HOUR_KST: v, NOW_UTC: '2026-12-02T16:40:13Z' }, [{ out: runsJson([]) }]);
    assert.equal(r.output.trim(), 'skip=false', v);
    assert.match(r.stdout, /::warning::SCHEDULED_HOUR_KST/);
    assert.equal(r.calls.length, 1);
  }
});

// ── 2) trigger.sh ───────────────────────────────────────────────────
function startServer() {
  return new Promise((resolve) => {
    const received = [];
    const srv = http.createServer((req, res) => {
      let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { received.push({ url: req.url, body: b }); res.writeHead(204); res.end(); });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, received, url: `http://127.0.0.1:${srv.address().port}/hook-SECRET-TOKEN` }));
  });
}
function trigger(args, { responses = [{ out: '' }], envContent = null } = {}) {
  const dir = tmp();
  const gh = fakeGh(dir, responses);
  const log = path.join(dir, 'logs', 'gamesignal-trigger.log');
  const envFile = path.join(dir, '.env');
  if (envContent !== null) fs.writeFileSync(envFile, envContent);
  return new Promise((resolve) => {
    const p = spawn('bash', [TRIGGER, ...args], {
      env: { ...process.env, GH_BIN: gh, TRIGGER_LOG: log, ENV_FILE: envFile, RETRY_DELAY: '0', NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' },
    });
    let stdout = ''; let stderr = '';
    p.stdout.on('data', (d) => { stdout += d; }); p.stderr.on('data', (d) => { stderr += d; });
    p.on('close', (status) => resolve({ status, stdout, stderr, calls: calls(dir), log: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '' }));
  });
}

test('trigger --dry-run: 실제 요청 없이 명령·설정 상태만 기록 (웹훅 값 미출력)', async () => {
  const r = await trigger(['--dry-run', 'hyunary/gamesignal', 'pipeline.yml'], { envContent: 'DISCORD_WEBHOOK_ALERT=https://discord.example/SECRET-TOKEN\n' });
  assert.equal(r.status, 0);
  assert.equal(r.calls.length, 0, 'gh 호출 없음');
  assert.match(r.log, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} KST \[hyunary\/gamesignal pipeline\.yml\] \[DRY-RUN\] 실행할 명령: .*gh workflow run pipeline\.yml -R hyunary\/gamesignal --ref main$/m);
  assert.match(r.log, /\[DRY-RUN\] Discord 알림 웹훅: 설정됨/);
  assert.doesNotMatch(r.log + r.stdout, /SECRET-TOKEN/);
});
test('trigger: 1회 성공 → 요청 1번, 로그에 성공 기록', async () => {
  const r = await trigger(['hyunary/noisecatcher-news-pipeline', 'daily-news.yml'], { responses: [{ out: '✓ Created workflow_dispatch event for daily-news.yml at main' }] });
  assert.equal(r.status, 0);
  assert.deepEqual(r.calls, ['workflow run daily-news.yml -R hyunary/noisecatcher-news-pipeline --ref main']);
  assert.match(r.log, /✅ 실행 요청 성공 \(시도 1\): ✓ Created workflow_dispatch event/);
});
test('trigger: 첫 시도 실패 → 1회 재시도 성공', async () => {
  const r = await trigger(['hyunary/gamesignal', 'pipeline.yml'], { responses: [{ out: 'HTTP 502', code: 1 }, { out: 'ok' }] });
  assert.equal(r.status, 0);
  assert.equal(r.calls.length, 2);
  assert.match(r.log, /❌ 실행 요청 실패 \(시도 1\): HTTP 502[\s\S]*0초 뒤 1회 재시도[\s\S]*✅ 실행 요청 성공 \(시도 2\)/);
});
test('trigger: 2회 모두 실패 → exit 1 + Discord 알림 1회 (.env의 따옴표·CRLF 처리, 값 미출력)', async () => {
  const { srv, received, url } = await startServer();
  try {
    const r = await trigger(['hyunary/gamesignal', 'pipeline.yml'], {
      responses: [{ out: 'could not create workflow dispatch event', code: 1 }],
      envContent: `DATABASE_URL=postgres://x\nDISCORD_WEBHOOK_ALERT="${url}"\r\n`,
    });
    assert.equal(r.status, 1);
    assert.equal(r.calls.length, 2, '재시도는 1회만');
    assert.equal(received.length, 1);
    assert.equal(received[0].url, '/hook-SECRET-TOKEN');
    const payload = JSON.parse(received[0].body);
    assert.match(payload.embeds[0].description, /hyunary\/gamesignal \/ pipeline\.yml 실행 요청이 2회 실패/);
    assert.match(r.log, /Discord 알림 전송$/m);
    assert.doesNotMatch(r.log + r.stdout + r.stderr, /SECRET-TOKEN/);
  } finally { srv.close(); }
});
test('trigger: 2회 실패 + 웹훅 없음 → 알림 생략 기록, exit 1', async () => {
  const r = await trigger(['hyunary/gamesignal', 'pipeline.yml'], { responses: [{ out: 'x', code: 1 }], envContent: 'OTHER=1\n' });
  assert.equal(r.status, 1);
  assert.match(r.log, /Discord 알림 생략: .* DISCORD_WEBHOOK_ALERT 없음/);
});
test('trigger: 인자 누락 → 사용법 출력, exit 2', async () => {
  const r = await trigger(['hyunary/gamesignal']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /사용법/);
});
