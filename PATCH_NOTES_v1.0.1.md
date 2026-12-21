# DCV Research Platform v1.0.1 — 정체 복구 및 리뷰어 모델 판정 분리

기준: 제공 원본 dcv-research-platform-main-9.zip (Git 504a677c6891a42d1ca55cdda979a950ec1c40be).
운영 기준선(사용자 보고): Cycle 24 / Evidence r4,025 / 대시보드 141·11·40 / 인간 155명·4,119건 / 시뮬레이션 965 batches / G4 FAIL / Funnel Human 14 / Matrix 14 PASS·Human 62/141 / Reviewer Model WAIT / BOJO HTTP 522.
운영 화면 자체는 관리자 토큰 입력창까지 확인했고, 운영 D1·GitHub Actions 실행 로그는 접속하지 않았다. 이하 원인은 제공 소스에서 확인한 결함과 정체를 재현한 로컬 시험 결과이며, 원격 실행 중단의 단일 원인으로 확정하지 않는다.

## 확인된 코드 결함과 변경

1. **UI 모순**: 모델 카드가 G4=PASS일 때만 READY라고 표시하므로 적합 완료 후 성능 FAIL도 WAIT로 표시했다. 모델 존재 여부와 성능 판정 분리(FITTED · FAIL/HOLD/PASS). 적합 행은 최근 20개 작업 목록과 별도로 조회. 작업이 삭제되었거나 이전 작업만 남았다면 실시간 적합 여부는 현재 cycle/revision의 모델 행으로 판정한다.
2. **G3/G4 복구 누락**: 중간 검증이 끝난 뒤 fit 작업이 유실되면 validate의 후속 실행을 기다리다가 영구 대기할 수 있었다. 현재 리비전 검증 완료 후보를 확인한 뒤 fit 작업을 멱등하게 보충한다. 동결된 모델이 이미 존재하거나 같은 관측 마커의 현재 범위 표본 HOLD이면 불필요한 재적합을 하지 않는다. 최근 영구 실패는 1시간 후 제한적 재시도. 이전 incomplete HOLD는 historical/stress가 실제로 도착하면 재검증.
3. **G5 진행**: G4 성능 FAIL은 실제 부정적 결과다. 모델 적합과 성능을 혼동하지 않고 현재 모델을 이용한 후보별 탐색적 재계산/화면용 human_screen을 계속한다. 누락된 후보별 재계산이 남은 report_ready/complete 프로젝트도 복구 대상이다. candidate별 필요한 human_recompute 또는 human_screen을 확인하고, 계산되지 않은 후보에 가짜 검증 결과를 쓰지 않는다. 동일 HOLD라도 후속 실제 재계산의 결과를 저장한다. G4 FAIL 및 배치 승인 제한을 완화하지 않는다.
4. **큐 및 실행기**: 노후 fit/validate/recompute/finalize/approve 작업을 우선 처리하도록 Actions 정렬 보정. 오래된 공유 전이 작업만 있더라도 GitHub dispatch 가능. 실패 dispatch 쿨다운 유지. 첫 핵심 job을 처리한 뒤 기존 backlog와 무관하게 정기 스케줄러를 실행(시간/API 여유가 있을 때). AI 연구실 예외는 핵심 큐와 분리하고, D1 속도/일일 한도는 기존처럼 정상 deferral 처리. Worker Cron의 스케줄러·fast lane·dispatch 오류를 구분하여 기록하고 뒤쪽 lane을 독립 실행한다. 누락된 import(nowIso) 보정.
5. **매트릭스**: 동결 cycle의 confirmation은 인간 관측 리비전 증가로 사라지지 않도록 validateProject의 규칙과 정렬. historical/stress/external/human은 현 revision만 사용. 다른 cycle은 사용하지 않는다. 이전 캐시를 규칙 버전 6으로 재빌드하고, 신규 결과가 전혀 없으면 기존 명시적 stale snapshot을 보존한다. G3는 최신 현 revision robust CONFIRM만 인정.
6. **e나라도움**: 마지막 성공 페이지가 next_fetch_at=NULL로 바뀌면서 즉시 due 상태가 되는 결함 수정. cursor, 수집 상태, coverage, 다음 수집시각을 한 UPDATE로 저장한다. 부분 페이지는 이전 전체 성공시각 유지. 동일 소스 동시 수집을 5분의 sync-run claim으로 제한한다. HTTP 522/네트워크/일시적 HTTP 오류는 검증된 행 유지, 실제 오류 기록, 30분 이내 재시도. hybrid Worker는 BOJO 요청 1회·15초로 제한하고 다음 재시도 due 시각부터 10분 동안 Actions에 먼저 기회를 준다(수동 force는 즉시, Actions 미처리 시 Worker도 재개). 외부 API의 원격 서버 장애 자체를 고칠 수는 없다.
7. **버전/UI 캐시**: package 및 APP_VERSION 1.0.1, public/index.html cache bust 변경, 연구 재현 코드 번들 재생성.

## 적용 순서
- 기존 GitHub 저장소(main) **루트**에 ZIP의 상대 경로 그대로 덮어쓸 것. 변경된 파일/회귀시험/패치 문서만 포함. 전체 저장소 또는 D1 덤프가 아님.
- D1 기존 binding, 프로토콜·seed·통계 유의조건, 기존 데이터·실험 참여자·승인·리포트 보존. 신규 SQL migration 없음. 기존 누락 migrations가 있다면 Actions 기존 검증/적용 절차에서만 처리한다.
- commit/push 후 GitHub Actions **Deploy Cloudflare Worker** 성공 확인.
- GitHub Actions **DCV research compute → Run workflow → main** 1회 실행. 해당 workflow는 이후 기존 5분 일정/dispatch로 재개.
- 사이트 강력 새로고침. Cycle 24/r4025 및 155/4,119 등의 기존 기준선이 유지되는지 확인(그 후 실제 새 작업·새 관측으로 수치가 변하는 것은 정상).

## 적용 직후 검증
- G4가 FAIL이었다면 현재 모델이 있는 상태에서 FITTED · FAIL로 전환되는지 확인. FAIL을 PASS로 강제 변경하지 않는다.
- fit_reviewer가 이미 적합된 리비전에는 다시 나타날 필요가 없다. 모델이 없고 충분한 표본 HOLD도 없는 경우 자동 복구 큐에 등록되는지 확인.
- 최근 작업의 recompute_project → compute_candidate(recompute) → finalize_recompute 순서와 실제 candidate별 Human 결과 증가 여부 확인. Matrix PASS 증가나 141/11/40 변화는 성공 조건이 아니다. 기존 계산을 재사용하면 batch가 증가하지 않을 수도 있다.
- BOJO last_status / next_fetch_at / sync audit의 error와 runtime 확인. 522가 지속되면 RETRY/DEGRADED는 올바른 상태일 수 있다. 데이터가 수집되면 실제 수집 건수/정상 다음 시각 확인.
- 상태가 여전히 정체라면 Actions 실행 목록의 단계(Secret 확인 → migration ledger → D1 preflight → Compute and resume research jobs), runner log의 job_started/job_completed/auxiliary_errors 또는 D1 rate limit 진단 및 /api/runner/status(관리자 토큰)을 확인. 토큰/키 자체를 공유하지 말고 오류 메시지·마지막 성공 시각만 전달할 것.

## 테스트
Node 24 테스트 및 SQLite D1 shim으로 검증. 원격 D1 데이터 변경, 실서버 배포, 실제 e나라도움 응답 복구는 이 패치의 작업 범위가 아니다.
