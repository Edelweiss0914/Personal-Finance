# Personal Finance

개인 재정관리 시스템 — 홈서버 운영용. 합성 데모 데이터 기반 로컬 실행 지원.

## 실행 (로컬 개발)

```bash
cd frontend && npm install && npm run dev
```

## 테스트

```bash
cd frontend && npx vitest run
```

## 운영 빌드 (Docker Compose)

```bash
cp .env.example .env   # DB_PASSWORD, SECRET_KEY 수정 필수
docker compose up --build
```

접속: http://localhost:8080

API 헬스체크: http://localhost:8080/api/v1/health

## DB 마이그레이션

```bash
docker compose run --rm api alembic upgrade head
```

## 테스트 결과 (2026-12-15)

```
Test Files  1 passed (1)
Tests       14 passed (14)
```

## 알려진 제한

- 프론트엔드는 합성 데이터 기반 로컬 데모 (실제 DB 연동 없음)
- 실제 거래 입력·조회 API는 P2 이후 구현
- 외부 접속 전 Cloudflare Access 설정 필수
- 실제 개인정보를 사용하는 저장·백업은 별도 운영 검토 후 진행
