# 승인 릴리스 운영 절차

[AGENTS.md](../AGENTS.md)의 작업 범위·권한 규칙과 [개발 사이클](DEVELOPMENT-WORKFLOW.md)을 따른다. 이 문서는 **현재 설치된 제한형 배포 도구**의 절차다. 실제 접속 정보와 최근 기준선은 로컬 전용 `deployment-setup/OPERATIONS.local.md`에서 확인한다.

## 1. 운영 상태의 기준

문서의 과거 기록보다 현재 `deployment-info`와 `preflight` 결과를 우선 확인한다. 다만 실시간 상태가 다르다는 이유로 검증 제약을 자동으로 완화하지 않는다.

- 실행 이미지: 승인 digest로 가져온 이미지 ID, OCI source/revision 및 검수 SHA.
- 데이터 기준선: 실제/고정 DB 컨테이너 ID, DB 이미지·볼륨·schema.
- 설정 기준선: root 전용 Compose 스냅샷과 Nginx 해시.
- 증거: CI run/attempt, 원본 artifact digest, 승인 명세와 감사 기록, 운영 run ID.

서버 작업 디렉터리의 Git SHA는 설정 파일을 둔 checkout의 버전이다. `checkout_sha_not_image_provenance`를 실행 이미지의 소스 버전으로 오해하지 않는다. 이미지 배포에서는 서버에서 `git pull`이나 소스 빌드를 하지 않는다.

## 2. 접속과 허용 명령

개인키는 사용자 PC에 보관하고 전용 계정·배스천 별칭으로 접속한다. 사용자별 주소·계정·키 파일 경로는 공개 문서에 기록하지 않는다. 비밀번호를 채팅이나 스크립트 인수에 넣지 않는다.

| 명령 | 역할 | 앱 변경 |
|---|---|---|
| `inspect` | 정해진 호스트·컨테이너 상태 조회 | 없음 |
| `deployment-info` | 프로젝트·이미지·DB·schema 기준 조회 | 없음 |
| `approve-release ID` | GitHub 증거 검증 후 명세·감사 기록 등록 | 없음 |
| `preflight ID` | 등록된 명세와 현재 기준선 검사 | 없음 |
| `deploy ID` | 백업 후 API·웹 교체와 상태 확인 | 있음 |

`bootstrap`, 일반 shell, 임의 Docker·sudo 명령, 경로를 포함한 릴리스 ID는 허용되지 않는다. 초기 설치와 도구 파일 업그레이드는 root 관리자 단계다. 검증된 패키지를 준비한 다음 사용자 터미널에서 인증하게 하며, 자동화를 위해 일반 root 권한을 추가하지 않는다.

`deployment-setup/Install-FinanceDeployment.ps1`은 최초 설치용이고 이미 설치된 서버에 반복 실행하지 않는다. 도구 수정이 필요하면 상태에 맞게 검수한 `deployment-setup/Upgrade-FinanceReleaseBridge.ps1`을 사용한다. 이 파일들은 Git 제외 대상이며 저장소를 새로 clone하면 생기지 않는다. 없는 파일·권한을 추측하거나 다른 설치의 접속 설정을 가져오지 않는다.

## 3. 후보 확인과 명세 승인

검수한 main SHA의 CI가 완료돼야 한다. 필수 job, 정확한 run attempt, 후보 artifact, 두 이미지의 digest·source/revision, 예상 schema를 확인한다. 패키지의 익명 접근도 실제로 검증한다. 자세한 증거 계약은 [CI-RELEASE](CI-RELEASE.md)에 있다.

저장소 루트에서 변수들을 실제 검수 결과와 로컬 별칭으로 채운다. 아래 값은 실행 가능한 승인 값이 아닌 예시다.

```powershell
$RunId = 123456789
$ReviewedSha = '<검수한 전체 40자리 SHA>'
$ReleaseId = 'release-example'
$DeployHost = '<설정된 SSH 별칭>'
& .\scripts\Approve-Release.ps1 -RunId $RunId -ExpectedSha $ReviewedSha -ReleaseId $ReleaseId -SshHost $DeployHost
```

후보 확인만 필요하면 `-FetchOnly`를 사용한다. 원본 ZIP의 바이트를 유지하며, 로컬의 인증된 `gh`와 서버의 공개 GitHub API 검증이 같은 증거를 확인한다. 서버에는 GitHub 토큰을 저장하지 않는다.

승인 도구는 명세 등록 후 읽기 전용 preflight를 실행한다. 실제 `deploy`를 호출하지 않는다. 릴리스 ID는 같은 증거로만 재승인할 수 있으며 다른 내용으로 덮어쓸 수 없다.

## 4. 배포 전 점검

배포가 사용자 요청/기존 대화의 허용 범위인지 확인한다. 이미 허용된 동일 작업은 재확인을 반복하지 않는다.

```powershell
ssh -o BatchMode=yes -o StrictHostKeyChecking=yes $DeployHost deployment-info
ssh -o BatchMode=yes -o StrictHostKeyChecking=yes $DeployHost inspect
ssh -o BatchMode=yes -o StrictHostKeyChecking=yes $DeployHost "preflight $ReleaseId"
```

조회 결과는 `.ci-work/deployments/<작업ID>/`에 남긴다. 실제 데이터나 `.env` 내용은 수집하지 않는다.

- 선택한 릴리스, 검수 SHA와 이미지 digest가 일치하는가?
- 현재 이미지와 DB ID·볼륨·schema를 기록했는가?
- preflight가 성공했고 다른 배포/업그레이드가 진행 중이지 않은가?
- 백업 공간과 기존 복구 기준선이 있는가?
- 이미 동일한 대상 버전으로 완료된 작업을 재실행하는 것은 아닌가?

이미 배포된 작업인지 불명확하면 상태·실행 기록을 먼저 확인한다. 자동으로 같은 배포를 재호출하지 않는다.

## 5. 백업과 배포

```powershell
ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=4 $DeployHost "deploy $ReleaseId"
```

설치된 도구가 다음 순서로 처리한다.

1. 배포 잠금, preflight 재검사, 백업 공간 확인.
2. 승인된 두 digest를 가져와 OCI revision/source와 허용된 이미지 구성을 확인.
3. DB를 `pg_dump -Fc`로 스트리밍 백업하고 헤더·`pg_restore --list` 검사. 파일 크기와 SHA-256 기록.
4. DB ID·볼륨·schema가 유지된 경우에만 고정 스냅샷과 이미지 overlay로 `api`·`web` 교체.
5. 직접 API, 웹 루트, Nginx 경유 API/DB health, 실행 이미지 ID와 DB 보존 확인.

백업 단계가 실패하면 앱 교체를 진행하지 않는다. 현재 도구는 schema가 동일한 릴리스만 지원하며 DB 컨테이너 재생성, migration, `down`, `prune`, orphan 삭제, 운영 소스 빌드는 하지 않는다.

`pg_restore --list`는 아카이브 구조 검사다. 실제 복원 시험과 구분하고, 백업 내용은 외부 모델·GitHub·채팅으로 보내지 않는다. 복원 시험은 별도의 격리된 환경과 허용된 데이터 취급 범위에서 계획한다.

## 6. 성공 판정

`status=success`만 읽고 끝내지 않는다. 결과의 `run_id`, `backup`, `backup_bytes`, `backup_sha256`, `backup_validation`, `record`를 저장하고 다음을 별도로 대조한다.

```powershell
ssh -o BatchMode=yes -o StrictHostKeyChecking=yes $DeployHost deployment-info
ssh -o BatchMode=yes -o StrictHostKeyChecking=yes $DeployHost "preflight $ReleaseId"
ssh -o BatchMode=yes -o StrictHostKeyChecking=yes $DeployHost inspect
```

- API·웹의 실제 이미지가 승인한 대상이며 `source_revision`이 검수 SHA와 일치한다.
- DB 컨테이너 ID·이미지·볼륨·schema가 이전과 일치한다.
- 관리 스냅샷/overlay 기준으로 후속 preflight도 통과한다.
- 대상 외 컨테이너의 조회 상태에 의도하지 않은 변경이 없다.
- 허용된 외부 요청도 확인하되, 403이나 로그인 제한을 우회하지 않는다. 내부 health 통과와 외부 브라우저 UI/로그인 검증을 구분한다.

DB에 시험 거래를 쓰거나 기존 데이터를 수정하여 상태를 확인하지 않는다. 성공 보고에는 실행 버전·백업 위치/검증 방법·DB 보존·확인하지 못한 범위를 명시한다.

## 7. 실패·중단·복구

| 결과 | 다음 행동 |
|---|---|
| preflight 실패 | 앱 변경 없이 중단. 현재 값과 기준선을 대조하고 원인을 해결한다. |
| `application_change_attempted=false` | 기존 이미지·DB를 다시 확인한다. 준비 단계의 `failed_stage`와 안전한 오류 설명을 조사한다. |
| `rollback_status=success` | 이전 이미지가 돌아왔는지와 health·DB 기준선을 별도 확인한다. 원래 배포는 실패로 보고한다. |
| `rollback_status=failed` 또는 DB/schema 미확인 | 상태를 보존하고 구체적인 관리자 복구 계획을 세운다. 맹목적 재배포·DB 복원 금지. |
| 연결 종료/출력 유실 | 성공·실패를 추측하지 않는다. 현재 이미지, 진행 중 작업과 실행 기록을 확인한다. |

실행 기록은 `/var/lib/finance-deploy/run-<run-id>.json`에 있다. 제한 계정은 임의 파일을 읽을 수 없으므로 필요하면 운영자에게 해당 기록의 안전한 필드만 요청한다. 로그가 부족하면 재현·진단 개선을 먼저 검증한다.

자동 이미지 복귀는 DB/schema 기준선이 확인될 때만 시도한다. 이미지 롤백은 새 앱이 이미 쓴 데이터를 되돌리지 않는다. SIGKILL·전원 장애·Docker 데몬의 진행 작업까지 완전히 복구되는 것은 아니다. 현재 제한 명령에는 별도 `rollback` 명령이 없다.

이전 CI 릴리스로 돌아갈 때도 명세·schema 호환성과 복구 권한을 확인한 정상 배포 경로를 사용한다. DB 복원은 별도의 파괴적 작업이다. 저장소의 `scripts/restore.sh`를 자동 롤백에 연결하지 않는다.

## 8. 설정 변경과 운영 기록

운영 `.env`·Nginx·Compose는 이미지와 별도로 보호된 기준선이다. 설정 drift를 통과시키려고 스냅샷/해시를 임의로 바꾸거나 기존 정책 디렉터리를 삭제하지 않는다. 의도된 설정 변경은 설계·검증·관리자 적용과 기준선 갱신 절차가 별도로 필요하다.

사용자별 운영 기록은 Git 제외 파일인 `deployment-setup/OPERATIONS.local.md`에 둔다. 여기에는 접속 별칭, 현재 확인된 배포 기준, 백업·실행 기록의 위치를 남기되 실제 키·비밀번호·dump 내용은 넣지 않는다. 날짜가 있는 과거 성공 사례를 현재 상태로 단정하지 않는다.

이번에 확인한 교훈은 유지한다.

- Compose의 빈 `ipam`·`placement`, `null` command/entrypoint 등 실제 직렬화 구조를 확인한다. 알려지지 않은 항목을 통째로 허용하지 않는다.
- 헤더를 읽은 BufferedReader를 seek한 뒤 자식 프로세스 stdin으로 재사용하지 않는다. 검증 명령에는 새 파일 핸들을 제공하고 실제 OS 경계를 시험한다.
- 실패 기록에는 단계·안전한 오류 설명·복귀 결과를 남긴다. 원시 오류나 환경변수의 비밀값을 그대로 출력하지 않는다.
- 실패한 `.partial` 파일이나 이전 백업을 추측으로 삭제하지 않는다. 보존·정리는 별도 정책과 범위로 관리한다.
