---
name: release-om
description: output-mesh 를 배포하거나 끊긴 배포를 이어 간다. 태그 · npm · GitHub 릴리스 · 브랜치가 어디까지 왔는지 원격에서 읽고 빠진 단계만 실행하므로 몇 번을 다시 불러도 안전하다. "배포하자", "릴리스해", "버전 올려서 내보내", "배포 어디까지 됐어", "릴리스가 빠졌어" 같은 요청에 쓴다.
---

# output-mesh 배포

배포는 다섯 가지 사실이 모두 참이면 끝난다: 태그가 원격에 있고, 워크플로가 돌았고, npm 에 그 버전이
있고, GitHub 릴리스가 있고, `main` · `develop` 이 그 태그를 담는다. 어디까지 왔는지는 기억하지 않고
매번 원격에서 다시 읽는다. 그래서 중간에 끊겨도, 같은 요청을 두 번 받아도 이미 된 단계는 다시 하지 않는다.

## 순서

1. 상태를 읽는다.

   ```bash
   bun scripts/release.mjs state          # package.json 의 버전
   bun scripts/release.mjs state 0.15.0   # 지난 버전을 점검할 때
   ```

   `next` 가 할 일, `command` 가 그 명령이다.

2. `next` 에 맞는 단계 **하나만** 실행한다. 아래 표를 본다.
3. 1번으로 돌아간다. `done` · `nothing-to-release` 가 나오면 멈추고 결과를 보고한다.

같은 `next` 가 두 번 연달아 나오면 그 단계가 실패한 것이다. 다시 실행하지 말고 원인을 본다.
`wait-*` 단계만 예외다. 기다리는 것이 그 단계라서 되풀이해서 나온다.

## 단계

| `next` | 뜻 | 할 일 |
|---|---|---|
| `ship` | `[Unreleased]` 에 내보낼 내용이 있다 | 아래 "새 릴리스" |
| `tag` | 릴리스 커밋은 있는데 태그가 없다(ship 이 커밋 뒤에 끊김) | `command` 그대로. ship 을 다시 돌리면 버전이 한 번 더 오른다 |
| `push-tag` | 태그가 로컬에만 있다 | `command` 그대로 |
| `fetch-tags` | 태그가 원격에만 있다 | `command` 그대로 |
| `run-workflow` | 태그는 있는데 워크플로 실행이 없다 | `command` 그대로 |
| `wait-workflow-start` | 태그를 막 올렸고 실행이 아직 목록에 없다 | 15초쯤 두고 다시 읽는다. 손으로 돌리면 두 번 돈다 |
| `wait-workflow` | 워크플로가 도는 중 | `command` 로 끝날 때까지 기다린다 |
| `wait-registry` | 워크플로는 성공했는데 npm 이 아직 그 버전을 안 보여 준다 | 30초쯤 두고 다시 읽는다(실측 2분 남짓). 다시 돌리지 않는다 |
| `rerun-workflow` | 워크플로가 실패했고 npm 에 버전이 없다 | 실패 로그부터 본다. 코드 문제면 고쳐서 새 패치 버전으로 낸다. 일시 장애일 때만 다시 돌린다 |
| `create-release` | npm 에는 있는데 GitHub 릴리스가 없다 | `command` 그대로 |
| `sync-branches` | `main` 이나 `develop` 이 태그를 담지 않는다 | `facts.branchesMissingTag` 의 브랜치를 `git-kit` 으로 맞춘다. 갈라졌으면 멈추고 묻는다 |
| `inspect` | CHANGELOG 에 그 버전 칸은 있는데 릴리스 커밋을 못 찾았다. 또는 워크플로가 성공하고 15분이 지나도 npm 에 없다 | 멈추고 상태를 보고한다 |

워크플로와 이 스크립트는 같은 사실을 보고 건너뛴다. 워크플로를 다시 돌려도 이미 올라간 npm 버전과
이미 있는 릴리스는 건너뛰므로, 실패한 실행을 다시 돌리는 것도 안전하다.

## 새 릴리스 (`ship`)

1. `develop` 에서, 작업 트리가 깨끗하고 원격과 같아야 한다: `GK_AGENT=1 git-kit context --include=precheck,remotes`.
   아니면 멈추고 보고한다.
2. `[Unreleased]` 의 줄이 영어 `**scope:** 무엇이 달라졌나` 형식인지 본다. 비어 있으면 ship 이 한국어
   커밋 제목으로 초안을 만들어 버리므로, 먼저 적는다.
3. `GK_AGENT=1 git-kit ship --dry-run --json` 으로 버전과 노트를 확인하고 사용자에게 보여 준다.
   버전 올림 폭(patch · minor · major)이 애매하면 묻는다.
4. 승인을 받으면 `GK_AGENT=1 git-kit ship -y --wait=false`. 기다리기는 1단계 루프가 맡는다.
   `state` 가 `ok` 가 아니면 `error.remedies[]` 를 따른다.

외부에 공개되는 단계(ship, 태그 push, 워크플로 실행, 릴리스 만들기)는 처음 한 번 사용자 확인을 받는다.
그 뒤 같은 배포를 이어 가는 단계는 다시 묻지 않는다.

## 하지 않는 것

- 태그를 지우거나 옮기지 않는다. npm 은 한 번 올린 버전을 다시 받지 않아서, 태그만 옮기면 태그와
  npm 내용이 어긋난다. 잘못 나갔으면 다음 패치 버전으로 고친다.
- `npm publish` 를 로컬에서 하지 않는다. 배포는 워크플로의 trusted publishing 으로만 한다.
- 릴리스 날짜를 맞추려고 릴리스를 지웠다 다시 만들지 않는다.
