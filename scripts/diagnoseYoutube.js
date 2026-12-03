#!/usr/bin/env node
/**
 * YouTube Data API 진단 — 현재 YOUTUBE_API_KEYS로 search 1회 호출 (DB 미사용)
 *
 *   node scripts/diagnoseYoutube.js "Hollow Knight: Silksong"
 *
 * 운영 코드(youtubeSentiment.js)와 같은 파라미터·같은 키(keys[0])로 호출하고,
 * 실패하면 운영 로그와 같은 형식(HTTP 상태 · 호출 · error.message (reason))으로 출력한다.
 * API 키 값은 출력하지 않는다 — 개수와 형식 이상 여부(공백·따옴표 등)만 표시.
 */
const axios = require('axios');
require('dotenv').config({ quiet: true });
const { describeYoutubeError, searchParams, SEARCH_URL } = require('../src/collectors/youtubeSentiment');

(async () => {
  const title = process.argv[2] || 'Hollow Knight: Silksong';
  const raw = process.env.YOUTUBE_API_KEYS;
  if (!raw) { console.error('❌ YOUTUBE_API_KEYS 없음 (.env 확인)'); process.exit(1); }

  let keys;
  try { keys = JSON.parse(raw); }
  catch { console.error('❌ YOUTUBE_API_KEYS가 JSON 배열 형식이 아님 (예: ["키1","키2"])'); process.exit(1); }
  if (!Array.isArray(keys) || keys.length === 0) { console.error('❌ YOUTUBE_API_KEYS가 빈 배열이거나 배열이 아님'); process.exit(1); }

  // 키 형식 점검 (값은 출력하지 않음)
  keys.forEach((k, i) => {
    const issues = [];
    if (typeof k !== 'string') issues.push('문자열 아님');
    else {
      if (k !== k.trim()) issues.push('앞뒤 공백/줄바꿈');
      if (/["'\s]/.test(k.trim())) issues.push('따옴표·공백 포함');
      if (!/^AIza/.test(k.trim())) issues.push('AIza로 시작하지 않음');
      if (k.trim().length !== 39) issues.push(`길이 ${k.trim().length} (보통 39)`);
    }
    console.log(`🔑 키 #${i + 1}${i === 0 ? ' (운영에서 사용)' : ''}: ${issues.length ? '⚠️ ' + issues.join(', ') : '형식 정상'}`);
  });

  console.log(`\n▶ search 1회 호출: "${title}" (운영과 같은 파라미터, 키 #1)`);
  try {
    const { data, status } = await axios.get(SEARCH_URL, { params: searchParams(title, keys[0]), timeout: 15000 });
    const items = data.items || [];
    console.log(`✅ HTTP ${status} · 결과 ${items.length}건${items[0] ? ` · 첫 영상: ${items[0].snippet?.title}` : ''}`);
  } catch (err) {
    console.log(`❌ ${describeYoutubeError(err)}`);
    process.exit(1);
  }
})();
