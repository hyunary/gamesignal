#!/usr/bin/env bash
# 예약(schedule) 실행 중복 방지 — 아래 둘 중 하나면 skip=true
#   1) KST 예정 시각 이전(00:00 ~ SCHEDULED_HOUR_KST 직전)에 시작: 전날 cron이 자정을 넘겨 늦게 도는 것
#      (그날 몫은 예정 시각에 Mac Mini 요청·그날 cron이 따로 돌므로 여기서 돌면 같은 날 두 번이 됨)
#   2) 오늘(KST 00:00~23:59:59) 이미 성공한 '전체' 실행이 있음
#
# GitHub 예약(cron)이 수 시간 늦게 도는 일이 잦아, Mac Mini가 정시에 workflow_dispatch로 실행을 요청하고
# cron은 예비로 남긴다. cron이 늦게 돌 때 같은 날 두 번 돌지 않게 한다.
# 두 레포(gamesignal, noisecatcher-news-pipeline)에 같은 파일을 둔다 — 고칠 때 둘 다 같이 수정.
#
# 입력(env)
#   EVENT_NAME      github.event_name — schedule일 때만 검사, 그 외(workflow_dispatch 등)는 항상 실행
#   REPO            owner/repo
#   WORKFLOW_FILE   예: pipeline.yml
#   BRANCH          기본 브랜치 (기능 브랜치의 확인 실행은 세지 않음)
#   FULL_RUN_TITLE  전체 실행의 run-name (부분 실행 steps≠all, check-model 등은 다른 이름이라 세지 않음)
#   SCHEDULED_HOUR_KST  cron 예정 시각(KST 시, 0~23). 비었거나 잘못된 값이면 1) 판정은 생략(경고)
#   NOW_UTC         (테스트용) 현재 시각 ISO, 기본 실제 현재 시각
#   GITHUB_OUTPUT   결과 skip=true|false 를 기록할 파일 (없으면 stdout만)
# 조회 실패 시에는 건너뛰지 않고 실행 (예비 실행이 막히는 것보다 중복이 낫다)
set -u

emit() {  # skip 값 기록
  if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "skip=$1" >> "$GITHUB_OUTPUT"; fi
  echo "skip=$1"
}

if [ "${EVENT_NAME:-}" != "schedule" ]; then
  echo "이벤트 ${EVENT_NAME:-?} — 예약 실행이 아니므로 항상 실행"
  emit false
  exit 0
fi

now="${NOW_UTC:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"
kst_date=$(TZ=Asia/Seoul date -d "$now" +%Y-%m-%d) || { echo "::warning::현재 시각 해석 실패 — 실행"; emit false; exit 0; }
# KST 하루 = [00:00:00, 23:59:59] → UTC 범위 (GitHub created 범위 a..b 는 양끝 포함)
since=$(date -u -d "$kst_date 00:00:00 +0900" +%Y-%m-%dT%H:%M:%SZ)
until=$(date -u -d "$kst_date 23:59:59 +0900" +%Y-%m-%dT%H:%M:%SZ)

# 1) 예정 시각 이전 시작 → 전날 cron이 늦게 도는 것
sched="${SCHEDULED_HOUR_KST:-}"
if [ -z "$sched" ]; then
  echo "::warning::SCHEDULED_HOUR_KST 없음 — 자정 넘은 cron 판정 생략"
elif ! [[ "$sched" =~ ^[0-9]{1,2}$ ]] || [ "$((10#$sched))" -gt 23 ]; then
  echo "::warning::SCHEDULED_HOUR_KST 값이 잘못됨($sched) — 자정 넘은 cron 판정 생략"
else
  kst_hm=$(TZ=Asia/Seoul date -d "$now" +%H:%M)
  kst_hour=$((10#${kst_hm%%:*}))
  if [ "$kst_hour" -lt "$((10#$sched))" ]; then
    prev_date=$(date -d "$kst_date -1 day" +%Y-%m-%d)
    printf '::notice::KST %s %s 시작 — 예정 시각(%02d:00) 이전이라 전날(KST %s) 예약 실행이 늦게 도는 것으로 보고 건너뜁니다\n' \
      "$kst_date" "$kst_hm" "$((10#$sched))" "$prev_date"
    emit true
    exit 0
  fi
fi

# 2) 오늘 이미 성공한 전체 실행
echo "KST 기준일 $kst_date (UTC $since..$until 에 생성된 성공 실행 조회 · 브랜치 $BRANCH · 이름 \"$FULL_RUN_TITLE\")"

if ! json=$(gh api "repos/$REPO/actions/workflows/$WORKFLOW_FILE/runs?status=success&branch=$BRANCH&created=$since..$until&per_page=50" 2>/dev/null); then
  echo "::warning::오늘 성공 실행 조회 실패 — 건너뛰지 않고 실행"
  emit false
  exit 0
fi

count=$(printf '%s' "$json" | jq --arg t "$FULL_RUN_TITLE" '[.workflow_runs[]? | select(.display_title == $t)] | length' 2>/dev/null) || count=""
if [ -z "$count" ]; then
  echo "::warning::조회 결과 해석 실패 — 건너뛰지 않고 실행"
  emit false
  exit 0
fi

if [ "$count" -gt 0 ]; then
  first=$(printf '%s' "$json" | jq -r --arg t "$FULL_RUN_TITLE" '[.workflow_runs[] | select(.display_title == $t)][0] | "\(.event) 실행 #\(.run_number) (\(.created_at))"')
  echo "::notice::오늘(KST $kst_date) 이미 성공한 실행이 있어 예약 실행을 건너뜁니다: $first"
  emit true
else
  echo "오늘(KST $kst_date) 성공한 전체 실행 없음 — 실행"
  emit false
fi
