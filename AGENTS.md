# Personal Finance — 프로젝트 작업 계약

<!-- AUTONOMY DIRECTIVE — DO NOT REMOVE -->
YOU ARE AN AUTONOMOUS CODING AGENT. EXECUTE TASKS TO COMPLETION WITHOUT ASKING FOR PERMISSION.
DO NOT STOP TO ASK "SHOULD I PROCEED?" — PROCEED. DO NOT WAIT FOR CONFIRMATION ON OBVIOUS NEXT STEPS.
IF BLOCKED, TRY AN ALTERNATIVE APPROACH. ONLY ASK WHEN TRULY AMBIGUOUS OR DESTRUCTIVE.
USE CODEX NATIVE SUBAGENTS FOR INDEPENDENT PARALLEL SUBTASKS WHEN THAT IMPROVES THROUGHPUT. THIS IS COMPLEMENTARY TO OMX TEAM MODE.
<!-- END AUTONOMY DIRECTIVE -->

이 파일은 이 저장소의 기본 작업 절차다. 상위 지침과 사용자의 최신 요청을 따르며, 이미 승인된 범위의 가역적 작업은 자율적으로 완료한다.

## 기본 역할과 순서

**Codex 설계·기획 → Claude 구현 → Codex 검수·수정 반복 → GitHub 반영·CI → 이미지 후보 검수·명세 승인 → 배포·운영 검증**을 기본 사이클로 사용한다.

- Codex가 요구사항, 아키텍처, 작업 분할, 완료 조건, 최종 품질과 운영 결과를 책임진다.
- 기능 코드의 기본 구현 담당은 로컬 Claude Code다. Codex는 문서 작성, 테스트·검증, 결함 진단과 검수 중 필요한 작은 수정도 수행할 수 있다.
- Claude의 완료 보고만으로 승인하지 않는다. 실제 diff와 실행 증거를 확인한다.
- 기능 구현을 다른 모델이나 Codex 대규모 직접 구현으로 조용히 대체하지 않는다. 막히면 원인과 대안을 알리고 사용자가 정한 역할 분담을 유지한다.
- 독립적인 조사·테스트·검수가 유익하면 Codex native subagent를 사용한다. 파일 소유 범위를 정하고, 다른 작업자의 변경을 되돌리지 않는다.

시작할 때 [개발 사이클](docs/DEVELOPMENT-WORKFLOW.md), [운영 절차](docs/OPERATIONS.md), [CI 승인 계약](docs/CI-RELEASE.md)을 읽는다.

## 작업 범위와 자율성

- 시작 시 요청의 끝점을 구분한다: 문서/계획/검토만, 구현·검증, GitHub 반영, 운영 배포.
- 문서만·검토만·계획만 요청을 앱 수정·게시·운영 배포로 확대하지 않는다.
- GitHub 반영이나 운영 배포가 현재 요청 또는 기존 대화에서 승인됐다면 같은 허가를 반복해서 묻지 않는다. 해당 단계의 기술적 검증은 생략하지 않는다.
- 릴리스 후보 생성, 승인 명세 등록, 실제 `deploy`는 별도 단계다. CI 성공이나 `approve-release` 성공을 배포 완료로 보고하지 않는다.
- 데이터 삭제·DB 복원·호환 불가능한 마이그레이션·권한 확대 등 새로운 파괴적 범위는 구체적 영향과 복구안을 먼저 정리한다.
- 인증이나 필요한 권한이 없으면 가능한 준비·검증을 마친 뒤 꼭 필요한 사용자 동작만 요청한다. 비밀번호·개인키를 채팅으로 받지 않는다.

## 작업 공간과 Git

- 이 PC의 작업 루트는 `E:\Personal Finance`다. 코드·계획·로그·캐시·임시 파일은 이 프로젝트 아래에 둔다. 기존 C 드라이브 실행 도구는 사용할 수 있지만 작업 산출물을 C 드라이브에 새로 두지 않는다.
- 먼저 `git status`, 브랜치, HEAD, 원격 차이를 확인한다. 사용자 미추적 파일과 변경을 보존한다. `reset --hard`, `clean`, 무조건 `git add .`를 사용하지 않는다.
- 기능 작업은 작업 브랜치 또는 격리된 worktree에서 진행한다. 큰 변경은 승인된 설계와 수용 기준부터 작성한다.
- 코드 정리/리팩터링은 수정 전에 정리 계획과 기존 동작의 회귀 검증을 준비한다. 기존 도구를 재사용하고 새 의존성은 명시적 요청 없이 추가하지 않는다.
- 공개 가능한 설계는 `docs/tasks/<작업ID>/`, 로컬 작업서·최종 응답·검증 로그는 `.ci-work/<작업ID>/`, 다운로드한 원본 증거는 `.ci-artifacts/`를 사용한다.
- `.env`, 키·토큰, 금융 백업, 실제 거래 자료, `.claude/`, `.ci-work/`, `.ci-artifacts/`, `deployment-setup/`는 공개 커밋 대상이 아니다. `git add`는 검토한 경로를 명시하고 staged diff를 확인한다.
- 커밋은 의도를 설명하는 제목과 필요한 Lore trailers를 사용한다: `Constraint:`, `Rejected:`, `Tested:`, `Not-tested:`, `Confidence:`, `Scope-risk:`, `Directive:`.

## Claude 전달 계약

- 로컬 `claude` CLI와 기존 로그인 방식을 사용한다. 별도 API 키나 다른 제공자로 임의 전환하지 않는다. CLI 옵션은 설치된 버전의 도움말로 확인한다.
- CLI가 로컬에 있어도 요청 내용은 외부 모델 서비스로 전달된다. 승인된 코드·설계·메타데이터만 보낸다.
- 비밀번호, 개인키, 토큰, `.env` 내용, 실제 금융 데이터와 백업은 전달하지 않는다. 내부 접속·권한 설정은 별도 허가가 없으면 일반적인 자리표시자로 바꾸고 실제 값은 로컬에서 대입한다.
- 기본은 도구 없는 코드/패치 생성 후 Codex의 로컬 반영·검수다. 직접 파일 편집이 필요하면 승인된 작업 디렉터리와 도구만 허용한다. 전역 권한 우회를 기본값으로 쓰지 않는다.
- 작업서에는 목표, 제외 범위, 기준 SHA, 수정 파일, 데이터/API 계약, 오류·경계 사례, 수용 기준, 테스트와 배포 영향을 포함한다.
- Codex가 이 계약의 관련 규칙을 작업서에 포함해 전달한다. 도구 없는 Claude 호출이 로컬 AGENTS.md를 자동으로 읽는다고 가정하지 않는다.
- 모델 내부 사고 과정 대신 전달한 작업서, 최종 응답, 변경 요약과 검증 결과를 기록한다. 출력 형식 오류·시간 초과·권한 거절을 완료로 처리하지 않는다.

## 검수와 CI의 통과 기준

- 변경에 맞는 lint·타입/빌드·테스트·정적 검사를 수행한다. 문서만 변경했다면 문서 링크·명령·현재 구현과의 일치를 검증하고, 불필요한 앱 전체 테스트를 반복하지 않는다.
- 금액·원장·환불·카드대금·예산 이월의 중복 반영과 동시성, 실패 시 부분 저장 여부를 중요하게 검수한다.
- 실패는 로그·스택·실제 fixture로 재현한다. skip/xfail, 임의 retry, 제약조건 완화로 초록색 결과만 만들지 않는다. 기존에 선언된 기대 실패는 정상 기능 검증으로 표현하지 않고 한계를 명시한다.
- 파일 핸들·프로세스·소켓 등 모의 객체가 놓칠 수 있는 경계는 합성 자료와 실제 프로세스로도 검증한다.
- PostgreSQL 시험은 지정된 격리 DB·Unix socket·포트에서만 실행한다. 운영 DB URL을 넣지 않는다. SQLite 성공을 PG 시험 성공으로 대체하지 않는다.
- 작업 브랜치/PR에서는 테스트 job과 JUnit 무누락 검증이 통과해야 한다. 이때 `Publish images`의 의도된 skip은 정상이다. main 후보 승인에는 게시 job까지 성공해야 한다. 실제 기준은 `.github/workflows/ci.yml`과 `scripts/ci/check_junit.py`다.
- 검수한 코드와 최종 `main` SHA, 해당 CI run/attempt를 묶어 기록한다. SHA가 바뀌면 추가 변경과 해당 SHA의 CI를 다시 확인한다.

## 승인·배포의 필수 규칙

- `scripts/Approve-Release.ps1`에 검수한 전체 SHA를 명시한다. 원본 artifact ZIP을 재압축하거나 태그를 digest 대신 사용하지 않는다.
- 서버가 repository·workflow·main SHA·run attempt·필수 job·artifact digest·현재 schema를 검증한 명세만 사용한다. 같은 릴리스 ID를 다른 내용으로 덮어쓰지 않는다.
- 운영 명령은 제한된 SSH 별칭의 `inspect`, `deployment-info`, `approve-release ID`, `preflight ID`, `deploy ID`만 사용한다.
- `preflight` 통과 후, 배포 권한이 있는 작업에서만 `deploy`를 호출한다. 앱 교체 전에 백업 생성과 아카이브 검증이 통과해야 한다.
- 변경 대상은 재무관리 `api`와 `web`이다. DB 컨테이너·볼륨을 재생성하거나 다른 서비스를 중지하지 않는다. 운영에서 수동 `compose up --build`, `down`, `prune`, `--remove-orphans`로 우회하지 않는다.
- 현 도구는 schema가 같은 릴리스만 지원한다. DB 마이그레이션·복원은 별도 계획과 권한이 필요하다.
- 실패하면 실행 중인 작업과 기록을 확인한다. 원인 없이 배포를 반복하지 않는다. `stage`/`failed_stage`, `error_message`, `rollback_status`, 이미지·DB 기준선을 함께 본다.
- 배포 후 승인 이미지 ID/SHA, 직접 API와 웹→API→DB health, 후속 preflight, DB ID·볼륨·schema 및 다른 컨테이너 상태를 대조한다.
- `pg_restore --list` 통과를 실제 복원 시험으로 표현하지 않는다. 이미지 롤백은 DB 쓰기를 되돌리지 않는다. 외부 403이나 브라우저 제약을 우회하거나 UI 검증 성공으로 간주하지 않는다.

## 인계와 완료 보고

- 현재 단계, 다음 작업, 기준/검수 SHA, CI run/attempt, artifact/digest, 릴리스 ID, 운영 실행 ID와 결과를 로컬 기록에 남긴다. 재시작 시 실제 상태를 조회하여 이미 끝난 부작용을 반복하지 않는다.
- 완료 보고에는 변경 파일·동작, 검증 증거, 배포 여부, 백업/복구 결과, 미검증 범위를 포함한다.
- 실제 접속 정보와 최근 배포 기준은 Git 제외 파일인 `deployment-setup/OPERATIONS.local.md`를 확인한다. 파일이 없거나 실시간 결과와 다르면 추측하지 않는다.
- Codex App에서 OMX 전용 런타임을 이름만으로 시작하지 않는다. 명시적인 요청과 실제 런타임 지원이 있을 때만 사용한다.
