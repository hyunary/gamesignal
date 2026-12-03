#!/bin/bash
# Mac Mini 정시 실행 요청 — launchd가 매일 정해진 시각에 호출 (GitHub 예약 cron 지연 대응)
#
#   trigger.sh [--dry-run] <owner/repo> <workflow-file>
#   예) trigger.sh hyunary/gamesignal pipeline.yml
#       trigger.sh --dry-run hyunary/noisecatcher-news-pipeline daily-news.yml
#
# - gh workflow run 으로 실행 요청 (workflow_dispatch → 워크플로의 '건너뛰기' 판정과 무관하게 항상 실행)
# - 결과를 ~/Library/Logs/gamesignal-trigger.log 에 KST 시각과 함께 기록
# - 실패하면 RETRY_DELAY초 뒤 1회 재시도, 그래도 실패하면 Discord 알림
#   (DISCORD_WEBHOOK_ALERT는 ~/gamesignal/.env 에서 읽음 — 값은 출력·기록하지 않음)
# - --dry-run: 실제 요청·알림 없이 실행할 명령과 설정 상태만 기록
#
# macOS 기본 bash 3.2에서 동작하도록 작성 (연관 배열·${var,,} 등 미사용)
# 테스트·설정용 환경변수: GH_BIN, TRIGGER_LOG, ENV_FILE, RETRY_DELAY, REF
set -u

DRY_RUN=0
if [ "${1:-}" = "--dry-run" ]; then DRY_RUN=1; shift; fi
REPO="${1:-}"
WORKFLOW="${2:-}"
if [ -z "$REPO" ] || [ -z "$WORKFLOW" ]; then
  echo "사용법: $0 [--dry-run] <owner/repo> <workflow-file>" >&2
  exit 2
fi

GH_BIN="${GH_BIN:-/opt/homebrew/bin/gh}"
LOG_FILE="${TRIGGER_LOG:-$HOME/Library/Logs/gamesignal-trigger.log}"
ENV_FILE="${ENV_FILE:-$HOME/gamesignal/.env}"
RETRY_DELAY="${RETRY_DELAY:-60}"
REF="${REF:-main}"

# 로그 한 줄: "2026-12-03 06:00:01 KST [owner/repo pipeline.yml] 메시지"
log() {
  mkdir -p "$(dirname "$LOG_FILE")"
  line="$(TZ=Asia/Seoul date '+%Y-%m-%d %H:%M:%S') KST [$REPO $WORKFLOW] $*"
  echo "$line" >> "$LOG_FILE"
  echo "$line"
}

# 한 줄로 줄이고 길이 제한 (gh 오류 메시지 기록용)
oneline() { tr '\n\r' '  ' | cut -c1-300; }

# .env에서 DISCORD_WEBHOOK_ALERT 읽기 — 따옴표·공백·줄바꿈 제거, 값은 어디에도 출력하지 않음
read_webhook() {
  [ -f "$ENV_FILE" ] || return 0
  grep -E '^[[:space:]]*(export[[:space:]]+)?DISCORD_WEBHOOK_ALERT=' "$ENV_FILE" | tail -1 \
    | sed -E 's/^[^=]*=//' | tr -d "\"'" | tr -d '[:space:]'
}

# Discord 알림 (본문에 오류 원문을 넣지 않음 — JSON 이스케이프·민감정보 방지, 자세한 내용은 로그 파일)
send_alert() {
  webhook="$(read_webhook)"
  if [ -z "$webhook" ]; then
    log "⚠️ Discord 알림 생략: $ENV_FILE 에 DISCORD_WEBHOOK_ALERT 없음"
    return 0
  fi
  payload="{\"embeds\":[{\"title\":\"🚨 Mac Mini 실행 요청 실패\",\"description\":\"$REPO / $WORKFLOW 실행 요청이 2회 실패했습니다.\\n로그: ~/Library/Logs/gamesignal-trigger.log\",\"color\":14889515}]}"
  if curl -sS --fail --max-time 20 -o /dev/null -H "Content-Type: application/json" -d "$payload" "$webhook" 2>/dev/null; then
    log "Discord 알림 전송"
  else
    log "⚠️ Discord 알림 전송 실패"
  fi
}

CMD_DESC="$GH_BIN workflow run $WORKFLOW -R $REPO --ref $REF"

if [ "$DRY_RUN" -eq 1 ]; then
  log "[DRY-RUN] 실행할 명령: $CMD_DESC"
  if [ -x "$GH_BIN" ]; then log "[DRY-RUN] gh 실행 파일 확인: 있음"; else log "[DRY-RUN] ⚠️ gh 실행 파일 없음: $GH_BIN"; fi
  if [ -n "$(read_webhook)" ]; then log "[DRY-RUN] Discord 알림 웹훅: 설정됨"; else log "[DRY-RUN] ⚠️ Discord 알림 웹훅: 없음 ($ENV_FILE)"; fi
  log "[DRY-RUN] 실제 요청·알림 없음"
  exit 0
fi

attempt=1
while [ "$attempt" -le 2 ]; do
  if out="$("$GH_BIN" workflow run "$WORKFLOW" -R "$REPO" --ref "$REF" 2>&1)"; then
    log "✅ 실행 요청 성공 (시도 $attempt): $(printf '%s' "$out" | oneline)"
    exit 0
  fi
  log "❌ 실행 요청 실패 (시도 $attempt): $(printf '%s' "$out" | oneline)"
  if [ "$attempt" -eq 1 ]; then
    log "${RETRY_DELAY}초 뒤 1회 재시도"
    sleep "$RETRY_DELAY"
  fi
  attempt=$((attempt + 1))
done

send_alert
exit 1
