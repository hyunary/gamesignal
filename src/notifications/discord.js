const axios = require('axios');
const pool = require('../db/pool');
const { retryWithBackoff } = require('../utils/retry');
const { surgeLabel } = require('../signals/format');
require('../utils/env').loadEnv();
// 신호 타입별 이모지 + 색상
const SIGNAL_CONFIG = {
  new_entry_mp:    { emoji: '🎮', label: 'Most Played 신규 진입', color: 0x3de87a },
  new_entry_wl:    { emoji: '⭐', label: 'Wishlist 신규 진입',    color: 0x5ba3f5 },
  traffic_revival: { emoji: '🔥', label: '트래픽 부활',           color: 0xf5a623 },
  wishlist_surge:  { emoji: '📈', label: '위시리스트 급등',        color: 0x5ba3f5 },
  review_spike:    { emoji: '💬', label: '리뷰 급증',             color: 0xf580b0 },
  composite:       { emoji: '⚡', label: '복합 신호',             color: 0xc880f0 },
};
// Discord 웹훅으로 메시지 전송
// 429는 Retry-After만큼(최대 30초) 대기 — 공통 BLOCK_WAIT_MS(15분)를 쓰지 않음
async function sendDiscordMessage(webhookUrl, payload) {
  if (!webhookUrl) throw new Error('Discord webhook URL 미설정');
  await retryWithBackoff(
    () => axios.post(webhookUrl, payload, { timeout: 10000 }),
    {
      label: 'discord',
      maxRetries: 3,
      baseMs: 1000,
      blockMs: parseInt(process.env.DISCORD_MAX_RETRY_AFTER_MS) || 30000,
      respectRetryAfter: true,
    }
  );
}
/**
 * DATE 값 → 'YYYY-MM-DD'
 * pg는 DATE(1082)를 '프로세스 로컬 시간대의 자정' Date로 만든다. toISOString()은 UTC로 바꾸므로
 * KST(UTC+9)에서 돌리면 하루 전 날짜가 된다 → 로컬 날짜 성분으로 다시 조립해 저장된 날짜를 그대로 표시.
 * (pg 전역 타입 파서는 다른 코드에 영향이 있어 건드리지 않음)
 */
function formatDateOnly(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
  return '';
}

// 상장사 조회 결과 정리: LEFT JOIN이라 매칭이 없어도 행이 오므로 company_name이 없으면 null (회사 줄 생략)
function normalizeStock(row) {
  return row && row.company_name ? row : null;
}

// 숫자 표시 (null/undefined/NaN이면 null 반환 → 호출부에서 해당 문구 생략)
function fmtNum(v) {
  const n = typeof v === 'string' ? Number(v) : v;
  return Number.isFinite(n) ? n.toLocaleString() : null;
}

/**
 * Discord embed 조립 (순수 함수 — DB·네트워크 없음, 미리보기·테스트에서 사용)
 * signal: { signal_type, priority, payload, signal_date }, game: { title }, stock: normalizeStock 결과, fields: buildFields 결과
 */
function buildSignalEmbed(signal, game, stock, fields = [], now = new Date()) {
  const cfg = SIGNAL_CONFIG[signal.signal_type] || { emoji: '📊', label: signal.signal_type, color: 0x888780 };
  const payload = signal.payload || {};
  const date = formatDateOnly(signal.signal_date);
  return {
    title: `${cfg.emoji} ${game.title}`,
    description: buildDescription(signal.signal_type, payload, stock),
    color: signal.priority === 'P0' ? cfg.color : 0x888780,
    fields,
    footer: {
      text: ['GameSignal', date, signal.priority].filter(Boolean).join(' • ')
    },
    timestamp: now.toISOString()
  };
}

// 상장사 정보 조회 (company_name이 없으면 null)
async function fetchStock(appId) {
  const { rows } = await pool.query(`
    SELECT ps.company_name, ps.stock_ticker, ps.exchange, ps.is_listed
    FROM games g
    LEFT JOIN publisher_stocks ps
      ON ps.developer_name = g.developer
      OR ps.developer_name = g.publisher
    WHERE g.app_id = $1
    LIMIT 1
  `, [appId]);
  return normalizeStock(rows[0]);
}

// 신호 알림 (P0 → ALERT 채널)
async function sendSignalAlert(signal, game) {
  if (signal.notified_at) return; // 중복 발송 방지
  const payload = signal.payload || {};
  const stock = await fetchStock(signal.app_id);
  const fields = await buildFields(signal.signal_type, payload, game, signal.app_id);
  const embed = buildSignalEmbed(signal, game, stock, fields);
  await sendDiscordMessage(process.env.DISCORD_WEBHOOK_ALERT, { embeds: [embed] });
  // notified_at 업데이트
  await pool.query(
    'UPDATE signals SET notified_at = NOW() WHERE signal_id = $1',
    [signal.signal_id]
  );
  // notifications_log 기록
  await pool.query(`
    INSERT INTO notifications_log
      (app_id, signal_id, notification_date, channel, recipient, status, payload)
    VALUES ($1, $2, CURRENT_DATE, 'discord', 'gamesignal-alerts', 'sent', $3)
    ON CONFLICT (app_id, notification_date, channel, recipient) DO NOTHING
  `, [signal.app_id, signal.signal_id, JSON.stringify(embed)]);
}
// 신호 타입별 설명 문구 — 키는 각 signalN.js가 emitSignal에 넣는 payload 기준
//   new_entry_mp    (signal1): rank, concurrent_users, genres, is_first_ever, last_seen_date, absent_days
//   new_entry_wl    (signal1): wishlist_rank, genres, is_first_ever, last_seen_date, absent_days
//     (last_seen_date·absent_days: 재진입이면 마지막 기록일·그 뒤 일수, 첫 진입이면 null. 12/04 이전 신호에는 없음)
//   traffic_revival (signal2): absent_days, ccu_pct, concurrent_users, baseline_ccu
//   wishlist_surge  (signal3): curr_rank, prev_rank, change, baseline_date
//   review_spike    (signal4): today_inc, avg7_inc, accel_x, pos_pct (review_pct는 더 이상 없음)
//   composite       (signal5): composite_types, signal_count
// 값이 비어 있으면 null/undefined를 찍지 않고 해당 부분을 생략한다.
// 재진입 문구: "**15일 만에 재진입** (마지막 기록 11/19)" — absent_days가 없으면 null(줄 생략)
function reentryLine(payload) {
  const days = fmtNum(payload.absent_days);
  if (!days) return null;
  const last = formatDateOnly(payload.last_seen_date);
  const [, m, d] = last ? last.split('-') : [];
  return `**${days}일 만에 재진입**${last ? ` (마지막 기록 ${Number(m)}/${Number(d)})` : ''}`;
}
function buildDescription(signalType, payload = {}, stock = null) {
  const lines = [];
  switch (signalType) {
    case 'new_entry_mp': {
      const badge = payload.is_first_ever ? '🆕 **[역대 첫 진입]**' : '🔄 **[재진입]**';
      const rank = fmtNum(payload.rank);
      lines.push(`${badge} Steam Most Played Top 100에 ${rank ? `**${rank}위**로 ` : ''}진입했습니다.`);
      if (!payload.is_first_ever) {
        const again = reentryLine(payload);
        if (again) lines.push(again);
      }
      const ccu = fmtNum(payload.concurrent_users);
      if (ccu) lines.push(`동시접속자 **${ccu}명** 기록.`);
      break;
    }
    case 'new_entry_wl': {
      const rank = fmtNum(payload.wishlist_rank);
      // is_first_ever가 명시적으로 false일 때만 재진입 (이전 신호 payload에는 이 키가 없음 → 기존 문구)
      if (payload.is_first_ever === false) {
        lines.push(`Steam Wishlist Top 50${rank ? ` **${rank}위**` : ''}에 다시 등장했습니다.`);
        const again = reentryLine(payload);
        if (again) lines.push(again);
      } else {
        lines.push(`Steam Wishlist Top 50${rank ? ` **${rank}위**` : ''}에 처음 등장했습니다.`);
      }
      break;
    }
    case 'traffic_revival': {
      const days = fmtNum(payload.absent_days);
      const pct = fmtNum(payload.ccu_pct);
      lines.push(days ? `**${days}일** 차트 이탈 후 오늘 복귀!` : '차트 이탈 후 오늘 복귀!');
      if (pct) lines.push(`7일 평균 대비 CCU **+${pct}%** 급반등.`);
      break;
    }
    case 'wishlist_surge':
      // 예: "31위→8위, +23계단 (기준 11/10)" — prev_rank가 없어도 null을 표기하지 않음
      lines.push(`위시리스트 순위 **${surgeLabel(payload)}** 급등!`);
      break;
    case 'review_spike': {
      // 예: "오늘 신규 리뷰 +1,234건 (평소 210.5건/일의 5.9배)\n긍정률 87.3%"
      const today = fmtNum(payload.today_inc);
      const avg = fmtNum(payload.avg7_inc);
      const accel = fmtNum(payload.accel_x);
      if (today) {
        const base = avg && accel ? ` (평소 ${avg}건/일의 **${accel}배**)` : '';
        lines.push(`오늘 신규 리뷰 **+${today}건**${base}`);
      } else {
        lines.push('신규 리뷰가 평소보다 크게 늘었습니다.');
      }
      const pos = fmtNum(payload.pos_pct);
      if (pos) lines.push(`긍정률 **${pos}%**`);
      break;
    }
    case 'composite': {
      const n = fmtNum(payload.signal_count);
      lines.push(n ? `**${n}개** 신호 동시 발동!` : '여러 신호 동시 발동!');
      if (Array.isArray(payload.composite_types) && payload.composite_types.length) {
        lines.push(payload.composite_types.join(' + '));
      }
      lines.push('', '⚠️ 투자 판단 전 추가 검토를 권장합니다.');
      break;
    }
    default:
      lines.push('신호가 감지됐습니다.');
  }
  let desc = lines.join('\n');
  if (stock?.company_name) {
    if (stock.is_listed && stock.stock_ticker) {
      const exch = stock.exchange ? ` · ${stock.exchange}` : '';
      desc += `\n\n📊 **${stock.company_name}** (${stock.stock_ticker}${exch})`;
    } else if (!stock.is_listed) {
      desc += `\n\n🔒 **${stock.company_name}** · 비상장사`;
    }
  }
  return desc;
}
// 신호 타입별 필드
async function buildFields(signalType, payload, game, appId) {
  const fields = [];
  if (game.genres?.length > 0) {
    fields.push({ name: '장르', value: game.genres.slice(0, 3).join(', '), inline: true });
  }
  if (payload.concurrent_users) {
    fields.push({ name: 'CCU', value: payload.concurrent_users.toLocaleString() + '명', inline: true });
  }
  // YouTube 감성 분석 결과 조회
  const { rows: ytRows } = await pool.query(`
    SELECT positive_pct, neutral_pct, negative_pct, video_url
    FROM youtube_sentiment
    WHERE app_id = $1 AND analysis_date = CURRENT_DATE
    LIMIT 1
  `, [appId]);
  if (ytRows[0]?.positive_pct) {
    const yt = ytRows[0];
    fields.push({
      name: '🎬 YouTube 댓글 반응',
      value: `긍정 ${yt.positive_pct}% / 중립 ${yt.neutral_pct}% / 부정 ${yt.negative_pct}%\n[영상 보기](${yt.video_url})`,
      inline: false
    });
  }
  return fields;
}
// 파이프라인 완료 알림
async function sendPipelineSuccess(stats) {
  const embed = {
    title: '✅ GameSignal 파이프라인 완료',
    color: 0x3de87a,
    fields: [
      { name: '수집 게임', value: `${stats.games}개`, inline: true },
      { name: '감지 신호', value: `${stats.signals}개`, inline: true },
      { name: '소요 시간', value: `${stats.duration}초`, inline: true },
    ],
    footer: { text: `GameSignal • ${new Date().toLocaleDateString('ko-KR')} 배치 완료` },
    timestamp: new Date().toISOString()
  };
  await sendDiscordMessage(process.env.DISCORD_WEBHOOK_PIPELINE, { embeds: [embed] });
}
// 파이프라인 실패 알림
async function sendPipelineAlert(source, errorMessage) {
  const embed = {
    title: '🚨 GameSignal 파이프라인 오류',
    description: `**소스:** ${source}\n**에러:** ${errorMessage}`,
    color: 0xe24b4a,
    footer: { text: 'GameSignal • 즉시 확인 필요' },
    timestamp: new Date().toISOString()
  };
  await sendDiscordMessage(process.env.DISCORD_WEBHOOK_ALERT, { embeds: [embed] });
}
// 파이프라인 경고 (실패는 아님 — 노란색) — embed는 호출 측에서 구성 (예: sourceAnomaly.buildSourceWarningEmbed)
async function sendPipelineWarning(embed) {
  await sendDiscordMessage(process.env.DISCORD_WEBHOOK_ALERT, { embeds: [{ ...embed, timestamp: new Date().toISOString() }] });
}
module.exports = {
  sendSignalAlert, sendPipelineSuccess, sendPipelineAlert, sendPipelineWarning,
  buildDescription, buildSignalEmbed, buildFields, fetchStock, formatDateOnly, normalizeStock,
};
