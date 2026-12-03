# 부하 테스트 실행 안내 (Mac, Docker)

서버를 작은 컨테이너에 띄우고 부하 도구로 요청을 늘려 장애를 재현하기 위한 환경이다(T31). 부하 시나리오와 기록 양식은 T32에서 이 폴더에 추가한다. 측정 결과는 이 폴더에 날짜별 파일(`YYYY-MM-DD-제목.md`)로 남긴다.

> **실제 Google 키를 넣지 않는다.** 부하 환경의 서버는 Places·Routes 응답을 프로세스 안에서 가짜로 만든다. `googleapis.com`으로 가는 요청은 네트워크로 나가지 않는다. `compose.yaml`은 키를 고정된 가짜 값(`fake-load-test-key`)으로 넣고, `.env`나 셸 환경 변수의 키를 읽지 않는다. 실제 키로 부하를 걸면 요금과 쿼터가 소모되므로 금지한다([요구사항 §2](../requirements.md)).

## 구성

| 파일 | 역할 |
|---|---|
| `apps/server/load/compose.yaml` | `db`(PostgreSQL 16), `migrate`(마이그레이션 한 번 실행 후 종료), `server`(운영 빌드 `next start`). `db`와 `server`에 각각 CPU·메모리 한도가 있다 |
| `apps/server/load/Dockerfile` | 서버 이미지. 잠금 파일로 서버 워크스페이스만 설치하고 `next build` 후 `next start`로 실행한다 |
| `apps/server/load/.env.example` | 설정 값과 기본값. `.env`로 복사해 바꾼다(`.env`는 Git에서 제외) |
| `apps/server/load/google-doubles.mjs` | 서버에 `NODE_OPTIONS=--import`로 미리 불러오는 가짜 Google. compose의 `server`만 켠다 |
| `apps/server/load/seed.ts` | 부하용 사용자·세션·여행을 DB에 직접 만들고 토큰 파일을 쓴다 |

## 실행 순서

준비: Docker Desktop, Node 24, 저장소 루트에서 `npm ci`.

```bash
cd apps/server/load
cp .env.example .env            # 처음 한 번. 한도·가짜 응답 설정은 여기서 바꾼다
docker compose up -d --build    # 이미지 빌드 → DB → 마이그레이션 → 서버
docker compose ps               # db·server가 healthy, migrate가 exited (0)인지 확인
docker compose logs server | grep fake-google   # "[fake-google] Places and Routes are simulated" 확인
```

서버는 `http://127.0.0.1:3000`(포트는 `LOAD_SERVER_PORT`)에서 받는다. 비로그인 `GET /api/trips`가 401이면 준비된 것이다.

### 부하용 사용자 만들기

저장소 루트에서 실행한다. `DATABASE_URL`은 compose의 DB(호스트 루프백 `LOAD_DB_PORT`, 기본 55432)를 가리킨다.

```bash
DATABASE_URL=postgresql://load:load@127.0.0.1:55432/load npm run load:seed -- --users 100 --trips 3
```

- 사용자 N명(`--users`, 기본 10), 사용자마다 30일짜리 모바일 세션 하나, 사용자마다 여행 M개(`--trips`, 기본 3)를 만든다. 세션은 앱 로그인과 같은 방식으로 토큰의 SHA-256만 DB에 저장한다. 서버에 테스트용 로그인 경로는 없다.
- 토큰은 `apps/server/load/out/tokens.json`(`--out`으로 변경)에 쓴다. 파일 권한은 소유자 전용(600)이고 Git에서 제외된다. **이 파일의 토큰은 그 DB에서 그대로 쓰이는 Bearer 토큰이다. 커밋하거나 공유하지 않는다.**
- 형식: `{ label, createdAt, expiresAt, users: [{ userId, token, tripIds: [...] }] }`. 요청에는 `Authorization: Bearer <token>`을 붙인다.
- 실행마다 새 사용자를 만든다(`google_id = load:<label>:<번호>`, `--label`을 생략하면 무작위). 같은 `--label`을 다시 쓰면 아무것도 만들지 않고 실패한다.
- 여행은 가짜 Google이 아는 도쿄 장소(공항·호텔·관광지 8곳)로 만든 3일 일정이며, 날짜와 방문지가 여행마다 바뀐다. 도시 요금 프로필은 만들지 않는다(질문 기록 참고).

### 정리

```bash
docker compose down        # 컨테이너 중지. DB 데이터(볼륨)는 남는다
docker compose down -v     # DB 볼륨까지 삭제. 다음 up에서 빈 DB로 시작한다
```

같은 조건으로 전후를 비교할 때는 `down -v` 후 같은 시드 명령으로 다시 만든다.

## 자원 한도 바꾸기

`apps/server/load/.env`의 값을 바꾸고 `docker compose up -d`를 다시 실행하면 바뀐 컨테이너만 다시 만든다.

| 설정 | 기본값 | 의미 |
|---|---|---|
| `LOAD_SERVER_CPUS`, `LOAD_SERVER_MEMORY` | `1`, `512m` | 서버 컨테이너 CPU 수(소수 가능)와 메모리 상한 |
| `LOAD_DB_CPUS`, `LOAD_DB_MEMORY` | `1`, `1g` | PostgreSQL 컨테이너 CPU와 메모리 상한 |
| `LOAD_DB_MAX_CONNECTIONS`, `LOAD_DB_SHARED_BUFFERS` | `100`, `128MB` | PostgreSQL `max_connections`, `shared_buffers` |
| `LOAD_SERVER_PORT`, `LOAD_DB_PORT` | `3000`, `55432` | 호스트 루프백(127.0.0.1)에 여는 포트 |

적용 확인: `docker stats`의 `LIMIT` 열, 또는 `docker compose config`. Docker Desktop 자체에 배정한 CPU·메모리(설정 → Resources)가 컨테이너 한도보다 커야 한도가 의미 있다. 측정 기록에는 Mac 기종, Docker Desktop 배정량과 위 값을 함께 적는다.

## 가짜 Google 응답 설정

`FAKE_GOOGLE_*` 값은 `server` 컨테이너에만 전달된다. 비우면 지연 없이 항상 성공한다. 값이 잘못되면 서버가 시작하지 않고 로그에 이유를 남긴다.

| 설정 | 형식 | 의미 |
|---|---|---|
| `FAKE_GOOGLE_LATENCY` | `<ms>`, `fixed:<ms>`, `uniform:<최소>-<최대>`, `normal:<평균>,<표준편차>` | Places·Routes 요청마다 응답 전 지연. 정규분포의 음수는 0으로 자른다 |
| `FAKE_GOOGLE_ERROR_RATE` | 0–1 | 이 비율의 요청에 HTTP 오류로 응답한다 |
| `FAKE_GOOGLE_ERROR_STATUS` | 400–599 (기본 503) | 위 오류의 상태 코드 |
| `FAKE_GOOGLE_TIMEOUT_RATE` | 0–1 (오류 비율과 합이 1 이하) | 이 비율의 요청에 응답하지 않는다. 서버 어댑터의 10초 타임아웃이 끊는다 |
| `FAKE_GOOGLE_HANG_MS` | 밀리초 (기본 60000) | 중단 신호가 없는 요청이 응답 없이 기다리는 최대 시간 |
| `FAKE_GOOGLE_SEED` | 정수 (기본 1) | 지연·실패를 정하는 난수 순서. 같은 값이면 요청 순서가 같을 때 같은 결과 |

- 응답 내용은 결정적이다. 장소 상세는 고정 목록(`sample-*`)과 `load-place-<번호>`(번호마다 정해진 좌표, 09:00–21:00 영업)를 지원한다. 이동시간은 두 좌표의 거리로 계산한다.
- 로그인용 Google 키 목록(`www.googleapis.com`) 등 다른 `googleapis.com` 주소는 404로 응답한다. 부하 사용자는 시드로 만든 세션을 쓴다.
- 지도 화면용 Maps JavaScript 키는 이미지에 넣지 않는다. 공유 페이지(`/share/[token]`)의 지도는 표시되지 않지만 공유 API(`/api/share/[token]`) 부하에는 영향이 없다.

## 주의

- 부하는 이 Docker 환경에만 건다. 다른 서버나 실제 Google에 걸지 않는다.
- CI는 부하를 걸지 않는다. `npm test`가 compose 파일 검사(`docker compose config`), 가짜 응답, 시드 스크립트만 검사한다.
- 측정 결과(환경·자원 한도·시나리오·부하 단계·p50/p95/p99·오류율·처리량·DB 연결 수)는 이 폴더에 날짜별로 남긴다. 에이전트는 측정 결과를 지어내지 않는다.

설계 결정과 대안: [T31 결정](../decisions/T31-load-test-environment.md)
