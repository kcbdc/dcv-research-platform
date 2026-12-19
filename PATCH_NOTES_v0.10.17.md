# DCV v0.10.17 연구 구조 정상화 패치
기준: 첨부 ZIP v0.10.16 (commit f80b2370e770d69c2dad1f72640295dad1ec9004).
운영 배포·D1 직접 변경은 수행하지 않았습니다.

## 적용 전
1. 기존 Git 저장소 및 D1 백업(기존 배포·자동 수집 실행이 있으면 정리/일시정지).
2. ZIP을 **기존 프로젝트 루트**에 덮어쓰기. 변경 파일만 포함되어 있습니다.
3. 기존 D1 DB 바인딩을 유지. DB 삭제/재생성 및 전체 초기화 금지.
4. GitHub main에 변경을 커밋/푸시하면 기존 deploy workflow가 0043 파일을 감지해 migration 적용 및 테스트 후 배포합니다. 수동 배포 시 반드시 **동일 DB**에 먼저 `npx wrangler d1 migrations apply DB --remote` 실행 후 `npm run deploy`.
5. 기존 주기/응답/시뮬레이션/보고서 보존 여부와 새로운 작업을 확인. 0043은 과거 superseded 오류의 상태 코드와 구버전 HOLD/종료 마커만 정리합니다. 신규 프로토콜 활성화나 새 Cycle 개설을 강제하지 않습니다.

## 15개 과제 반영 수준
| # | 반영 |
|---|---|
|1|모형 적합 상태 FITTED 및 판별력 PASS/HOLD/FAIL 분리. 표본/구간 부족 HOLD|
|2|33명/990건 역판별 회귀 테스트에서 적합 성공, 도입 불가|
|3|실제 인간 모형으로 기존 confirmation 시나리오 재계산, 부정적 결과 포함. 전체 historical/stress 인간모형 교차 실험은 별도 추가 연구 필요|
|4|공통 데이터셋 선택과 SHA-256 고정 분석 스냅샷: 모델/논문 집계/GLMM. 과거 기록의 누적 현황과 구분|
|5|research_outcomes 독립 저장, 연구 분석 완료와 승인 분리. 과학적 승인 절차 및 15%p 기준 유지|
|6|보고서 생성 프로젝트 상태 변경 제거; 실제 승인후 종료 전환은 orchestrator 책임|
|7|FINAL_RESEARCH/INTERIM_RESEARCH, 음성/미결정 인간 결과 및 민감도 분석 포함; 내부 분석 완료이며 학술 가설 입증이나 실제 도입 승인이 아님|
|8|프로토콜·시나리오·보정·인간 모델·코드 fingerprint 및 완전히 동일한 입력의 historical/stress/external 실행 재사용. 전역 revision 및 과거 raw 데이터는 보존. 모든 원천 증거의 완전한 이벤트 소싱/독립 버전 이전은 미적용|
|9|신규 run에 reviewer_model_id, reviewer_model_snapshot_id, reviewer_parameters_hash, reviewer_performance_status, source_run_id 기록. 기존 run은 소급 조작하지 않음|
|10|EXCLUDE 사유별 세션수와 사전등록 주분석 vs 품질 플래그 포함 탐색적 민감도. 기존 표본 제외 기준 유지; 원자료 전체 복구는 아님|
|11|사전등록 신규 Cycle에서만 선택할 수 있는 calibration_explanation_v1 모드. 기존 main_v2 동일 유지. 10문항씩이므로 신뢰도별 정확도는 반올림한 설계값; 참가자를 새로 모집하고 조건 간 비교 분석해야 함|
|12|superseded와 failed 상태 분리. 구버전 오류 이력의 last_error는 보존|
|13|후보 queue 중복 억제, 동일 데이터 모델/동일 판정 해시 ID, revision 확인. D1 운영 동시성 및 장애복구 부하 시험은 별도 필요|
|14|공식 통계 시나리오와 실제 지급결제 outcome 검증 구분, 보고서와 run provenance 표기|
|15|동일 스냅샷 GLMM 패키지, CSV SHA-256, 독립 R 실행 스크립트, 수렴/특이성 기록. 실제 R GLMM은 운영 데이터와 R/lme4/digest가 있어야 하며 미실행|

## 신규 실험 설정 (기존 진행 Cycle에 적용하지 말 것)
새 사전등록 프로토콜로 계획 시 project_config.validation_json 설정을 기존 정의 변경 경로에서 업데이트:
```json
{"human_experiment_mode":"calibration_explanation_v1","human_confidence_condition":"calibrated","human_explanation_level":"enhanced"}
```
confidence_condition: calibrated / overconfident / underconfident.
explanation_level: basic / enhanced.
기본값 기존 balanced 6 correct, 4 wrong 유지. 신규 조건에 대한 독립 실험, 윤리/사전등록 계획 및 표본 산정 필요.

## 실제 운영 확인 SQL
```sql
SELECT id,research_cycle,evidence_revision FROM projects ORDER BY created_at DESC LIMIT 1;
SELECT version,research_cycle,evidence_revision,
 json_extract(model_json,'$.fit_status') fit_status,
 json_extract(model_json,'$.performance_status') performance_status,
 json_extract(model_json,'$.deployment_eligible') deployment_eligible,
 json_extract(model_json,'$.n') trials,
 json_extract(model_json,'$.participants') participants,
 json_extract(model_json,'$.analysis_snapshot_id') snapshot_id
FROM reviewer_models WHERE project_id=(SELECT id FROM projects ORDER BY created_at DESC LIMIT 1)
ORDER BY version DESC LIMIT 3;
SELECT phase,json_extract(result_json,'$.reviewer_model_id') model_id,
 json_extract(result_json,'$.reviewer_performance_status') performance,COUNT(*) n
FROM simulation_runs WHERE project_id=(SELECT id FROM projects ORDER BY created_at DESC LIMIT 1)
AND evidence_revision=(SELECT evidence_revision FROM projects ORDER BY created_at DESC LIMIT 1) GROUP BY phase,model_id,performance;
SELECT research_cycle,evidence_revision,outcome_json FROM research_outcomes WHERE project_id=(SELECT id FROM projects ORDER BY created_at DESC LIMIT 1) ORDER BY research_cycle DESC,evidence_revision DESC LIMIT 3;
SELECT status,last_error,COUNT(*) n FROM jobs WHERE project_id=(SELECT id FROM projects ORDER BY created_at DESC LIMIT 1) AND type='generate_report' GROUP BY status,last_error;
```
예상: 기존 분석 표본과 입력이 동일할 경우 현행 인간 성능 실패는 FITTED + FAIL + deployment_eligible=0 으로 기록되며 G4 승인 성능 기준은 실패 상태 유지. 이후 재계산 및 내부 연구 분석 완료가 가능. 실제 수치와 작업 완료 시점은 운영 자료·큐 상태에 따라 달라집니다.

## GLMM 독립 실행
관리자 인증으로 GET /api/projects/:id/reviewer-glmm-package 결과 JSON을 파일로 저장. 분석 스냅샷이 고정되었는지 확인.
신뢰하는 자체 플랫폼의 export만 사용. 로컬 R 및 lme4, digest 설치 후:
```sh
node scripts/verify-reviewer-glmm.mjs reviewer_package.json glmm_output
```
glmm_coefficients.csv, glmm_session.txt, glmm_execution.txt 확인. profile CI, 수렴, singular fit 및 데이터 대표성은 독립 심사 필요. 실행 성공만으로 학술 승인하지 말 것.

## 주의
- 새 연구 분석 완료는 등록된 내부 후보 분석 범위의 완료이지 모든 연구명제의 지지나 실제 제도 도입 승인이 아닙니다.
- 이전 시뮬레이션은 그대로 보존하며, 신규 exact hash가 없는 결과는 동일 입력 재사용 대상이 아닙니다.
- 기존 API/스키마 호환을 위해 전역 evidence_revision을 삭제하지 않았습니다. 신규 Run 입력해시를 기준으로 재계산 비용을 줄였으나 실제 D1 비용은 운영 측정 필요.
- 최신 human model은 한 Cycle/Revision 내 하나의 분석 스냅샷으로 고정됩니다. 다음 인간 증거 일괄 flush로 새 revision이 열리면 다시 적합됩니다.
- 운영 배포 검증과 실제 GLMM 실행 전에는 15개 모두가 운영 검증을 마쳤다고 해석하지 마십시오.

## 테스트
최종 병렬 실행 392개 중 391개 통과, 기존 10ms 샘플링 속도 벤치마크 1개 시간 임계치 초과. 해당 테스트 파일을 단독 재실행하여 3/3 통과했습니다. 운영 D1 성능과 실제 R 실행은 별도 검증 대상입니다.
