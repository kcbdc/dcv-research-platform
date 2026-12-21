# DCV Research Platform v1.0.3 — Matrix 읽기 폭증 및 연구 큐 복구

## 확인된 운영 증거
사용자 제공 DCV research compute #443:
- 4건 모두 refresh_validation_matrix, core research 작업 0건.
- D1 326,621 rows read, 각 첫 3 Matrix 작업에서 약 100,000씩 증가.
- 누적 실패: advance_project 120, collect_project 14, generate_report 1, seed_candidates 5.
- 후보 confirmed_feasible 141, infeasible 40, other 11; Cycle 24 Evidence r4025로 보고됨.
- 로그에는 v1.0.2의 app_version/code_revision/job_outcomes가 없고, 같은 #443 실행의 과거 로그가 제공됨.
  사용자가 패치를 반영했다고 보고했지만 실제 실행 체크아웃이 해당 버전인지는 아직 확인되지 않음.
- 120개의 정확한 last_error는 제공되지 않았으므로 특정 CPU, 쿼리, D1 한도를 단정하지 않음.

## 코드 수정
1. Matrix scoped JOIN의 실제 SQLite query plan은 프로젝트 전체 simulation_runs와 validations를 우선 탐색하고 json_each를 반복 스캔했다. 이제 후보 목록을 외부 반복자로 고정하고 후보·단계·증거 버전별 indexed latest-row probes를 통해 최신 필요한 기록만 읽는다. 기존 confirmation 재사용 및 human_recompute 우선 규칙 유지.
2. 기존 hot indexes 유실/ledger 불일치에 대비해 0047 index-only idempotent migration 및 runner preflight 추가. 기존 데이터/테이블/바인딩은 변경하지 않는다.
3. 운영 wrangler 설정에서 CORE_PIPELINE_ON_ACTIONS=true. Worker는 UI/API/공식자료/LAB을 계속 담당하되, core research 큐(advance, measure/seed, validate, fit, recompute, approve)를 먼저 선점하거나 emergency 실행하지 않는다. Actions가 atomic claim으로 이 큐를 처리하며, dispatch 및 기존 5분 cron 안전망 유지. 기존 hybrid 모드는 flag를 false로 바꾸면 사용 가능.
4. Matrix만 due이면 먼저 scheduler 실행; Matrix는 연구 진행/계산/적합 이후 낮은 우선순위. 오래된 실패 이력을 지우거나 모두 무제한 재시도하지 않고 현재 연구 주기에서 필요한 새 작업을 예약.
5. Actions 시작부터 app_version, code_revision, core_pipeline 표시; core_jobs와 matrix_jobs 분리; 누적 실패의 안전한 error_class를 summary/log에 출력.
6. 승인 화면에서 G4 FAIL을 '검증 기준 미충족'으로 표시. G4 과학적 판정을 PASS로 변경하지 않는다.
7. v1.0.1~v1.0.3 누적 변경 파일만 제공. .github/workflows 포함. 기존 소스의 다른 파일은 덮어쓰지 않는다.

## 적용
1. 최신 repository main을 먼저 백업/커밋한다. 압축 해제 후 repo 루트에 경로 구조 그대로 덮어쓰기. GitHub 웹 업로드 시 .github/workflows 누락 주의. package.json, src/lib/util.js, scripts/actions-runner.mjs, wrangler.jsonc, 새 migrations/0047 및 모든 변경 파일을 한 커밋에 반영. 이 누적 패치는 제공받은 main-9 소스 기준이어서 동일 경로를 별도로 수정했다면 diff 검토 후 병합한다.
2. Deploy Cloudflare Worker 실행이 성공하면 /api/health에서 version=1.0.3, core_pipeline=github-actions를 확인.
3. GitHub Actions > DCV research compute > Run workflow(main)으로 **새 실행** 시작. 이전 #443 로그와 혼동하지 말 것.
4. Compute and resume research jobs 시작의 runner_version에서 app_version=1.0.3, core_pipeline=github-actions 및 SHA를 확인.
5. job_started advance_project/compute_candidate 등과 core_jobs, matrix_jobs, d1_rows_read, failure_diagnostics 확인.
6. core_jobs=0이 계속되거나 실패가 반복되면 새 DCV stall diagnostics (read-only) workflow > Run workflow > Summary의 blockers 및 grouped error_class 공유. 기존 연구가 실제로 대기/완료 상태라면 데이터 추가 없이 G4 PASS를 만들지는 않는다.

## 테스트
- 전체 회귀시험 (Node test concurrency 2): 429/429 PASS.
- 사용자 보고와 동일한 141/11/40 후보 상태, 120 누적 실패 및 Matrix-only queue를 로컬 SQLite에 구성한 재현시험:
  advance_project 우선 실행, 현재 scope에서 compute job 예약, 기존 120 실패 기록 보존, G4 FAIL 유지, Cycle24 보존.
- Matrix SQL 실행계획에서 전체 프로젝트 선행 탐색 제거와 exact candidate keys 확인.
- 과거 revision과 current revision 및 최신 결과 선택, Human verdict 우선 규칙 확인.
- 실제 운영 DB에 쓰거나 원격 배포를 실행하지 않았음. D1 rows read의 실제 감소량과 연구 재개 결과는 신규 운영 로그에서 검증해야 함.
