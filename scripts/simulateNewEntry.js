#!/usr/bin/env node
/**
 * 신규 진입 '최근 N일 부재' 기준 시뮬레이션 — 읽기 전용 (신호 저장·Discord 발송·DB 쓰기 없음)
 *
 *   node scripts/simulateNewEntry.js                         (기본 2026-11-20 ~ 2026-12-04)
 *   node scripts/simulateNewEntry.js 2026-11-20 2026-12-04
 *   NEW_ENTRY_LOOKBACK_DAYS=7 node scripts/simulateNewEntry.js
 *
 * 날짜마다 S1과 같은 판정 함수(planNewEntries)를 읽기 전용 트랜잭션에서 돌려
 * '새 기준으로 보낼 신호 수'를 출력한다. 비교용으로 함께 출력:
 *  - 플래그: 그날 is_new_entry_* = TRUE 인 게임 수 (스냅샷 그대로)
 *  - 실제: signals 테이블에 실제로 기록된 new_entry_* 수
 *  - 14일전: 같은 게이트·억제 필터에서 '최근 14일 부재' 기준만 뺐을 때의 수 = 새 기준 + 최근 기록으로 생략된 수
 * 참고 표: 목록 행 수, 그리고 게이트(기준일 공백·후보 상한)·억제 필터·WL 단계 failed를 빼고
 *   플래그에 14일 기준만 적용한 수 — 게이트·필터 때문에 빠지는 신호는 사유와 함께 따로 나열
 * 모든 조회는 BEGIN TRANSACTION READ ONLY 안에서 하고 끝에 ROLLBACK — 쓰기 쿼리는 DB가 거부한다.
 */
const pool = require('../src/db/pool');
const { planNewEntries } = require('../src/signals/signal1');
const { getRunStatus } = require('../src/db/queries');
const { shortDate } = require('../src/db/wishlistBaseline');
const { loadEntryHistory, classifyEntry } = require('../src/db/entryHistory');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// from ~ to 날짜 목록 (UTC 자정 기준 — 시간대 영향 없음)
function dateRange(from, to) {
  const out = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86400000) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

const pad = (v, n) => String(v).padStart(n);

(async () => {
  const from = process.argv[2] || '2026-11-20';
  const to = process.argv[3] || '2026-12-04';
  if (!DATE_RE.test(from) || !DATE_RE.test(to) || from > to) {
    console.error('사용법: node scripts/simulateNewEntry.js [YYYY-MM-DD 시작] [YYYY-MM-DD 끝]');
    process.exit(2);
  }

  const client = await pool.connect();
  const total = { mpFlag: 0, mpActual: 0, mpOld: 0, mpNew: 0, mpP0: 0, mpP1: 0, wlFlag: 0, wlActual: 0, wlOld: 0, wlNew: 0, wlP0: 0, wlP1: 0 };
  const kept = [];
  const dropped = []; // 14일 기준은 통과했지만 게이트·억제 필터로 빠진 신호
  const ref = [];     // 참고 표 (목록 행 수, 14일 기준만 적용한 수)
  let lookback = null;
  try {
    await client.query('BEGIN TRANSACTION READ ONLY');
    console.log(`📋 신규 진입 시뮬레이션 ${from} ~ ${to} (읽기 전용 · 신호 저장·발송 없음)\n`);
    console.log('날짜   |  MP 플래그 실제 14일전 → 새(P0/P1) |  WL 플래그 실제 14일전 → 새(P0/P1) | 비고');
    console.log('-------+-----------------------------------+-----------------------------------+------');

    for (const date of dateRange(from, to)) {
      const { rows: [flag] } = await client.query(`
        SELECT COUNT(*) FILTER (WHERE is_new_entry_mp)::int AS mp,
               COUNT(*) FILTER (WHERE is_new_entry_wl)::int AS wl,
               COUNT(*)::int AS snapshots,
               COUNT(most_played_rank)::int AS mp_rows,
               COUNT(wishlist_rank)::int AS wl_rows
        FROM game_snapshots WHERE snapshot_date = $1
      `, [date]);
      const { rows: [actual] } = await client.query(`
        SELECT COUNT(*) FILTER (WHERE signal_type = 'new_entry_mp')::int AS mp,
               COUNT(*) FILTER (WHERE signal_type = 'new_entry_wl')::int AS wl
        FROM signals WHERE signal_date = $1
      `, [date]);
      if (!flag.snapshots) {
        console.log(`${shortDate(date).padEnd(6)} | (스냅샷 없음 — 실행 누락) 실제 MP ${actual.mp}·WL ${actual.wl}`);
        total.mpActual += actual.mp; total.wlActual += actual.wl;
        continue;
      }

      // 엔진과 같이: 당일 wishlist 단계가 failed면 new_entry_wl 판정 안 함
      const skipWishlist = (await getRunStatus(date, 'wishlist', client)) === 'failed';
      const skipMostPlayed = (await getRunStatus(date, 'most_played', client)) === 'failed';
      const plan = await planNewEntries(date, { skipWishlist, skipMostPlayed, db: client, log: () => {} });
      lookback = plan.lookback;

      const c = (type, pred = () => true) => plan.signals.filter((s) => s.type === type && pred(s)).length;
      const recent = (type) => plan.skips.filter((s) => s.type === type && s.reason === 'RECENT_PRESENT').length;
      const d = {
        mpNew: c('new_entry_mp'), mpP0: c('new_entry_mp', (s) => s.priority === 'P0'), mpP1: c('new_entry_mp', (s) => s.priority === 'P1'),
        wlNew: c('new_entry_wl'), wlP0: c('new_entry_wl', (s) => s.priority === 'P0'), wlP1: c('new_entry_wl', (s) => s.priority === 'P1'),
      };
      d.mpOld = d.mpNew + recent('new_entry_mp');
      d.wlOld = d.wlNew + recent('new_entry_wl');

      const notes = [];
      if (!plan.gate.ok) notes.push(`MP ${plan.gate.reason}`);
      else if (plan.baselineGapDays >= 2) notes.push(`MP 기준일 간격 ${plan.baselineGapDays}일`);
      if (skipWishlist) notes.push('WL 단계 failed');
      console.log(
        `${shortDate(date).padEnd(6)} | ${pad(flag.mp, 7)} ${pad(actual.mp, 4)} ${pad(d.mpOld, 4)} → ${pad(d.mpNew, 3)} (${d.mpP0}/${d.mpP1})`.padEnd(42)
        + ` | ${pad(flag.wl, 7)} ${pad(actual.wl, 4)} ${pad(d.wlOld, 4)} → ${pad(d.wlNew, 3)} (${d.wlP0}/${d.wlP1})`.padEnd(37)
        + ` | ${notes.join(', ')}`
      );

      total.mpFlag += flag.mp; total.wlFlag += flag.wl; total.mpActual += actual.mp; total.wlActual += actual.wl;
      for (const k of ['mpOld', 'mpNew', 'mpP0', 'mpP1', 'wlOld', 'wlNew', 'wlP0', 'wlP1']) total[k] += d[k];
      for (const s of plan.signals) kept.push({ date, ...s });

      // 참고: 게이트·억제 필터 없이 플래그에 14일 기준만 적용
      const { rows: flagged } = await client.query(`
        SELECT s.app_id, g.title, s.most_played_rank, s.wishlist_rank, s.is_new_entry_mp, s.is_new_entry_wl
        FROM game_snapshots s JOIN games g USING(app_id)
        WHERE s.snapshot_date = $1 AND (s.is_new_entry_mp OR s.is_new_entry_wl)
      `, [date]);
      const ruleOnly = { mp: 0, wl: 0 };
      for (const [list, flagKey, type] of [['mp', 'is_new_entry_mp', 'new_entry_mp'], ['wl', 'is_new_entry_wl', 'new_entry_wl']]) {
        const rowsL = flagged.filter((r) => r[flagKey]);
        const hist = await loadEntryHistory(rowsL.map((r) => Number(r.app_id)), date, list, plan.lookback, client);
        for (const r of rowsL) {
          const c = classifyEntry(hist.get(Number(r.app_id)), date, plan.lookback);
          if (!c.emit) continue;
          ruleOnly[list]++;
          if (plan.signals.some((x) => x.type === type && Number(x.row.app_id) === Number(r.app_id))) continue;
          // 14일 기준은 통과했지만 게이트·필터로 빠진 신호 — 사유
          const skip = plan.skips.find((x) => Number(x.row.app_id) === Number(r.app_id) && (x.type === type || x.type === 'new_entry_mp'));
          let reason = skip ? skip.reason : '?';
          if (list === 'mp' && !plan.gate.ok) reason = plan.gate.reason;
          if (list === 'wl' && skipWishlist) reason = 'WL 단계 failed';
          dropped.push({ date, type, priority: c.priority, title: r.title, rank: list === 'mp' ? r.most_played_rank : r.wishlist_rank, c, reason });
        }
      }
      ref.push({ date, mpRows: flag.mp_rows, wlRows: flag.wl_rows, mpFlag: flag.mp, wlFlag: flag.wl, ...ruleOnly });
    }

    console.log('-------+-----------------------------------+-----------------------------------+------');
    const pct = (a, b) => (b ? `${Math.round((1 - a / b) * 100)}% 감소` : '-');
    console.log(`합계   | MP 플래그 ${total.mpFlag} · 실제 ${total.mpActual} · 14일전 ${total.mpOld} → 새 ${total.mpNew} (P0 ${total.mpP0} / P1 ${total.mpP1}) · 14일 기준으로 ${pct(total.mpNew, total.mpOld)}`);
    console.log(`       | WL 플래그 ${total.wlFlag} · 실제 ${total.wlActual} · 14일전 ${total.wlOld} → 새 ${total.wlNew} (P0 ${total.wlP0} / P1 ${total.wlP1}) · 14일 기준으로 ${pct(total.wlNew, total.wlOld)}`);
    console.log(`       | 합계 14일전 ${total.mpOld + total.wlOld} → 새 ${total.mpNew + total.wlNew} · ${pct(total.mpNew + total.wlNew, total.mpOld + total.wlOld)} (기간 ${lookback ?? '-'}일)`);

    console.log('\n새 기준으로 남는 신호:');
    for (const s of kept) {
      const p = s.payload;
      const where = s.type === 'new_entry_mp' ? `MP ${p.rank}위` : `WL ${p.wishlist_rank}위`;
      const why = p.is_first_ever ? '역대 첫 진입' : `${p.absent_days}일 만에 재진입 (마지막 ${shortDate(p.last_seen_date)})`;
      console.log(`  ${shortDate(s.date).padEnd(6)} [${s.priority}] ${where.padEnd(9)} ${s.row.title} — ${why}`);
    }
    if (!kept.length) console.log('  (없음)');

    console.log('\n참고 — 목록 행 수와, 게이트·억제 필터 없이 플래그에 14일 기준만 적용한 수:');
    console.log('날짜   | MP행 WL행 | MP 플래그 → 14일 기준 | WL 플래그 → 14일 기준');
    for (const r of ref) {
      console.log(`${shortDate(r.date).padEnd(6)} | ${pad(r.mpRows, 4)} ${pad(r.wlRows, 4)} | ${pad(r.mpFlag, 9)} → ${pad(r.mp, 3)}${' '.repeat(9)}| ${pad(r.wlFlag, 9)} → ${pad(r.wl, 3)}`);
    }
    const sum = (k) => ref.reduce((a, r) => a + r[k], 0);
    console.log(`합계   |           | ${pad(sum('mpFlag'), 9)} → ${pad(sum('mp'), 3)}${' '.repeat(9)}| ${pad(sum('wlFlag'), 9)} → ${pad(sum('wl'), 3)}`);
    console.log('\n14일 기준은 통과했지만 게이트·억제 필터로 빠지는 신호:');
    for (const x of dropped) {
      const why = x.c.firstEver ? '역대 첫 진입' : `${x.c.absentDays}일 만에 재진입 (마지막 ${shortDate(x.c.lastSeenDate)})`;
      console.log(`  ${shortDate(x.date).padEnd(6)} [${x.priority}] ${(x.type === 'new_entry_mp' ? 'MP' : 'WL') + ' ' + x.rank + '위'} ${x.title} — ${why} · 빠진 사유 ${x.reason}`);
    }
    if (!dropped.length) console.log('  (없음)');
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
    await pool.end();
  }
})().catch(async (e) => {
  console.error('❌ 시뮬레이션 실패:', e.message);
  await pool.end().catch(() => {});
  process.exit(1);
});
