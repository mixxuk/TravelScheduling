# T31 부하 테스트 환경: 가짜 Google 응답·Docker 구성·부하용 사용자 시드

## 결정

- **위치:** 부하 테스트 도구는 서버 워크스페이스의 `apps/server/load/`에 둔다. 시드가 서버의 `opaque-token`, 세션 저장소, 여행 생성 트랜잭션을 그대로 쓰고, 가짜 Google이 서버 어댑터의 요청 형식을 따르기 때문이다. 서버의 `lint`·`typecheck`·`test`가 이 폴더도 검사한다. `src/`는 `load/`를 import하지 않는다(테스트로 검사). 실행 안내와 측정 결과는 `docs/load-tests/`에 둔다.
- **가짜 Google:** e2e의 방식(`NODE_OPTIONS=--import`로 서버에 미리 불러와 `globalThis.fetch`를 바꾸기)을 그대로 쓴다. 응답 생성은 `load/google/responses.ts`로 옮겨 e2e 대역(`tests/e2e/support/google-doubles.mjs`)과 부하 대역(`load/google-doubles.mjs`)이 같이 쓴다. 가짜 `fetch` 조립은 `fake-fetch.ts`, 지연·실패는 `faults.ts`가 맡는다.
  - 부하 대역만 `FAKE_GOOGLE_*` 환경 변수로 지연(고정·균등·정규분포)과 실패(HTTP 오류 비율·상태, 응답 없음 비율)를 적용한다. e2e 대역은 지연·실패 없이 기존 응답과 JWKS를 그대로 낸다.
  - 응답 없음은 호출자의 중단 신호가 끊을 때까지 기다린다. 서버 어댑터의 10초 `AbortSignal.timeout`과 T29의 Routes 동시 요청 슬롯이 실제 시간 초과처럼 동작한다. 실패 시 `fetch`처럼 신호의 이유(`TimeoutError`)로 거부한다.
  - 부하 대역은 처리하지 않는 `googleapis.com` 주소(JWKS 등)를 404로 응답한다. 어떤 키가 설정되어 있어도 Google로 요청이 나가지 않는다.
  - 설정 값이 잘못되면 미리 불러오는 단계에서 예외를 던져 서버가 시작하지 않는다. 기본값으로 조용히 실행하면 측정 조건을 잘못 기록할 수 있기 때문이다.
  - 난수는 시드를 받는 결정적 생성기(mulberry32)로 만든다. 요청 순서가 같으면 같은 지연·실패가 재현된다.
  - 미리 불러오는 파일들은 `tsx` 없이 Node의 타입 제거로 실행되므로 지울 수 있는 TypeScript 문법만 쓰고, `.ts` 모듈 사이에는 타입 import만 둔다. 실행 시 연결은 진입 파일(`.mjs`)만 한다.
- **Docker:** `apps/server/load/compose.yaml`에 `db`(postgres:16), `migrate`, `server`를 둔다. `db`와 `server`는 `deploy.resources.limits`의 CPU·메모리를 `.env`의 `LOAD_*` 값(기본값은 compose 파일과 `.env.example`)으로 정한다. 서버 이미지는 잠금 파일로 서버 워크스페이스만 설치한 뒤 `next build`하고 `next start`로 실행한다. Google 키는 compose 파일에 고정한 가짜 값만 쓰고 환경에서 읽지 않는다. 포트는 호스트 루프백에만 연다.
- **시드:** `npm run load:seed`가 `DATABASE_URL`의 DB에 사용자 N명(한 트랜잭션), 사용자별 세션(기존 `PostgresMobileSessionStore.issue`, `newOpaqueToken`·`hashOpaqueToken`, 앱과 같은 30일), 사용자별 여행 M개(기존 `insertTrip`, `parseTripCreation`으로 검증한 입력)를 만든다. 토큰 목록은 Git에서 제외한 `apps/server/load/out/tokens.json`에 소유자 전용 권한으로 쓴다. 서버에 테스트용 로그인 경로를 추가하지 않는다.

## 이유

- 미리 불러오기는 서버 코드와 빌드 산출물을 바꾸지 않고 외부 호출만 대체한다. 불러오지 않으면 `fetch`가 Node 기본 구현 그대로이므로 운영 경로가 바뀌지 않는다. e2e가 이미 같은 방식으로 실제 `next start`를 검증하고 있다.
- e2e와 부하가 응답 생성 코드를 공유하면 어댑터 요청 형식이 바뀔 때 한 곳만 고치면 된다. 지연·실패는 부하에만 필요하므로 부하 진입 파일에서만 켠다.
- 시드는 앱이 실제로 쓰는 저장소 함수를 재사용해 세션 해시·만료와 여행 행 구조가 운영과 같게 한다. 사용자 삽입은 집합 연산 한 번으로 하고, 세션과 여행은 기존 함수의 계약(세션별 만료 정리, 여행별 트랜잭션)을 유지하려고 하나씩 호출한다.

## 대안

- **서버 코드에 가짜 제공자를 주입하는 환경 변수 스위치:** 운영 코드 경로에 테스트용 분기가 생기므로 택하지 않았다.
- **별도 HTTP 가짜 서버(WireMock 등) 컨테이너:** 어댑터의 Google 주소가 고정되어 있어 주소를 바꾸는 운영 코드 변경이나 DNS·TLS 설정이 필요하다.
- **부하용 로그인 경로 또는 가짜 JWKS로 `POST /api/session` 사용:** 요구사항이 테스트 전용 로그인 경로를 금지한다. 가짜 JWKS를 쓰면 서버의 허용 클라이언트 ID 설정을 부하용으로 바꿔야 하고, 로그인 자체의 부하가 측정에 섞인다. 필요하면 별도 시나리오로 추가한다.
- **compose 파일을 저장소 루트에 둠:** 부하 테스트 전용 설정이므로 시드·가짜 응답과 같은 폴더에 모았다. 빌드 컨텍스트는 저장소 루트이고 `Dockerfile.dockerignore`로 서버·공용 패키지만 보낸다.

## 검증

| 완료 기준 | 테스트 |
|---|---|
| ① 결정적 Places·Routes 응답, 지연·실패 설정 | `apps/server/tests/load-google-doubles.test.ts`(실제 Places·Routes·경로 모양 어댑터로 파싱, 분포별 지연, 오류·시간 초과가 `*ProviderError`로 전달, 시드 재현성, 설정 검증) |
| ① 불러오지 않으면 동작 불변 | `apps/server/tests/load-preload.test.ts`(미리 불러오지 않은 Node의 `fetch`가 기본 구현과 같음, 모듈 import만으로는 설치되지 않음, `src/`가 대역을 import하지 않음, 부하·e2e 대역을 실제 Node로 불러와 응답 확인) |
| ② Compose·자원 한도·운영 빌드 | `apps/server/tests/load-compose.test.ts`(`docker compose config` 결과의 한도·기본값·덮어쓰기, `.env.example`과 compose 기본값 일치, Dockerfile의 `next build`/`next start`). Docker가 없는 개발 컴퓨터에서는 건너뛰고, `CI`가 설정되면 반드시 실행한다 |
| ③ 시드 | `apps/server/tests/load-seed-db.test.ts`(PostgreSQL에서 사용자·해시 세션·여행 생성, 실제 인증기로 토큰 확인, 같은 레이블 재사용 시 남는 행 없음, `npm run load:seed`가 소유자 전용 토큰 파일을 쓰고 기본 위치가 Git에서 제외됨) |
| ④ 실행 절차 | [실행 안내](../load-tests/README.md) |
