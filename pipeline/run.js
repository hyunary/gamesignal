require('../src/utils/env').loadEnv();
const fs = require('fs');
const { spawnSync } = require('child_process');
const {
  EXIT_SOURCE_ANOMALY, countSourceAnomalyStreak, sourceReason, buildSourceWarningEmbed,
} = require('../src/utils/sourceAnomaly');

const MIN = 60 * 1000;
const envMs = (name, fallback) => parseInt(process.env[name]) || fallback;
// 로그용 시간 표기 (1분 미만은 초 단위)
const fmt = (ms) => (ms >= MIN ? `${Math.round(ms / MIN)}분` : `${Math.round(ms / 1000)}초`);

/**
 * 수집 단계 정의
 * - timeoutMs: 단계별 프로세스 상한. 초과 시 SIGKILL → 다음 단계로 진행
 *   (예전 execSync는 이벤트 루프를 막아 전역 80분 타이머가 단계 중에 발동하지 못했고,
 *    리뷰 단계가 75분을 쓴 뒤 신호 엔진 시작 직후에 타이머가 터져 엔진이 중단됐다)
 * - source: pipeline_runs.source — kill된 단계의 'running' 행을 failed로 마감할 때 사용
 * 합계(15+8+17+17+4) + 점검일 알림 2 + 엔진 15 = 78분 < workflow timeout-minutes(90)
 */
const STEPS = [
  { label: '1/6 Most Played', script: 'src/collectors/mostPlayed.js', source: 'most_played', timeoutMs: envMs('STEP_TIMEOUT_MOST_PLAYED_MS', 15 * MIN) },
  // sourceAnomalyExit: 수집기가 EXIT_SOURCE_ANOMALY(3)로 끝나면 '소스 이상으로 건너뜀' — 파이프라인 실패로 보지 않고 경고만
  { label: '2/6 Wishlist',    script: 'src/collectors/wishlist.js',   source: 'wishlist',    timeoutMs: envMs('STEP_TIMEOUT_WISHLIST_MS', 8 * MIN), sourceAnomalyExit: true },
  // 리뷰 수집기 내부 상한(REVIEWS_BUDGET_MS 15분) + 마감 여유 2분
  { label: '3/6 리뷰',        script: 'src/collectors/reviews.js',    source: 'reviews',     timeoutMs: envMs('STEP_TIMEOUT_REVIEWS_MS', 17 * MIN) },
  { label: '4/6 appdetails',  script: 'src/collectors/steamApi.js',   source: 'appdetails',  timeoutMs: envMs('STEP_TIMEOUT_APPDETAILS_MS', 17 * MIN) },
  // nonFatal: 실패·timeout이어도 파이프라인은 실패로 보지 않고 요약 + 경고만 (신호 엔진과 무관한 부가 수집)
  // 수집기 내부 상한(FORECAST_TRACKING_BUDGET_MS 3분) + 마감 여유 1분
  { label: '5/6 예측 추적',   script: 'src/collectors/forecastTracking.js', source: 'forecast_tracking', timeoutMs: envMs('STEP_TIMEOUT_FORECAST_TRACKING_MS', 4 * MIN), nonFatal: true },
];
const ENGINE_TIMEOUT_MS = envMs('STEP_TIMEOUT_SIGNAL_ENGINE_MS', 15 * MIN);
const DUE_ALERT_TIMEOUT_MS = 2 * MIN;
const ENGINE_KEY = 'signal_engine';
const STEP_KEYS = [...STEPS.map((s) => s.source), ENGINE_KEY];

/**
 * 실행 단계 선택 (workflow_dispatch 입력 steps → PIPELINE_STEPS)
 *  - 비어 있음 / 'all'  → 전체 수집 + 신호 엔진 (schedule 실행은 항상 all)
 *  - 'reviews'          → 리뷰만 실행, 신호 엔진은 건너뜀
 *  - 'forecast_tracking' → 예측 추적 + 점검일 알림만 실행
 *  - 'reviews,signal_engine' → 신호 엔진은 목록에 명시했을 때만 실행
 * 구분자: 쉼표 또는 공백. 대소문자 무시. 모르는 이름이 있으면 throw (아무것도 실행하지 않음)
 * 이유: 낮 시간 수동 실행 시 실시간 동접 순위가 아침과 달라 가짜 신규 진입 신호가 생김
 */
function parseSteps(input) {
  const raw = String(input ?? '').trim().toLowerCase();
  const tokens = raw.split(/[\s,]+/).filter(Boolean);
  if (tokens.length === 0 || tokens.includes('all')) {
    return { steps: STEPS, runEngine: true, label: 'all' };
  }
  const unknown = tokens.filter((t) => !STEP_KEYS.includes(t));
  if (unknown.length) {
    throw new Error(`알 수 없는 단계: ${unknown.join(', ')} (사용 가능: all, ${STEP_KEYS.join(', ')})`);
  }
  const set = new Set(tokens);
  const steps = STEPS.filter((s) => set.has(s.source)); // 정의 순서 유지
  const runEngine = set.has(ENGINE_KEY);
  return { steps, runEngine, label: [...steps.map((s) => s.source), ...(runEngine ? [ENGINE_KEY] : [])].join(',') };
}

// KST 기준 오늘 날짜 (수집기들과 같은 계산)
function kstToday() {
  return new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().split('T')[0];
}

// nonFatal 단계 실패 경고 (파이프라인은 성공 처리)
function buildNonFatalEmbed(label, message, today) {
  return {
    title: `⚠️ ${label} 실패 — 나머지 단계는 정상 진행`,
    description: `**기준일:** ${today}\n**내용:** ${message}`,
    color: 0xf0a020,
    footer: { text: 'GameSignal • 경고 (파이프라인은 성공 처리)' },
  };
}

/**
 * 수집 단계 1개 실행 (자식 프로세스, 단계별 timeout)
 * 실패/timeout이어도 throw하지 않고 결과만 반환 → 다음 단계와 신호 엔진은 항상 실행
 * deps: { alert(label, msg), warn(embed), failStaleRuns(date, sources, msg), today } — 테스트 주입용
 */
async function runStep(step, deps) {
  const started = Date.now();
  console.log(`\n[${step.label}] 실행 중... (상한 ${fmt(step.timeoutMs)})`);
  const r = spawnSync(process.execPath, [step.script], {
    stdio: 'inherit',
    cwd: process.cwd(),
    env: process.env,
    timeout: step.timeoutMs,
    killSignal: 'SIGKILL',
  });
  const durationSec = Math.round((Date.now() - started) / 1000);

  let outcome = 'ok';
  let message = null;
  if (r.error && r.error.code === 'ETIMEDOUT') {
    outcome = 'timeout';
    message = `단계 상한 ${fmt(step.timeoutMs)} 초과로 강제 종료`;
  } else if (r.error) {
    outcome = 'failed';
    message = `실행 오류: ${r.error.message}`;
  } else if (step.sourceAnomalyExit && r.status === EXIT_SOURCE_ANOMALY) {
    // 외부 소스 이상으로 저장만 건너뜀 (pipeline_runs는 수집기가 failed로 마감) — 실패 알림 대신 경고는 runPipeline에서
    outcome = 'source_skipped';
    message = '소스 이상으로 저장 건너뜀';
  } else if (r.status !== 0) {
    outcome = 'failed';
    message = r.signal ? `시그널 ${r.signal}로 종료` : `exit code ${r.status}`;
  }

  if (outcome === 'ok') {
    console.log(`[${step.label}] 완료 ✅ (${durationSec}초)`);
  } else if (outcome === 'source_skipped') {
    console.warn(`[${step.label}] ⚠️ 소스 이상으로 저장 건너뜀 (${durationSec}초) — 파이프라인은 계속, 실패로 보지 않음`);
  } else {
    console.error(`[${step.label}] ${outcome === 'timeout' ? '⏰ 타임아웃' : '실패'} ❌ (${durationSec}초): ${message}`);
    // kill되면 수집기의 finally가 실행되지 못하므로 남은 'running' 행을 여기서 마감
    try {
      const n = await deps.failStaleRuns(deps.today, [step.source], `${step.label}: ${message}`);
      if (n > 0) console.error(`[${step.label}] pipeline_runs 'running' ${n}건 → failed 마감`);
    } catch (e) {
      console.error(`[${step.label}] pipeline_runs 마감 실패: ${e.message}`);
    }
    if (step.nonFatal) {
      await deps.warn(buildNonFatalEmbed(step.label, message, deps.today))
        .catch((e) => console.error(`[${step.label}] 경고 전송 실패: ${e.message}`));
    } else {
      await deps.alert(step.label, message).catch(() => {});
    }
  }
  return { label: step.label, source: step.source, outcome, durationSec, message, nonFatal: Boolean(step.nonFatal) };
}

// Promise에 상한 적용 (신호 엔진은 같은 프로세스에서 비동기로 돌아 타이머가 정상 동작)
function withTimeout(promise, ms, label) {
  let timer;
  const t = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`${label} 상한 ${fmt(ms)} 초과`), { timedOut: true })), ms);
  });
  return Promise.race([promise, t]).finally(() => clearTimeout(timer));
}

const OUTCOME_LABEL = { ok: '✅ ok', timeout: '⏰ timeout', failed: '❌ failed', skipped: '⏭️ skipped', source_skipped: '⚠️ skipped(소스 이상)' };

/**
 * 소스 이상으로 건너뛴 단계마다 Discord 경고 1건 — '⚠️ SteamSpy 이상 — 위시리스트 수집 건너뜀 (N일째)'
 * N = pipeline_runs 기준 연속 소스 이상 일수 (오늘 포함), 3일 이상이면 '소스 점검 필요'
 * deps: { today, loadRecentRuns(source, date, days), warn(embed) } — 테스트 주입용
 * 경고 실패는 파이프라인 결과에 영향 없음. 요약 표 메모도 여기서 채움
 */
async function warnSourceSkips(results, deps) {
  for (const r of results.filter((x) => x.outcome === 'source_skipped')) {
    let days = null;
    let reason = null;
    let detail = null;
    try {
      const rows = await deps.loadRecentRuns(r.source, deps.today, 30);
      const todayRow = rows.find((x) => x.run_date === deps.today);
      days = countSourceAnomalyStreak(rows[0]?.run_date === deps.today ? rows : []);
      reason = sourceReason(todayRow);
      detail = todayRow?.error_message ?? null;
      if (!days) days = null; // 오늘 행이 소스 이상으로 기록되지 않았으면 일수 미상
    } catch (e) {
      console.error(`[${r.label}] 연속 일수 조회 실패: ${e.message}`);
    }
    r.message = `${reason ? `${reason} · ` : ''}${days ? `${days}일째` : '일수 확인 실패'}`;
    const embed = buildSourceWarningEmbed({ days, reason, detail, today: deps.today });
    console.warn(`⚠️ ${embed.title}`);
    try {
      await deps.warn(embed);
    } catch (e) {
      console.error(`[${r.label}] 경고 전송 실패: ${e.message}`);
    }
  }
}

// GitHub Actions 실행 요약 (Job Summary) — 오케스트레이터가 로그 없이 결과 확인
function writeStepSummary(today, results, totalSec) {
  const lines = [
    `## GameSignal 파이프라인 ${today}`,
    '',
    '| 단계 | 결과 | 소요(초) | 메모 |',
    '|---|---|---|---|',
    ...results.map((r) => `| ${r.label} | ${OUTCOME_LABEL[r.outcome] || '❌ failed'} | ${r.durationSec} | ${r.message ?? ''} |`),
    '',
    `총 ${totalSec}초`,
  ];
  console.log('\n' + lines.join('\n'));
  if (process.env.GITHUB_STEP_SUMMARY) {
    try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n'); } catch { /* 요약 실패는 무시 */ }
  }
}

async function runPipeline() {
  // 의존 모듈은 여기서 로드 (테스트에서 runStep만 import할 때 DB 연결 불필요)
  const { runSignalEngine } = require('../src/signals/engine');
  const { sendPipelineAlert, sendPipelineWarning } = require('../src/notifications/discord');
  const { notifyDueSchedules } = require('../src/notifications/forecastDue');
  const { failStaleRuns, loadRecentRuns } = require('../src/db/queries');

  const selection = parseSteps(process.env.PIPELINE_STEPS);
  const startTime = Date.now();
  const today = kstToday();
  console.log('\n🚀 GameSignal 파이프라인 시작');
  console.log(`📅 실행 시각: ${new Date().toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })} KST`);
  console.log(`📅 기준일: ${today}`);
  console.log(`🧩 실행 단계: ${selection.label}${selection.runEngine ? '' : ' (신호 엔진 건너뜀)'}`);
  console.log('═'.repeat(50));

  const deps = { today, failStaleRuns, alert: sendPipelineAlert, warn: sendPipelineWarning };
  const results = [];

  // 1~5단계: 수집 — 실패해도 다음 단계로 (선택되지 않은 단계는 skipped)
  for (const step of STEPS) {
    if (selection.steps.includes(step)) {
      results.push(await runStep(step, deps));
    } else {
      results.push({ label: step.label, source: step.source, outcome: 'skipped', durationSec: 0, message: `steps=${selection.label}` });
    }
  }
  // 소스 이상으로 건너뛴 단계 → 실패 알림 대신 경고 1건
  await warnSourceSkips(results, { today, loadRecentRuns, warn: sendPipelineWarning });

  // 예측 점검일 알림 — 예측 추적 단계를 실행할 때만, 추적 성공 여부와 무관. 실패해도 로그만 남김
  if (selection.steps.some((s) => s.source === 'forecast_tracking')) {
    try {
      const sent = await withTimeout(notifyDueSchedules(today), DUE_ALERT_TIMEOUT_MS, '점검일 알림');
      console.log(`📌 예측 점검일 알림: ${{ none: '대상 없음', already_sent: '오늘 이미 전송함', sent: '전송 완료' }[sent]}`);
    } catch (e) {
      console.error(`⚠️ 예측 점검일 알림 실패: ${e.message}`);
    }
  }

  // 6단계: 신호 엔진 — all이면 수집 결과와 무관하게 반드시 실행, 단계 선택 시엔 명시한 경우만
  const engine = { label: '6/6 신호 엔진', source: ENGINE_KEY, outcome: 'ok', durationSec: 0, message: null };
  if (!selection.runEngine) {
    console.log(`\n[6/6] 신호 엔진 건너뜀 (steps=${selection.label})`);
    engine.outcome = 'skipped';
    engine.message = `steps=${selection.label}`;
    results.push(engine);
    return finish(today, results, startTime);
  }
  console.log(`\n[6/6] 신호 엔진 실행... (상한 ${fmt(ENGINE_TIMEOUT_MS)})`);
  const engineStart = Date.now();
  try {
    const n = await withTimeout(runSignalEngine(), ENGINE_TIMEOUT_MS, '신호 엔진');
    engine.message = `신호 ${n}개`;
  } catch (err) {
    engine.outcome = err.timedOut ? 'timeout' : 'failed';
    engine.message = err.message;
    console.error(`❌ 신호 엔진 ${engine.outcome}: ${err.message}`);
    await failStaleRuns(today, ['signal_engine'], err.message).catch(() => {});
    await sendPipelineAlert('signal_engine', err.message).catch(() => {});
  }
  engine.durationSec = Math.round((Date.now() - engineStart) / 1000);
  results.push(engine);
  return finish(today, results, startTime);
}

// 결과 요약 + 종료 코드 결정
function finish(today, results, startTime) {
  const totalSec = Math.round((Date.now() - startTime) / 1000);
  writeStepSummary(today, results, totalSec);

  // 한 단계라도 실패/timeout이면 exit 1 → workflow 실패 알림.
  // (partial은 수집기가 exit 0, skipped는 정상, source_skipped는 경고만 — 성공으로 끝나 늦은 cron 재실행도 막음)
  // nonFatal 단계(예측 추적)의 실패는 종료 코드에 반영하지 않음
  const isFailed = (r) => r.outcome === 'failed' || r.outcome === 'timeout';
  const anyFailed = results.some((r) => isFailed(r) && !r.nonFatal);
  const tolerated = results.filter((r) => isFailed(r) && r.nonFatal).map((r) => r.label);
  const sourceSkipped = results.filter((r) => r.outcome === 'source_skipped').map((r) => r.label);
  const note = (sourceSkipped.length ? ` · 소스 이상으로 건너뜀: ${sourceSkipped.join(', ')}` : '')
    + (tolerated.length ? ` · 실패했지만 경고만: ${tolerated.join(', ')}` : '');
  console.log(anyFailed ? `\n⚠️ 파이프라인 종료 — 실패 단계 있음 (${totalSec}초)${note}` : `\n✅ 전체 파이프라인 완료 (${totalSec}초)${note}`);
  return anyFailed ? 1 : 0;
}

module.exports = { runStep, withTimeout, fmt, parseSteps, finish, warnSourceSkips, STEPS, STEP_KEYS };

if (require.main === module) {
  runPipeline()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error('❌ 파이프라인 오케스트레이터 오류:', err.message);
      process.exit(1);
    });
}
