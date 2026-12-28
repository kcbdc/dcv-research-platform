import {researchOutcome} from './research_outcome.js';
import {researchDashboard} from './research_decision.js';
import { one, run, audit } from './db.js';
import { aiJson } from './ai.js';
import { nowIso, uid } from './util.js';
import { buildThesisData } from './thesis.js';
import { figureCatalog } from '../../public/figures.js';
import { buildModelSection, MODEL_MARKER } from '../../public/model.js';

const f = (v, d = 3) => (v == null || v === '' || !Number.isFinite(Number(v))) ? '-' : Number(v).toFixed(d);
const r4 = v => (v == null || !Number.isFinite(Number(v))) ? null : Math.round(Number(v) * 10000) / 10000; // thesis.js의 r4와 동일(해당 모듈은 export하지 않음)
const pct = (v, d = 1) => (v == null || !Number.isFinite(Number(v))) ? '-' : `${(Number(v) * 100).toFixed(d)}%`;
const cip = o => (!o || !o.n) ? '-' : `${pct(o.p)} [${pct(o.lo)}, ${pct(o.hi)}] (${o.k}/${o.n})`;
const cleanTex = s => String(s ?? '').replace(/\\\((.*?)\\\)/g, '$1').replace(/\\sigma/g, 'σ').replace(/\\alpha/g, 'α').replace(/\\tau/g, 'τ').replace(/\\delta/g, 'δ').replace(/\\([A-Za-z]+)/g, '$1');
const cell = v => String(v ?? '-').replace(/\|/g, '/').replace(/\n/g, ' ');
const mdTable = (head, rows) => `| ${head.join(' | ')} |\n|${head.map(() => '---').join('|')}|\n${rows.map(r => `| ${head.map((_,i)=>cell(r[i])).join(' | ')} |`).join('\n')}`;
const arr = v => Array.isArray(v) ? v.map(x => typeof x === 'string' ? x : JSON.stringify(x)).filter(Boolean) : (v ? [String(v)] : []);
const EST = { ema: 'EMA', kalman: 'Kalman', changepoint: 'Change-point', adaptive: 'Adaptive' };
const estName = e => EST[e] || e;
// Report-only metric rendering. The verdict remains visible, and every value
// comes from a stored run or validation record. N/A is not silently promoted.
export function matrixEvidenceCell(stage){
  const code=stage?.code||'MISSING',m=stage?.measurements||{};
  const num=v=>v==null||v===''||!Number.isFinite(Number(v))?null:Number(v).toFixed(3);
  const parts=[];
  for(const [label,key] of [['손실','loss_mean'],['FP','fp_rate'],['FN','fn_rate'],['검토','review_burden'],['복구','recovery_time']]){
    const value=num(m[key]);if(value!==null)parts.push(`${label} ${value}`);
  }
  const count=Number(m.count||stage?.n||0);
  // A standalone count is an observation, not a performance statistic.
  if(!parts.length&&count>0)parts.push(`${count}건 관측`);
  const verdict=code==='PASS'?'통과':code==='FAIL'?'미통과':code==='HOLD'?'경계':code==='MISSING'?'미검증':'판정 확인';
  if(parts.length)return `${parts.slice(0,2).join(' · ')} (${verdict}${count>0?`, ${count}건`:''})`;
  if(code==='MISSING'&&stage?.not_applicable)return stage.not_applicable==='REJECTED'?'비대상 · 탐색 탈락':'비대상 · 경계 보류';
  if(code==='MISSING')return stage?.source==='human_recompute_validation'?'인간 재계산 대기':'시나리오 미실행';
  return `판정 ${verdict} · 지표 미저장`;
}


// Refresh the *display* of a saved evidence snapshot without mutating its archived results.
// No missing measurement is fabricated; current connector coverage is explicitly labeled live.
export function patchLiveOfficialTable(markdown,official={}){
  const sources=official?.sources||[];
  if(!sources.length)return String(markdown||'');
  const rows=sources.map(x=>{
    const cov=x.coverage||{},count=Number(cov.rows||0);
    let status=count>0?(x.using_cached_data?'이전 수집자료 유지':x.readiness==='ok'?'수집 완료':String(x.readiness||'').startsWith('partial:')?'수집 진행 중 (다음 페이지 대기)':'수집자료 보유'):'수집 대기';
    if(x.readiness==='DISABLED')status='비활성';
    else if(x.readiness==='SECRET_MISSING')status='인증정보 확인 필요';
    else if(x.readiness==='CONFIG_REQUIRED')status='설정 필요';
    const first=cov.first_period||'-',last=cov.last_period||'-';
    return [x.case_layer||'-',x.connector_id||'-',x.data_role||'-',status,count,`${first} ~ ${last}`];
  });
  const table=mdTable(['Case','Connector','역할','상태','관측행','기간'],rows);
  const text=String(markdown||'');
  const heading='**표 3E. 공식 외부데이터 연결현황**';
  const ix=text.indexOf(heading);
  if(ix<0)return text;
  const start=text.indexOf('\n|',ix+heading.length);
  if(start<0)return text;
  let end=start;
  const lines=text.slice(start+1).split('\n');
  for(const line of lines){if(!line.trim().startsWith('|'))break;end+=line.length+1;}
  const lead='\n\n> 최신 DB 연결현황 (현재 조회 시점). 아래 표만 최신 수집 상태이며, 다른 분석 결과는 보고서 생성 당시 스냅샷입니다.\n\n';
  return text.slice(0,ix+heading.length)+lead+table+text.slice(end);
}

// Replace only the saved report's legacy 9B table with current-cycle D1-backed
// candidate metrics. Other archived sections are left untouched.
export function patchLiveMatrixTable(markdown,vm){
  const source=String(markdown||'');
  if(!vm?.rows?.length)return source;
  const heading=/\*\*표 9B\.[^\n]*\*\*/;
  const hit=heading.exec(source);if(!hit)return source;
  const start=source.indexOf('\n|',hit.index+hit[0].length);
  if(start<0)return source;
  const lines=source.slice(start+1).split('\n');
  let end=start;
  for(const line of lines){if(!line.trim().startsWith('|'))break;end+=line.length+1;}
  const rows=vm.rows.slice(0,20).map(r=>[
    r.label, ...['historical','synthetic','adversarial','bis','ecb','human'].map(k=>matrixEvidenceCell(r.statuses?.[k])),
    `${Number(r.survived_count||0)}/${Number(r.available_count||0)}`
  ]);
  const table=mdTable(['후보','Historical','Synthetic','Adversarial','BIS','ECB','Human','Score'],rows);
  const note='\n\n> 최신 D1 검증자료 기반 표 9B (현재 연구주기/증거 revision). 검증되지 않은 항목은 통과로 간주하지 않습니다.\n\n';
  return source.slice(0,hit.index)+ '**표 9B. 대표 후보 External Validation Matrix (상위 20행 · 실측지표/판정)**'+note+table+source.slice(end);
}

export function patchLiveHumanPool(markdown,pool={}){
  if(!pool?.enabled)return String(markdown||'');
  const status=pool.replication_cycle?'독립 재현 주기: 합산 금지':pool.eligibility_status==='PASS'?'참가자 수 기준 충족':'참가자 수 기준 미달';
  const line=`- 과거 완료 기록 재검증 후 현재 분석 합산: **${Number(pool.poolable_total||0)}명 / 기준 ${Number(pool.required_participants||32)}명 (${status})**. 이전 주기 인정 ${Number(pool.prior_included||0)}명, 동일인 중복 제외 ${Number(pool.deduped_same_subject||0)}건, 규약 불일치 ${Number(pool.prior_excluded_protocol_mismatch||0)}건, 교차주기 신원확인 불가 ${Number(pool.prior_excluded_identity_unverified||0)}건. 실제 검토자 모델의 품질·판별력 및 Human 재계산 통과 여부는 별도 검증합니다.`;
  const text=String(markdown||'');
  return text.replace(/(## 논문 사용 전 점검 사항\s*\n)/,`$1\n${line}\n`);
}

export function patchLegacyMatrixLabels(markdown){
  // Archived reports may contain a verdict-only matrix. Preserve failures as failures.
  return String(markdown||'').replace(/(\*\*표 9B\.[^\n]*\*\*[\s\S]*?)(?=\n(?:##|###|\*\*표 9C|> 해석:)|$)/g,section=>section
    .replace(/\bFAILED\b/g,'미통과 · 수치 미기록')
    .replace(/\bN\/A\b/g,'미검증 · 수치 없음')
    .replace(/\bSURVIVED\b/g,'통과 · 수치 미기록')
    .replace(/\bBOUNDARY\b/g,'경계 · 추가검증 필요'));
}

// One wording for the human sample everywhere. It states when it was counted, so a stored report is not read as the current state.
export function humanSampleSentence({asOf,cycle,started,eligible,required,registered}){
  const n=x=>Math.max(0,Number(x||0)),e=n(eligible),r=n(required),ok=e>=r;
  return `인간실험 표본(${asOf}${cycle?`, Cycle ${n(cycle)}`:''}): 참여 시작 ${n(started)}명, 완료·품질 기준을 충족한 주분석 적격자 ${e}명, 사전 기준 ${r}명(${ok?'충족':`${r-e}명 부족`}). ${ok?'표본 수 충족은 G4 통과를 뜻하지 않으므로 판별력 판정을 따로 확인하십시오.':'기준 인원이 확보되기 전에는 인간 검토자 성과와 G4를 결론으로 인용하지 마십시오.'}${n(registered)?` 누적 등록 ${n(registered)}명은 이전 주기와 미완료자를 포함한 수이며 주분석 표본이 아닙니다.`:''}`;
}

export function patchLiveHumanChecklist(markdown,live={}){
  const md=String(markdown||'');
  const line='- '+humanSampleSentence({asOf:'조회 시점',cycle:live.research_cycle,started:live.protocol_participants??live.eligible_participants,eligible:live.publication_participants,required:live.min_participants||32,registered:live.participants??live.cumulative_participants});
  const participantBullet=/^- (?:현재 인간실험 규약|인간실험 표본)[^\n]*$/m;
  if(participantBullet.test(md))return md.replace(participantBullet,()=>line);
  const legacyBullet=/^- 현재 인간실험[^\n]*(?:사전 기준|미달|참가자)[^\n]*$/m;
  if(legacyBullet.test(md))return md.replace(legacyBullet,line);
  return md.replace(/(## 논문 사용 전 점검 사항\s*\n)/,`$1\n${line}\n`);
}

const minHumanOf=t=>Number(t.definition?.content?.validation?.min_human_participants||32);
export function checklist(t) {
  const items = [], rv = t.reviewer, pn = t.empirical.panel, c = t.candidates, lc=t.empirical.loss_calibration, dr=t.doctoral_rigor, rep=t.independent_replication, ev=t.external_validity;
  const minP=minHumanOf(t);
  if (rv.participants < minP) items.push(humanSampleSentence({asOf:'보고서 작성 시점',cycle:t.project?.research_cycle,started:rv.protocol_participants??rv.participants,eligible:rv.participants,required:minP,registered:rv.cumulative_participants}));
  if (!rv.cluster_bootstrap?.B) items.push('반복측정 인간실험의 참가자-군집 bootstrap 불확실성 추정이 아직 없습니다.');
  if (pn.n && pn.estimated / pn.n > 0.5) items.push(`위기 사례 ${pn.n}건 중 reconstructed 자료가 ${pn.estimated}건(${pct(pn.estimated / pn.n, 0)})입니다. 결과는 이 재구성 규칙에 조건부임을 본문과 표에 유지하십시오.`);
  if (t.empirical.readiness !== 'FULL_EPISODE_PANEL') items.push(`실증 패널이 완전하지 않습니다(${t.empirical.complete_rows}/${t.empirical.target_rows}).`);
  if(c.by_class.unevaluated)items.push(`미평가 후보 ${c.by_class.unevaluated}개: 연산 완료 전 진행 보고서이며 최종 연구결과가 아닙니다.`);
  if (!c.by_class.confirmed) items.push(c.by_class.unevaluated===c.total && c.total>0?'모든 후보가 미평가입니다. CONFIRMED 0은 제약 위반의 결과가 아니라 계산 대기 상태입니다. Actions의 compute_candidate 실행 및 저장 결과를 확인해야 합니다.':'CONFIRMED 후보가 없습니다. 계산된 후보의 제약별 판정과 미평가·보류 수를 먼저 확인하십시오.');
  if (!t.reproducibility.protocol?.hash) items.push('확증 분석 전에 동결된 연구 프로토콜 해시가 없습니다.');
  if(dr&&!dr.hard_pass) items.push(`박사과정 연구엄밀성 HARD gate가 ${dr.hard_passed}/${dr.hard_total}만 통과했습니다: ${dr.checks.filter(x=>x.level==='HARD'&&!x.pass).map(x=>x.id).join(', ')}.`);
  if(!rep||rep.status==='NOT_STARTED') items.push('독립 replication cycle이 아직 시작되지 않았습니다. 최종 후보·제약·프로토콜을 동결한 뒤 새로운 seed/scenario namespace와 새로운 인간표본으로 재현하십시오.');
  else if(!['COMPUTATIONALLY_REPLICATED','SCIENTIFICALLY_REPLICATED'].includes(rep.status)) items.push(`독립 replication cycle 상태가 ${rep.status}입니다. replication 결과가 확정되기 전에는 탐색/확증 결과의 외적 재현성을 주장하지 마십시오.`);
  if (lc?.identification_status==='PROXY_ONLY') items.push('FP/FN 비용은 직접 관측된 사회적 비용이 아니라 peak-outflow 기반 경험적 proxy입니다. 직접 비용 추정치로 표현하지 마십시오.');
  if(ev?.claim_guard==='INTERNAL_ONLY') items.push('외부 타당도 게이트가 INTERNAL_ONLY입니다. 실제 공공 지급결제 결과에 대한 외적 타당성이나 정책 일반화를 주장하지 마십시오.');
  else if(ev?.claim_guard==='CONTEXT_ONLY') items.push('Case B 공공 지급결제 자료는 현재 맥락·환경 공변량 수준입니다. 지급정지/부정수급 결과 라벨 기반 외적 검증으로 표현하지 마십시오.');
  if (t.approval?.decision==='COMPUTATIONALLY_CONFIRMED') items.push('플랫폼의 자동 판정은 계산적 확인(COMPUTATIONALLY_CONFIRMED)입니다. 최종 학술적 승인에는 PI/심사자 수동 sign-off가 필요합니다.');
  items.push('위임 가능 영역은 명시된 제약·시나리오·설계공간에 조건부인 결과입니다. 인과효과나 보편적 정책 임계값으로 확대 해석하지 마십시오.');
  items.push('AI가 작성한 문장(요약·논의)은 초안입니다. 수치는 표와 D1 실행기록을 기준으로 직접 대조하십시오.');
  return items;
}

function factsForNarrative(t) {
  const c = t.candidates, b = t.selected || {}, rv = t.reviewer;
  return {
    research_question: cleanTex(t.definition.research_question),
    candidates_total: c.total, by_class: c.by_class,
    best_estimator_by_share: [...c.estimators].sort((a, b2) => (b2.share ?? 0) - (a.share ?? 0))[0]?.estimator ?? null,
    estimator_shares: c.estimators.map(e => ({ estimator: e.estimator, share: e.share })),
    decision: t.approval?.decision ?? null, evidence_level: t.approval?.evidence_level ?? null,
    selected: t.selected ? { estimator: b.estimator, sigma: b.sigma, tau: b.tau, alpha: b.alpha, K: b.K, d: b.d, W: b.W, m: b.m, max_regret: b.max_regret, boundary_score: b.boundary_score } : null,
    constraints: t.constraints,
    reviewer: { n: rv.n, participants: rv.participants, arr: rv.arr.p, false_accept: rv.false_accept.p, correct_override: rv.correct_override.p },
    empirical: { rows: t.empirical.panel.n, verified: t.empirical.panel.verified, estimated: t.empirical.panel.estimated, readiness: t.empirical.readiness }
  };
}

function fallbackNarrative(t) {
  const c = t.candidates, b = t.selected, rv = t.reviewer, top = [...c.estimators].sort((a, x) => (x.share ?? 0) - (a.share ?? 0))[0];
  const decision = t.approval?.decision || '미확정';
  const abstract = `본 보고서는 ${cleanTex(t.project.name)}에 대한 CDRS 실행 결과를 요약한다. ${c.total?`설계 후보 ${c.total}개 중 ${c.by_class.confirmed || 0}개(${pct((c.by_class.confirmed || 0) / c.total)})가 기초 계산상 확증 후보로 분류되었고`:'현재 연구주기의 설계 후보가 아직 생성되지 않아 후보 판정 결과가 없으며'}, 별도 승인 판정은 ${decision}(Evidence Level ${t.approval?.evidence_level ?? '-'})이다.${b ? ` 선택된 설계는 추정기 ${estName(b.estimator)}, σ=${b.sigma}, α=${b.alpha}, K=${b.K}, d=${b.d}이며 Minimax Regret은 ${f(b.max_regret, 4)}이다.` : ''}${!rv.n ? '' : rv.participants>=minHumanOf(t) ? ` 인간 검토자 ${rv.n}건(참가자 ${rv.participants}명)에서 적정 의존율은 ${pct(rv.arr.p)}로 추정되었다.` : ` 인간 검토자 실험은 적격 참가자 ${rv.participants}명으로 사전 기준 ${minHumanOf(t)}명에 미달하여 성과 추정치를 요약에 보고하지 않는다.`}`;
  const discussion = [
    top?.share > 0 ? `추정기별로는 ${estName(top.estimator)}의 위임 가능 비율이 ${pct(top.share)}로 가장 높았다(표 6). 다만 후보 수가 추정기마다 제한적이므로 신뢰구간의 폭을 함께 고려해야 한다.` : '',
    `현재 τ 수준은 ${[...new Set(c.list.map(x=>x.tau))].join(', ')}, d 수준은 ${[...new Set(c.list.map(x=>x.d))].join(', ')}이다. 한 수준뿐이면 해당 지연의 효과와 상호작용은 식별할 수 없다. K0/K1은 정의상 전량 검토이므로 B 상한이 1 미만일 때의 탈락은 실증 발견이 아니다. 추정기별 주변 비율은 신뢰도 정의와 base 공변량 차이에 조건부이며, 동일 환경의 신뢰도 절제 결과와 교정오차를 함께 확인해야 한다.`,
    `σ와 α의 상호작용은 그림 1과 표 5에 나타난 바와 같이 정보오차가 커질수록 위임 가능 비율이 어떻게 달라지는지를 보여 준다.`,
    rv.n ? `인간 관측의 표본은 ${rv.participants}명으로, 사전 기준 ${minHumanOf(t)}명을 ${rv.participants>=minHumanOf(t)?'충족한다':'충족하지 못한다'}. 기록에서 AI 오답 수용률은 ${pct(rv.false_accept.p)}, 정정 개입률은 ${pct(rv.correct_override.p)}였다. 이 비율을 시뮬레이션에 실제 반영했는지는 현재 revision의 검토자 모델과 재계산 기록으로 확인해야 하며 관측 수만으로 반영을 주장하지 않는다.` : `보고서 작성 시점에 현재 주기에서 ${rv.protocol_participants||0}명이 참여를 시작했으나 완료·품질 기준을 충족한 주분석 적격자는 ${rv.participants||0}명(사전 기준 ${minHumanOf(t)}명)이어서 인간 행동 보정은 수행하지 않았다. 누적 등록 ${rv.cumulative_participants||0}명의 기록 ${rv.cumulative_trials||0}건은 이전 주기와 미완료자를 포함한 원자료로 보존한다.`
  ].filter(Boolean).join(' ');
  return { abstract, discussion, implications: [['COMPUTATIONALLY_CONFIRMED','SCIENTIFICALLY_APPROVED'].includes(decision) ? '제시된 제약과 검증 프로토콜 하에서 위임이 가능한 설계 영역이 존재함을 보였다.' : '현재 증거만으로는 위임 가능 영역을 확정하기 어렵다.', '설계 변수(σ, α, K, d)를 함께 조정해야 위임 경계를 설명할 수 있다.'], next_steps: ['실제 손실함수와 사례별 모수 보정으로 계산 엔진 교체', '검토자 표본 확대와 참가자 간 이질성 분석', '경계 근처 후보의 반복 시드 검증'] };
}

export function buildMarkdown(t, ai, sourceNote) {
  const c = t.candidates, b = t.selected, rv = t.reviewer, pn = t.empirical.panel, figs = figureCatalog(t), figLine = n => { const g = figs.find(x => x.n === n); return g ? `\n![그림 ${g.label || n}. ${g.title}](figures/${g.file}.png)\n\n*그림 ${g.label || n}. ${g.title}*\n` : ''; };
  const L = [];
  L.push(`# ${cleanTex(t.project.name)}`, '', `> 자동 생성 연구 보고서 · DCV Research Platform v${t.app_version} · 생성 ${t.generated_at} · 프로젝트 ${t.project.id}`, '');
  L.push('## 0. 요약', '', ai.abstract, '');
  L.push('## 논문 사용 전 점검 사항', '', ...checklist(t).map(x => `- ${x}`), '');
  L.push(...buildModelSection(t, { figLine, estName, clean: cleanTex }));

  L.push('## 2. 연구 질문과 설계', '', '### 2.1 연구 질문', '', cleanTex(t.definition.research_question) || '-', '');
  const d = t.design, dimRows = [['σ (정보오차)', d.sigma], ['τ (처리 지연)', d.tau], ['α (정보처리 강도)', d.alpha], ['K (위임 권한)', d.K], ['d (승인 지연)', d.d], ['W (복구규칙)', d.W], ['m (조정)', d.m], ['추정기', (d.estimators || []).map(estName)]].map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : '-']);
  L.push('### 2.2 설계공간', '', '**표 1. 후보 설계공간**', '', mdTable(['변수', '수준'], dimRows), '', `탐색 후보 수 상한: ${d.max_candidates ?? '-'}. 설계 방식은 **${d.design_mode||'legacy'}**이다. balanced_factorial_v2에서는 추정기×α×W를 완전요인으로 구성하고 동일 nuisance block(σ·τ·K·d·m) 안에서 균형 비교한다. 결정적 설계 시드: ${t.reproducibility.design_seed}.`, '');
  const cs = t.constraints;
  L.push('### 2.3 제약조건', '', '**표 2. 위임 가능 판정 제약조건**', '', mdTable(['제약', '값'], [['평균 손실 상한', cs.loss_max], ['손실 초과율 상한', cs.loss_exceed_max], ['정지 오판(FP: 정상지급 차단) 상한', cs.fp_max], ['정지 누락(FN: 부정지급·유출) 상한', cs.fn_max], ['검토 부담 상한', cs.review_burden_max], ['복구시간 상한', cs.recovery_time_max], ['신뢰수준', cs.confidence]]), '');
  const rp=t.reproducibility.protocol, inf=t.selected?.inference;
  L.push('### 2.4 확증 분석 프로토콜과 다중비교 통제', '', rp?`확증 계산 시작 전에 연구 프로토콜 v${rp.version}을 동결하였다. SHA-256: \`${rp.hash}\` (동결 ${rp.frozen_at}). 정의·설계공간·제약·통계적 판정규칙이 변경되면 기존 시뮬레이션을 그대로 재사용하지 않는다.`:'동결된 연구 프로토콜이 없습니다.', '', inf?`확증/강건 단계는 ${inf.method} 보정을 사용한다. family size=${inf.family_size}, 동시 검정 수=${inf.simultaneous_tests}, 임계 z=${f(inf.z_critical,3)}로 후보 탐색에 따른 선택 편향을 보수적으로 통제한다.`:'확증 단계의 다중비교 정보가 아직 없습니다.', '');

  L.push('## 3. 실증 보정 데이터', '');
  if (pn.n) {
    const ds = pn.descriptives, row = (k, n) => [n, f(ds[k]?.mean), f(ds[k]?.median), f(ds[k]?.min), f(ds[k]?.max)];
    L.push(`위기 사례 패널은 ${pn.year_min}~${pn.year_max}년 ${pn.n}건이며, 검증(verified) ${pn.verified}건, 추정(estimated) ${pn.estimated}건이다. 파산 사례 비율은 ${cip(pn.failed)}이다.`, '', '**표 3. 위기 사례 패널 기술통계**', '', mdTable(['변수', '평균', '중앙값', '최소', '최대'], [row('peak_outflow', '최대 유출률'), row('concentration', '예금 집중도'), row('digital_adoption', '디지털 이용도'), row('severity', '심각도')]), '', figLine(5));
  } else L.push('사례 패널이 아직 가져와지지 않았습니다.', '');
  if (t.empirical.parameters.length) L.push('**부록 표 A1. 실증 모수**', '', mdTable(['모수', '값', '하한', '상한', '역할', '출처 구분'], t.empirical.parameters.map(p => [p.parameter_key, f(p.value_num, 4), f(p.low_num, 4), f(p.high_num, 4), p.parameter_role, p.provenance_type])), '');
  const lc=t.empirical.loss_calibration; if(lc?.n) L.push(`### 3.2 ${lc.n}개 사례 기반 손실 proxy 보정`, '', `FP와 FN의 의미는 엔진 기준으로 통일한다. **FP는 정지 오판(정상지급 차단)**, **FN은 정지 누락(부정지급·유출 미차단)**이다. 다만 위기 패널은 실제 지급정지의 사회적·재정적 비용을 관측하지 않으므로 c_FP와 c_FN은 **직접 식별된 비용계수가 아니라 peak outflow로 경험적으로 고정한 proxy**다.`, '', '**표 3A. 경험적 손실함수 보정값**', '', mdTable(['항목','값','보정 근거'], [['패널',`${lc.n}건 (실패 ${lc.failures}, 비실패 ${lc.nonfailures})`,'위기 사례 패널'],['c_FP',f(lc.c_fp,6),`비실패 사례 평균 peak outflow proxy [${f(lc.c_fp_low,4)}, ${f(lc.c_fp_high,4)}]`],['c_FN',f(lc.c_fn,6),`실패 사례 평균 peak outflow proxy [${f(lc.c_fn_low,4)}, ${f(lc.c_fn_high,4)}]`],['q75',f(lc.q75_outflow,6),'peak outflow 75백분위'],['q95',f(lc.q95_outflow,6),'목적함수 손실 정규화 기준'],['검토비용 c_R',f(lc.review_cost,6),'c_FP / T'],['재조정비용 c_A',f(lc.adjustment_cost,6),'c_FN / T']]), '', `보정 상태: **${lc.status}** · 식별 상태: **${lc.identification_status||'-'}** · provenance: ${lc.provenance}. proxy 범위는 강건성 시나리오에서 별도로 변동시키며, 직접 비용 추정으로 해석하지 않는다. 횡단면 81개 사례로 식별할 수 없는 복구 EWMA 계수 등은 설계 파라미터로 유지한다.`, '');


  const cu=t.empirical.calibration_uncertainty;
  if(cu?.B) L.push('### 3.3 보정계수 불확실성 전파', '', `verified/estimated 층을 유지한 ${cu.B}회 bootstrap과 reconstructed episode의 문서화된 측정오차(peak outflow ±0.05, severity ±0.10)를 함께 반영했다. θ₂ bootstrap 5–95% 범위는 ${f(cu.theta2?.p05,4)}–${f(cu.theta2?.p95,4)}, 양(+)의 비율은 ${pct(cu.theta2?.positive_share)}이다. 대표 draw는 stress scenario에 투입해 보정오차가 위임 경계까지 전파되도록 했다.`, '');
  const fd=t.empirical.fdic;
  if(fd){
    L.push('### 3.4 FDIC 원자료 연결 및 독립 검증 공변량', '', `FDIC CERT 연결은 확정 ${fd.links?.confirmed||0}건, 검토대기 ${fd.links?.pending||0}건이다. Financials는 ${fd.financials?.rows||0}행/${fd.financials?.episodes||0}개 episode, SOD는 ${fd.sod?.rows||0}행/${fd.sod?.episodes||0}개 episode를 저장했고, state-market HHI 검증지표는 ${fd.market_metrics?.rows||0}건이다.`, '', '**표 3B. FDIC 연결 커버리지**', '', mdTable(['계층','행/건','episode','기간/비고'], [['CERT linkage',fd.links?.total||0,fd.links?.confirmed||0,'confirmed만 자동수집'],['Financials',fd.financials?.rows||0,fd.financials?.episodes||0,`${fd.financials?.first_date||'-'} ~ ${fd.financials?.last_date||'-'}`],['SOD',fd.sod?.rows||0,fd.sod?.episodes||0,`${fd.sod?.first_year||'-'} ~ ${fd.sod?.last_year||'-'}`],['SOD state HHI',fd.market_metrics?.rows||0,fd.market_metrics?.episodes||0,'FDIC-SOD-STATE-HHI-v1']]), '', '> FDIC 파생 Financials/SOD 값은 **독립 검증 공변량**으로 저장하며 기존 위기 패널의 concentration 또는 peak_outflow를 자동 대체하지 않는다. SOD state HHI는 시장 정의가 다른 별도 지표이므로, 원 논문의 C와 동일 변수로 간주하지 않는다.', '');
    const rr=fd.reverification, rrows=rr?.rows||[];
    if(rrows.length)L.push('### 3.5 미국 사례 FDIC discrepancy 및 재검증 우선순위', '', `FDIC-REVERIFY-v1은 패널 concentration과 FDIC state-market HHI의 절대 차이, 패널 peak_outflow와 FDIC Financials의 최대 분기 peak-to-trough 예금 drawdown 차이를 각각 표본 내 percentile로 변환한 뒤 가용 차원의 평균을 discrepancy score로 사용한다. reconstructed 여부는 점수 가중치가 아니라 동률 우선순위와 해석 근거로만 사용한다. 따라서 이 표는 **원자료 재검증 작업의 우선순위**이며 통계적 이상치 검정이나 자동 데이터 교체 규칙이 아니다.`, '', '**표 3C. FDIC 재검증 우선순위 상위 10건**', '', mdTable(['순위','Episode','연도','자료','우선순위','Score','C','FDIC HHI','|ΔC|','Peak outflow','FDIC drawdown','|ΔD|'], rrows.slice(0,10).map(x=>[x.rank_num??'-',x.episode_name,x.year,x.provenance_type,x.priority_level,f(x.discrepancy_score,3),f(x.original_concentration,3),f(x.fdic_hhi,3),f(x.concentration_gap,3),f(x.original_peak_outflow,3),f(x.fdic_peak_drawdown,3),f(x.deposit_gap,3)])), '', '> 비교 정의가 서로 완전히 같지 않으므로 큰 discrepancy는 “오류 확정”이 아니라 **원자료 재검증 필요 신호**로만 해석한다. concentration 비교는 시장 정의 차이, deposit dynamics 비교는 측정기간 차이를 포함한다.', '');
    const wbr=fd.reviews?.rows||[],wbs=fd.reviews?.summary||{};
    if(wbr.length)L.push('### 3.6 Episode Reverification Workbench 검토결과', '', `Workbench에서는 CRITICAL/HIGH episode를 대상으로 원 논문 값, FDIC Financials/SOD 원자료, discrepancy 원인 후보와 인간 검토 체크리스트를 함께 검토한다. 현재 검토 ${wbs.total||0}건 중 RESOLVED ${wbs.resolved||0}건, IN_REVIEW ${wbs.in_review||0}건, ESCALATED ${wbs.escalated||0}건이다. 완료된 검토는 증거 revision에 기록되며 원 패널 값을 자동 대체하지 않는다.`, '', '**표 3D. Workbench 검토 현황**', '', mdTable(['Episode','연도','우선순위','검토상태','원인','권고조치','Evidence'], wbr.slice(0,20).map(x=>[x.episode_name,x.year,x.priority_level,x.review_status,x.cause_code||'-',x.recommended_action||'-',x.evidence_revision?`r${x.evidence_revision}`:'-'])), '');
  }
  const os=t.empirical.official_sources; if(os?.sources?.length){ const rows=os.sources.map(x=>[x.case_layer,x.connector_id,x.data_role||'-',x.last_status||'not fetched',x.coverage?.rows||0,`${x.coverage?.first_period||'-'} ~ ${x.coverage?.last_period||'-'}`]); L.push('### 3.7 공식 외부데이터 계층 (Case A / Case B)', '', 'Case A는 BIS CPMI·ECB·ECOS를 이용해 지급결제 디지털화, 은행 복원력, 한국 거시·지급결제 환경을 보강한다. Case B는 열린재정·e나라도움을 별도 계층으로 유지하여 국고금·보조금 지급정지 연구의 외적 검증 기반으로 사용한다. 새/변경 관측만 Evidence Revision을 발생시키며, 각 소스의 정의가 기존 논문 변수를 자동 대체하지 않는다.', '', '**표 3E. 공식 외부데이터 연결현황**', '', mdTable(['Case','Connector','역할','상태','관측행','기간'],rows), '');
    const maps=os.mappings||[]; if(maps.length){const mr=maps.map(x=>[x.mapping_key,x.method_version,x.period??'-',r4(x.value_num),x.mapping_key==='D_CPMI'?'CDRS D 외부검증/스트레스':x.mapping_key==='R_ECB'?'Resilience→θ 외부검증/스트레스':'외부검증']);L.push('**표 3F. CDRS 외부검증 매핑**','',mdTable(['Mapping','방법','기준기간','값','CDRS 사용'],mr),'','BIS의 D_CPMI는 원 패널의 digital_adoption을 덮어쓰지 않고 stress 단계에서 대체 D 시나리오로 사용한다. ECB의 R_ECB는 LCR 100%와 CET1 4.5%의 규제 최소기준 대비 headroom을 이용해 산출하고, 사전에 선언된 θ 범위 안의 대체 resilience 시나리오로만 사용한다. 두 매핑 모두 level-only/component-only/equal-weight 민감도 시나리오를 함께 실행하여 단일 가중치 선택에 결론이 의존하는지 확인한다.','');}
    L.push('> 열린재정·e나라도움 공개 API는 재정·보조사업의 집행환경 및 사업현황을 제공하는 외부 공변량 계층이다. 공개자료만으로 개별 부정수급 여부나 지급정지 정답 라벨을 확보했다고 해석하지 않는다.', ''); }

  L.push('## 4. 시뮬레이션 결과', '', '### 4.1 실행 개요', '', '**표 4. 단계별 시뮬레이션 실행량**', '', mdTable(['단계', '실행 수', '에피소드 수', '결정 수'], t.simulation.phases.map(p => [p.phase, p.runs, p.episodes, p.decisions])), '');
  L.push('### 4.2 위임 가능 영역', '', `설계 후보 ${c.total}개 중 CONFIRMED ${c.by_class.confirmed || 0}개(${pct(c.total ? (c.by_class.confirmed || 0) / c.total : 0)}), UNEVALUATED ${c.by_class.unevaluated || 0}개, BOUNDARY ${c.by_class.boundary || 0}개, INFEASIBLE ${c.by_class.infeasible || 0}개${c.by_class.provisional ? `, 잠정 ${c.by_class.provisional}개` : ''}로 분류되었다.`, figLine(1));
  const lv = (k, n) => c.dims[k].map(e => [n, e.level, e.total, e.confirmed, cip(e)]);
  L.push('### 4.3 설계 변수별 위임 가능 비율', '', '**표 5. 변수 수준별 CONFIRMED 비율 (95% Wilson 구간)**', '', mdTable(['변수', '수준', '후보 수', 'CONFIRMED', '비율 [95% CI]'], [...lv('sigma', 'σ'), ...lv('tau', 'τ'), ...lv('alpha', 'α'), ...lv('K', 'K'), ...lv('d', 'd'), ...lv('W', 'W'), ...lv('m', 'm')]), '', '> 주의: 수준별 비율은 다른 변수를 통제하지 않은 주변(marginal) 비율이며 인과효과가 아니다.', '');
  L.push('### 4.4 추정기 비교', '', '**표 6. 추정기별 성능 (K2/K3 후보 평균; K0/K1 점검 기준선 제외)**', '', mdTable(['추정기','계획 n','평가 완료 n','미평가 n','CONFIRMED/평가완료','평가완료 기준 비율 [95% CI]','평균 손실','FP','FN','검토부담','복구시간'], c.estimators.map(e => [estName(e.estimator),e.planned_n,e.evaluated_n,e.unevaluated_n,e.confirmed_evaluated, e.evaluated_n?`${pct(e.evaluated_share)} [${pct(e.evaluated_ci?.lo)}, ${pct(e.evaluated_ci?.hi)}]`:'N/A',f(e.loss_mean),f(e.fp_rate),f(e.fn_rate),f(e.review_burden),f(e.recovery_time)])), '', figLine(2));
  L.push('### 4.5 최종 후보군과 Minimax Regret', '', c.finalists.length ? `안전 제약을 통과한 후보 중 최대 후회가 가장 작은 상위 ${c.finalists.length}개를 표 7에 제시한다. 여기서 Minimax Regret은 Historical + Stress(Adversarial + BIS + ECB) 시나리오의 정규화 목적함수 기준이며 Human Recompute 결과는 이 regret 값 자체에 포함되지 않는다.` : 'CONFIRMED 후보가 없어 순위를 제시할 수 없다.', '');
  if (c.finalists.length) L.push('**표 7. 강건 후보 순위 (Minimax Regret 오름차순)**', '', mdTable(['순위', '추정기', 'σ', 'τ', 'α', 'K', 'd', 'W', 'm', 'Max Regret', 'Boundary'], c.finalists.map((x, i) => [i + 1, estName(x.estimator), x.sigma, x.tau, x.alpha, x.K, x.d, x.W, x.m, f(x.max_regret, 4), f(x.boundary_score)])), '', figLine(3));
  if (b) { const ph = Object.entries(b.by_phase); if (ph.length) L.push('### 4.6 선택 후보의 단계별 성능', '', '**표 8. 선택 후보 성능 (단계별)**', '', mdTable(['단계', 'n', '평균 손실', '손실 초과율', 'FP(정지 오판)', 'FN(정지 누락)', '검토부담', '복구시간', 'Regret'], ph.map(([k, v]) => [k, v.n, f(v.loss_mean, 4), f(v.loss_exceed_rate, 4), f(v.fp_rate, 4), f(v.fn_rate, 4), f(v.review_burden, 3), f(v.recovery_time, 3), f(v.regret, 4)])), ''); }

  if(t.simulation.constraint_diagnostics?.length)L.push('### 4.7 실제 활성 제약 (K2/K3 최신 주 실행)', '', mdTable(['제약','평가 수','통과','경계','위반'],t.simulation.constraint_diagnostics.map(q=>[q.metric,q.n,q.pass,q.boundary,q.fail])), '', 'K0/K1은 전량 검토 점검 기준선으로 분리한다. 제약 위반 0건은 안전의 일반적 증명이 아니며 선언한 상한과 표본 크기에 조건부이다.', '');
  L.push('## 5. 강건성 검증', '', `실제 실행에 저장된 고유 시나리오 키 ${t.simulation.scenarios?.total ?? 0}개(역사적 ${t.simulation.scenarios?.historical ?? 0}, 적대적 ${t.simulation.scenarios?.adversarial ?? 0}, BIS ${t.simulation.scenarios?.bis??0}, ECB ${t.simulation.scenarios?.ecb??0})를 집계했다. 등록 scenarios 테이블의 행 수와 실행 에피소드 수는 다른 단위다. 과거 실행에 시나리오 메타데이터가 없으면 이 집계는 불완전하며 실행량은 표 4를 확인해야 한다.`, '', '**표 9. 검증 결과 집계**', '', mdTable(['검증 유형', '판정', '건수'], t.simulation.validations.map(v => [v.validation_type, v.status, v.n])), '');
  L.push(`Human 집계는 현재 Evidence r${t.project.evidence_revision||0}의 후보 ${t.simulation.validation_revision_counts?.current_human||0}개 판정을 사용한다. 다른 revision의 human_recompute 기록 ${t.simulation.validation_revision_counts?.other_revision_human||0}건은 재검증 전까지 N/A에서 제외하지 않는다. 전체 validations CSV는 revision을 포함한다.`, '');
  const vm=t.validation_matrix; if(vm?.summary?.length){L.push('### 5.1 External Validation Matrix', '', ...(vm.snapshot?.stale?[`**주의: 현재 Cycle ${t.project.research_cycle} · Evidence r${t.project.evidence_revision}의 검증이 완료되지 않아 아래는 마지막 보존 스냅샷 Cycle ${vm.snapshot.research_cycle} · Evidence r${vm.snapshot.evidence_revision} (${vm.snapshot.updated_at})입니다. 현재 검증 완료 결과로 해석하지 마십시오.**`,'']:[]), '**생성 시점:** G3 Robust Validation 완료 후 Matrix/Funnel이 생성되며, G5 Recompute Confirmed 완료 시 Human 열까지 현재 Evidence Revision 기준으로 확정된다. G6 Scientific Sign-off는 추가 통계검증이 아니라 사람의 최종 학술 승인이다.', '', '각 후보가 Historical / Synthetic / Adversarial / BIS / ECB / Human 중 어느 검증층을 통과·보류·탈락했는지를 외부 검증 매트릭스로 요약한다. Synthetic은 독립 confirmation, Historical은 81개 패널, Adversarial은 비공식 stress 하위집합, BIS·ECB는 공식 외부검증 stress 하위집합, Human은 현재 evidence revision의 human recompute 결과를 사용한다.', '', '**표 9A. 검증층별 생존 현황 요약**', '', ...(vm.pool_status?[`> 이후 검증층은 Synthetic 확증 후보 ${vm.pool_status.eligible}개에만 실행한다. 탐색 탈락 ${vm.pool_status.rejected}개와 경계 보류 ${vm.pool_status.boundary}개는 설계상 비대상이며 대기 작업이 아니다.`,'']:[]), mdTable(['검증층','PASS','HOLD','FAIL','비대상','미검증(대기)','Coverage','PASS/관측'], vm.summary.map(x=>[x.stage,x.PASS,x.HOLD,x.FAIL,x.not_applicable??0,x.pending??x.MISSING,pct(x.coverage),pct(x.survival_rate)])), '', '**표 9B. 대표 후보 External Validation Matrix (상위 20행 · 실측지표/판정)**', '', '> 각 셀은 D1에 저장된 해당 후보·단계의 측정값(손실·FP·FN 등)을 우선 출력합니다. 괄호는 판정과 검증 건수입니다. 미검증 단계는 자동으로 성공값을 생성하지 않습니다. 보고서 생성 후 현재 주기의 실행 결과를 확인하십시오.', '', mdTable(['후보','Historical','Synthetic','Adversarial','BIS','ECB','Human','Score'], vm.rows.slice(0,20).map(r=>[r.label,matrixEvidenceCell(r.statuses?.historical),matrixEvidenceCell(r.statuses?.synthetic),matrixEvidenceCell(r.statuses?.adversarial),matrixEvidenceCell(r.statuses?.bis),matrixEvidenceCell(r.statuses?.ecb),matrixEvidenceCell(r.statuses?.human),`${r.survived_count}/${r.available_count||0}`])), '', figLine(6), '> 해석: 미통과는 실제 제약 위반 판정이며, 미검증/시나리오 미실행/인간 재계산 대기는 측정 결과가 없어 통과로 주장할 수 없는 상태입니다. 전체 후보행은 validation_matrix.csv에 저장합니다.', '');}
  const sf=t.survival_funnel; if(sf?.stages?.length){L.push('### 5.2 Delegation Evidence Funnel', '', ...(sf.stale?[`**주의: Figure 7은 마지막 검증 스냅샷 Cycle ${sf.research_cycle} · Evidence r${sf.evidence_revision}을 복원 표시하며 현재 Cycle의 판정이 아닙니다.**`,'']:[]), 'Figure 7과 표 9C의 모든 후보 수는 **현재 프로젝트의 현재 Research Cycle / Evidence Revision에서 실제 계산된 candidate_validation_matrix만으로 산출**하며, 설명용 예시 숫자를 삽입하지 않는다. External Validation Matrix의 후보별 판정을 순차 게이트로 재구성하여, 현재 후보군이 Synthetic → Historical → Adversarial → BIS → ECB → Human 검증을 거치며 얼마나 축소되는지 표시한다. 이 퍼널은 **strict cumulative PASS** 기준이며, 이전 단계까지 모두 PASS한 후보만 다음 단계의 생존 후보로 계산한다. HOLD와 candidate-level N/A는 확정 생존으로 계산하지 않는다(단, HOLD는 탈락이 아니라 보류이며 표의 「보류/N/A」 열로 따로 집계한다). BIS·ECB 층은 공식 시나리오만 별도 표본으로 재평가한 EXTERNAL-POWER-v1 결과가 있으면 그것을 쓰고, 없으면 Stress 하위집합(후보당 약 21개 episode)으로 판정하며 이 경우의 HOLD는 표본 부족(UNDERPOWERED)이다. 단, 특정 검증층 전체가 아직 N/A이면 그 층은 미검증으로 표시하고 직전 생존수를 집계상 이월한다. **이월 후보 수는 해당 단계의 PASS 수가 아니며, 전원 검증 대기 상태**다.', '', `**표 9C. 현재 프로젝트 실제 검증결과의 누적 생존 후보 — ${t.project.name} · Cycle ${t.project.research_cycle} · Evidence r${t.project.evidence_revision}**`, '', mdTable(['단계','입력 후보','생존','탈락','보류/N/A','전체 대비 생존율','상태'], sf.stages.map(x=>[x.stage,x.total,x.survivors,x.eliminated||0,x.pending||0,pct(x.survival_rate),x.unavailable?'N/A layer':'evaluated'])), '', figLine(7), `> **현재 프로젝트 실제 계산결과:** ${t.project.name} · Cycle ${t.project.research_cycle} · Evidence r${t.project.evidence_revision} · 생성 ${sf.generated_at||t.generated_at}. 최종 strict survivor는 ${sf.final_survivors}/${sf.initial_candidates} (${pct(sf.final_rate)})이다. 이 수치는 예시가 아니라 해당 snapshot의 실제 계산값이다. 개별 후보의 실패·보류 위치는 Figure 6 External Validation Matrix에서 확인한다.`, '');}

  L.push('## 6. 인간 검토자 보정', '');
  if (rv.n) {
    L.push(`누적 참가자 ${rv.cumulative_participants||rv.participants}명 / 기록 ${rv.cumulative_trials||rv.n}건. 현재 인간실험 규약 분석: 검토자 관측 ${rv.n}건(참가자 ${rv.participants}명), 평균 응답시간 ${f(rv.mean_rt_ms / 1000, 2)}초. 반복 trial을 독립 참가자로 간주하지 않고 참가자 단위 cluster bootstrap 기록은 ${rv.cluster_bootstrap?.B||0}회이다. 0회이면 적용된 구간이 없으며 아래 Wilson 구간은 trial 수준의 기술통계다.${rv.legacy_untagged_trials?` legacy/무태그 관측 ${rv.legacy_untagged_trials}건은 원자료로 보존하지만 main_v2 주 분석에는 포함하지 않는다.`:''}`, '', '**표 10. 인간 검토자 행동 모수 (95% Wilson 구간)**', '', mdTable(['지표', '추정치 [95% CI]'], [['적정 의존율 (ARR)', cip(rv.arr)], ['AI 오답 수용률', cip(rv.false_accept)], ['정정 개입률 (AI 오답 개입)', cip(rv.correct_override)], ['불필요 개입률 (AI 정답 개입)', cip(rv.unnecessary_override)]]), '', '**표 11. AI 신뢰도별 수용률**', '', mdTable(['AI 신뢰도', 'n', '실제 정답률', '정답 시 수용', '오답 시 수용', '평균 응답시간(ms)'], rv.by_confidence.map(x => [x.confidence, x.n, pct(x.n?x.correct_n/x.n:null), cip(x.accept_when_correct), cip(x.accept_when_wrong), f(x.mean_rt_ms, 0)])), '', figLine(4));
  } else L.push(`보고서 작성 시점에 주분석에 쓸 수 있는 적격 검토자 관측이 없습니다(현재 주기 참여 시작 ${rv.protocol_participants||0}명, 사전 기준 ${minHumanOf(t)}명). 누적 등록 ${rv.cumulative_participants||0}명의 관측 ${rv.cumulative_trials||0}건은 원자료로 보존되어 있습니다. 사전등록 완료·품질기준을 충족하지 않은 ${rv.excluded_trials||0}건은 주분석에서 제외됩니다.${rv.legacy_untagged_trials?` legacy/무태그 관측 ${rv.legacy_untagged_trials}건은 원자료로 보존하지만 main_v2 주 분석에는 포함하지 않습니다.`:''}`, '');

  if(rv.n)L.push(`참가자별 관측 수: 최소 ${Math.min(...(rv.participant_distribution||[0]))}, 최대 ${Math.max(...(rv.participant_distribution||[0]))}; 최다 참가자 비중 ${pct(Math.max(...(rv.participant_distribution||[0]))/rv.n)}. 인간 과제 프로토콜: ${rv.protocol||'legacy'}. 통제 과제 신뢰도는 설계상 정답확률이며 실제 AI 성능 추정과 구분한다.`, '', '**참가자 cluster bootstrap 구간 (기술통계)**', '', mdTable(['모수','하한','상한'],Object.entries(rv.cluster_bootstrap?.ci95||{}).map(([k,q])=>[k,f(q.lo),f(q.hi)])), '');
  const dr=t.doctoral_rigor;
  if(dr)L.push('## 6B. 박사과정 연구엄밀성 게이트', '', `HARD gate **${dr.hard_passed}/${dr.hard_total}** · Advisory **${dr.advisory_passed}/${dr.advisory_total}**. HARD gate가 모두 통과하기 전에는 COMPUTATIONALLY_CONFIRMED 판정을 허용하지 않는다.`, '', mdTable(['검사','수준','판정','세부'],dr.checks.map(x=>[x.id,x.level,x.pass?'PASS':'HOLD',JSON.stringify(x.detail||{})])), '');
  const rep=t.independent_replication;
  if(rep&&rep.status!=='NOT_STARTED')L.push('## 6C. 사전등록 내부 홀드아웃 재표집(Pre-registered Internal Holdout Resampling)', '', `상태 **${rep.status}** · 원 연구 Cycle ${rep.source_cycle} → 홀드아웃 재표집 Cycle ${rep.replication_cycle}. 원 연구에서 선택·서명된 후보를 잠근 뒤 탐색 없이 confirmation부터 재실행한다. 이는 동일 엔진 내부의 사전등록 홀드아웃 재표집이며, 독립 구현·외부 데이터에 의한 외부 재현을 의미하지 않는다.`, '', mdTable(['항목','값'],[['원 후보',rep.source_candidate_id||'-'],['원 design key',rep.source_design_key||'-'],['원 protocol hash',rep.source_protocol_hash||'-'],['재현 protocol hash',rep.replication_protocol_hash||'-'],['새 seed namespace',rep.seed_salt?'locked':'-'],['새 scenario namespace',rep.scenario_salt?'locked':'-'],['새 인간표본',rep.human?`${rep.human.participants}명 / ${rep.human.trials} main trials`:'-'],['재현 판정',rep.approval?.decision||'-']]), '', rep.phases?.length?'**표 10A. 홀드아웃 재표집 실행 요약**':'', rep.phases?.length?mdTable(['단계','run','episode','loss','FP','FN','review','recovery'],rep.phases.map(x=>[x.phase,x.runs,x.episodes,f(x.loss_mean,4),f(x.fp_rate,4),f(x.fn_rate,4),f(x.review_burden,4),f(x.recovery_time,3)])):'', '', rep.comparison?.some(x=>x.delta)?'**표 10B. 원 연구 대비 홀드아웃 재표집 차이(재현−원 연구)**':'', rep.comparison?.some(x=>x.delta)?mdTable(['단계','Δ loss','Δ FP','Δ FN','Δ review','Δ recovery'],rep.comparison.filter(x=>x.delta).map(x=>[x.phase,f(x.delta.loss_mean,4),f(x.delta.fp_rate,4),f(x.delta.fn_rate,4),f(x.delta.review_burden,4),f(x.delta.recovery_time,3)])):'', '');

  const ev=t.external_validity;
  if(ev)L.push('## 6D. 외부 타당도·주장 범위 게이트', '', `현재 외부 타당도 수준은 **${ev.level}**이다. Case B 공식 관측 ${ev.counts?.case_b_official_rows||0}행, 검증된 실제 공공 지급결제 데이터셋 ${ev.counts?.actual_public_payment_datasets||0}개, 결과 라벨을 가진 데이터셋 ${ev.counts?.outcome_labelled_datasets||0}개, 실제 외부 결과검증 완료 데이터셋 ${ev.counts?.outcome_validated_datasets||0}개다.`, '', mdTable(['항목','값'],[['Claim guard',ev.claim_guard],['공공 지급결제 맥락자료',ev.public_payment_context_available?'있음':'없음'],['결과 라벨 외부검증',ev.outcome_validated?'PASS':'HOLD'],['독립 외부 재현',ev.independent_external_replication?'PASS':'HOLD'],['비고',ev.note||'-']]), '', '**지원 가능한 주장**', '', ...(ev.supports||[]).map(x=>`- ${x}`), '', '**지원하지 않는 주장**', '', ...(ev.does_not_support||[]).map(x=>`- ${x}`), '');

  const integ=t.integrity||{};
  L.push('## 6A. 자동 정합성·설계 감사', '', `현재 후보 ${integ.candidate_count??0}개 중 validations와 연결된 후보는 ${integ.current_validation_candidate_ids??0}개이며, 현재 후보가 아닌 candidate_id에 붙은 검증 기록은 ${integ.orphan_validation_rows??0}건이다. 이 값이 0보다 크면 과거 후보집합의 검증기록이 남아 있다는 뜻이며 현재 후보의 근거로 사용하지 않는다.`, '', `추정기×α×W 균형설계 상태: **${integ.balanced_factorial?.balanced?'PASS':'WARN'}** (cell ${integ.balanced_factorial?.cells??0}). d와 K 메커니즘 표는 저장된 confirmation/historical/stress 실행에서 직접 계산하며, 효과가 거의 없으면 엔진 단위테스트와 설계 재검토가 필요하다.`, '', integ.mechanism_check?.length?'**표 11A. d·K 메커니즘 진단**':'', integ.mechanism_check?.length?mdTable(['K','d','FN','검토부담','복구시간','n'],integ.mechanism_check.map(x=>[x.K,x.d,f(x.fn,4),f(x.burden,4),f(x.recovery,3),x.n])):'', '');

  L.push('## 7. 최종 판정', '', t.approval ? `- 판정: **${t.approval.decision}** (Evidence Level ${t.approval.evidence_level}, ${t.approval.automatic ? '계산 자동판정' : '사람의 학술 승인'}, ${t.approval.created_at})` : '- 판정: 미확정', b ? `- 선택 후보: 추정기 ${estName(b.estimator)}, σ=${b.sigma}, τ=${b.tau}, α=${b.alpha}, K=${b.K}, d=${b.d}, W=${b.W}, m=${b.m}\n- Minimax Regret ${f(b.max_regret, 4)}, Boundary Score ${f(b.boundary_score)}` : '', t.approval?.basis?.selection_rule ? `- 선택 규칙: ${t.approval.basis.selection_rule}` : '', '');


  const evScope=t.external_validity||{};
  L.push('## 7A. 주장 범위(Claim Scope Matrix)', '', mdTable(['주장','상태','해석'], [
    ['명시된 제약 하 위임 가능 영역 존재','지원 가능','독립 확인·강건 시나리오·다중비교 보정에 조건부'],
    ['후보 간 상대적 강건성/Minimax Regret','지원 가능','선언된 시나리오 집합 안의 비교 결과'],
    ['실제 공공 지급결제 환경과의 맥락 정합성',evScope.rank>=1?'지원 가능':'지원하지 않음',evScope.rank>=1?'Case B 공식/검증 데이터의 환경·맥락 수준':'실제 Case B 관측 근거 부족'],
    ['실제 공공 지급결제 결과에 대한 외적 타당성',evScope.rank>=2?'지원 가능':'지원하지 않음',evScope.rank>=2?'검증된 결과 라벨 데이터와 등록된 외부평가에 한정':'맥락자료만으로 결과 외적 타당성을 주장할 수 없음'],
    ['독립 외부 재현',evScope.rank>=3?'지원 가능':'지원하지 않음',evScope.rank>=3?'독립 데이터 원천 + 비-DCV 구현 평가가 등록됨':'동일 엔진 내부 홀드아웃은 독립 외부 재현이 아님'],
    ['절대적 위기확률 또는 실제 지급손실 예측','지원하지 않음','현재 모형은 외부 확률예측 모형이 아님'],
    ['FP/FN의 직접 사회적 비용','지원하지 않음','peak-outflow 기반 proxy만 사용'],
    ['위임의 인과효과','지원하지 않음','관측·시뮬레이션 설계로 인과식별하지 않음'],
    ['보편적 최적 임계값','지원하지 않음','사례·제약·시나리오에 조건부']
  ]), '');
  L.push('## 8. 논의', '', '**본문의 수치·표·판정은 저장된 데이터에 근거한 규칙 기반 계산이다. AI가 생성한 서술 초안은 별도로 표시하며, 수치 근거를 대체하지 않는다.**', '', ai.discussion, '', '## 9. 한계 및 타당성 위협', '', ...arr(ai.limitations).map(x => `- ${x}`), '', '## 10. 시사점과 후속 연구', '', ...arr(ai.implications).map(x => `- ${x}`), '', '**후속 연구**', '', ...arr(ai.next_steps).map(x => `- ${x}`), '');

  L.push('## 부록 B. 재현성 정보', '', mdTable(['항목', '값'], [['플랫폼 버전', t.app_version], ['프로젝트 ID', t.project.id], ['설계 시드', t.reproducibility.design_seed], ['정의 버전', t.definition.version], ['동결 프로토콜 SHA-256', t.reproducibility.protocol?.hash || '-'], ['프로토콜 동결시각', t.reproducibility.protocol?.frozen_at || '-'], ['실증 프로파일', t.empirical.profile], ['검토자 모델 버전', rv.model_version!=null?`v${rv.model_version}${rv.model_current?'':' (현재 Evidence 재적합 대기)'}`:'미생성 (fit_reviewer 대기)'], ['감사 로그', `${t.reproducibility.audit.n}건 (${t.reproducibility.audit.first_at || '-'} ~ ${t.reproducibility.audit.last_at || '-'})`], ['작업 집계', t.reproducibility.jobs.map(j => `${j.type}:${j.status}=${j.n}`).join('; ') || '-']]), '', '---', `요약·논의 생성 방식: ${sourceNote}`, '본 보고서의 표와 그림은 D1에 저장된 실행 기록에서 계산되었습니다. 문장형 요약은 초안이므로 표의 수치와 대조하십시오.', '');
  return L.join('\n');
}

export async function generateReport(env, projectId) {
  const t = await buildThesisData(env, projectId), base = fallbackNarrative(t);
  base.limitations = [...(rvLimit(t)), '시뮬레이션 기반 결과이며 실제 제도 환경으로의 일반화에는 추가 검증이 필요하다.'];
  const ai = await aiJson(env,
    '당신은 박사 논문 연구 보고 보조자입니다. 제공된 구조화 사실만 사용하여 한국어 학술 문체로 작성하십시오. 사실에 없는 수치·사례·인용을 만들지 마십시오. 인과 표현을 피하고 한계를 명시하십시오.',
    JSON.stringify(factsForNarrative(t)), base,
    { schemaHint: '{"abstract":"4~5문장 요약(string)","discussion":"3~5문장 논의(string)","limitations":["한계 3~5개(string)"],"implications":["시사점 2~3개(string)"],"next_steps":["후속 연구 2~4개(string)"]}', required: ['abstract'], maxTokens: 2200 });
  const used = ai._ai?.ok === true, pick = (k, fb) => used && (Array.isArray(ai[k]) ? ai[k].length : ai[k]) ? ai[k] : fb;
  const merged = { abstract: base.abstract, discussion: base.discussion, limitations: base.limitations, implications: base.implications, next_steps: base.next_steps };
  const note = used ? `Workers AI (${ai._ai.model})` : `규칙 기반 (AI 호출 실패: ${ai._ai?.error || '알 수 없음'})`;
  let md = buildMarkdown(t, merged, note); const id = uid('report');
  try {const d=await researchDashboard(env,projectId);if(d.cycle===Number(t.project.research_cycle)&&d.revision===Number(t.project.evidence_revision)){md+=`\n\n## 독립 연구 판정\n\n시스템: ${d.system} / 후보 근거: ${d.candidate_basis} / 연구 권고: ${d.recommendation}\n\n${d.hypotheses.map(h=>`- ${h.id}: ${h.status}`).join("\n")}\n\n고정 설계격자 탐색 결과 (신뢰구간 아님): ${JSON.stringify(d.grid_effects)}\n\n독립 계산 검증 (외적 타당성 제외): ${JSON.stringify(d.confirmatory_current?d.confirmatory_computation?.result?.region_propositions||null:null)}\n\n경계 재검증 후보: ${d.boundary_plan.length}개. 후보 실패는 연구명제 반증을 의미하지 않는다.\n`;}}catch(e){md+=`\n\n독립 연구 판정: 조회 불가 (재검증 필요).\n`;}
  // Re-read only the mutable scope markers after narrative generation; name is already in thesis snapshot.
  const proj=await one(env.DB,`SELECT research_cycle,evidence_revision FROM projects WHERE id=?`,[projectId]);
  const snapshotCycle=Number(t.project.research_cycle||1),snapshotRevision=Number(t.project.evidence_revision||0);
  const outcome=await researchOutcome(env,projectId,snapshotCycle,snapshotRevision);
  const model=t.reviewer.model_current?t.reviewer.model:null;
  const reportKind=outcome?'FINAL_RESEARCH':'INTERIM_RESEARCH';
  md+=`\n\n## 연구 완료와 제도 도입 적합성의 구분\n\n- 보고서 유형: ${reportKind}\n- 내부 연구 분석: ${outcome?.status||'IN_PROGRESS'}\n- 인간 모형 적합: ${model?.fit_status||'미확정'}\n- 인간 판별력 기준: ${model?.performance_status||'미확정'}\n- 인간 분석 스냅샷: ${t.reviewer.analysis_snapshot_id||'미확정'}\n- 제도 도입 적합성: ${outcome?.deployment_eligibility||'NOT_ESTABLISHED'}\n- 음성/미결정 결과도 연구 결과로 기록하며 계산 완료는 제도 도입 승인이나 외적 타당성 입증이 아닙니다. BIS/ECB external은 공식 통계 기반 시뮬레이션이며 실제 지급결제 결과의 외부 검증과 구별합니다.\n`;
  if(model?.sensitivity)md+=`\n- 품질 플래그 제외 민감도(탐색적): 주분석 ${model.n}건, 판별력 ${f(model.discrimination_delta,4)} / 플래그 포함 ${model.sensitivity.inclusive.n}건, 판별력 ${f(model.sensitivity.inclusive.discrimination_delta,4)}. 승인 기준은 변경하지 않았습니다.\n`;
  if(model?.deployment_eligible===false)md+='\n인간 판별력 최소 효과를 입증하지 못했습니다. 실제 행동모형을 활용한 재계산은 탐색적 위험 분석이며 승인 근거로 사용할 수 없습니다.\n';
  if(outcome)md+=`\n- 연구 종료 사유: ${outcome.reason||'등록된 내부 분석 완료'}\n- 검증 판정: ${JSON.stringify(outcome.validation_counts)}\n`;

  const scopeChanged=Number(proj?.research_cycle||1)!==snapshotCycle||Number(proj?.evidence_revision||0)!==snapshotRevision;
  await run(env.DB, `INSERT INTO reports(id,project_id,kind,title,content_markdown,data_json,created_at,research_cycle,evidence_revision) VALUES(?,?,?,?,?,?,?,?,?)`, [id, projectId, 'paper_summary', `${t.project?.name || 'DCV'} 연구결과`, md, JSON.stringify({ ai_meta: ai._ai, narrative: merged, checklist: checklist(t), figures: figureCatalog(t), research_report_kind:reportKind,research_outcome:outcome, summary: { decision: t.approval?.decision, candidates: t.candidates.total, confirmed: t.candidates.by_class.confirmed, reviewer_n: t.reviewer.n } }), nowIso(),snapshotCycle,snapshotRevision]);
  if(scopeChanged){await run(env.DB,`UPDATE reports SET stale_at=? WHERE id=?`,[nowIso(),id]);return {id,draft:true,stale:true,content_markdown:md,markdown:md};}
  const incomplete=!outcome&&!['COMPUTATIONALLY_CONFIRMED','SCIENTIFICALLY_APPROVED'].includes(t.approval?.decision);
  // Reporting is read-only with respect to research/approval lifecycle.
  await audit(env, projectId, 'agent', 'report.generated', 'report', id, { approval: t.approval?.decision, ai: ai._ai });
  return { id, draft:incomplete, research_report_kind:reportKind, research_outcome:outcome, markdown: md, content_markdown: md, thesis: t, ai };
}

function rvLimit(t) {
  const L = [], rv = t.reviewer, pn = t.empirical.panel, lc=t.empirical.loss_calibration;
  if(rv.n) L.push(`인간 검토 결과는 ${rv.n}개 trial, ${rv.participants}명 참가자에 기반한다. 반복측정 의존성은 참가자 cluster bootstrap으로 보정하지만 표본의 대표성 문제는 별개로 남는다.`); else L.push(`누적 참가자 ${rv.cumulative_participants||0}명의 기록은 보존되어 있으나 현재 인간실험 규약의 분석 대상은 ${rv.participants}명이다.`);
  if (pn.n) L.push(`위기 사례 ${pn.n}건 중 ${pn.estimated}건은 reconstructed 자료로, 계수 정밀도와 외적 타당성은 재구성 규칙에 조건부이다.`);
  if(lc?.identification_status==='PROXY_ONLY') L.push('FP/FN 손실계수는 직접 관측 비용이 아니라 peak-outflow 기반 proxy이며, proxy 범위 민감도는 검증하지만 경제적 후생비용으로 해석할 수 없다.');
  L.push('후보 수준별 비율은 주변 비율이며 변수 간 상호작용과 인과효과를 직접 식별하지 못한다.');
  L.push('절대적 위기확률 예측이 아니라 명시된 제약과 시나리오 집합 하의 상대적 위임경계 및 설계 비교가 검증 목표이다.');
  return L;
}

// 이전 버전(연구모형 절이 없는)으로 저장된 보고서를 열 때, 저장된 요약·논의 문장은 그대로 두고
// 현재 D1 집계로 본문을 다시 조립한다(AI 호출 없음). 이미 연구모형 절이 있으면 그대로 돌려준다.
export async function upgradeStoredReport(env, projectId, row) {
  if (!row) return row;
  const oldMd=String(row.content_markdown||'');
  const matrixIsCurrent=!oldMd.includes('**표 9B.') || (oldMd.includes('**표 9B. 대표 후보 External Validation Matrix (상위 20행 · 실측지표/판정)**') && oldMd.includes('각 셀은 D1에 저장된 해당 후보·단계의 측정값'));
  const current=matrixIsCurrent&&oldMd.includes(MODEL_MARKER)&&oldMd.includes('그림 M0.')&&oldMd.includes('주장 범위(Claim Scope Matrix)')&&!/오수용\(FP\)|미탐\(FN\)|기본 0\.45, 1\.4|용어 주의/.test(oldMd);
  if(current) return row;
  const data = JSON.parse(row.data_json || '{}'), nar = data.narrative;
  if (!nar || !nar.abstract) return row;
  const t = await buildThesisData(env, projectId), note = data.ai_meta?.ok ? `Workers AI (${data.ai_meta.model})` : '규칙 기반 (저장된 요약 재사용)';
  const md = buildMarkdown(t, nar, note + ' · 연구모형 절 자동 추가');
  await run(env.DB, `UPDATE reports SET content_markdown=? WHERE id=?`, [md, row.id]);
  return { ...row, content_markdown: md };
}
