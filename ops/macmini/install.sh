#!/bin/bash
# launchd 실행 요청 작업 설치 — plist 템플릿의 경로를 채워 ~/Library/LaunchAgents 에 복사하고 load
#
#   bash ops/macmini/install.sh            설치(이미 있으면 교체)
#   bash ops/macmini/install.sh --dry-run  만들 plist 경로·내용 확인만 (복사·load 없음)
set -u

DRY_RUN=0
[ "${1:-}" = "--dry-run" ] && DRY_RUN=1

DIR="$(cd "$(dirname "$0")" && pwd)"
# trigger.sh는 저장소 밖 고정 위치로 복사해 사용 — ~/gamesignal에서 브랜치를 바꿔 둔 상태여도
# 정시 실행이 영향받지 않게. trigger.sh를 고친 뒤에는 install.sh를 다시 실행해 갱신.
OPS_DIR="$HOME/.gamesignal-ops"
TRIGGER="$OPS_DIR/trigger.sh"
AGENTS="$HOME/Library/LaunchAgents"
LOG_DIR="$HOME/Library/Logs"
LABELS="com.hyunary.gamesignal.daily-trigger com.hyunary.news.daily-trigger"
DOMAIN="gui/$(id -u)"

# StartCalendarInterval은 Mac 로컬 시간대 기준 — KST가 아니면 다른 시각에 실행됨
TZNAME="$(date +%Z)"
if [ "$TZNAME" != "KST" ]; then
  echo "⚠️ 이 Mac의 시간대가 KST가 아닙니다 ($TZNAME). 시스템 설정 > 일반 > 날짜와 시간에서 서울로 맞춘 뒤 다시 실행하세요."
  [ "$DRY_RUN" -eq 1 ] || exit 1
fi
[ -x /opt/homebrew/bin/gh ] || echo "⚠️ /opt/homebrew/bin/gh 없음 — brew install gh && gh auth login 필요"
if [ "$DRY_RUN" -eq 1 ]; then
  echo "[DRY-RUN] 복사 예정: $DIR/trigger.sh → $TRIGGER"
else
  mkdir -p "$OPS_DIR"
  cp "$DIR/trigger.sh" "$TRIGGER" && chmod +x "$TRIGGER" && echo "✅ 복사: $TRIGGER"
fi

for label in $LABELS; do
  src="$DIR/$label.plist"
  dst="$AGENTS/$label.plist"
  rendered="$(sed -e "s#__TRIGGER__#$TRIGGER#g" -e "s#__LOG_DIR__#$LOG_DIR#g" "$src")"
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "── [DRY-RUN] $dst"
    printf '%s\n' "$rendered" | grep -E '<string>|<integer>'
    continue
  fi
  mkdir -p "$AGENTS" "$LOG_DIR"
  printf '%s\n' "$rendered" > "$dst"
  plutil -lint "$dst" >/dev/null || { echo "❌ plist 형식 오류: $dst"; exit 1; }
  launchctl bootout "$DOMAIN/$label" 2>/dev/null   # 이미 load돼 있으면 내림 (교체)
  launchctl bootstrap "$DOMAIN" "$dst" && echo "✅ 설치·load: $label"
done

[ "$DRY_RUN" -eq 1 ] && { echo "[DRY-RUN] 복사·load 없음"; exit 0; }
echo
echo "확인: launchctl print $DOMAIN/com.hyunary.gamesignal.daily-trigger | grep -E 'state|runs'"
echo "로그: tail -f $LOG_DIR/gamesignal-trigger.log"
