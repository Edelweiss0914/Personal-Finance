# 설계에서 배포까지의 개발 사이클

[프로젝트 작업 계약](../AGENTS.md)을 구체화한 절차다. 운영 명령은 [운영 절차](OPERATIONS.md), CI의 증거 검증은 [CI-RELEASE](CI-RELEASE.md)를 따른다.

## 역할과 작업 범위

| 담당 | 책임 | 산출물 |
|---|---|---|
| 사용자 | 목표·제약·작업 범위 지정, 필요한 관리자 인증 | 요구와 허용 범위 |
| Codex | 기획·설계·작업 분할, 코드 검수, 검증·GitHub·승인·배포 진행 | 작업서, 검수 결과, 검증·운영 기록 |
| Claude Code | 정해진 범위의 코드 구현과 수정 | 코드/패치, 변경·검증·미완료 보고 |
| GitHub Actions | 자동 시험, main 이미지 게시와 후보 생성 | job 결과, 원본 artifact ZIP, 이미지 digest |
| 제한된 서버 도구 | 승인 증거 재검증, 백업·배포·상태 확인 | root 전용 명세·감사·실행 기록 |

Codex가 끝까지 책임지는 협업 방식이다. 모델에 일을 넘긴 사실이나 CI가 시작된 사실은 완료 증거가 아니다. 문서/계획만 요청, 구현 요청, GitHub 반영 요청, 운영 배포 요청을 구분한다. 기존 대화에서 이미 허용한 단계는 다시 허가받지 않되, 새로운 파괴적 범위나 필요한 인증은 별도로 처리한다.

```mermaid
flowchart LR
    S[Codex 설계] --> C[Claude 구현]
    C --> R[Codex 검수]
    R -->|수정| C
    R -->|통과| G[작업 브랜치 CI]
    G -->|통과| M[main CI와 이미지 후보]
    M --> A[검수 SHA로 명세 승인]
    A --> P[preflight]
    P -->|배포 범위에 포함| D[백업과 배포]
    D --> V[운영 검증과 기록]
    G -->|실패| R
```

## 1. 요구사항과 설계

1. 현재 사용자 요청과 기존 허용 범위를 읽고, 이번 작업의 끝점을 기록한다.
2. `git status`, 현재 브랜치/HEAD, 관련 구현·테스트·운영 계약을 확인한다. 원격을 갱신하더라도 사용자 파일을 덮어쓰지 않는다.
3. 간단한 변경은 짧은 작업서로, 데이터·API·마이그레이션·권한 변경은 상세 설계로 준비한다.
4. 다음 항목을 Claude에게 전달 가능한 형태로 정리한다.

```text
작업 ID / 목표 / 이번 범위와 제외 범위
기준 커밋 SHA / 수정 허용 파일
사용자 흐름 / 데이터·API 계약 / 기존 동작 보존 조건
오류·경계 사례 / 동시성·중복 요청 처리
수용 기준 / 실행할 검증 명령 / 배포·복구 영향
필요한 출력: 변경 파일, 실행 결과, 설계와 다른 점, 남은 문제
```

공개 가능한 작업 설계는 `docs/tasks/<작업ID>/`에 둘 수 있다. 실제 서버 정보·최종 SHA 검수 기록·상세 로그는 `.ci-work/<작업ID>/`에 보관한다. 과거의 설계 제안 문서는 배경 자료이며 현재 코드·CI·운영 계약을 대신하지 않는다.

## 2. Claude 구현

로컬 Claude Code의 기존 로그인으로 호출한다. 로컬 CLI여도 처리 서비스는 외부이므로, 공유 범위를 점검한다. 일반 코드·설계와 승인된 메타데이터만 전달하며 내부 주소·계정·권한 구성은 필요하면 자리표시자로 바꾼다. 실제 비밀이나 금융 자료는 전달하지 않는다.

다음은 설치된 CLI가 해당 옵션을 지원할 때 쓰는 도구 없는 전달 예시다. 먼저 작업서 경로를 실제 파일로 바꾼다.

```powershell
Set-Location 'E:\Personal Finance'
$TaskDir = '.ci-work/task-example'
$Prompt = Get-Content -LiteralPath "$TaskDir/claude-task.txt" -Raw
claude -p $Prompt --tools '' --strict-mcp-config --setting-sources '' --no-session-persistence --output-format json > "$TaskDir/claude-result.json"
```

작업 디렉터리와 작업서는 호출 전에 준비한다. 코드/패치 반환값은 검토한 파일에만 적용한다. 직접 편집 모드를 쓰는 경우에도 파일 소유 범위와 권한을 좁히고 GitHub·서버 자격증명을 구현 세션에 넘기지 않는다.

- 프로세스 종료 코드와 응답의 성공/오류 상태를 함께 확인한다.
- 출력 형식 오류, 응답 지연, 도구 거절은 구분하여 기록한다. 무제한 재시도 대신 작업을 나누고 재현 가능한 결과를 받는다.
- 저장할 것은 작업서와 최종 응답·변경·시험 결과다. 내부 사고 과정 스트림은 공유 산출물로 만들지 않는다.
- 구현 주체나 전달 범위 변경이 필요하면 이를 알리고 사용자가 정한 역할·허용 범위를 지킨다.

## 3. Codex 검수와 수정 반복

수용 기준을 실제 diff와 대조한다. 계산 결과뿐 아니라 원장·예산·카드·환불의 중복 처리, 저장 단위, 실패 시 데이터 유지, 기존 사용자 흐름을 확인한다. 필요하면 별도 검수자나 테스트 담당 subagent에 제한된 범위를 맡긴다.

검증은 변경에 맞게 선택한다.

| 변경 | 기본 검증 |
|---|---|
| 문서 | 상대 링크, 명령·옵션, 실제 도구와의 계약 일치 |
| 프론트엔드 | lint, 관련 테스트, TypeScript 포함 build |
| 백엔드 | 관련 pytest, 모듈/마이그레이션 검사, 영향 있는 PG 시험 |
| 원장·환불·예산·카드 | 경계·중복·동시성·실패 후 저장 상태 |
| CI·승인 도구 | 입력 거절, 증거 결합, 권한 경계, 실제 CI 결과 |
| 배포·백업 도구 | 실패 단계별 중단·복귀, 파일/프로세스 실제 경계, 운영과 분리된 합성 시험 |

기본 명령은 다음과 같다. 실제 CI 전체 명령과 환경은 [워크플로](../.github/workflows/ci.yml)를 기준으로 확인한다.

```powershell
Set-Location 'E:\Personal Finance'
npm run lint --prefix frontend
npm test --prefix frontend -- --maxWorkers=2
npm run build --prefix frontend
& '.\.ci-venv\Scripts\python.exe' -m unittest discover -s tests/ci -v
```

백엔드는 `backend`에서 pytest를 실행한다. PostgreSQL 시험에는 격리된 테스트 DB·소켓·포트가 필요하며, 없는 환경에서 건너뛴 결과를 통과로 표시하지 않는다. 전체 PostgreSQL 16/17 및 빈 DB 마이그레이션 검증은 GitHub-hosted Linux CI에서 수행한다.

실패하면 최신 로그와 실제 fixture를 읽는다. 예를 들어 PG job 안의 실패가 SQLite 테스트일 수 있고, 같은 ORM 세션의 재사용이 실제 요청 수명과 다를 수 있다. 모의 Python 파일 객체에서 성공해도 자식 프로세스의 OS 파일 위치는 다를 수 있다. 원인을 재현하고 해당 경계를 시험한다. 테스트를 제거·skip·맹목적 retry하여 실패를 숨기지 않는다.

## 4. GitHub 반영

1. 포함할 경로를 명시해 stage하고 diff·비밀정보 제외 상태를 확인한다.
2. Lore 형식으로 커밋하고 작업 브랜치에 push한다. 기능 변경과 관련 없는 사용자 파일은 포함하지 않는다.
3. 실제 브랜치 CI 성공을 확인하고, 권한이 있는 범위에서 검수한 변경을 main에 반영한다. 원격이 달라졌으면 추가 변경을 확인한다.
4. **최종 main SHA의 CI**를 별도로 확인한다. squash/merge 등으로 SHA가 달라졌다면 그 SHA와 변경 내용을 다시 연결한다.

커밋 예시:

```text
Prevent unverified releases from reaching the deployment runner

Keep the reviewed commit, successful CI run and immutable image digests linked.

Constraint: Production data must not enter CI
Tested: Relevant unit and integration checks
Not-tested: Explicit remaining verification gap
Confidence: high
Scope-risk: narrow
Directive: Keep release approval separate from deployment
```

현재 CI는 문서 변경을 포함한 push에도 실행된다. main에 반영하면 후보 이미지가 생길 수 있지만 운영 배포는 자동 실행되지 않는다. 사용자가 로컬 문서 정리만 요청했다면 원격 게시로 범위를 확대하지 않는다.

## 5. 후보 검수와 승인

main CI의 필수 job, 이미지 digest·OCI revision/source 라벨, 단일 Alembic head, run ID와 attempt를 확인한다. `release-candidate-<attempt>`는 승인 전 후보이며, 태그나 “latest”를 배포 식별자로 쓰지 않는다.

검수 기록에는 다음을 남긴다.

```text
작업 ID / 검수한 전체 SHA / 검수한 diff
통과한 로컬·CI 검증과 미검증 범위
main CI run ID·attempt / artifact ID·digest
API·웹 image digest / expected_schema
승인 또는 반려 / 남은 조치
```

최종 SHA를 가리키는 로컬 검수 기록은 `.ci-work/<작업ID>/review.md`처럼 별도 파일에 둔다. 이후 커밋이나 재실행 attempt가 바뀌면 증거를 다시 확인한다. 승인 명령과 서버 검증 계약은 [CI-RELEASE](CI-RELEASE.md)를 따른다.

SSH 키를 가진 승인 호출자가 검수 책임자다. 도구는 GitHub 증거의 일관성을 검증하지만 사람이든 AI든 실제 코드 검수를 했는지 판단하지는 못한다.

## 6. 배포와 완료

운영 배포가 허용된 작업에서만 [운영 절차](OPERATIONS.md)의 사전검사→백업→배포→사후검증을 수행한다. 기존에 승인받은 동일 범위를 다시 묻지 않는다. root 파일 교체가 필요하지만 제한 계정에 권한이 없다면 검증된 패키지를 먼저 준비하고 사용자 터미널의 관리자 인증만 요청한다.

작업 상태는 `설계 → 구현 → 검수 → CI 통과 → 후보 → 승인 → 사전검사 → 배포 → 검증 완료`로 기록한다. 실패·권한/인증 차단은 별도로 표시한다. 중단 후에는 원격 CI와 서버 실제 상태를 다시 조회하여 완료된 push·승인·배포를 반복하지 않는다.

완료 보고에는 변경 파일과 이유, 검증 증거, 실제 배포 여부, 백업·복구 결과, 외부 UI 등 확인하지 못한 범위를 포함한다. 원본 dump와 금융 자료는 보고서에 첨부하지 않는다.
