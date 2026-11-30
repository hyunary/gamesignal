/**
 * .env 로드를 한 곳에서 관리한다.
 *
 * 테스트 실행 중에는 .env를 읽지 않는다.
 *  - Mac Mini의 .env에는 운영 DATABASE_URL이 있어, 가짜 DB를 빠뜨린 테스트가 생기면
 *    그대로 운영 DB에 붙을 수 있음
 *  - 판별: node --test가 테스트 파일 프로세스(와 그 자식 프로세스)에 넣는 NODE_TEST_CONTEXT,
 *    또는 NODE_ENV=test
 * 테스트가 아닐 때(파이프라인·스크립트 실행)는 기존과 같이 .env를 읽는다
 * (dotenv는 이미 설정된 환경변수를 덮어쓰지 않으므로 GitHub Actions의 secrets env가 우선).
 */
const LOCAL_DB_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function isTestRun(env = process.env) {
  return Boolean(env.NODE_TEST_CONTEXT) || env.NODE_ENV === 'test';
}

let loaded = false;
function loadEnv() {
  if (loaded) return;
  loaded = true;
  if (isTestRun()) return;
  require('dotenv').config();
}

/**
 * 테스트 실행 중 원격 DB 접속 차단 — .env를 안 읽어도 셸에 export된 운영 주소까지 막기 위함.
 * 로컬 호스트(localhost/127.0.0.1/::1)만 허용. 비어 있으면 통과(pg 기본값 = 로컬).
 * 오류 메시지에는 접속 정보(계정·비밀번호)를 넣지 않고 호스트만 표시.
 */
function assertTestSafeDatabaseUrl(url = process.env.DATABASE_URL, env = process.env) {
  if (!isTestRun(env) || !url) return;
  let host;
  try {
    host = new URL(url).hostname;
  } catch {
    throw new Error('테스트 실행 중 DATABASE_URL 형식을 해석할 수 없어 접속을 차단합니다');
  }
  if (!LOCAL_DB_HOSTS.has(host)) {
    throw new Error(`테스트 실행 중 원격 DATABASE_URL 사용 차단 (host: ${host}) — 테스트는 가짜 DB나 로컬 DB만 사용`);
  }
}

module.exports = { loadEnv, isTestRun, assertTestSafeDatabaseUrl };
