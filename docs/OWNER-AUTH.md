# 소유자 이메일 인증 (백업·복원 브라우저 접근) — 서버 설정과 계약

상태: 서버(A) 구현 문서. 브라우저 화면(B)은 별도 단계다. 이 문서의 값은 모두 **placeholder**(가상 예시)이며 실제 주소·비밀번호·키는
저장소에 적지 않는다. 실제 SMTP 접속·실메일 발송·운영 배포는 이 문서 범위 밖(운영 단계에서 별도 승인)이다.

## 무엇을 하나

백업 내려받기·미리보기·복원 세 경로를 브라우저에서 쓰려면, 고정된 소유자 메일 주소로 받은 6자리 번호를 입력해
10분짜리 서버 세션을 만든다. 서버 호출용 `X-API-Key` 경로는 그대로 유지된다. 일반 API(계좌·거래 등)의 권한 정책은 바뀌지 않으며,
이 인증이 앱 전체를 보호한다고 주장하지 않는다.

## 설정(환경변수) — placeholder 만

| 이름 | 예시(가상) | 설명 |
| --- | --- | --- |
| OWNER_AUTH_ENABLED | true | 기본 false. 꺼져 있으면 인증 경로는 `owner_auth_disabled`. |
| OWNER_EMAIL | owner@example.test | 번호를 받는 단일 소유자 주소. 브라우저에서 바꿀 수 없다. |
| OWNER_AUTH_ORIGIN | https://finance.example.test | 정규 HTTPS origin 하나(경로·끝 `/`·와일드카드 불가). |
| SMTP_HOST | smtp.example.test | 실제 값은 메일 서비스의 안내와 대조해 배포 때 명시. |
| SMTP_PORT | 465 | 1~65535. |
| SMTP_SECURITY | ssl | `ssl` 또는 `starttls`. 평문 fallback·인증서 검증 해제는 없다. |
| SMTP_USER | owner@example.test | OWNER_EMAIL 과 같아야 한다. |
| SMTP_PASSWORD | (앱 비밀번호, 여기에 적지 않음) | 응답·로그·오류에 나오지 않는다. |
| SMTP_FROM | owner@example.test | OWNER_EMAIL 과 같아야 한다. |
| SECRET_KEY | (32자 이상 무작위, 여기에 적지 않음) | 기본 `change-me-in-production`이거나 32자 미만이면 인증 준비 실패. |

하나라도 비었거나 유효하지 않으면 기능 전체가 `owner_auth_disabled`로 닫힌다. `.env.example`은 이번 변경에 포함되지 않았으므로
실제 `.env`에 위 이름을 직접 추가한다(이 저장소의 `.env`는 읽거나 바꾸지 않았다).

## 정책 수치(코드 상수: `owner_auth_service.py`)

- 인증번호 6자리, 5분 유효, 한 번호당 오입력 5회 후 폐기. 성공 소비는 1회(병렬 검증에서도 세션 하나만 발급).
- 인증 세션 10분 절대 만료, 자동 갱신 없음. 로그아웃·재인증 시 이전 세션 폐기/교체.
- 번호 재발송 대기 60초, 소유자 계정 전체 발송 1시간 5회(슬라이딩 윈도). 새 쿠키·새 번호·프로세스 재시작으로 초기화되지 않는다(DB 공유).
  대기 60초도 소유자 전체에 적용되므로 다른 브라우저도 같이 기다린다.
- 인증 경로 요청 자체(상태 조회 포함) 앱 전체 1분 30회. 일반 API에는 적용하지 않는다. X-Forwarded-For 기반 차등 제한은 없다.
- 인증 전 브라우저 context 쿠키는 1시간 유지.

## API (`/api/v1/owner-auth`)

모든 응답은 `Cache-Control: no-store`. 오류는 `{"detail": {"code": "...", "message": "..."}}`.
성공 응답(`GET /status`, `POST /request-code`, `POST /verify-code`, `POST /logout`)은 같은 모양이다.

    {
      "enabled": true,
      "authenticated": false,
      "code_sent": false,
      "recipient": "o***@example.test",
      "expires_at": null,
      "retry_after_seconds": 0,
      "csrf_token": "<문자열 또는 null>"
    }

- `expires_at`: UTC ISO 8601(`2026-12-19T09:10:00Z`). 인증됨이면 세션 만료, 아니고 `code_sent`면 번호 만료, 아니면 `null`.
- `retry_after_seconds`: 0 이상 정수. 다음 번호 발송이 가능해질 때까지 남은 초.
- `csrf_token`: 쿠키 context가 있을 때만 문자열. 로그아웃 응답과 기능 꺼짐 상태는 `null`.
- 기능이 꺼져 있으면 `GET /status`는 200으로 `enabled:false`(그 외 필드 비어 있음, 쿠키 없음)를 돌려주고 DB를 건드리지 않는다.

| 경로 | 동작 |
| --- | --- |
| GET /status | 상태 조회. 쿠키가 없거나 만료/폐기면 새 인증 전 context 와 쿠키·CSRF 발급(메일은 보내지 않음). Origin 헤더가 있으면 정확히 일치해야 한다. |
| POST /request-code | 고정 소유자 주소로 번호 발송. 본문은 무시한다(수신자·SMTP 호스트 지정 불가). 성공 시 `code_sent:true`, `expires_at`=번호 만료, `retry_after_seconds`=60. 번호는 응답에 없다. |
| POST /verify-code | 본문 `{"code": "123456"}`. 성공 시 이전 context 폐기, **새 쿠키·새 CSRF 토큰** 발급, `authenticated:true`, `expires_at`=세션 만료(10분). |
| POST /logout | 서버 세션 폐기 + 쿠키 삭제(Max-Age=0). 응답 `authenticated:false`, `csrf_token:null` — 이어서 `GET /status`로 새 context 를 받는다. 재발송 대기·소유자 카운터는 지우지 않는다. |

POST 세 개는 모두 `Origin: <OWNER_AUTH_ORIGIN>`(정확히 일치, 헤더 필수)과 `X-CSRF-Token: <status/verify 응답의 csrf_token>` 가 필요하다
(로그아웃은 쿠키가 아예 없으면 Origin 만 확인하고 200).

오류 코드: `owner_auth_disabled`(403), `owner_auth_required`(401), `owner_auth_expired`(401), `owner_code_invalid`(400, 남은 시도 안내 포함),
`owner_code_expired`(410), `owner_code_consumed`(409), `owner_attempts_exceeded`(403), `owner_rate_limited`(429 + `Retry-After`),
`owner_csrf_failed`(403), `owner_origin_forbidden`(403), `owner_mail_unavailable`(502; 결과 불명이면 `Retry-After: 60`).
발송 실패(`MailNotSent`)는 한도 예약을 되돌리고, 결과가 불명하면(시간 초과·전송 중 끊김·요청 취소) 대기·시간당 한도를 그대로 유지하며
자동 재발송하지 않는다. 결과 불명 상태의 번호는 실제 도착했을 수 있으므로 입력은 허용한다. 보내지 못한 번호는 입력해도 `owner_code_invalid`.

## 쿠키

- 이름 `__Host-owner_session`, 값은 서버가 만든 무작위 토큰(DB에는 SHA-256 해시만 저장).
- 속성: `HttpOnly; Secure; SameSite=Strict; Path=/`, Domain 없음(host-only). 인증 전 `Max-Age=3600`, 인증 후 `Max-Age=600`.
- 쿠키 값과 CSRF 토큰은 다르다. CSRF 토큰은 서버 비밀키 HMAC으로 context 에 묶여 있고 JS 응답/메모리로만 다룬다.

## 백업 세 경로 권한(`/api/v1/backups/download|preview|restore`)

전역 API 키 middleware 는 정확한 (method, path) 7개(위 인증 4개 + 백업 3개)에 대해서만 담당 라우트에 위임한다. 끝 슬래시·하위 경로·다른 method 는
기존대로 `X-API-Key` 를 요구한다. 라우트의 판정 순서:

1. `X-API-Key` 헤더가 있으면(빈 값 포함): 유효 → 통과(기존 서버 호출 경로, 확인 헤더/토큰 계약 그대로). 틀림 → 세션과 무관하게 401 `invalid_api_key`.
   (API_KEY 미설정 + 소유자 인증 꺼짐이면 기존 403 `backup_disabled`.)
2. 키 헤더가 없고 두 수단이 모두 꺼져 있으면 403 `backup_disabled`.
3. 소유자 세션 쿠키: 서버에서 매 요청 확인. 만료 401 `owner_auth_expired`, 없음/폐기/인증 전 401 `owner_auth_required`.
   쿠키로 `preview`/`restore`(POST)를 호출하면 `Origin` + `X-CSRF-Token` 필수. `download`(GET)는 Origin 이 있으면 일치해야 한다.
4. 그 외 401 `owner_auth_required`.

인증 완료는 복원 승인이 아니다: 복원은 여전히 미리보기 토큰(`X-Backup-Confirm-Token`)과 `X-Backup-Confirm: RESTORE` 가 필요하다.

## 저장·migration·CSV 호환

- migration `0014_owner_auth` (down_revision `0013`): `owner_auth_contexts`, `owner_auth_challenges`, `owner_auth_limits`.
  장부 테이블과 FK 가 없고 ZIP·빈 장부 판정·복원 대상에 포함되지 않는다. 복원은 현재 인증 상태를 덮어쓰지 않는다.
- downgrade 는 인증 행이 하나라도 남아 있으면 거부한다(운영 downgrade 는 범위 밖).
- CSV 백업 `FORMAT_VERSION=1`, ZIP 안 장부 `schema_revision=0013` 은 **장부 데이터 계약 버전**이며 그대로다. 실제 DB 리비전은 0013 또는 0014 만
  명시 허용하고, 0012·알 수 없는 향후 리비전·복수 head·필요 테이블/열 누락은 거절한다. DB 리비전을 0013 으로 위장하지 않는다.
- 만료 후 1시간 지난 context/challenge 만 정리하며, 유효 세션과 한도 카운터는 지우지 않는다.

## 미검증(운영 단계)

실제 메일 수신, 네이버 등 실제 SMTP 호스트·포트·보안모드, 실브라우저 쿠키/다운로드, 외부 HTTPS 종단의 전달 헤더·접근제어,
운영 PostgreSQL 17 에서의 migration/복원은 이 구현에서 확인하지 않았다(합성 시계·합성 전송기·로컬 PG16 격리 스키마로만 검증).
