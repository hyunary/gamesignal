# Mac Mini 정시 실행 요청 (launchd)

GitHub 예약 실행(cron)이 자주 4~20시간 늦게 시작됩니다. 11/23~11/30은 4~8시간, 12/1은 약 13시간 늦었고, 12/2 cron은 12/3 01:40 KST에야 시작돼 KST 12/02 실행이 빠졌습니다.
그래서 **Mac Mini가 정시에 `gh workflow run`으로 실행을 요청**하는 것을 주 경로로 삼고, GitHub cron은 예비로 남깁니다.

| 작업 (launchd Label) | 시각 (KST) | 요청 대상 |
|---|---|---|
| `com.hyunary.gamesignal.daily-trigger` | 매일 06:00 | `hyunary/gamesignal` · `pipeline.yml` |
| `com.hyunary.news.daily-trigger` | 매일 08:00 | `hyunary/noisecatcher-news-pipeline` · `daily-news.yml` |

중복 실행은 두 워크플로가 막습니다. cron(예약) 실행은 첫 job에서 **오늘(KST 00:00 이후) main에서 이미 성공한 전체 실행**이 있는지 확인하고, 있으면 나머지를 건너뛴 채 성공으로 끝납니다. `concurrency` 그룹이 있어 앞 실행이 아직 도는 중이면 cron은 대기했다가 그 결과를 보고 건너뜁니다. 또 cron 실행이 **예정 시각 이전**(gamesignal 06:00, 뉴스 08:00 KST 전)에 시작하면 전날 cron이 자정을 넘겨 늦게 도는 것으로 보고 건너뜁니다(워크플로 env `SCHEDULED_HOUR_KST`). 수동·Mac Mini 요청(workflow_dispatch)은 이 확인 없이 항상 실행됩니다.

## 파일
- `trigger.sh` — 실행 요청 스크립트
  - 실패하면 60초 뒤 1회 재시도하고, 그래도 실패하면 Discord에 알립니다(`~/gamesignal/.env`의 `DISCORD_WEBHOOK_ALERT`, 값은 출력하지 않음).
  - `--dry-run`을 붙이면 실제 요청 없이 실행할 명령과 설정 상태만 확인합니다.
- `com.hyunary.*.plist` — launchd 템플릿(경로는 install.sh가 채움)
- `install.sh` / `uninstall.sh` — 설치·해제(둘 다 `--dry-run` 지원)

## 사전 확인
```bash
date +%Z                      # KST 여야 함 (launchd 시각은 Mac 로컬 시간대 기준)
/opt/homebrew/bin/gh auth status   # gh 로그인 상태
grep -c '^DISCORD_WEBHOOK_ALERT=' ~/gamesignal/.env   # 1 이면 알림 설정됨 (값은 출력하지 않음)
```

## 설치
```bash
cd ~/gamesignal && git switch main && git pull --ff-only
bash ops/macmini/install.sh --dry-run    # 만들 plist 확인
bash ops/macmini/install.sh              # 설치·load
```
설치하면 `trigger.sh`가 `~/.gamesignal-ops/`로 복사되고, plist는 그 복사본을 실행합니다. 그래서 `~/gamesignal`에서 브랜치를 바꿔 둬도 정시 실행에는 영향이 없습니다. `trigger.sh`를 고친 뒤에는 `install.sh`를 다시 실행해 복사본을 갱신하세요.

## 확인
```bash
# 요청 없이 명령·설정만 확인
bash ~/.gamesignal-ops/trigger.sh --dry-run hyunary/gamesignal pipeline.yml

# 등록 상태
launchctl print gui/$(id -u)/com.hyunary.gamesignal.daily-trigger | grep -E 'state|runs|last exit'

# 지금 한 번 실제로 실행해 보기 (워크플로가 바로 실행됨 — 필요할 때만)
launchctl kickstart gui/$(id -u)/com.hyunary.gamesignal.daily-trigger

# 로그
tail -n 20 ~/Library/Logs/gamesignal-trigger.log          # 요청 결과 (KST 시각)
tail -n 20 ~/Library/Logs/gamesignal-trigger.launchd.log  # launchd 표준 출력·오류
```

## 해제
```bash
bash ~/gamesignal/ops/macmini/uninstall.sh
```
해제해도 GitHub cron은 그대로 남아 있어, 늦더라도 매일 실행됩니다.

## 동작 메모
- Mac이 **잠자기** 중이었으면 깨어날 때 실행됩니다. **전원이 꺼져** 있었으면 실행되지 않고, 그날은 GitHub cron이 예비로 돕니다. 단, 그 cron마저 자정을 넘겨 시작하면 건너뛰므로 그날 실행은 빠집니다(필요하면 수동 실행).
- Mac Mini 요청 실행이 **실패**하면 그날 cron은 건너뛰지 않고 다시 실행됩니다(성공한 실행만 셈).
- 일부 단계만 돌린 수동 실행(`steps: reviews`)이나 뉴스의 `check-model` 실행은 실행 이름이 달라서 "오늘 성공"으로 세지 않습니다.
