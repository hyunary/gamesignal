// Discord 신호 embed 표시 단위 테스트 — DB·네트워크·Discord 발송 없음 (node --test)
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  buildDescription, buildSignalEmbed, formatDateOnly, normalizeStock,
} = require('../../src/notifications/discord');

const BAD = /\bundefined\b|\bnull\b|\bNaN\b|GMT/;
const noStockRow = { company_name: null, stock_ticker: null, exchange: null, is_listed: null }; // LEFT JOIN 미매칭
const pgDate = () => new Date(2026, 10, 29); // pg DATE: 프로세스 로컬 자정

// 각 signalN.js가 emitSignal에 실제로 넣는 payload 형태
const PAYLOADS = {
  new_entry_mp:    { rank: 12, concurrent_users: 58210, genres: ['Action'], is_first_ever: true },
  new_entry_wl:    { wishlist_rank: 7, genres: ['RPG'] },
  traffic_revival: { absent_days: 4, ccu_pct: 172.5, concurrent_users: 312000, baseline_ccu: 114000 },
  wishlist_surge:  { curr_rank: 8, prev_rank: 31, change: 23, baseline_date: '2026-11-10' },
  review_spike:    { today_inc: 1834, avg7_inc: 312.4, accel_x: 5.9, pos_pct: 71.2 },
  composite:       { composite_types: ['new_entry_mp', 'review_spike'], signal_count: 2 },
};

// ── 1) review_spike 문구 ─────────────────────────────────────────────
test('review_spike: today_inc/avg7_inc/accel_x/pos_pct 문구', () => {
  assert.equal(
    buildDescription('review_spike', PAYLOADS.review_spike),
    '오늘 신규 리뷰 **+1,834건** (평소 312.4건/일의 **5.9배**)\n긍정률 **71.2%**'
  );
});
test('review_spike: pos_pct가 null이면 긍정률 줄 생략', () => {
  const d = buildDescription('review_spike', { today_inc: 146, avg7_inc: 21.7, accel_x: 6.7, pos_pct: null });
  assert.equal(d, '오늘 신규 리뷰 **+146건** (평소 21.7건/일의 **6.7배**)');
});
test('review_spike: 옛 payload(review_pct만 있음)도 undefined 미표기', () => {
  assert.doesNotMatch(buildDescription('review_spike', { review_pct: 31.5, pos_pct: 94.2 }), BAD);
});

// ── 1) 다른 신호 타입: 실제 payload 키로 빈 값 없이 표시 ──────────────
test('전 신호 타입: signalN.js payload로 만든 문구에 undefined/null/NaN 없음', () => {
  for (const [type, payload] of Object.entries(PAYLOADS)) {
    const d = buildDescription(type, payload);
    assert.doesNotMatch(d, BAD, `${type}: ${d}`);
  }
  assert.match(buildDescription('new_entry_mp', PAYLOADS.new_entry_mp), /\*\*12위\*\*로 진입.*\n동시접속자 \*\*58,210명\*\*/);
  assert.match(buildDescription('traffic_revival', PAYLOADS.traffic_revival), /\*\*4일\*\* 차트 이탈.*\+172\.5%/s);
  assert.match(buildDescription('new_entry_wl', PAYLOADS.new_entry_wl), /\*\*7위\*\*에 처음 등장/);
  assert.match(buildDescription('composite', PAYLOADS.composite), /\*\*2개\*\* 신호 동시 발동!\nnew_entry_mp \+ review_spike/);
});
test('전 신호 타입: payload가 비어 있어도 undefined/null/NaN 없음', () => {
  for (const type of Object.keys(PAYLOADS)) {
    assert.doesNotMatch(buildDescription(type, {}), BAD, type);
  }
});

// ── 1-1) 신규 진입: 재진입 'N일 만에 재진입' (최근 14일 부재 기준) ─────
test('new_entry_mp: 재진입이면 N일 만에 재진입 + 마지막 기록일, 첫 진입이면 줄 없음', () => {
  const re = buildDescription('new_entry_mp', { rank: 31, concurrent_users: 12000, is_first_ever: false, last_seen_date: '2026-11-19', absent_days: 15 });
  assert.equal(re, '🔄 **[재진입]** Steam Most Played Top 100에 **31위**로 진입했습니다.\n**15일 만에 재진입** (마지막 기록 11/19)\n동시접속자 **12,000명** 기록.');
  const first = buildDescription('new_entry_mp', { rank: 12, concurrent_users: 58210, is_first_ever: true, last_seen_date: null, absent_days: null });
  assert.doesNotMatch(first, /만에 재진입/);
  assert.doesNotMatch(first, BAD);
});
test('new_entry_mp: 이전 payload(absent_days 없음)는 기존 문구 그대로', () => {
  const d = buildDescription('new_entry_mp', { rank: 12, concurrent_users: 58210, is_first_ever: false });
  assert.equal(d, '🔄 **[재진입]** Steam Most Played Top 100에 **12위**로 진입했습니다.\n동시접속자 **58,210명** 기록.');
});
test('new_entry_wl: 재진입은 다시 등장 + N일 만에 재진입, 첫 진입·이전 payload는 처음 등장', () => {
  assert.equal(
    buildDescription('new_entry_wl', { wishlist_rank: 7, is_first_ever: false, last_seen_date: '2026-10-02', absent_days: 63 }),
    'Steam Wishlist Top 50 **7위**에 다시 등장했습니다.\n**63일 만에 재진입** (마지막 기록 10/2)');
  assert.equal(buildDescription('new_entry_wl', { wishlist_rank: 7, is_first_ever: true, last_seen_date: null, absent_days: null }),
    'Steam Wishlist Top 50 **7위**에 처음 등장했습니다.');
  assert.equal(buildDescription('new_entry_wl', { wishlist_rank: 7 }), 'Steam Wishlist Top 50 **7위**에 처음 등장했습니다.');
  // absent_days 없이 재진입 플래그만 → N일 문구만 생략, last_seen_date만 있어도 null 미표기
  const d = buildDescription('new_entry_wl', { wishlist_rank: 7, is_first_ever: false, last_seen_date: '2026-10-02' });
  assert.equal(d, 'Steam Wishlist Top 50 **7위**에 다시 등장했습니다.');
});

// ── 2) 상장사 표시 ───────────────────────────────────────────────────
test('normalizeStock: company_name이 null이면 null → 회사 줄 생략', () => {
  assert.equal(normalizeStock(noStockRow), null);
  assert.equal(normalizeStock(undefined), null);
  const d = buildDescription('review_spike', PAYLOADS.review_spike, normalizeStock(noStockRow));
  assert.doesNotMatch(d, /비상장사|📊|null/);
});
test('상장사·비상장사 줄은 company_name이 있을 때만', () => {
  const listed = normalizeStock({ company_name: 'Krafton', stock_ticker: '259960', exchange: 'KRX', is_listed: true });
  assert.match(buildDescription('new_entry_mp', PAYLOADS.new_entry_mp, listed), /📊 \*\*Krafton\*\* \(259960 · KRX\)$/);
  const unlisted = normalizeStock({ company_name: 'Team Cherry', stock_ticker: null, exchange: null, is_listed: false });
  assert.match(buildDescription('new_entry_mp', PAYLOADS.new_entry_mp, unlisted), /🔒 \*\*Team Cherry\*\* · 비상장사$/);
});

// ── 3) footer 날짜 ───────────────────────────────────────────────────
test('formatDateOnly: Date → YYYY-MM-DD, 문자열은 그대로, 잘못된 값은 빈 문자열', () => {
  assert.equal(formatDateOnly(pgDate()), '2026-11-29');
  assert.equal(formatDateOnly('2026-11-29'), '2026-11-29');
  assert.equal(formatDateOnly('2026-11-29T00:00:00.000Z'), '2026-11-29');
  assert.equal(formatDateOnly(new Date('x')), '');
  assert.equal(formatDateOnly(null), '');
});
test('footer: KST·UTC 어느 시간대에서 돌려도 pg DATE의 날짜 그대로 (GMT 문자열 없음)', () => {
  const discord = path.resolve(__dirname, '../../src/notifications/discord.js');
  const code = `
    const { buildSignalEmbed } = require(${JSON.stringify(discord)});
    const e = buildSignalEmbed({ signal_type: 'new_entry_mp', priority: 'P0', signal_date: new Date(2026, 10, 29), payload: {} }, { title: 'x' });
    process.stdout.write(e.footer.text);`;
  for (const tz of ['Asia/Seoul', 'UTC', 'America/Los_Angeles']) {
    const r = spawnSync(process.execPath, ['-e', code], { env: { ...process.env, TZ: tz, DOTENV_CONFIG_QUIET: 'true' }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim().split('\n').pop(), 'GameSignal • 2026-11-29 • P0', `TZ=${tz}`);
  }
});

// ── 11/29 신호 형태 전체 embed ───────────────────────────────────────
test('11/29 형태(review_spike PoE2·TBH, new_entry_mp Silksong) embed 전체에 undefined/null/GMT 없음', () => {
  const cases = [
    ['Path of Exile 2', 'review_spike', 'P1', PAYLOADS.review_spike],
    ['TBH', 'review_spike', 'P1', { today_inc: 146, avg7_inc: 21.7, accel_x: 6.7, pos_pct: null }],
    ['Hollow Knight: Silksong', 'new_entry_mp', 'P0', { rank: 12, concurrent_users: 58210, genres: ['Action'], is_first_ever: false }],
  ];
  for (const [title, type, priority, payload] of cases) {
    const e = buildSignalEmbed({ signal_type: type, priority, payload, signal_date: pgDate() }, { title }, normalizeStock(noStockRow), []);
    const text = [e.title, e.description, e.footer.text].join('\n');
    assert.doesNotMatch(text, BAD, `${title}: ${text}`);
    assert.match(e.footer.text, /2026-11-29/);
  }
});
