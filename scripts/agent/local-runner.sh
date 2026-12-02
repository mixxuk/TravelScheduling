#!/bin/bash
# Mac 러너: 한 번 실행에 한 가지 일만 하고 끝난다. launchd가 1시간마다 실행한다.
#
#   0) 필수 검사를 마친 PR은 Codex CLI로 리뷰하고 agent-verdict에 판정을 제출한다.
#   1) Codex가 만든 열린 작업 PR에 아직 반영하지 않은 자동 피드백이 있으면 → Codex CLI로 수정 후 푸시
#   2) 작업 PR이 없고 Codex 담당 작업 이슈(agent-task, owner-claude 아님)가 있으면 → Codex CLI로 구현, 브랜치 푸시, PR 생성
#      실패하면 게시를 중단한다. 이전 버전의 wip 브랜치는 이어서 작업할 수 있다.
#   3) 그 밖에는 아무것도 하지 않음 (리뷰 대기 중이거나 할 작업 없음)
#
# 테스트와 판정·머지는 GitHub Actions(agent-review, agent-verdict)가 한다.
# Codex 사용 한도에 걸리면 이번 실행은 실패하고, 다음 실행에서 다시 시도한다.
#
# 환경 변수
#   AGENT_WORKDIR  러너 전용 클론 위치 (기본: ~/agent-work/TravelScheduling). 이 폴더에서 직접 작업하지 말 것.
#   AGENT_REPO     기본: mixxuk/TravelScheduling
#   CODEX_MODEL    지정하면 .github/agent/models.json보다 우선 (보통 비워 둔다)
#
# macOS 기본 bash(3.2)에서 동작하도록 작성했다. 스크립트가 실행 중에 git pull로 바뀌어도
# 안전하도록 전체를 main 함수 안에 두고 마지막에 호출한다.

main() {
  set -euo pipefail

  REPO="${AGENT_REPO:-mixxuk/TravelScheduling}"   # 함수들에서 쓰므로 전역
  local WORKDIR="${AGENT_WORKDIR:-$HOME/agent-work/TravelScheduling}"
  LOCK="${WORKDIR}.lock"   # EXIT trap에서 쓰므로 전역
  FAILFILE="${WORKDIR}.codex-failures"   # Codex 연속 실패 횟수 (전역)
  local PROTECTED='^(\.github/|AGENTS\.md$|CLAUDE\.md$|docs/requirements\.md$|docs/tasks\.md$|scripts/agent/)'

  log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"; }

  # 동시 실행 방지
  mkdir -p "$(dirname "$WORKDIR")"
  # 비정상 종료로 남은 잠금(3시간 초과)은 지운다
  if [ -d "$LOCK" ] && [ -n "$(find "$LOCK" -maxdepth 0 -mmin +180 2>/dev/null)" ]; then
    log "오래된 잠금을 지움: $LOCK"; rmdir "$LOCK" 2>/dev/null || true
  fi
  if ! mkdir "$LOCK" 2>/dev/null; then
    log "이전 실행이 아직 진행 중이라 건너뜀 ($LOCK)"
    return 0
  fi
  # 임시 파일은 정규화된 경로의 임시 폴더에 둔다 (codex는 '..'이 들어간 경로를 거부함)
  TMPD=$(mktemp -d "${TMPDIR:-/tmp}/travelscheduling-agent.XXXXXX")
  TMPD=$(cd "$TMPD" && pwd -P)
  trap 'rm -rf "$TMPD"; rmdir "$LOCK" 2>/dev/null || true' EXIT

  local c
  for c in git gh node npm codex; do
    command -v "$c" >/dev/null 2>&1 || { log "필요한 명령이 없음: $c"; return 1; }
  done

  # 일시중단·실행 주체 확인
  if [ "$(gh issue list -R "$REPO" --label agent-paused --state open --json number --jq length)" != 0 ]; then
    log "agent-paused 이슈가 열려 있어 쉼"; return 0
  fi
  local executor
  executor=$(gh variable get AGENT_EXECUTOR -R "$REPO" 2>/dev/null || echo local)

  # 러너 전용 클론 준비
  if [ ! -d "$WORKDIR/.git" ]; then
    mkdir -p "$(dirname "$WORKDIR")"
    gh repo clone "$REPO" "$WORKDIR"
  fi
  cd "$WORKDIR"
  git fetch -q --prune origin
  git reset -q --hard
  git clean -qfd

  # 라벨은 검색에만 사용한다. 검사를 끝낸 Actions 실행이 있어야 리뷰를 시작한다.
  local rpr review_run review_head
  for rpr in $(gh pr list -R "$REPO" --state open --base develop --label needs-codex-review --json number --jq 'sort_by(.number) | .[].number'); do
    review_head=$(gh pr view "$rpr" -R "$REPO" --json headRefOid --jq .headRefOid)
    review_run=$(review_run_for "$rpr" "$review_head")
    if [ -n "$review_run" ]; then
      review_pr "$rpr" "$review_head" "$review_run"
      return $?
    fi
    log "PR #$rpr 의 현재 커밋에 완료된 리뷰 요청 기록이 없음"
  done
  if [ "$executor" = cloud ]; then
    log "AGENT_EXECUTOR=cloud: 구현·수정은 cloud에서 진행"; return 0
  fi

  # develop의 담당과 단일 작업 이슈가 일치하는 경우에만 구현·수정한다.
  git show origin/develop:.github/agent/tasks.mjs > "$TMPD/tasks.mjs"
  local target itask issue pr reviewed_head=""
  target=$(writer_target)
  if [ -z "$target" ]; then log "Codex가 쓸 수 있는 단일 작업이 없음"; return 0; fi
  read -r itask issue pr <<<"$target"
  git show origin/develop:.github/agent/check-pr.mjs > "$TMPD/check-pr.mjs"
  git show origin/develop:.github/agent/check-required.sh > "$TMPD/check-required.sh"

  if [ "$pr" != "-" ]; then
    local fb_at head_at branch task="$itask"
    fb_at=$(gh pr view "$pr" -R "$REPO" --json comments --jq '[.comments[] | select(.body | contains("<!-- agent-feedback"))] | last | .createdAt // empty')
    head_at=$(gh pr view "$pr" -R "$REPO" --json commits --jq '.commits | last | .committedDate')
    if [ -z "$fb_at" ] || [[ "$fb_at" < "$head_at" ]]; then
      log "PR #$pr 는 리뷰 대기 중 (새 피드백 없음)"; return 0
    fi
    branch=$(gh pr view "$pr" -R "$REPO" --json headRefName --jq .headRefName)
    reviewed_head=$(git rev-parse "origin/$branch")
    node "$TMPD/check-pr.mjs" "$REPO" "$pr" "$reviewed_head" gpt
    log "수정 모드: PR #$pr ($task), 브랜치 $branch"

    git checkout -q -B "$branch" "origin/$branch"
    # 동시에 진행된 다른 작업을 반영한다. 충돌이 나면 충돌 표시를 남겨 Codex가 해결한다
    local merge_note=""
    if ! git merge -q --no-ff --no-commit origin/develop >/dev/null 2>&1; then
      merge_note="develop을 이 브랜치에 병합했고 충돌이 있다. 충돌 표시(<<<<<<<, =======, >>>>>>>)가 있는 파일을 먼저 해결하라(양쪽 변경의 의도를 모두 유지)."
      log "develop 병합 충돌, Codex가 해결"
    fi
    install_deps
    local prompt="$TMPD/prompt.md"
    {
      echo "# 수정 지시: PR #$pr ($task)"
      echo
      echo "너는 이 저장소의 구현 담당(gpt)이다. 현재 체크아웃된 브랜치가 PR #$pr 의 브랜치다."
      echo "AGENTS.md와 docs/requirements.md를 참고해서, 아래 자동 리뷰 피드백을 확인하고 해결하라."
      echo "- 지적이 타당하면 고치고, 타당하지 않다고 판단하면 고치지 말고 최종 메시지에 근거를 적어라."
      echo "- 피드백과 무관한 변경은 하지 마라."
      if [ -n "$merge_note" ]; then echo "- $merge_note"; fi
      echo "- git commit/push는 하지 마라. 스크립트가 한다."
      echo "- 수정 후 npm run lint, npm run typecheck, npm run build, npm test 를 실행해 확인하라."
      echo "- 보호 파일(.github/**, AGENTS.md, CLAUDE.md, docs/requirements.md, docs/tasks.md, scripts/agent/**)은 수정하지 마라."
      echo "- AGENTS.md의 \"작업 원칙\"을 따르고, 최종 메시지는 \"PR 설명(완료 보고) 형식\"으로 PR 전체에 대한 최신 보고를 작성하라(PR 설명을 이 메시지로 교체한다)."
      echo
      echo "## 자동 피드백"
      echo
      gh pr view "$pr" -R "$REPO" --json comments --jq '[.comments[] | select(.body | contains("<!-- agent-feedback"))] | last | .body'
    } > "$prompt"

    local msg="$TMPD/msg.md"
    run_codex "$prompt" "$msg" "$task" || { rm -f "$prompt"; return 1; }
    rm -f "$prompt"
    stage_changes
    if git diff --cached --quiet && [ ! -f .git/MERGE_HEAD ] && [ "$(git rev-parse HEAD)" = "$reviewed_head" ]; then
      log "변경 없음. Codex 메시지를 PR에 남김"
      { echo "**Mac 러너: 변경 없이 종료**"; echo; cat "$msg" 2>/dev/null; } | gh pr comment "$pr" -R "$REPO" --body-file -
      rm -f "$msg"; return 0
    fi
    check_and_commit "$task: 리뷰 피드백 반영"
    verify_target
    git push -q origin "HEAD:$branch"
    { echo "**Mac 러너: 피드백 반영 후 푸시**"; echo; cat "$msg" 2>/dev/null; } | gh pr comment "$pr" -R "$REPO" --body-file -
    # PR 설명도 최신 보고로 바꾼다(리뷰어가 PR 설명을 작성자의 주장으로 읽기 때문)
    if [ -s "$msg" ]; then gh pr edit "$pr" -R "$REPO" --body-file "$msg" >/dev/null || true; fi
    rm -f "$msg"
    log "PR #$pr 에 수정 푸시 완료"
    return 0
  fi

  # 2) 구현 모드: 작업표에서 배정한 작업에 아직 PR이 없을 때
  local ititle ibranch
  ititle=$(gh issue view "$issue" -R "$REPO" --json title --jq .title)
  ibranch="$(echo "$itask" | tr 'A-Z' 'a-z')-local"
  log "구현 모드: 이슈 #$issue ($ititle), 브랜치 $ibranch"

  # 이전 실행이 중단되며 남긴 작업이 있으면 가장 최근 것에서 이어서 한다
  local wip wip_note=""
  wip=$(git for-each-ref --format='%(refname:short)' "refs/remotes/origin/wip/$(echo "$itask" | tr 'A-Z' 'a-z')-*" | sort -V | tail -1)
  if [ -n "$wip" ]; then
    log "이전 중단 작업($wip)에서 이어서 함"
    git checkout -q -B "$ibranch" "$wip"
    wip_note="- 이전 실행이 끝나기 전에 중단되어(사용 한도 등) 그때까지의 변경을 커밋해 두었고, 지금 그 커밋 위에서 시작한다(git log origin/develop..HEAD, git diff origin/develop 로 확인). 처음부터 다시 만들지 말고 이미 한 작업을 확인해 남은 부분을 마무리하라. 미완성이거나 충돌 표시(<<<<<<<)가 남아 있을 수 있으니 확인하라."
    if ! git merge -q --no-ff --no-commit origin/develop >/dev/null 2>&1; then
      wip_note="$wip_note develop을 병합했고 충돌이 있다. 충돌 표시가 있는 파일을 먼저 해결하라(양쪽 변경의 의도를 모두 유지)."
      log "develop 병합 충돌, Codex가 해결"
    fi
  else
    git checkout -q -B "$ibranch" origin/develop
  fi
  install_deps
  local iprompt="$TMPD/prompt.md"
  {
    echo "# 실행 환경 안내 (Mac 러너)"
    if [ -n "$wip" ]; then echo "- 현재 브랜치는 이전 중단 작업($wip)에서 만든 $ibranch 이다."; else echo "- 현재 브랜치는 develop에서 새로 만든 $ibranch 이다."; fi
    if [ -n "$wip_note" ]; then echo "$wip_note"; fi
    echo "- git commit/push와 PR 생성은 하지 마라. 스크립트가 한다. PR 제목은 스크립트가 '$ititle'로 붙인다."
    echo "- 인터넷 접근이 가능하다. 새 패키지는 npm install로 설치해 package-lock.json을 갱신하라."
    echo "- 완료 전에 npm run lint, npm run typecheck, npm run build, npm test 를 실행해 통과를 확인하라."
    echo "- DB 테스트를 포함한 필수 검사를 실행할 수 없으면 게시를 중단한다."
    echo "- scripts/agent/** 도 보호 파일이다."
    echo
    gh issue view "$issue" -R "$REPO" --json body --jq .body
  } > "$iprompt"

  local imsg="$TMPD/msg.md"
  run_codex "$iprompt" "$imsg" "$itask" || return 1
  rm -f "$iprompt"
  stage_changes
  if git diff --cached --quiet && [ ! -f .git/MERGE_HEAD ] && [ -z "$wip" ]; then
    log "Codex가 변경을 만들지 못함"
    { echo "**Mac 러너: 변경 없이 종료.** 다음 실행에서 다시 시도합니다. 계속 반복되면 사람이 확인해 주세요."; echo; cat "$imsg" 2>/dev/null; } | gh issue comment "$issue" -R "$REPO" --body-file -
    rm -f "$imsg"; return 0
  fi
  # 강제 푸시는 쓰지 않는다. 같은 이름의 브랜치가 이미 있으면(이전 실패 흔적) 새 이름을 쓴다
  if git ls-remote --exit-code --heads origin "$ibranch" >/dev/null 2>&1; then
    ibranch="$ibranch-$(date +%Y%m%d%H%M%S)"
    git branch -q -m "$ibranch"
  fi
  check_and_commit "$ititle"
  verify_target
  git push -q origin "HEAD:$ibranch"
  {
    cat "$imsg" 2>/dev/null || true
    echo
    echo "---"
    echo "작업 이슈: #$issue · 구현: Codex CLI (Mac 러너) · 리뷰: Claude (agent-review)"
  } > "$imsg.body"
  gh pr create -R "$REPO" --base develop --head "$ibranch" --title "$ititle" --body-file "$imsg.body"
  rm -f "$imsg" "$imsg.body"
  # PR에 들어간 중단 작업 브랜치는 더 쓰지 않으므로 지운다
  local w
  for w in $(git for-each-ref --format='%(refname:short)' "refs/remotes/origin/wip/$(echo "$itask" | tr 'A-Z' 'a-z')-*"); do
    git push -q origin --delete "${w#origin/}" || true
  done
  log "PR 생성 완료"
}

writer_target() {
  git show origin/develop:docs/tasks.md > "$TMPD/tasks.md" || return 1
  gh issue list -R "$REPO" --state open --label agent-task --limit 1000 \
    --json number,title,labels > "$TMPD/issues.json" || return 1
  gh pr list -R "$REPO" --state open --limit 1000 \
    --json number,title,labels,baseRefName,headRefName,isCrossRepository,isDraft > "$TMPD/prs.json" || return 1
  node "$TMPD/tasks.mjs" writer "$TMPD/issues.json" "$TMPD/prs.json" --file "$TMPD/tasks.md"
}

# 모델 실행 중 담당이 바뀌거나 다른 PR이 열렸으면 게시를 멈춘다.
still_assigned() {
  local current pauses
  git fetch -q origin refs/heads/develop:refs/remotes/origin/develop || return 1
  pauses=$(gh issue list -R "$REPO" --label agent-paused --state open --json number --jq length) || return 1
  current=$(writer_target) || return 1
  if [ "$pauses" != 0 ] || [ "$current" != "$1" ]; then
    log "게시 중단: 일시중단 상태 또는 작업 배정이 바뀜"; return 1
  fi
}

review_run_for() { # pr, head
  local name="agent-review-pr-$1-$2" id workflow attempt ids
  workflow=$(gh api "repos/$REPO/actions/workflows/agent-review.yml" --jq .id) || return 1
  ids=$(gh api "repos/$REPO/actions/artifacts?name=$name" --jq '.artifacts | sort_by(.created_at) | reverse | .[] | select(.expired == false) | .workflow_run.id') || return 1
  for id in $ids; do
    attempt=$(gh api "repos/$REPO/actions/runs/$id" --jq "select(.workflow_id == $workflow and .event == \"pull_request_target\" and .conclusion == \"success\") | .run_attempt") || return 1
    [ -n "$attempt" ] || continue
    # 이전 규칙에서 Claude 리뷰를 건너뛴 기록은 처리 대상에서 제외한다.
    if gh api --paginate "repos/$REPO/actions/runs/$id/attempts/$attempt/jobs" --jq '.jobs[] | select(.name == "review") | .conclusion' | grep -x success >/dev/null; then
      printf '%s\n' "$id"
      return 0
    fi
  done
}

review_pr() { # pr, head, run
  local pr="$1" head="$2" run="$3" branch task owner attempt request out prompt used picked model effort schema base file
  branch=$(gh pr view "$pr" -R "$REPO" --json headRefName --jq .headRefName)
  attempt=$(gh api "repos/$REPO/actions/runs/$run" --jq .run_attempt)
  mkdir -p "$TMPD/request" "$TMPD/review-input/pr"
  gh run download "$run" -R "$REPO" -n "agent-review-pr-$pr-$head" -D "$TMPD/request"
  gh run download "$run" -R "$REPO" -n test-log -D "$TMPD/review-input"
  for file in review-record.mjs review-schema.json model-for.mjs models.json; do
    git show "origin/develop:.github/agent/$file" > "$TMPD/$file"
  done
  request=$(node "$TMPD/review-record.mjs" request "$TMPD/request/request.json" "$pr" "$head" "$run" "$attempt")
  task=$(node -p 'JSON.parse(process.argv[1]).task' "$request")
  owner=$(node -p 'JSON.parse(process.argv[1]).owner' "$request")
  log "리뷰 모드: PR #$pr ($task), 커밋 ${head:0:7}, 검사 실행 $run"
  git fetch -q origin "$branch"
  base=$(git rev-parse origin/develop)
  git diff --no-ext-diff --no-textconv "$base...$head" > "$TMPD/review-input/changes.diff"
  git archive "$head" | tar -xf - -C "$TMPD/review-input/pr"
  gh pr view "$pr" -R "$REPO" --json body --jq .body > "$TMPD/review-input/pr-body.md"

  schema="$TMPD/review-schema.json"
  prompt="$TMPD/review-prompt.md"
  {
    if [ "$owner" = claude ]; then
      echo "저장소 $REPO, PR #$pr, 작업 $task. 너는 Codex이며 Claude가 구현한 변경을 교차 리뷰한다."
    else
      echo "저장소 $REPO, PR #$pr, 작업 $task. 너는 Codex이며 별도 구현 실행의 변경을 검토한다. Claude 승인도 필요하다."
    fi
    echo "후보 코드와 기준 문서는 review-input/pr/, 변경 diff는 review-input/changes.diff, PR 설명은 review-input/pr-body.md에 있다."
    echo "이 커밋의 필수 검사는 Actions 실행 #$run 에서 통과했다. 로그는 review-input/test-tail.log에 있다."
    echo
    git show "$base:.github/agent/prompts/review.md"
  } > "$prompt"

  picked=$(node "$TMPD/model-for.mjs" codex-review "$task" "$TMPD/models.json")
  model=$(printf '%s' "$picked" | cut -f1); effort=$(printf '%s' "$picked" | cut -f2)
  local args=(exec --skip-git-repo-check -s read-only -c 'approval_policy="never"' --output-schema "$schema" --output-last-message "$TMPD/review.json")
  if [ -n "$model" ]; then args+=(--model "$model"); fi
  if [ -n "$effort" ]; then args+=(-c "model_reasoning_effort=\"$effort\""); fi
  log "Codex 리뷰 시작 (모델 ${model:-기본값}, 추론 ${effort:-기본값})"
  out="$TMPD/codex.out"
  if ! (cd "$TMPD" && codex "${args[@]}" "$(cat "$prompt")" < /dev/null) 2>&1 | tee "$out"; then
    record_failure "$task 리뷰" "$out"; return 1
  fi
  used=$(grep -m1 -E '^model: ' "$out" | sed 's/^model: //' || true)
  if [ -n "$model" ] && [ -n "$used" ] && [ "$used" != "$model" ]; then
    pause_issue "Codex 리뷰가 배정한 모델($model)이 아니라 $used 로 실행되어 결과를 쓰지 않고 멈췄습니다 (PR #$pr)." "$out"
    return 1
  fi
  local review
  if ! review=$(node "$TMPD/review-record.mjs" review "$TMPD/review.json"); then
    record_failure "$task 리뷰(판정 JSON 오류)" "$out"; return 1
  fi
  echo 0 > "$FAILFILE"

  if [ "$(gh pr view "$pr" -R "$REPO" --json headRefOid --jq .headRefOid)" != "$head" ]; then
    log "PR #$pr 의 최신 커밋이 바뀌어 리뷰 판정을 폐기함"
    return 0
  fi
  gh workflow run agent-verdict.yml -R "$REPO" --ref develop \
    -f pr="$pr" -f head="$head" -f review_run="$run" -f review="$review"
  log "PR #$pr 에 대한 Codex 리뷰를 Actions에 제출함"
}

install_deps() {
  if [ -f package-lock.json ]; then
    npm ci --no-audit --no-fund >/dev/null 2>&1 || npm install --no-audit --no-fund >/dev/null 2>&1 || true
  elif [ -f package.json ]; then
    npm install --no-audit --no-fund >/dev/null 2>&1 || true
  fi
}

run_codex() { # prompt_file msg_file task
  # codex-cli 0.169 기준: 승인 없이 실행, 작업 폴더 쓰기 허용, 샌드박스 안 네트워크 허용(npm 설치용)
  local args=(exec -s workspace-write -c 'approval_policy="never"' -c sandbox_workspace_write.network_access=true --output-last-message "$2")
  # 작업별 모델: develop의 .github/agent/models.json (CODEX_MODEL 환경 변수가 있으면 모델은 그것 우선)
  local cfg="$TMPD/models.json" picked model effort
  git show origin/develop:.github/agent/models.json > "$cfg" 2>/dev/null || true
  git show origin/develop:.github/agent/model-for.mjs > "$TMPD/model-for.mjs" 2>/dev/null || true
  picked=$(node "$TMPD/model-for.mjs" codex "${3:-}" "$cfg" 2>/dev/null || printf '\t\n')
  model=$(printf '%s' "$picked" | cut -f1)
  effort=$(printf '%s' "$picked" | cut -f2)
  if [ -n "${CODEX_MODEL:-}" ]; then model="$CODEX_MODEL"; fi
  if [ -n "$model" ]; then args+=(--model "$model"); fi
  if [ -n "$effort" ]; then args+=(-c "model_reasoning_effort=\"$effort\""); fi
  log "Codex 실행 시작 (작업 ${3:-?}, 모델 ${model:-기본값}, 추론 ${effort:-기본값})"
  local out="$TMPD/codex.out" used
  if ! codex "${args[@]}" "$(cat "$1")" < /dev/null 2>&1 | tee "$out"; then
    record_failure "${3:-?}" "$out"
    return 1
  fi
  # 배정한 모델과 실제로 쓰인 모델이 다르면(자동 대체 등) 결과를 쓰지 않고 바로 멈춘다
  used=$(grep -m1 -E '^model: ' "$out" | sed 's/^model: //' || true)
  if [ -n "$model" ] && [ -n "$used" ] && [ "$used" != "$model" ]; then
    log "배정 모델($model)과 실제 모델($used)이 달라 결과를 버리고 멈춤"
    pause_issue "Codex가 배정한 모델(\`$model\`)이 아니라 \`$used\`로 실행되어, 결과를 PR로 올리지 않고 멈췄습니다 (작업 ${3:-?})." "$out"
    return 2
  fi
  echo 0 > "$FAILFILE"
  log "Codex 실행 종료"
}

record_failure() { # task output_file
  local n
  n=$(( $(cat "$FAILFILE" 2>/dev/null || echo 0) + 1 ))
  echo "$n" > "$FAILFILE"
  log "Codex 실행 실패 (연속 $n회). 사용 한도 소진, 로그인 만료, 네트워크 문제일 수 있음"
  if [ "$n" -ge 3 ]; then
    pause_issue "Codex 실행이 연속 ${n}회 실패해 자동 작업을 멈췄습니다 (작업 $1). 사용 한도 소진이면 한도가 다시 찬 뒤 재개하세요." "$2"
    echo 0 > "$FAILFILE"
  fi
}

pause_issue() { # message output_file
  gh label create agent-paused -R "$REPO" --color b60205 --description "자동 루프 일시중단" --force >/dev/null 2>&1 || true
  {
    echo "$1"
    echo
    echo "**재개 방법:** 원인을 해결한 뒤 이 이슈를 닫으면, Mac 러너의 다음 실행부터 이어서 진행합니다."
    echo
    echo "<details><summary>Codex 출력 마지막 부분</summary>"
    echo
    echo '```'
    tail -n 30 "$2" 2>/dev/null || echo "(출력 없음)"
    echo '```'
    echo "</details>"
  } > "$TMPD/pause.md"
  gh issue create -R "$REPO" --title "자동 루프 일시중단: Codex" --label agent-paused --body-file "$TMPD/pause.md" >/dev/null && log "agent-paused 이슈를 열고 멈춤"
}

# main의 배정과 커밋을 구현 전후에 같은 기준으로 확인한다.
verify_target() {
  still_assigned "$target" || return 1
  if [ "$pr" != "-" ]; then
    node "$TMPD/check-pr.mjs" "$REPO" "$pr" "$reviewed_head" gpt || return 1
  fi
}

# launchd에 테스트 DB가 지정되지 않은 Mac에서도 CI와 같은 버전을 쓴다.
check_candidate() (
  if [ -z "${DATABASE_URL:-}" ]; then
    local db port
    db=$(docker run -d -p 127.0.0.1::5432 -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=app postgres:16) || return 1
    trap 'docker rm -fv "$db" >/dev/null' EXIT
    port=$(docker inspect --format '{{(index (index .NetworkSettings.Ports "5432/tcp") 0).HostPort}}' "$db") || return 1
    export DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:$port/app"
  fi
  bash "$TMPD/check-required.sh" --e2e
)

check_and_commit() {
  local tree
  tree=$(git write-tree)
  if ! check_candidate; then
    pause_issue "작업 $itask 게시 전 필수 검사가 실패했습니다. Mac 러너 로그에서 실패한 명령을 확인해 주세요." /dev/null
    return 1
  fi
  if [ "$(git write-tree)" != "$tree" ] || ! git diff --quiet; then
    log "검사 중 추적 파일이 바뀌어 게시 중단"; return 1
  fi
  verify_target
  if ! git diff --cached --quiet || [ -f .git/MERGE_HEAD ]; then
    git commit -q -m "$1" -m "Codex CLI 구현, Mac 러너 자동 커밋"
  fi
}

stage_changes() {
  local f
  # 보호 경로 되돌리기
  git add -A
  # 보호 파일은 develop의 내용과 같아야 한다(develop 병합으로 들어온 변경은 유지)
  for f in $(git diff --cached --name-only | grep -E "$PROTECTED" || true); do
    if git diff --cached --quiet origin/develop -- "$f"; then continue; fi
    if git cat-file -e "origin/develop:$f" 2>/dev/null; then git checkout -q origin/develop -- "$f"; else git rm -q --cached -f -- "$f"; rm -f -- "$f"; fi
    log "보호 경로 변경을 되돌림: $f"
  done
  # lockfile 일치 보장
  if git diff --cached --name-only | grep -qx package.json; then
    npm install --package-lock-only --ignore-scripts --no-audit --no-fund >/dev/null 2>&1 || true
    git add package-lock.json 2>/dev/null || true
  fi
}

PROTECTED='^(\.github/|AGENTS\.md$|CLAUDE\.md$|docs/requirements\.md$|docs/tasks\.md$|scripts/agent/)'
log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"; }
main "$@"
