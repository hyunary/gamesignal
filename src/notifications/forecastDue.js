const pool = require('../db/pool');
const { getRunStatus } = require('../db/queries');
const { withPipelineRun } = require('../utils/pipelineRun');
const { sendPipelineWarning } = require('./discord');

// 하루 1건 보장용 pipeline_runs.source — 오늘 success면 같은 날 재실행 때 다시 보내지 않음
const SOURCE = 'forecast_due_alert';
const MAX_DESCRIPTION = 4000; // Discord embed description 한도 4096

// 점검일이 됐거나 지난 할 일 (오래된 것부터). status는 바꾸지 않는다 — 처리는 사람이
async function loadDueSchedules(today, db = pool) {
  const { rows } = await db.query(`
    SELECT f.game_title, s.action_label, ($1::date - s.due_date) AS days_overdue
    FROM forecast_schedule s
    LEFT JOIN forecasts f ON f.id = s.forecast_id
    WHERE s.status = 'pending' AND s.due_date <= $1::date
    ORDER BY s.due_date, s.id
  `, [today]);
  return rows;
}

// 여러 건을 embed 1개로 묶음 (순수 함수)
function buildDueEmbed(rows, today) {
  const lines = [];
  let length = 0;
  for (const r of rows) {
    const line = `📌 예측 점검일 — ${r.game_title ?? '게임 미지정'} · ${r.action_label} · ${r.days_overdue}일 지남`;
    if (length + line.length + 1 > MAX_DESCRIPTION) break;
    lines.push(line);
    length += line.length + 1;
  }
  if (lines.length < rows.length) lines.push(`…외 ${rows.length - lines.length}건`);
  return {
    description: lines.join('\n'),
    color: 0xf0a020,
    footer: { text: `GameSignal • 예측 점검일 ${rows.length}건 • ${today}` },
  };
}

/**
 * 점검일 알림 — 대상이 있으면 하루 1건 전송. 반환: 'none' | 'already_sent' | 'sent'
 * 전송 실패는 throw (pipeline_runs에는 failed로 남아 같은 날 재실행 때 다시 시도)
 */
async function notifyDueSchedules(today, deps = {}) {
  const {
    loadDue = loadDueSchedules,
    alreadySent = async (date) => (await getRunStatus(date, SOURCE)) === 'success',
    record = withPipelineRun,
    warn = sendPipelineWarning,
  } = deps;
  const rows = await loadDue(today);
  if (!rows.length) return 'none';
  if (await alreadySent(today)) return 'already_sent';
  await record(SOURCE, async (run) => {
    await warn(buildDueEmbed(rows, today));
    run.collected = rows.length;
  });
  return 'sent';
}

module.exports = { notifyDueSchedules, loadDueSchedules, buildDueEmbed };
