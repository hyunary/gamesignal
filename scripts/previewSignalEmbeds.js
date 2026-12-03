#!/usr/bin/env node
/**
 * 신호 Discord embed 미리보기 — 읽기 전용 (Discord 발송·DB 쓰기 없음)
 *
 *   node scripts/previewSignalEmbeds.js 2026-11-29
 *   node scripts/previewSignalEmbeds.js            (기본: KST 오늘)
 *
 * 해당 날짜 signals를 읽어 sendSignalAlert와 같은 함수(fetchStock·buildFields·buildSignalEmbed)로
 * embed를 만들어 출력하고, 본문에 undefined / null / NaN / GMT(Date 문자열)가 섞였는지 검사한다.
 * 문제가 있으면 exit 1.
 */
const pool = require('../src/db/pool');
const { buildSignalEmbed, buildFields, fetchStock } = require('../src/notifications/discord');

const BAD = /\bundefined\b|\bnull\b|\bNaN\b|GMT/;

(async () => {
  const date = process.argv[2] || new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    console.error('사용법: node scripts/previewSignalEmbeds.js YYYY-MM-DD');
    process.exit(2);
  }
  // 엔진(engine.js)이 발송 대상으로 읽는 것과 같은 컬럼 (composite는 Discord 발송 대상 아님)
  const { rows } = await pool.query(`
    SELECT s.signal_id, s.app_id, s.signal_type, s.priority,
           s.payload, s.signal_date, s.notified_at,
           g.title, g.genres, g.header_image_url
    FROM signals s JOIN games g USING(app_id)
    WHERE s.signal_date = $1 AND s.signal_type != 'composite'
    ORDER BY CASE s.priority WHEN 'P0' THEN 0 ELSE 1 END, s.created_at
  `, [date]);
  console.log(`📋 ${date} 신호 ${rows.length}건 (Discord 발송 없음)\n`);

  let bad = 0;
  for (const signal of rows) {
    const game = { title: signal.title, genres: signal.genres, header_image_url: signal.header_image_url };
    let stock = null;
    try { stock = await fetchStock(signal.app_id); }
    catch (e) { console.warn(`  ⚠️ 상장사 조회 실패(회사 줄 생략): ${e.message}`); }
    const fields = await buildFields(signal.signal_type, signal.payload || {}, game, signal.app_id);
    const embed = buildSignalEmbed(signal, game, stock, fields);
    const text = [embed.title, embed.description, embed.footer.text, ...embed.fields.map((f) => `${f.name}: ${f.value}`)].join('\n');
    const hit = text.match(BAD);
    if (hit) bad++;
    console.log(`── [${signal.signal_type}] ${signal.title} ${hit ? `❌ "${hit[0]}" 포함` : '✅'}`);
    console.log(`payload: ${JSON.stringify(signal.payload)}`);
    console.log(text.split('\n').map((l) => `  | ${l}`).join('\n'));
    console.log();
  }
  await pool.end();
  console.log(bad ? `❌ 문제 있는 embed ${bad}건` : '✅ undefined / null / NaN / GMT 없음');
  process.exit(bad ? 1 : 0);
})().catch(async (e) => {
  console.error('❌ 미리보기 실패:', e.message);
  await pool.end().catch(() => {});
  process.exit(1);
});
