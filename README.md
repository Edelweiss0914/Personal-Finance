# Personal Finance

홈서버에서 운영하는 개인 재무관리 웹 애플리케이션이다. 계좌·거래·예산·카드·구독·구매 목표·알림 검토·백업/복원을 관리하며 실제 API와 PostgreSQL을 사용한다.

프론트엔드는 React·TypeScript·Vite, 백엔드는 FastAPI·SQLAlchemy, 운영 환경은 PostgreSQL·Nginx·Docker Compose다.

## 프로젝트 작업 방식

기본 절차는 **Codex 설계 → Claude 구현 → Codex 검수 → GitHub CI → 후보 승인 → 백업·배포·운영 검증**이다.

- [AGENTS.md — 모든 프로젝트 작업의 기본 계약](AGENTS.md)
- [개발 사이클과 구현 인계](docs/DEVELOPMENT-WORKFLOW.md)
- [운영 배포·백업·실패 대응](docs/OPERATIONS.md)
- [CI 이미지와 승인 증거 계약](docs/CI-RELEASE.md)
- [소유자 인증 설정](docs/OWNER-AUTH.md)

실제 접속 정보와 최근 운영 기록은 Git에서 제외된 로컬 `deployment-setup/OPERATIONS.local.md`에 보관한다. 과거 설계 제안 문서는 배경 자료이며 현재 구현 상태를 나타내는 체크리스트로 사용하지 않는다.

## 로컬 개발

프론트엔드 개발 서버:

```powershell
Set-Location 'E:\Personal Finance\frontend'
npm ci
npm run dev
```

화면은 실제 API 데이터를 조회하므로, 개발 서버만 실행하면 전체 서비스가 구성되는 것은 아니다. 백엔드·DB와 API 라우팅 설정이 필요하다.

Docker를 사용할 수 있는 **별도 로컬 개발 환경**에서는 저장소 루트에서 개발 전용 `.env`를 준비하고 다음을 사용할 수 있다. 기존 `.env`를 덮어쓰거나 운영 폴더에서 실행하지 않는다. 합성 데이터만 사용한다.

```powershell
Set-Location 'E:\Personal Finance'
if (-not (Test-Path -LiteralPath '.env')) { Copy-Item -LiteralPath '.env.example' -Destination '.env' }
# .env의 DB_PASSWORD와 SECRET_KEY 등 개발 전용 값을 먼저 설정한다.
docker compose -p personal-finance-dev up --build -d
docker compose -p personal-finance-dev run --rm api alembic upgrade head
```

기본 개발 접속은 `http://localhost:8080`, API health는 `/api/v1/health`다. 포트 충돌이나 환경 차이는 개발 설정에서 조정한다. 운영 배포에는 이 개발 명령을 사용하지 않는다.

## 검증

저장소 루트에서:

```powershell
Set-Location 'E:\Personal Finance'
npm run lint --prefix frontend
npm test --prefix frontend -- --maxWorkers=2
npm run build --prefix frontend
& '.\.ci-venv\Scripts\python.exe' -m unittest discover -s tests/ci -v
```

Python 예시는 이 프로젝트의 로컬 가상환경을 사용한다. 환경이 없으면 실제 설치된 Python으로 별도 가상환경을 만들고 기존 requirements를 설치한다. 백엔드 pytest는 `backend`에서 실행한다. PostgreSQL 통합 시험은 지정된 격리 DB·소켓이 필요하며 [실제 CI 설정](.github/workflows/ci.yml)에 명시돼 있다.

GitHub Actions가 프론트엔드와 PostgreSQL 16/17 시험, 빈 DB 마이그레이션 및 승인 도구를 검증한다. main CI가 성공해야 digest 고정 이미지와 릴리스 후보가 생성된다. 후보 생성이나 명세 승인은 실제 운영 배포를 의미하지 않는다. 운영 작업은 [운영 절차](docs/OPERATIONS.md)를 따른다.
