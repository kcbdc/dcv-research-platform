# v0.10.14 — 파이프라인 정지(Cycle 24 · r4,025) 구조 진단과 수정, BIS 층 판정 수정

## 1. 진단 (업로드된 논문 패키지 2026-12-15 데이터 기준)

| 관측 | 근거 | 원인 |
|---|---|---|
| G3~G6가 계속 WAIT, 단계가 COMPUTE에서 멈춤 | 후보 192개 중 `provisionally_feasible` 45개, `unresolved` 8개가 탐색 단계에서 멈춤. UNEVALUATED(=pending)는 0 | 탐색을 통과한 후보의 다음 작업(confirmation/refinement)이 사라지면 그 후보는 영원히 "active"로 남는다. 복구 로직은 `pending`만 다시 예약했다. `advanceProject`는 active>0이면 매 tick `cdrs_boundary_search`로 돌아가 `validate_project`(G3)에 도달하지 못했다. |
| 작업이 사라진 경위 | `evidence.registered` 4,024건(11/14 하루에 대부분), 모두 HUMAN_TRIAL | 인간실험 응답 1건마다 evidence_revision이 +1 증가했다. 계산 도중 리비전이 바뀌면 `compute_scope_changed_during_run`으로 실패하고, 시도 횟수 5회를 소진하면 작업이 영구 실패 처리됐다. 또한 historical/stress 실행은 리비전 단위로 묶여 있어, 응답 1건마다 확정 후보 93개의 강건성 실행 186건이 모두 무효화됐다. |
| 계산이 하루 몇 건만 진행 | 최근 2일 `cdrs.run` 10건, 수집 관련 감사 로그 2,813건 | 무거운 계산은 GitHub Actions에서만 돈다(Worker Free 10 ms CPU 제한, 계산 1건 ≈ 55–70 ms). 그동안 Worker는 FDIC 수집을 61분마다 다시 돌렸다(아래 참고). D1 호출 한도를 함께 쓰므로 Actions 쪽 D1 REST가 429로 밀릴 수 있다. |
| FDIC 수집 무한 반복 | 2일간 financials 304회, SOD 297회, 재순위 601회, 전부 inserted 0 | 초기 빌드가 만든 FDIC 소스 행이 스키마 기본 cadence(60분)를 유지했다(enable은 행이 있으면 건너뜀). 게다가 2-링크 tick마다 81개 에피소드 재순위 계산을 다시 했다. |
| BIS 0 "전원 탈락" | 매트릭스 BIS: PASS 0 · FAIL 0 · **HOLD 92** | 수집 실패가 아니다(rows 39 = 3계열 × 2012–2024, D*=0.610). Stress 300 episode가 시나리오 42개에 나뉘어 BIS 3개 시나리오에는 후보당 약 21 episode만 배정된다. 가족별 Bonferroni z≈4.25에서 초과 0건의 Wilson 상한은 0.46으로 loss_exceed_max 0.10을 넘을 수 없다. 따라서 **구조적으로 항상 HOLD**였고, 퍼널 UI가 HOLD를 "전원 탈락"으로 표시했다. |
| Matrix 간헐적 503 | — | GET마다 "가장 오래된 캐시 행" 기준으로 신선도를 비교해 사실상 매번 192행을 전부 재계산했다. NA 행이 있으면 모든 stress result_json을 Worker로 읽어 파싱했다. 그 결과 CPU 제한을 초과했다. |
| 보고서가 11/7 Cycle 9에 고정 | — | 자동 보고서는 "계산 작업이 하나도 대기 중이 아닐 때"만 생성된다. 큐가 비지 않아 한 달 넘게 생성되지 못했다. 대시보드(155명·4,119건)와 보고서(152명·3,990건)가 다른 이유이기도 하다. |

## 2. 변경

1. **정지 후보 복구** (`orchestrator.recoverStrandedCandidates`): `provisionally_feasible`/`unresolved` 후보 중 진행 중 작업이 없는 후보는 마지막으로 저장된 단계를 재실행한다. 저장된 결과를 재사용하므로 재계산이나 새 증거는 없다. 이 재실행이 전이 규칙을 다시 적용해 잃어버린 confirmation/refinement를 예약한다. 5분 간격으로 실행된다(`RECOVERY_SWEEP_SECONDS`).
2. **G3–G5 중간 진행** (`advanceInterimGates`): Synthetic 확정 후보 전원에게 현 리비전 historical+stress가 있으면, 다른 후보가 탐색 중이어도 validate → fit_reviewer → recompute → finalize를 진행한다. **최종 승인은 후보 풀이 모두 끝날 때까지 보류**한다(`approveProject`가 `candidate_pool_incomplete`로 HOLD). regret 순위가 불완전한 풀에서 정해지지 않도록 하기 위해서다.
3. `compute_scope_changed_during_run`은 시도 횟수를 쓰지 않고 30초 뒤 재대기열에 넣는다.
4. **인간실험 증거 배치화**: 응답은 즉시 저장한다. 리비전은 `HUMAN_EVIDENCE_BATCH_MINUTES`(기본 360분)마다 1회만 올린다. 0으로 두면 기존 방식(응답마다)이다. 관리자가 즉시 반영하려면 `POST /api/projects/:id/human-evidence/flush`를 호출한다. 대시보드 승인 패널에 대기 건수를 표시한다.
5. **BIS/ECB 검정력 보강 (EXTERNAL-POWER-v1)**: 새 `external` 단계는 공식 BIS/ECB 매핑 시나리오만, 그룹별 표본 n = 2 × ⌈z²(1−p)/p⌉(현 설정에서 약 326)로 재평가한다. confirmation/historical/stress 결과와 G3 규칙은 바꾸지 않는다(가산 증거). Matrix/Figure 6·7은 external 결과가 있으면 그것을 쓰고, 없으면 stress 하위집합을 쓰되 HOLD 사유를 `UNDERPOWERED_STRESS_SUBSET`으로 표시한다.
6. **퍼널 표시**: 통과 0이라도 FAIL이 없으면 "전원 보류"(노란 빗금)로 표시하고 "전원 탈락"과 구분한다. Figure 7과 보고서 문구도 함께 수정했다.
7. **Matrix 503**: 후보별로 SQL에서 신선도를 판정한다. 요청당 최대 `MATRIX_INLINE_REFRESH`(기본 40)개만 재계산하고 응답의 `refresh_pending`으로 남은 수를 알린다.
8. **FDIC**: kind별 cadence 하한(financials 7일, SOD 30일), 패스 종료 시에만 재순위 계산, 빈 수집에는 감사 로그를 남기지 않는다. 마이그레이션 0039가 기존 행의 cadence를 교정한다.
9. **보고서 기아**: 최신 보고서가 `REPORT_MAX_AGE_HOURS`(기본 12시간)보다 오래되면 계산 작업이 대기 중이어도 진행 체크포인트 보고서를 생성한다.
10. **GitHub Actions 처리량 확대**: 실행 1회당 한도를 240초·5건·D1 호출 220회에서 840초·30건·900회로 늘렸다. 워크플로 timeout은 8분에서 20분으로 늘렸다. D1 호출 간격(1.25초)과 429 백오프는 그대로이고, 대기열이 비면 바로 종료한다. 저장소 Settings → Secrets and variables → Actions → **Variables**의 `DCV_RUNNER_SECONDS`·`DCV_RUNNER_MAX_JOBS`·`DCV_RUNNER_MAX_CALLS`로 조정할 수 있다. 
    - 비공개 저장소라면 주의한다. 밀린 작업이 있는 동안에는 실행이 거의 끊김 없이 이어져 하루 최대 약 1,400분을 쓸 수 있다(무료 2,000분/월). 필요하면 `DCV_RUNNER_SECONDS`를 낮추거나, 밀린 작업이 해소된 뒤 cron 간격을 `*/15`로 늘린다. 공개 저장소는 Actions 시간 제한이 없다.
11. **선택: Worker 무거운 계산** `WORKER_HEAVY_COMPUTE=true`: Workers **Paid** 플랜일 때만 켠다. Free(10 ms CPU)에서는 실패한다. Actions 병목을 없앤다.

## 2-1. 10인 AI 연구실 정지 수정
운영 D1의 lab_campaigns 행은 볼 수 없었다. 대신 코드에서 연구실을 **영구히** 멈추는 경로 네 가지를 찾아 모두 자동 복구되도록 했다.
1. **옛 마감일**: 캠페인은 생성 시점의 마감일을 계속 쓴다. 그래서 `LAB_DEADLINE_AT`(2027-01-30)을 바꿔도 반영되지 않았다. 옛 마감일에 도달하면 300개 중 일부만 끝낸 채 'completed'(패키지 생성)로 멈췄고, 이 상태에서는 화면의 '마감 2027. 1. 30. 적용' 버튼도 숨겨졌다. 이제 캠페인 자신의 마감일이 지났고 배포 설정 마감일이 더 늦으면 자동으로 연장해 재개한다(진행 중 lease·사용자 일시 중지·300개 완료는 건드리지 않음). 버튼도 미완료 캠페인이면 항상 보인다.
2. **'확인 필요'(attention) 영구 정지**: AI 타임아웃·JSON 오류 등 일반 오류가 5번 쌓이면 다시는 실행되지 않았다. 이제 `LAB_ATTENTION_COOLDOWN_MINUTES`(기본 60분)가 지나면 자동 재개한다.
3. **오류 누적**: 실패한 작업을 건너뛰어도 error_count가 초기화되지 않아, 흩어진 실패가 쌓여 2번으로 이어졌다. 이제 건너뛸 때 초기화한다.
4. **Workers AI 일일 무료 할당량(10,000 neurons)**: 70B 모델 기준 하루 약 10건이면 소진된다. 그 뒤로는 30분마다 헛되이 재시도했다. 이제 할당량이 초기화되는 UTC 00:07(KST 09:07)에 재개하고 `AI_DAILY_QUOTA`로 표시한다. 선택 사항으로 `LAB_REVIEW_AI_MODEL`(예: `@cf/meta/llama-3.1-8b-instruct-fast`)을 설정하면 검토 역할 7개가 저비용 모델을 써서 하루 처리량이 크게 늘어난다(작성자·리더는 70B 유지, 검토 품질은 낮아질 수 있음).
- 연구실 화면에 **상태 진단**(일시 중지 / 마감 도달 / 확인 필요 / AI 할당량 소진·재개 시각 / 예약됨)을 표시한다.
- `lab.js` 캐시 키가 0.7.0에 머물러 있어 옛 화면이 남을 수 있었다. 0.10.14로 올렸다.

## 2-2. Actions 실행 중 D1 7500 오류 (배포 후 로그)
- 로그상 compute 작업 1건당 D1 **약 5만 행**을 읽었다(호출 506회 시점 누적 1,091,455행). 원인은 검증 매트릭스를 갱신할 때마다 실행되는 "최근 인간 모델 적합 기록" 조회다. `action IN (...) ORDER BY created_at DESC,id DESC` 형태라 인덱스를 쓰지 못하고, 프로젝트의 audit_log 약 5.3만 행을 매번 전부 훑었다.
- D1 Free 플랜은 하루 500만 행 읽기가 한도다. 한 번 실행에 100만 행 이상을 읽으면 한도에 닿는다. 작업 쿼리와 lease 해제 쿼리가 **동시에** 7500으로 실패한 것도 SQL 버그보다는 한도 소진과 맞는 증상이다. 다만 D1 원문 오류 메시지가 숨겨져 있어 확정하지는 못했다.
- 수정: 마이그레이션 0040에서 `audit_log(project_id, action, created_at)` 인덱스를 추가했다(추가만 하며 감사 기록은 지우지 않는다). 조회는 action별 인덱스 탐색(각 1행)으로 바꿨다(`latestReviewerFit`).
- 수정: D1 오류의 엔진 메시지(SQLite/한도 문구만, 인증 오류는 제외, 토큰 형태는 마스킹)를 진단에 `d1_message`로 남긴다. 한도 초과는 `D1_DAILY_LIMIT`으로 분류해 작업 실패가 아니라 보류로 처리한다(시도 횟수를 쓰지 않음).
- 수정: runner 1회 실행의 D1 읽기 상한은 `DCV_RUNNER_MAX_ROWS`(기본 40만 행)이다.

## 2-3. v0.10.15 후속 (재실행 관찰 반영)
- **G3가 계속 WAIT였던 이유**: 중간 G3는 "확정 후보 **전원**의 historical+stress가 갖춰질 때"만 실행되도록 되어 있었다. 그런데 확정 후보가 계속 늘어났다(100 → 109). 새로 확정된 후보에게는 아직 강건성 실행이 없으므로 조건이 끝내 충족되지 않았다. 이제 강건성 실행이 갖춰진 확정 후보부터 검증하고, `INTERIM_VALIDATE_MINUTES`(기본 60분)마다 새로 갖춰진 후보를 추가한다.
- **Matrix 503 / 그림 미리보기 실패 / '프로젝트 조회 실패: 503' 공지**: 플랫폼 코드는 503을 직접 반환하지 않는다. 따라서 Cloudflare가 Worker 자원 한도 초과(CPU)로 돌려준 503으로 본다. 가장 무거운 GET은 `/thesis`다. 요청마다 약 830KB 집계를 수천 행 읽고 result_json을 전부 파싱해 새로 만든다. Matrix도 GET 안에서 재계산한다.
  - `/thesis`: 백그라운드 작업(`build_thesis_snapshot`, Actions)이 만든 스냅샷(마이그레이션 0041)을 파싱하지 않고 그대로 내보낸다. 증거가 바뀌면 오래된 스냅샷을 즉시 보여 주고 재생성을 예약한다(리비전 변경 시 즉시, 그 외에는 30분 간격). 첫 생성 전에는 202와 "생성 중" 안내를 반환한다. 필요하면 `THESIS_INLINE=true`로 이전 방식을 쓸 수 있다.
  - Matrix: 운영 Worker에서는 GET 중 재계산을 하지 않는다(`refresh_pending` 표시). `refresh_validation_matrix` 작업이 60개씩 갱신한다.
- 캐시 키를 0.10.15로 올렸다(이전 thesis.js가 브라우저에 남지 않도록).

## 2-4. v0.10.16 — D1 Rows read 과다(5.54M / 5M) 수정
실측 대신 재현 측정을 했다. 논문 패키지의 실제 테이블(감사 로그 53,708 · 시뮬레이션 3,547 · 후보 192 · 인간 관측 4,119)로 DB를 만들고, Cron 1회·작업 1건·화면 요청이 실행하는 SQL을 모두 기록한 뒤 SQLite 실행 통계로 재생했다.
| 경로 | 원본(업로드 zip) | v0.10.16 | 원인과 조치 |
|---|---|---|---|
| Matrix 화면 폴링 1회 | 약 14.6만 행 | 약 1.6천 행 | GET마다 전체 재계산 → 백그라운드 작업 + 5분 간격 점검. 폴링도 20초에서 60초로 늘림 |
| compute 작업 1건 | 약 13.6만 행 | 약 5.6천 행 | 감사 로그 전체 스캔(0040 인덱스) + 매트릭스 갱신이 리비전 전체 실행을 읽음 → 해당 후보만 읽음 |
| `/thesis` 1회 | 약 57만 행 | 약 480행 | 스냅샷 제공 |
| Cron 1분 | 약 3.7천 행 | 약 120행 | 대기 작업 전체를 훑는 claim → 작업 유형별 인덱스(0042). 매분 실행되던 advance를 10분 간격으로. GitHub 상태 점검은 3분 간격 |
| **v0.10.14에서 내가 넣은 회귀** | — | 수정 | 멈춘 후보 복구 쿼리가 후보마다 jobs 전체를 json_extract로 훑었다(1회 약 25만~100만 행). 5분 제한은 Worker 메모리에 있어 Cron마다 초기화됐다. 쿼리를 인덱스 조회 3개로 바꾸고, 실행 간격 기록은 D1(`maintenance_sweeps`)에 둔다. |
- 하루 추정치(Cron 1,440회, 작업 300건, 화면 4시간 열람 기준; 행 수는 SQLite VM 단계 ÷ 3으로 근사): 원본 구조 약 1.6억 행 → 약 290만 행. 실제 D1 계측과는 다를 수 있으니, 배포 다음 날 Cloudflare 대시보드의 Rows read로 확인한다.
- 계정 사용량은 D1 6개 합계다. dcv-research 외 DB의 읽기도 포함된다.

## 3. 배포
1. 마이그레이션: `npm run db:migrate:remote` (0039 추가 전용, 데이터 삭제 없음). Actions 워크플로도 자동 적용한다.
2. `npm run deploy` (predeploy가 lab 코드 번들을 재생성한다).
3. 배포 후 "▶ 자동 진행 1회"를 1–2회 누른다. 5분 내 `compute.stranded_recovered` 감사 로그가 생기고 confirmation 작업이 대기열에 들어가야 한다.
4. Actions 처리량 확인: GitHub → Actions에서 `DCV research compute`의 최근 실행 간격을 본다. 공개 저장소는 60일간 활동이 없으면 GitHub가 schedule을 자동 중지하므로, 그 경우 다시 활성화한다. `GITHUB_ACTIONS_TOKEN`이 Worker 시크릿에 있어야 즉시 dispatch된다.

## 4. 이번에 바꾸지 않은 것 (권고)
- **BIS D 매핑의 level 성분**: 총 cashless 거래량은 2012–2024에 단조 증가하므로, 같은 계열 안의 백분위인 `level_only`는 항상 1.000이 된다. 정보량이 없는 스트레스 점(D=1)이다. 현 주기 매핑을 동결하기 위해 바꾸지 않았다. 다음 주기에서 1인당 거래·GDP 대비 비율 등 국가 간 비교 기준으로 교체하기를 권한다(BIS-CPMI-D-v2).
- **공식 매핑의 리비전 내 변동**: `officialValidationScenarios`는 실시간 매핑을 읽는다. 따라서 같은 리비전 안에서도 BIS 데이터가 갱신되면 stress/external 시나리오가 달라질 수 있다. external 실행은 사용한 매핑(기간·값)을 `external_power.groups[*].mapping`에 기록한다.
- **revalidation_from 고착**: "DEFINE부터 재검증" 표시는 과거 이벤트 중 가장 이른 단계를 과학적 승인 전까지 유지한다. 계산에는 영향이 없다.
- **e나라도움 522**: Cloudflare → apis.data.go.kr 연결 시간 초과(외부)이다. 기존 이어받기(partial:resume_next_page)를 유지한다. Case B 맥락 데이터이며 후보 검증 판정에는 쓰이지 않는다.

## 5. 테스트
- 전체 389/389 통과(기존 372 + 신규 17, `tests/v0114_pipeline_unstick.test.mjs`).
- 신규 end-to-end 테스트는 원본 코드에서 실패한다(후보 12개 영구 정지). 패치 후에는 G3 PASS까지 진행한다.
- 운영 D1에서의 동작, Actions 처리량, 외부 API는 로컬에서 검증하지 않았다.
