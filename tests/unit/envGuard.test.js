// 테스트 실행 중 .env 미로드·운영 DB 접속 차단 테스트 (node --test)
// 각 경우를 별도 프로세스로 띄워 확인 — 임시 폴더의 가짜 .env만 사용하고 DB에는 접속하지 않음
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '../..');
const envJs = path.join(root, 'src/utils/env.js');
const poolJs = path.join(root, 'src/db/pool.js');
const REMOTE_URL = 'postgresql://user:sup3rsecret@db.example-prod.supabase.co:5432/postgres';

// 가짜 .env가 든 임시 폴더 (cwd로 사용 — dotenv는 cwd의 .env를 읽음)
function tmpEnvDir(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-env-'));
  fs.writeFileSync(path.join(dir, '.env'), content);
  return dir;
}
// 테스트 실행 표시(NODE_TEST_CONTEXT/NODE_ENV)를 넣거나 뺀 환경으로 실행
function run(code, { testRun, cwd, extraEnv = {} }) {
  const env = { ...process.env, DOTENV_CONFIG_QUIET: 'true', ...extraEnv };
  delete env.DATABASE_URL;
  if (!testRun) { delete env.NODE_TEST_CONTEXT; delete env.NODE_ENV; }
  Object.assign(env, extraEnv);
  return spawnSync(process.execPath, ['-e', code], { cwd, env, encoding: 'utf8', timeout: 20000 });
}

test('isTestRun: node --test 실행 중에는 true', () => {
  const { isTestRun } = require('../../src/utils/env');
  assert.equal(isTestRun(), true);
  assert.equal(isTestRun({}), false);
  assert.equal(isTestRun({ NODE_ENV: 'test' }), true);
});

test('loadEnv: 테스트 실행 중에는 .env를 읽지 않음 (운영 DATABASE_URL이 들어오지 않음)', () => {
  const dir = tmpEnvDir(`GS_SENTINEL=from-dotenv\nDATABASE_URL=${REMOTE_URL}\n`);
  const code = `require(${JSON.stringify(envJs)}).loadEnv(); process.stdout.write(String(process.env.GS_SENTINEL) + '|' + String(process.env.DATABASE_URL));`;
  const r = run(code, { testRun: true, cwd: dir });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'undefined|undefined');
});

test('loadEnv: 테스트가 아닐 때(파이프라인·스크립트)는 기존처럼 .env를 읽음', () => {
  const dir = tmpEnvDir('GS_SENTINEL=from-dotenv\n');
  const code = `require(${JSON.stringify(envJs)}).loadEnv(); process.stdout.write(String(process.env.GS_SENTINEL));`;
  const r = run(code, { testRun: false, cwd: dir });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'from-dotenv');
});

test('loadEnv: 이미 설정된 환경변수(GitHub secrets env)는 .env가 덮어쓰지 않음', () => {
  const dir = tmpEnvDir('GS_SENTINEL=from-dotenv\n');
  const code = `require(${JSON.stringify(envJs)}).loadEnv(); process.stdout.write(String(process.env.GS_SENTINEL));`;
  const r = run(code, { testRun: false, cwd: dir, extraEnv: { GS_SENTINEL: 'from-secrets' } });
  assert.equal(r.stdout, 'from-secrets');
});

test('pool: 테스트 실행 중 원격 DATABASE_URL(셸 export 등)이면 차단, 메시지에 계정·비밀번호 없음', () => {
  const r = run(`require(${JSON.stringify(poolJs)}); console.log('LOADED');`, { testRun: true, cwd: root, extraEnv: { DATABASE_URL: REMOTE_URL } });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.stdout, /LOADED/);
  assert.match(r.stderr, /테스트 실행 중 원격 DATABASE_URL 사용 차단 \(host: db\.example-prod\.supabase\.co\)/);
  assert.doesNotMatch(r.stderr, /sup3rsecret|user:/);
});

test('pool: 테스트 실행 중 로컬 DB·미설정은 허용 (접속 시도 없음)', () => {
  for (const url of ['postgres://u:p@127.0.0.1:1/x', 'postgres://u:p@localhost:5432/gamesignal', undefined]) {
    const extraEnv = url ? { DATABASE_URL: url } : {};
    const r = run(`require(${JSON.stringify(poolJs)}); console.log('LOADED');`, { testRun: true, cwd: root, extraEnv });
    assert.equal(r.status, 0, `${url}: ${r.stderr}`);
    assert.match(r.stdout, /LOADED/);
  }
});

test('pool: 테스트가 아닐 때는 원격 DATABASE_URL 그대로 사용 (운영 파이프라인 동작 유지)', () => {
  const r = run(`const p = require(${JSON.stringify(poolJs)}); console.log('LOADED'); p.end();`, { testRun: false, cwd: root, extraEnv: { DATABASE_URL: REMOTE_URL } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /LOADED/);
});
