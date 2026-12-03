// YouTube API 오류 로그 테스트 — 실제 axios 요청을 로컬 가짜 서버로 보내 오류 객체 그대로 검사 (외부 네트워크·DB 없음)
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const axios = require('axios');

const { describeYoutubeError, redactSecrets, searchParams } = require('../../src/collectors/youtubeSentiment');

const FAKE_KEY = 'AIzaSyFAKEFAKEFAKEFAKEFAKEFAKEFAKE123456'; // 39자, 실제 키 아님

// Google API 오류 본문 형식
const BODIES = {
  '/youtube/v3/search?invalid': [400, {
    error: {
      code: 400, message: 'API key not valid. Please pass a valid API key.',
      errors: [{ message: 'API key not valid. Please pass a valid API key.', domain: 'global', reason: 'badRequest' }],
      status: 'INVALID_ARGUMENT',
      details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID', domain: 'googleapis.com' }],
    },
  }],
  '/youtube/v3/search?quota': [403, {
    error: { code: 403, message: 'The request cannot be completed because you have exceeded your quota.',
      errors: [{ message: '...', domain: 'youtube.quota', reason: 'quotaExceeded' }] },
  }],
  '/youtube/v3/commentThreads?disabled': [403, {
    error: { code: 403, message: 'The video identified by the videoId parameter has disabled comments.',
      errors: [{ domain: 'youtube.commentThread', reason: 'commentsDisabled' }] },
  }],
  // 서버가 키를 메시지에 되돌려 보내는 최악의 경우
  '/youtube/v3/search?echo': [400, { error: { code: 400, message: `bad key ${FAKE_KEY} in https://x/?key=${FAKE_KEY}&q=1`, errors: [{ reason: 'badRequest' }] } }],
};

let server, base;
test.before(async () => {
  server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const tag = [...u.searchParams.keys()].find((k) => ['invalid', 'quota', 'disabled', 'echo'].includes(k));
    const [status, body] = BODIES[`${u.pathname}?${tag}`] || [500, 'oops'];
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

// 운영 코드와 같은 방식(params에 key 포함)으로 실제 axios 요청 → 오류 객체 반환
async function axiosError(path, tag) {
  try {
    await axios.get(`${base}${path}`, { params: { ...searchParams('Hollow Knight: Silksong', FAKE_KEY), [tag]: 1 }, proxy: false });
  } catch (err) { return err; }
  throw new Error('오류가 나야 함');
}

test('400 키 오류: HTTP 상태·호출·message·reason(errors[0] + ErrorInfo) 표시, 키 미출력', async () => {
  const d = describeYoutubeError(await axiosError('/youtube/v3/search', 'invalid'));
  assert.equal(d, 'HTTP 400 · search · API key not valid. Please pass a valid API key. (reason: badRequest, API_KEY_INVALID)');
  assert.ok(!d.includes(FAKE_KEY));
});
test('403 할당량 초과 → reason: quotaExceeded', async () => {
  const d = describeYoutubeError(await axiosError('/youtube/v3/search', 'quota'));
  assert.match(d, /^HTTP 403 · search · The request cannot be completed .* \(reason: quotaExceeded\)$/);
});
test('댓글 비활성 영상 → commentThreads · commentsDisabled (어느 호출인지 구분)', async () => {
  const d = describeYoutubeError(await axiosError('/youtube/v3/commentThreads', 'disabled'));
  assert.match(d, /^HTTP 403 · commentThreads · .* \(reason: commentsDisabled\)$/);
});
test('응답에 키가 되돌아와도 출력에는 가려짐', async () => {
  const d = describeYoutubeError(await axiosError('/youtube/v3/search', 'echo'));
  assert.ok(!d.includes(FAKE_KEY), d);
  assert.match(d, /bad key \*\*\* in https:\/\/x\/\?key=\*\*\*&q=1/);
});
test('응답 없는 네트워크 오류도 키 없이 설명', () => {
  const err = Object.assign(new Error(`connect ECONNREFUSED ?key=${FAKE_KEY}`), { code: 'ECONNREFUSED' });
  const d = describeYoutubeError(err);
  assert.match(d, /^네트워크 오류 · ECONNREFUSED/);
  assert.ok(!d.includes(FAKE_KEY));
});
test('redactSecrets: AIza 키와 key= 쿼리 값 가림', () => {
  assert.equal(redactSecrets(`x ${FAKE_KEY} y`), 'x *** y');
  assert.equal(redactSecrets('https://a/?q=1&key=abc123&z=2'), 'https://a/?q=1&key=***&z=2');
});
