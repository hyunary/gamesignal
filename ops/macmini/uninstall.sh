#!/bin/bash
# launchd 실행 요청 작업 해제 — unload 후 ~/Library/LaunchAgents 의 plist 삭제
#
#   bash ops/macmini/uninstall.sh            해제
#   bash ops/macmini/uninstall.sh --dry-run  할 일만 출력
# 해제 후에도 GitHub 예약 cron은 그대로 남아 있음 (늦더라도 매일 실행)
set -u

DRY_RUN=0
[ "${1:-}" = "--dry-run" ] && DRY_RUN=1

AGENTS="$HOME/Library/LaunchAgents"
LABELS="com.hyunary.gamesignal.daily-trigger com.hyunary.news.daily-trigger"
DOMAIN="gui/$(id -u)"

for label in $LABELS; do
  dst="$AGENTS/$label.plist"
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "[DRY-RUN] launchctl bootout $DOMAIN/$label ; rm $dst"
    continue
  fi
  launchctl bootout "$DOMAIN/$label" 2>/dev/null && echo "unload: $label" || echo "이미 unload 상태: $label"
  if [ -f "$dst" ]; then rm "$dst" && echo "삭제: $dst"; fi
done

# install.sh가 복사해 둔 trigger.sh 삭제 (로그 ~/Library/Logs/gamesignal-trigger*.log 는 남김)
OPS_DIR="$HOME/.gamesignal-ops"
if [ "$DRY_RUN" -eq 1 ]; then
  echo "[DRY-RUN] rm -r $OPS_DIR"
elif [ -d "$OPS_DIR" ]; then
  rm -r "$OPS_DIR" && echo "삭제: $OPS_DIR"
fi
