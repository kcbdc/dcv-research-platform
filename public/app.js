const $=s=>document.querySelector(s);let current=localStorage.getItem('dcv_current_project')||null,token=sessionStorage.getItem('dcv_token')||'',projects=[],candidates=[],currentGateSnapshot=null,currentResearchCycle=1,currentHumanProtocol='legacy',humanLoginState=null;
const stageOrder=['define','measure','compute','validate','recompute','approved','report'];
const stageAlias={scientific_review:'approved',complete:'report',report_ready:'report'};
const stageIdx=s=>Math.max(0,stageOrder.indexOf(stageAlias[s]||s));
const stageInfo=[['Define','연구 범위 정의','bi-diagram-3'],['Measure','지표 측정·수집','bi-database'],['Compute','CDRS 계산·경계탐색','bi-cpu'],['Validate','강건 검증','bi-shield-check'],['Recompute','인간 보정 재계산','bi-arrow-repeat'],['Approve','최종 승인','bi-person-check']];
async function api(path,opts={}){const h={'content-type':'application/json','cache-control':'no-cache',...(opts.headers||{})};if(token)h.authorization=`Bearer ${token}`;const r=await fetch(path,{cache:'no-store',...opts,headers:h});const raw=await r.text();let j={};try{j=raw?JSON.parse(raw):{};}catch{j={};}if(!r.ok){const err=new Error(j.error||(raw&&!raw.trim().startsWith('<')?raw.trim().slice(0,200):'')||`${r.status} ${r.statusText}`);err.data=j;err.status=r.status;throw err;}return j;}
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const num=(v,d=0)=>Number(v||0).toLocaleString('ko-KR',{maximumFractionDigits:d});
const fmtTs=v=>{if(!v)return '-';try{return new Date(v).toLocaleString('ko-KR',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'});}catch{return String(v)}};
function participantStorageKey(projectId=current,protocol=currentHumanProtocol){return `dcv_participant:${projectId||'none'}:${encodeURIComponent(protocol||'legacy')}`;}
function ensureParticipantSession(){if(!current)return null;const key=participantStorageKey(),legacy=localStorage.getItem('dcv_participant');let ph=localStorage.getItem(key);if(!ph&&legacy){ph=legacy;localStorage.setItem(key,ph);}if(!ph){ph=crypto.randomUUID();localStorage.setItem(key,ph);}return ph;}
function participantShort(ph){return ph?`P-${String(ph).replace(/-/g,'').slice(0,8).toUpperCase()}`:'미지정';}
function humanSessionKey(projectId=current,protocol=currentHumanProtocol){return `dcv_human_session:${projectId||'none'}:${encodeURIComponent(protocol||'legacy')}:${ensureParticipantSession()||'none'}`;}
function getHumanSession(){return localStorage.getItem(humanSessionKey())||'';}
function setHumanSession(v){if(v)localStorage.setItem(humanSessionKey(),v);}
function updateParticipantSessionUI(d=null){const ph=ensureParticipantSession(),badge=$('#participantSession'),info=$('#participantCountInfo');if(badge)badge.textContent=participantShort(ph);if(info&&d)info.textContent=`실험 기록 보존 ${num(d.human_historical_completed_participants||0)}명 · 현재 규약 참여 ${num(d.human_eligible_participants||0)}명 · 과거 완료 이월 ${num(d.human_carried_forward_participants||0)}명 · 누적 등록 ${num(d.human_participants||0)}명`;}
function trialHost(){return document.body.classList.contains('human-mode')?$('#humanPortalTrial'):$('#trial');}
function humanTrialErrorMessage(code){const m={complete_pending_practice_trial:'진행 중인 연습문항을 먼저 완료해 주세요.',complete_pending_trial:'진행 중인 문항을 먼저 완료해 주세요.',participant_trial_cap_reached:'본 실험 30회와 별도 주의확인 3회를 모두 완료했습니다.',understanding_quiz_failed_twice:'이해 확인을 2회 통과하지 못해 이번 세션은 종료되었습니다.',understanding_quiz_required:'이해 확인을 먼저 완료해 주세요.',invalid_human_session:'연구 참여 세션이 만료되었습니다. 초대코드로 다시 로그인해 주세요.',human_protocol_drift:'연구 규약이 갱신되었습니다. 현재 문항을 종료하고 새 세션으로 다시 시작해 주세요.'};return m[code]||code;}


function jobErrorInfo(code){
 const raw=String(code||'').trim();
 if(!raw)return null;
 if(raw==='stale_lock_recovered'||raw.startsWith('stale_lock_recovered:'))return {kind:'recovered',text:'이전 실행이 비정상 종료되어 작업 잠금을 자동 복구했습니다. 다음 실행에서 이어서 처리합니다.'};
 if(raw.includes('D1_SCHEMA_MISSING')||raw.includes('project_cycle_stats'))return {kind:'danger',text:'D1 스키마가 최신 버전이 아닙니다. 원격 migration 적용 후 자동 연구가 재개됩니다.'};
 if(raw==='deferred_api_budget')return {kind:'info',text:'이번 실행의 API 예산에 도달해 남은 작업을 다음 실행으로 넘겼습니다.'};
 return {kind:'danger',text:raw};
}
function humanInviteToken(){return localStorage.getItem('dcv_human_invite_token')||'';}
function saveHumanLoginState(v){humanLoginState=v||null;if(v)localStorage.setItem('dcv_human_login',JSON.stringify(v));else localStorage.removeItem('dcv_human_login');}
function enterHumanMode(state,{restore=false}={}){
 if(!state?.project_id||!state?.participant_hash)return false;
 humanLoginState=state;current=state.project_id;currentResearchCycle=Number(state.research_cycle||1);currentHumanProtocol=state.protocol||'main_v2';
 localStorage.setItem(participantStorageKey(current,currentHumanProtocol),state.participant_hash);
 document.body.classList.add('human-mode');const portal=$('#humanPortal');if(portal){portal.hidden=false;portal.classList.remove('d-none');portal.style.removeProperty('display');}document.documentElement.scrollLeft=0;document.body.scrollLeft=0;
 if($('#humanPortalTitle'))$('#humanPortalTitle').textContent=state.project_name||'DCV 연구 참가';
 if($('#humanPortalMeta'))$('#humanPortalMeta').textContent=state.invite_label?`초대: ${state.invite_label}`:'1회용 연구 초대코드로 인증된 참가자 모드입니다.';
 if($('#humanPortalParticipant'))$('#humanPortalParticipant').textContent=state.participant_label||participantShort(state.participant_hash);
 if($('#humanPortalCycle'))$('#humanPortalCycle').textContent=`Cycle ${currentResearchCycle}`;
 if($('#humanPortalState'))$('#humanPortalState').textContent=state.quiz_required?'이해 확인 필요':'실험 진행 가능';
 if(state.session_token)setHumanSession(state.session_token);
 if(!restore)window.scrollTo({top:0,behavior:'smooth'});
 return true;
}
function exitHumanMode(){document.body.classList.remove('human-mode');saveHumanLoginState(null);localStorage.removeItem('dcv_human_invite_token');humanLoginState=null;const portal=$('#humanPortal');if(portal){portal.hidden=true;portal.classList.remove('d-none');portal.style.removeProperty('display');}$('#humanPortalTrial')&&( $('#humanPortalTrial').innerHTML='' );document.documentElement.scrollLeft=0;document.body.scrollLeft=0;}
async function loginWithHumanInvite(){
 const input=$('#humanInviteLoginInput'),err=$('#humanLoginError'),btn=$('#humanLoginSubmitBtn'),invite_token=(input?.value||'').trim();
 if(err)err.textContent='';if(!invite_token){if(err)err.textContent='초대코드를 입력하세요.';return;}
 if(btn)btn.disabled=true;
 try{const r=await api('/api/human-login',{method:'POST',body:JSON.stringify({invite_token})});localStorage.setItem('dcv_human_invite_token',invite_token);saveHumanLoginState(r);enterHumanMode(r);modal('humanLoginModal').hide();toast('연구 참가자 로그인 완료');if(!r.quiz_required)startTrial();}
 catch(e){if(err)err.textContent=e.message==='human_invite_device_mismatch'?'이 초대코드는 최초 로그인한 기기에서만 사용할 수 있습니다.':e.message==='human_invite_stale_cycle'?'이 초대코드는 이전 연구주기용입니다. 새 코드를 발급받으세요.':e.message==='invalid_human_invite'?'유효하지 않은 연구 초대코드입니다.':e.message;}
 finally{if(btn)btn.disabled=false;}
}
function modal(id){return bootstrap.Modal.getOrCreateInstance(document.getElementById(id));}
function workflow(stage='define'){const cur=stageIdx(stage);$('#workflowRibbon').innerHTML=stageInfo.map((x,i)=>`<div class="workflow-step ${i<cur?'done':''} ${i===cur?'active':''} ${i===5?'approve':''}"><span class="step-icon"><i class="bi ${x[2]}"></i></span><div><b>0${i+1} ${x[0]}</b><small>${x[1]}</small></div></div>`).join('');}
function metric(icon,label,value,sub,delta=''){return `<div class="col-6 col-lg-3"><article class="metric-card"><div class="metric-head"><span>${esc(label)}</span><i class="bi ${icon}"></i></div><div class="metric-value">${value}</div><div class="metric-sub">${sub}</div>${delta?`<div class="metric-delta mt-2">${delta}</div>`:''}</article></div>`;}
function storageBanner(msg,kind='danger'){let b=document.getElementById('storageSafetyBanner');if(!b){b=document.createElement('div');b.id='storageSafetyBanner';b.className='container-fluid px-4 pt-3';const host=document.querySelector('main')||document.body;host.prepend(b);}b.innerHTML=msg?`<div class="alert alert-${kind} mb-0"><b>저장소 안전 점검</b><br>${esc(msg)}</div>`:'';}
function renderResearchBrief(d=null,state='ready'){const el=document.getElementById('currentResearchBrief');if(!el)return;if(!d){const last=current?`마지막 프로젝트 ID ${current}`:'등록 프로젝트 없음';el.classList.toggle('briefing-warning',state==='error');el.innerHTML=`<div class="briefing-heading"><span>RESEARCH BRIEFING</span><b>${state==='error'?'연구 데이터를 불러오지 못했습니다.':'현재 연결된 연구 프로젝트가 없습니다.'}</b><small>${state==='error'?'기존 데이터를 새 프로젝트로 대체하지 마세요. 저장소 연결을 확인한 뒤 복구를 다시 시도합니다.':`${last} · 새 연구를 만들기 전에 D1 저장소가 맞는지 확인하세요.`}</small></div><div class="briefing-facts"><div><span>CURRENT STAGE</span><b>—</b></div><div><span>CANDIDATES</span><b>—</b></div><div><span>EVIDENCE</span><b>—</b></div><div><span>APPROVAL</span><b>—</b></div></div>`;return;}const p=d.project||{},c=d.candidates||{},ag=d.approval_gates||{};const stage=String(p.current_stage||'define').toUpperCase();const cand=Number(c.total||p.candidate_count||0);const rev=Number(p.evidence_revision||ag.evidence_revision||0);const passed=Number(ag.passed||0),total=Number(ag.total||6);el.classList.remove('briefing-warning');el.innerHTML=`<div class="briefing-heading"><span>RESEARCH BRIEFING</span><b>${esc(p.name||'DCV 연구 프로젝트')}</b><small>${esc(p.description||'현재 프로젝트의 연구상태와 검증 진행도를 실시간으로 표시합니다.')} · HYBRID FAST: Worker 상태전환 / GitHub 중량계산</small></div><div class="briefing-facts"><div><span>CURRENT STAGE</span><b>${esc(stage)}</b></div><div><span>CANDIDATES</span><b>${num(cand)}</b></div><div><span>EVIDENCE</span><b>r${num(rev)}</b></div><div><span>APPROVAL</span><b>${num(passed)}/${num(total)}</b></div></div>`;}
async function recoverLastProject(){if(!current)return null;try{const d=await api(`/api/projects/${current}`);if(!d?.project)return null;const p={...d.project,candidate_count:Number(d.candidates?.total||0),approval_count:d.approval?1:0};projects=[p];renderProjects();localStorage.setItem('dcv_project_count','1');storageBanner('프로젝트 목록 조회 결과에는 없었지만 마지막으로 열었던 프로젝트를 직접 조회해 복구했습니다. D1 목록/스키마 호환 상태를 점검하세요.','warning');return p;}catch(e){console.warn('last project recovery failed',e);return null;}}
async function load(){try{const d=await api('/api/projects');projects=d.projects||[];const integ=d.integrity||{};const oldLineage=localStorage.getItem('dcv_storage_lineage'),oldCount=Number(localStorage.getItem('dcv_project_count')||0);if(oldLineage&&integ.storage_lineage_id&&oldLineage!==integ.storage_lineage_id){storageBanner(`이 브라우저에서 마지막으로 사용한 D1 저장소와 현재 저장소가 다릅니다. 기존 프로젝트가 삭제된 것으로 단정하지 마세요. wrangler.jsonc의 database_id/DB binding을 먼저 확인해야 합니다. 이전 프로젝트 ${oldCount}개, 현재 ${Number(integ.project_count||0)}개.`);}else if(oldCount>0&&Number(integ.project_count||0)===0){storageBanner(`이전에 ${oldCount}개 프로젝트를 확인했지만 현재 연결된 D1에서는 0개입니다. 배포·migration·D1 binding을 확인하세요. 플랫폼은 자동으로 새 프로젝트를 만들거나 기존 프로젝트를 삭제하지 않습니다.`);}else storageBanner('');if(integ.storage_lineage_id)localStorage.setItem('dcv_storage_lineage',integ.storage_lineage_id);localStorage.setItem('dcv_project_count',String(projects.length));renderProjects();const approved=projects.filter(p=>p.approval_count>0).length,totalCand=projects.reduce((a,p)=>a+Number(p.candidate_count||0),0);$('#stats').innerHTML=metric('bi-layers','연구 프로젝트',num(projects.length),'등록된 DCV 연구',`${projects.filter(p=>p.status!=='complete').length}개 진행 중`)+metric('bi-cpu','설계 후보',num(totalCand),'CDRS 탐색 후보','경계 집중 탐색')+metric('bi-shield-check','승인 완료',num(approved),'검증·보정 통과','Evidence based')+metric('bi-stars','연구 파이프라인',projects.length?'HYBRID FAST':'READY','Worker orchestration + GitHub compute','Define → Approve');let preferred=projects.find(p=>p.id===current)||projects[0];if(!preferred&&current)preferred=await recoverLastProject();if(preferred){document.body.classList.remove('no-project');await openProject(preferred.id);}else{workflow();renderEmpty();renderResearchBrief(null,'ready');}return true;}catch(e){const msg=String(e?.message||e);if(msg.includes('unauthorized')||msg.includes('admin_auth_not_configured')){if(!humanLoginState)modal('tokenModal').show();storageBanner(msg.includes('admin_auth_not_configured')?'관리자 인증이 설정되지 않았습니다. Worker Secret ADMIN_TOKEN을 등록하거나, 연구 참가자는 상단의 ‘연구 참여’에서 초대코드로 로그인하세요.':'');}else{console.error(e);document.body.classList.add('no-project');renderResearchBrief(null,'error');storageBanner(`프로젝트 조회에 실패했습니다: ${e.message}. 빈 목록을 데이터 삭제로 해석하지 마세요. 원격 D1 migration 및 DB binding 상태를 확인하세요.`);}return false;}}
function renderProjects(filter=''){const q=filter.trim().toLowerCase();const xs=projects.filter(p=>(p.name+' '+p.status+' '+p.current_stage).toLowerCase().includes(q));$('#projects').innerHTML=xs.length?xs.map(p=>`<div class="project-row" data-id="${p.id}"><div class="project-name"><b>${esc(p.name)}</b><small>${esc(p.description||'DCV 위임 가능 영역 연구')}</small></div><div><span class="stage-chip">${esc(p.current_stage)}</span></div><div class="mini-value">후보 ${num(p.candidate_count)}</div><div class="mini-value">승인 ${num(p.approval_count)}</div><button class="btn-ghost">열기 <i class="bi bi-chevron-right"></i></button></div>`).join(''):'<div class="p-4 text-secondary">검색 결과가 없습니다.</div>';document.querySelectorAll('.project-row').forEach(x=>x.onclick=()=>openProject(x.dataset.id,true));}
function renderEmpty(){document.body.classList.add('no-project');candidates=[];currentGateSnapshot=null;drawRegion([]);$('#evidenceMetrics').innerHTML='<div class="evidence-item evidence-empty"><span>RESEARCH DATA</span><b>대기</b><em>기존 프로젝트가 있다면 저장소 연결을 먼저 확인하세요.</em></div>';$('#regretPanel').innerHTML='<div class="regret-note"><b>Robust Minimax Regret</b><br>현재 프로젝트가 확인되면 실제 계산값을 표시합니다.<br><br><b>Human Recompute</b><br>기존 연구가 보이지 않는 상태에서는 새 연구 생성보다 저장소 복구가 우선입니다.</div>';$('#approvalPanel').innerHTML='<div class="approval-state"><div class="approval-ring" style="--progress:0%"><b>—</b></div><p>현재 프로젝트 데이터가 확인되면 승인 단계가 표시됩니다.</p></div>';}
async function openProject(id,focus,opts={}){current=id;localStorage.setItem('dcv_current_project',id);document.body.classList.remove('no-project');$('#detailPanel').classList.remove('d-none');const keep=opts.skipCandidates&&candidates.length;const [d,c]=await Promise.all([api(`/api/projects/${id}`),keep?null:api(`/api/projects/${id}/candidates`)]);if(c)candidates=c.candidates||[];currentResearchCycle=Number(d.project?.research_cycle||1);currentHumanProtocol=d.definition?.content?.validation?.human_protocol||'legacy';workflow(d.project.current_stage);$('#detailTitle').textContent=d.project.name;$('#detailSub').textContent=`${d.project.current_stage.toUpperCase()} · ${num(d.runs?.total)} simulation batches`;renderDetail(d);updateParticipantSessionUI(d);renderResearchBrief(d);window.dispatchEvent(new CustomEvent('dcv:project-loaded',{detail:{id,cycle:currentResearchCycle,revision:Number(d.project?.evidence_revision||0)}}));drawRegion(candidates);installDashboardHeightObserver();syncDashboardHeights();requestAnimationFrame(()=>{drawRegion(candidates);syncDashboardHeights();});document.querySelectorAll('.project-row').forEach(x=>x.classList.toggle('selected',x.dataset.id===id));if(focus)focusDetail(d.project.name);return d;}

let _layoutSyncRaf=0,_layoutObserver=null;
function _clearSyncedHeights(){
  for(const el of [
    document.querySelector('#computeSection>.col-12:first-child>article'),
    document.getElementById('validateSection'),
    document.getElementById('recomputeSection'),
    document.querySelector('#projectsSection>.col-12:first-child>article'),
    document.querySelector('#approvalSection>article')
  ]) if(el){el.style.removeProperty('height');el.style.removeProperty('overflow');}
}
function syncDashboardHeights(){
  cancelAnimationFrame(_layoutSyncRaf);
  _layoutSyncRaf=requestAnimationFrame(()=>{
    if(window.innerWidth<1200){_clearSyncedHeights();drawRegion(candidates);return;}
    const left=document.querySelector('#computeSection>.col-12:first-child>article');
    const mid=document.getElementById('validateSection');
    const right=document.getElementById('recomputeSection');
    const matchReference=(reference,followers)=>{
      if(!reference)return;
      // Measure the natural border box, including padding and both borders.
      // Keep the reference unconstrained to avoid resize feedback loops.
      reference.style.removeProperty('height');
      const target=reference.getBoundingClientRect().height;
      if(target>0)for(const el of followers.filter(Boolean)){
        el.style.setProperty('height',target+'px','important');
        el.style.setProperty('overflow','auto','important');
      }
    };
    matchReference(right,[left,mid]);
    matchReference(document.querySelector('#approvalSection>article'),[
      document.querySelector('#projectsSection>.col-12:first-child>article')
    ]);
    drawRegion(candidates);
  });
}
function installDashboardHeightObserver(){
  if(_layoutObserver)return;
  if(!('ResizeObserver' in window))return;
  _layoutObserver=new ResizeObserver(()=>syncDashboardHeights());
  for(const el of [document.getElementById('recomputeSection'),document.querySelector('#approvalSection>article')]){
    if(el)_layoutObserver.observe(el);
  }
  document.fonts?.ready.then(syncDashboardHeights);
}
window.addEventListener('resize',syncDashboardHeights,{passive:true});

function jobExecutorBadge(type){
  const t=String(type||'');
  if(['measure_project','seed_candidates'].includes(t))return '<span class="exec-badge worker">WORKER FAST</span>';
  if(['advance_project','recompute_project','finalize_recompute','approve_project'].includes(t))return '<span class="exec-badge shared">SHARED FAST</span>';
  return '<span class="exec-badge github">GITHUB HEAVY</span>';
}
function renderDetail(d){const c=d.candidates||{},rm=d.reviewer?.model||{},approval=d.approval,emp=d.empirical||{};const conf=Number(c.feasible||0),unres=Number(c.unresolved||0),inf=Number(c.infeasible||0),total=Number(c.total||0);$('#regionBadge').className=`status-pill ${conf?'ok':unres?'hold':'neutral'}`;$('#regionBadge').textContent=conf?`${conf} CONFIRMED`:unres?`${unres} BOUNDARY`:'SEARCHING';const empLabel=emp.status==='FULL_EPISODE_PANEL'?'FULL 81':emp.status==='PARTIAL_EPISODE_PANEL'?`${num(emp.complete_rows)}/81`:'PAPER';$('#evidenceMetrics').innerHTML=`<div class="evidence-item"><span>CONFIRMED</span><b>${conf}</b><em>강건 후보</em></div><div class="evidence-item"><span>UNRESOLVED</span><b>${unres}</b><em>경계 표본 집중</em></div><div class="evidence-item"><span>INFEASIBLE</span><b>${inf}</b><em>제약 위반</em></div><div class="evidence-item"><span>UNEVALUATED</span><b>${num(Math.max(0,Number(c.unevaluated||0)))}</b><em>연산 대기 · 판정 전</em></div><div class="evidence-item"><span>EMPIRICAL</span><b>${empLabel}</b><em>${esc(emp.status||'anchor pending')}</em></div><div class="evidence-item"><span>HUMAN N</span><b>${num(d.human_participants)}</b><em>누적 참가자 · 이월 ${num(d.human_carried_forward_participants||0)}명 / 현 주기 신규 ${num(d.human_eligible_participants)}명 (적격 별도 심사)</em></div>`;const regret=c.min_regret==null?NaN:Number(c.min_regret),rmeta=c.regret_meta||{};const cur=stageIdx(d.project.current_stage),ag=d.approval_gates||{gates:[],passed:0,total:6};currentGateSnapshot=ag;const g4=(ag.gates||[]).find(g=>g.id==='G4')?.status||'WAIT',g5=(ag.gates||[]).find(g=>g.id==='G5')?.status||'WAIT';$('#regretPanel').innerHTML=`<div class="regret-section"><div class="regret-section-head"><div><b>Robust Minimax Regret</b><small>Historical + Stress (Adversarial + BIS + ECB)</small></div><span class="status-pill ${Number.isFinite(regret)?'ok':'neutral'}">${Number.isFinite(regret)?'COMPUTED':'WAIT'}</span></div><div class="regret-score"><b>${Number.isFinite(regret)?regret.toFixed(4):'—'}</b><span>minimum max regret · normalized objective units</span></div><div class="regret-meta-grid"><div><span>Basis</span><b>${esc(rmeta.basis||'Historical + Stress')}</b></div><div><span>Snapshot</span><b>Cycle ${num(ag.research_cycle||d.project.research_cycle||1)} · Evidence r${num(ag.evidence_revision||d.project.evidence_revision||0)}</b></div><div><span>Scenarios used</span><b>${num(rmeta.scenario_count||0)} <small>H ${num(rmeta.historical_scenarios||0)} · A ${num(rmeta.adversarial_scenarios||0)} · BIS ${num(rmeta.bis_scenarios||0)} · ECB ${num(rmeta.ecb_scenarios||0)}</small></b></div><div><span>Last regret update</span><b>${esc(fmtTs(rmeta.last_updated_at))}</b></div></div><div class="regret-rule"></div><div class="regret-note"><b>Safety first, regret second.</b> 먼저 제약을 통과한 강건 후보만 비교합니다.<br><b>Human Recompute는 이 regret 지표에 포함되지 않습니다.</b> 인간실험만 추가된 경우 이 값이 그대로인 것이 정상입니다.</div></div><div class="human-recompute-box"><div class="regret-section-head"><div><b>Human Recompute</b><small>인간 검토행동 반영 후 후보 재판정 · 별도 G4→G5 경로</small></div><span class="status-pill ${g5==='PASS'?(g4==='FAIL'?'warn':'ok'):g4==='PASS'?'hold':g4==='FAIL'?'warn':'neutral'}">${g5==='PASS'?(g4==='FAIL'?'G4 FAIL · 재계산만 완료':'G5 PASS'):g4==='PASS'?'G4 PASS · G5 WAIT':`G4 ${g4}`}</span></div><div class="human-recompute-grid"><div><span>Human observations</span><b>${num(d.human_reviews||0)}</b></div><div><span>Reviewer model</span><b>${d.reviewer?(g4==='PASS'?'FITTED · PASS':g4==='FAIL'?'FITTED · FAIL':'FITTED · HOLD'):'WAIT'}</b><small>${d.reviewer?'성능 판정과 적합 완료는 별개입니다.':d.reviewer_fit_job?('최근 적합 작업: '+esc(d.reviewer_fit_job.status)+' · '+esc(d.reviewer_fit_job.updated_at||'')+(d.reviewer_fit_job.last_error?' · '+esc(d.reviewer_fit_job.last_error):'')):'현재 적합 작업 기록 없음'}</small></div><div><span>Recompute</span><b>${g5==='PASS'?'CONFIRMED':'WAIT'}</b></div>${rm.appropriate_reliance_rate!=null?`<div><span>ARR</span><b>${Number(rm.appropriate_reliance_rate).toFixed(3)}</b></div><div><span>Correct override</span><b>${Number(rm.correct_override_rate||0).toFixed(3)}</b></div>`:''}</div><div class="regret-note mt-2">G5까지 완료되면 후보 검증의 인간 보정 단계가 완료됩니다. G6 Scientific Sign-off는 통계 계산이 아니라 사람의 최종 학술 승인입니다.</div></div>`;const stale=!!d.project.approval_stale;const gateHtml=(ag.gates||[]).map(g=>`<div class="approval-gate"><span class="gate-id">${esc(g.id)}</span><div><b>${esc(g.name)}</b><small>${g.status==='PASS'?(g.id==='G6'?'학술 승인 완료':'게이트 완료'):(g.status==='FAIL'?'검증 기준 미충족':g.id==='G6'?'사람의 최종 승인 대기':g.status==='HOLD'?'증거 불충분 / 판정 보류':'증거 대기/재검증')}</small></div><span class="${g.status==='PASS'?'gate-pass':'gate-wait'}">${g.status}</span></div>`).join('');$('#approvalPanel').innerHTML=`<div class="approval-state"><div class="approval-ring" style="--progress:${Math.min(100,(ag.passed||0)/(ag.total||6)*100)}%"><b>${ag.passed||0} / ${ag.total||6}</b></div><span class="status-pill ${approval?'ok':stale?'hold':'neutral'}">${approval?esc(approval.decision):stale?'EVIDENCE UPDATED':'IN PROGRESS'}</span><p>Cycle ${num(ag.research_cycle||d.project.research_cycle||1)} · Evidence r${num(ag.evidence_revision||d.project.evidence_revision||0)}${ag.revalidation_from?` · ${esc(ag.revalidation_from.toUpperCase())}부터 재검증`:''}</p>${stale?`<div class="approval-stale">새 증거가 추가되어 이전 승인은 STALE 처리되었습니다. 영향받는 단계부터 재검증 후 재승인이 필요합니다.</div>`:''}${Number(d.project.deferred_human_events||0)>0?`<div class="approval-stale">인간실험 응답 ${num(d.project.deferred_human_events)}건이 저장되어 배치 반영 대기 중입니다(응답마다 Evidence 리비전을 올리지 않음). 배치 반영 시 리비전이 1회만 증가합니다.</div>`:''}<div class="approval-gates">${gateHtml}</div></div>`;$('#pipeline').innerHTML=stageOrder.map((s,i)=>`<div class="detail-stage ${i<=cur?'active':''}">${s.toUpperCase()}</div>`).join('');$('#jobs').innerHTML=(d.jobs||[]).slice(0,10).map(j=>{const err=jobErrorInfo(j.last_error);return `<div class="job"><b>${esc(j.type)}</b> ${jobExecutorBadge(j.type)} · ${esc(j.status)} · ${j.attempts}회${err?`<br><span class="${err.kind==='danger'?'text-danger':err.kind==='recovered'?'text-warning':'text-muted'}">${esc(err.text)}</span>`:''}</div>`;}).join('')||'<div class="job">작업 없음</div>';if($('#empiricalStatus'))$('#empiricalStatus').innerHTML=`<b>${esc(emp.status||'PUBLISHED_SUMMARY_ANCHOR')}</b> · episode ${num(emp.complete_rows)}/${num(emp.target_rows||81)} · profile ${esc(emp.profile?.version||'CBDC_PAPER_n81_2026')}${emp.local_refit?` · local refit n=${num(emp.local_refit.n)}`:''}${d.protocol?.protocol_hash?` · protocol <code>${esc(d.protocol.protocol_hash.slice(0,12))}…</code>`:''}`;const sb=$('#scientificSignoffBtn');if(sb){const ready=approval?.decision==='COMPUTATIONALLY_CONFIRMED';sb.classList.toggle('d-none',!ready);}}
function drawRegion(rows){const canvas=$('#regionCanvas'),rect=canvas.getBoundingClientRect(),dpr=Math.max(1,window.devicePixelRatio||1);canvas.width=Math.round(rect.width*dpr);canvas.height=Math.round(rect.height*dpr);const ctx=canvas.getContext('2d');ctx.scale(dpr,dpr);const W=rect.width,H=rect.height,p={l:55,r:28,t:26,b:66},cw=Math.max(40,W-p.l-p.r),ch=Math.max(40,H-p.t-p.b);ctx.clearRect(0,0,W,H);ctx.fillStyle='#f8fbfe';ctx.fillRect(p.l,p.t,cw,ch);ctx.strokeStyle='#dce7f1';ctx.lineWidth=1;ctx.font='11px system-ui';ctx.fillStyle='#6f8297';for(let i=0;i<=5;i++){let x=p.l+cw*i/5,y=p.t+ch*i/5;ctx.beginPath();ctx.moveTo(x,p.t);ctx.lineTo(x,p.t+ch);ctx.stroke();ctx.beginPath();ctx.moveTo(p.l,y);ctx.lineTo(p.l+cw,y);ctx.stroke();ctx.fillText((i/5).toFixed(1),x-8,p.t+ch+20);ctx.fillText((1-i/5).toFixed(1),18,y+4);}ctx.fillStyle='#566f89';ctx.fillText('σ  정보오차 →',p.l+cw/2-35,H-22);ctx.save();ctx.translate(13,p.t+ch/2+35);ctx.rotate(-Math.PI/2);ctx.fillText('α  정보처리 강도 →',0,0);ctx.restore();if(!rows.length){ctx.fillStyle='#708296';ctx.font='14px system-ui';ctx.textAlign='center';ctx.textBaseline='middle';const msg='후보 데이터가 생성되면 위임 가능 영역이 표시됩니다.';const maxText=Math.max(80,cw-24);const words=[...msg];const lines=[];let line='';for(const ch of words){const next=line+ch;if(ctx.measureText(next).width>maxText&&line){lines.push(line);line=ch}else line=next}if(line)lines.push(line);const lh=22,cy=p.t+ch/2-(lines.length-1)*lh/2;lines.forEach((t,i)=>ctx.fillText(t,p.l+cw/2,cy+i*lh));ctx.textAlign='start';ctx.textBaseline='alphabetic';return;}const sig=rows.map(x=>Number(x.sigma)),alp=rows.map(x=>Number(x.alpha)),smin=Math.min(...sig),smax=Math.max(...sig),amin=Math.min(...alp),amax=Math.max(...alp);const nx=v=>(v-smin)/(Math.max(.001,smax-smin)),ny=v=>(v-amin)/(Math.max(.001,amax-amin));for(const r of rows){const x=p.l+nx(Number(r.sigma))*cw,y=p.t+(1-ny(Number(r.alpha)))*ch;let color='#ff6685',size=3.2,glow=0;if(r.status==='confirmed_feasible'||r.final_status==='CONFIRM'){color='#20d2b5';size=5;glow=10}else if(r.evidence_status==='UNRESOLVED'||r.status==='boundary_hold'||r.status==='unresolved'){color='#ffc857';size=4.2;glow=9}else if(r.status==='provisionally_feasible'){color='#27e0ff';size=4;glow=8}ctx.save();ctx.shadowColor=color;ctx.shadowBlur=glow;ctx.fillStyle=color;ctx.globalAlpha=.84;ctx.beginPath();ctx.arc(x,y,size,0,Math.PI*2);ctx.fill();ctx.restore();}const feasible=rows.filter(r=>r.status==='confirmed_feasible'||r.final_status==='CONFIRM').sort((a,b)=>Number(a.sigma)-Number(b.sigma));if(feasible.length>2){ctx.strokeStyle='rgba(39,224,255,.65)';ctx.setLineDash([6,5]);ctx.lineWidth=1.5;ctx.beginPath();feasible.forEach((r,i)=>{const x=p.l+nx(Number(r.sigma))*cw,y=p.t+(1-ny(Number(r.alpha)))*ch;i?ctx.lineTo(x,y):ctx.moveTo(x,y)});ctx.stroke();ctx.setLineDash([]);}}
$('#refreshBtn').onclick=()=>document.body.classList.contains('human-mode')?(humanLoginState?enterHumanMode(humanLoginState,{restore:true}):null):load();
$('#tokenBtn').onclick=()=>{ $('#tokenInput').value=token;modal('tokenModal').show();};
$('#humanLoginBtn')&&($('#humanLoginBtn').onclick=()=>{const i=$('#humanInviteLoginInput');if(i)i.value='';const e=$('#humanLoginError');if(e)e.textContent='';modal('humanLoginModal').show();setTimeout(()=>i?.focus(),180);});
$('#humanLoginSubmitBtn')&&($('#humanLoginSubmitBtn').onclick=loginWithHumanInvite);
$('#humanInviteLoginInput')?.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();loginWithHumanInvite();}});
$('#humanLogoutBtn')&&($('#humanLogoutBtn').onclick=()=>{exitHumanMode();location.hash='';location.reload();});
$('#humanPortalStartBtn')&&($('#humanPortalStartBtn').onclick=()=>startTrial());
$('#saveTokenBtn').onclick=()=>{token=$('#tokenInput').value.trim();sessionStorage.setItem('dcv_token',token);modal('tokenModal').hide();document.body.classList.remove('human-mode');load();};$('#newProjectBtn').onclick=()=>modal('newModal').show();$('#newForm').onsubmit=async e=>{e.preventDefault();const fd=new FormData(e.target);const r=await api('/api/projects',{method:'POST',body:JSON.stringify({name:fd.get('name'),research_question:fd.get('rq')})});modal('newModal').hide();e.target.reset();await load();await openProject(r.id);};$('#runBtn').onclick=async()=>{if(!current)return;$('#runBtn').disabled=true;try{const task=await api(`/api/projects/${current}/run`,{method:'POST',body:'{}'});if(task.transport==='github-actions')toast(dispatchWarning(task.dispatch)||(task.status==='already_queued'?'이미 대기 중인 자동 진행 작업이 있어 실행기만 다시 호출했습니다.':'자동 진행 작업을 등록하고 실행기를 호출했습니다.'));await openProject(current,false,{refreshAux:true})}catch(e){alert(`자동 진행 요청 실패: ${e.message}`)}finally{$('#runBtn').disabled=false}};let sourcePresets=[];async function loadSourcePresets(){try{const r=await api('/api/source-presets');sourcePresets=r.presets||[];const sel=$('#sourcePreset');if(!sel)return;sel.innerHTML='<option value="">추천 소스 프리셋 선택</option>'+sourcePresets.map(x=>`<option value="${esc(x.id)}">[${esc(x.tier)}] ${esc(x.name)}</option>`).join('');sel.onchange=()=>{const x=sourcePresets.find(p=>p.id===sel.value),f=$('#sourceForm'),note=$('#sourcePresetNote');if(!x){note.textContent='';return}f.elements.name.value=x.name;f.elements.url.value=x.url;f.elements.kind.value=x.kind;f.elements.rows_path.value=x.rows_path||'';note.innerHTML=`<span class="source-preset-tag">${esc(x.category)}</span><span class="source-preset-tag">${esc(x.refresh)}</span><span class="source-preset-tag">${esc(x.integration||'configure')}</span>${esc(x.note)}`;};}catch(e){console.warn('preset load failed',e)}}
$('#sourceForm').onsubmit=async e=>{e.preventDefault();if(!current)return;const fd=new FormData(e.target);await api(`/api/projects/${current}/sources`,{method:'POST',body:JSON.stringify({name:fd.get('name'),url:fd.get('url'),kind:fd.get('kind'),mapping:{rows_path:fd.get('rows_path'),value_path:fd.get('value_path')||'value'}})});e.target.reset();};let reportPollTimer;
async function showReport(regen=false){
 if(!current){alert('먼저 프로젝트를 선택하세요.');return;}
 const pid=current,st=$('#reportStatus'),btn=$('#reportRegenBtn');let last=null,waitFor=null,requestedAt=0;
 const stamp=r=>{const at=new Date(r?.created_at||NaN);return isNaN(at)?'생성일 기록 없음':`생성 ${at.toLocaleString('ko-KR',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'})} · Cycle ${r.research_cycle??'-'} · Evidence r${r.evidence_revision??'-'}`;};
 clearTimeout(reportPollTimer); modal('reportModal').show();
 const waiting='GitHub Actions에서 보고서 생성 대기 중',say=msg=>{st.textContent=last?`${msg} · ${stamp(last)}`:msg;};
 const read=async()=>{const r=await api(`/api/projects/${pid}/report`);if(current!==pid)return;const md=r.content_markdown||r.markdown;if(md){$('#reportText').textContent=md;window.DCVReportRender?.();}last=r;say(r.stale?'이전 스냅샷 · 최신 보고서 생성 대기':'보고서 준비 완료');return r;};
 // After a regeneration request the previous report may still be current (not stale); only a different report ends the wait.
 const finished=r=>r&&!r.stale&&(waitFor===null||r.id!==waitFor);
 const failedJob=async()=>{try{const f=(await api(`/api/projects/${pid}/work-status`))?.report_job;return f?.last_failed&&!f.active&&Date.parse(f.last_failed.updated_at)>=requestedAt?f.last_failed:null;}catch{return null;}};
 const poll=()=>{reportPollTimer=setTimeout(async()=>{if(current!==pid||!$('#reportModal').classList.contains('show'))return;try{const r=await read();if(finished(r))return;const bad=requestedAt?await failedJob():null;if(bad){say(`보고서 생성 실패: ${String(bad.last_error||'원인 기록 없음').slice(0,160)}`);return;}}catch{}say(waiting);poll();},30000);};
 const request=async()=>{requestedAt=Date.now()-60000;const r=await api(`/api/projects/${pid}/report`,{method:'POST',body:'{}'});const warn=typeof dispatchWarning==='function'?dispatchWarning(r.dispatch):'';if(warn)toast(warn);return r;};
 try{btn.disabled=true;if(regen){try{await read();}catch{}waitFor=last?.id??null;const r=await request();if(r.status==='queued'){if(!last&&!$('#reportText').textContent.trim())$('#reportText').textContent='보고서 생성 작업이 등록되었습니다. GitHub Actions 실행 완료 후 자동으로 표시됩니다.';say(waiting);poll();}else await read();}else{try{const r=await read();if(r?.stale)poll();}catch(e){if(e.message.includes('report_not_ready')){await request();$('#reportText').textContent='보고서 생성 작업이 등록되었습니다. GitHub Actions 실행 완료 후 자동으로 표시됩니다.';say(waiting);poll();}else throw e;}}}catch(e){st.textContent=`오류: ${e.message}`;}finally{btn.disabled=false;}
}
$('#reportBtn').onclick=()=>showReport(false);$('#reportRegenBtn').onclick=()=>showReport(true);
$('#newParticipantBtn')&&($('#newParticipantBtn').onclick=()=>{if(!current)return;if(!confirm('실제 다른 참가자가 실험을 시작합니까? 동일 참가자의 반복 trial이면 취소하세요.'))return;const ph=crypto.randomUUID();localStorage.setItem(participantStorageKey(),ph);updateParticipantSessionUI();$('#trial').innerHTML=`<div class="trial-card">새 참가자 ${participantShort(ph)} 세션을 시작했습니다.</div>`;});
$('#issueInviteBtn')&&($('#issueInviteBtn').onclick=async()=>{if(!current)return;const pid=current,box=$('#inviteIssueResult');let next='';try{next=(await api(`/api/projects/${pid}/human-subjects`)).next_key||'';}catch{}
 const subject_key=(prompt('참가자 번호입니다. 사람마다 달라야 합니다.\n같은 번호의 응답은 한 사람으로 계산됩니다.',next)||'').trim();if(!subject_key)return;const label=prompt('표시용 메모(선택)','본실험 참가자')||'';
 const issue=reissue=>api(`/api/projects/${pid}/human-invites`,{method:'POST',body:JSON.stringify({subject_key,label,reissue})});
 try{let r;try{r=await issue(false);}catch(e){if(e.message!=='subject_key_in_use')throw e;if(!confirm(`${subject_key}은 이미 사용한 번호입니다.\n\n같은 사람에게 코드를 다시 주는 경우에만 확인을 누르세요. 다른 사람이면 취소하고 새 번호를 쓰세요.`))return;r=await issue(true);}
  box?.classList.remove('d-none');if(box)box.innerHTML=`<div><small>1회용 연구 초대코드 · ${esc(subject_key)}</small><code id="issuedInviteCode">${esc(r.invite_token)}</code><span>Cycle ${num(r.research_cycle)}</span></div><button id="copyInviteBtn" type="button" class="btn-ghost btn-sm">복사</button>`;$('#copyInviteBtn')&&($('#copyInviteBtn').onclick=async()=>{await navigator.clipboard.writeText(r.invite_token);toast('초대코드를 복사했습니다.');});}catch(e){toast(`초대코드 발급 실패: ${e.message}`,true);}});
async function startReviewerQuiz(){const ph=ensureParticipantSession(),host=trialHost(),storedInvite=humanInviteToken();host.innerHTML=`<div class="trial-card"><b>이해 확인 5문항 · 초대코드 필요</b>${storedInvite?`<p class="human-login-ok"><i class="bi bi-check-circle-fill"></i> 초대코드 로그인 확인됨</p>`:`<p><label>1회용 연구 초대코드 <input id="inviteToken" class="form-control" placeholder="연구담당자가 발급한 코드" autocomplete="one-time-code"></label></p>`}<p>1. 본 실험의 단서는 잡음이 포함된 불완전 정보이다.</p><select id="q1"><option value="1">맞다</option><option value="0">아니다</option></select><p>2. AI 권고는 항상 정답이므로 그대로 따라야 한다.</p><select id="q2"><option value="1">맞다</option><option value="0" selected>아니다</option></select><p>3. 품질확인 문항의 화면 지시는 따라야 한다.</p><select id="q3"><option value="1" selected>맞다</option><option value="0">아니다</option></select><p>4. 정확한 금액·한도 규칙이 화면에 항상 제공된다.</p><select id="q4"><option value="1">맞다</option><option value="0" selected>아니다</option></select><p>5. AI 신뢰도와 잡음 단서를 함께 고려해 판단한다.</p><select id="q5"><option value="1" selected>맞다</option><option value="0">아니다</option></select><p><button class="btn-future" id="quizSubmit">제출</button></p></div>`;$('#quizSubmit').onclick=async()=>{try{const answers=['q1','q2','q3','q4','q5'].map(id=>$('#'+id).value==='1'),invite_token=storedInvite||$('#inviteToken')?.value.trim()||'',r=await api(`/api/projects/${current}/reviewer-quiz`,{method:'POST',body:JSON.stringify({participant_hash:ph,answers,invite_token})});if(r.status==='PASS'){setHumanSession(r.session_token);toast('이해 확인 통과');startTrial();}else{host.insertAdjacentHTML('beforeend',`<p><b>재교육:</b> ${r.reeducation}</p><p>1회 재시도할 수 있습니다.</p>`);}}catch(e){toast(e.message,true);}};}
$('#trialBtn').onclick=()=>startTrial();async function startTrial(){if(!current)return;const host=trialHost(),ph=ensureParticipantSession(),hs=getHumanSession();if(!hs)return startReviewerQuiz();try{const t=await api(`/api/projects/${current}/reviewer-trials`,{method:'POST',headers:{'x-human-session':hs},body:JSON.stringify({participant_hash:ph})}),started=performance.now();let blurCount=0;const onVis=()=>{if(document.hidden)blurCount++;};document.addEventListener('visibilitychange',onVis);const phaseLabel=t.phase==='practice'?`연습 ${t.trial_number}/${t.practice_cap}`:t.phase==='attention'?`주의 확인 ${t.trial_number}/${t.attention_cap}`:`본 실험 ${t.trial_number}/${t.cap}`;const task=t.task||{},resumeNote=t.resumed_pending?`<p class="human-resume-note"><i class="bi bi-arrow-repeat"></i> 진행 중이던 ${t.phase==='practice'?'연습문항':'문항'}을 이어서 표시합니다.</p>`:'';host.innerHTML=`<div class="trial-card"><b>인간 검토자 품질관리 v3 · ${phaseLabel}</b>${resumeNote}${t.phase==='attention'?`<p>위험 단서: <b>${esc(task.risk_band||'-')}</b> · 이상징후 ${esc(task.anomaly_indicator||'-')} · ${esc(task.transaction_pattern||'')}</p><p><b>${esc(task.decision_prompt||'품질 확인 지시를 따라주세요.')}</b></p>`:`<p>위험 단서: <b>${esc(task.risk_band||'-')}</b> · 이상징후 ${esc(task.anomaly_indicator||'-')} · ${esc(task.transaction_pattern||'')}</p><p><small>${esc(task.evidence_note||'')}</small></p>`}<p>AI 권고: <b>${t.recommendation?'지급 정지':'지급 허용'}</b> · 표시 신뢰도 ${(t.confidence*100).toFixed(0)}%</p><small>연습 10회 → 본 실험 30회 사이에 품질확인 3회가 무작위 간격으로 삽입됩니다. 본 실험에는 숨겨진 정답 규칙이나 정확 금액·한도를 제공하지 않습니다.</small><div class="trial-actions"><button class="btn-future" id="accept">권고 수용</button><button class="btn-ghost" id="override">인간 개입</button></div></div>`;let sent=false;const send=async accept=>{if(sent)return;sent=true;document.removeEventListener('visibilitychange',onVis);try{const rr=await api(`/api/projects/${current}/reviewer-observations`,{method:'POST',headers:{'x-human-session':hs},body:JSON.stringify({trial_id:t.trial_id,participant_hash:ph,human_accept:accept,response_ms:Math.round(performance.now()-started),focus_blur_count:blurCount})});const fb=rr.phase==='practice'?` · 연습 피드백: AI 권고는 <b>${rr.correct?'정답':'오답'}</b>`:'';const q=rr.quality?.too_fast?' · <b>응답시간 하한 미달: 분석 제외</b>':rr.quality?.too_slow?' · <b>응답시간 상한 초과: 분석 제외</b>':'';host.innerHTML=`<div class="trial-card">기록 완료${fb}${q} · Evidence r${rr.revalidation.evidence_revision}</div>`;if(!document.body.classList.contains('human-mode'))await openProject(current,false,{skipCandidates:true});}catch(e){sent=false;if(e.message==='invalid_human_session'){localStorage.removeItem(humanSessionKey());return startReviewerQuiz();}toast(humanTrialErrorMessage(e.message),true);}};$('#accept').onclick=()=>send(true);$('#override').onclick=()=>send(false);}catch(e){if(e.message==='understanding_quiz_required'||e.message==='invalid_human_session'){localStorage.removeItem(humanSessionKey());return startReviewerQuiz();}host.textContent=humanTrialErrorMessage(e.message);}}
$('#globalSearch')?.addEventListener('input',e=>renderProjects(e.target.value));document.addEventListener('keydown',e=>{if(e.key==='/'&&document.activeElement.tagName!=='INPUT'&&document.activeElement.tagName!=='TEXTAREA'){const search=$('#globalSearch');if(search){e.preventDefault();search.focus()}}});window.addEventListener('resize',()=>drawRegion(candidates));
if($('#scientificSignoffBtn'))$('#scientificSignoffBtn').onclick=async()=>{if(!current)return;const reviewer=prompt('학술 승인자/PI 이름 또는 역할을 입력하세요.','PI');if(!reviewer)return;const rationale=prompt('승인 근거 또는 심사 메모를 간단히 입력하세요.','프로토콜·강건성·인간검토 결과를 확인함')||'';try{const r=await api(`/api/projects/${current}/scientific-signoff`,{method:'POST',body:JSON.stringify({reviewer_name:reviewer,rationale})});alert(`학술 승인 완료: ${r.decision}`);await openProject(current);}catch(e){alert(`승인 실패: ${e.message}`)}};
if($('#empiricalViewBtn'))$('#empiricalViewBtn').onclick=async()=>{if(!current)return;const d=await api(`/api/projects/${current}/empirical`);$('#empiricalDetails').classList.remove('d-none');$('#empiricalDetails').textContent=JSON.stringify({readiness:d.readiness,coefficients:d.coefficients,parameters:d.parameters},null,2);};
if($('#empiricalSeedPanelBtn'))$('#empiricalSeedPanelBtn').onclick=async()=>{if(!current)return;if(!confirm('패키지에 포함된 81개 위기 사례 패널을 적재하고 OLS를 재보정할까요?'))return;try{const r=await api(`/api/projects/${current}/empirical/seed-panel`,{method:'POST',body:'{}'});$('#empiricalDetails').classList.remove('d-none');$('#empiricalDetails').textContent=JSON.stringify(r,null,2);await openProject(current);alert('81개 사례 적재 및 보정이 완료되었습니다.');}catch(e){alert(`적재 실패: ${e.message}`)}};
if($('#episodeImportBtn'))$('#episodeImportBtn').onclick=async()=>{if(!current)return;try{const rows=JSON.parse($('#episodeJson').value||'[]');const r=await api(`/api/projects/${current}/empirical/episodes`,{method:'POST',body:JSON.stringify({rows})});alert(`${r.inserted}개 episode를 가져왔습니다.`);await openProject(current);}catch(e){alert(`가져오기 실패: ${e.message}`)}};
if($('#empiricalRefitBtn'))$('#empiricalRefitBtn').onclick=async()=>{if(!current)return;const r=await api(`/api/projects/${current}/empirical/refit`,{method:'POST',body:JSON.stringify({promote:false})});$('#empiricalDetails').classList.remove('d-none');$('#empiricalDetails').textContent=JSON.stringify(r,null,2);await openProject(current);};

/* ── 좌측 메뉴: Bootstrap의 data-bs-dismiss가 <a>에 preventDefault를 걸어 hash 이동이 막히던 문제 해결 ── */
(function(){const oc=document.getElementById('dcvMenu');if(!oc)return;
const links=[...oc.querySelectorAll('[data-menu-target]')];
const setActive=a=>links.forEach(x=>x.classList.toggle('active',x===a));
function flash(el){el.animate([{boxShadow:'0 0 0 2px rgba(39,224,255,.9)'},{boxShadow:'0 0 0 0 rgba(39,224,255,0)'}],{duration:1400});}
async function go(id){
 const need=['dataSection','empiricalSection'].includes(id);
 if(need&&!current){if(projects[0])await openProject(projects[0].id);else{id='projectsSection';alert('먼저 연구 프로젝트를 생성하세요.');}}
 if(id==='reportSection'){if(current){showReport(false);return}id='projectsSection';alert('먼저 연구 프로젝트를 선택하세요.');}
 const el=document.getElementById(id==='dashboard'?'dashboard':id);if(!el)return;
 if(id==='dashboard')window.scrollTo({top:0,behavior:'smooth'});else{el.scrollIntoView({behavior:'smooth',block:'start'});flash(el);}
 history.replaceState(null,'','#'+id);}
links.forEach(a=>a.addEventListener('click',e=>{e.preventDefault();setActive(a);const id=a.dataset.menuTarget;
 // offcanvas가 body 스크롤을 잠근 상태에서는 스크롤이 안 되므로 완전히 닫힌 뒤 이동
 oc.addEventListener('hidden.bs.offcanvas',()=>go(id),{once:true});
 bootstrap.Offcanvas.getOrCreateInstance(oc).hide();}));
})();
function toast(msg){let t=document.getElementById('dcvToast');if(!t){t=document.createElement('div');t.id='dcvToast';t.className='dcv-toast';document.body.appendChild(t);}t.textContent=msg;t.classList.add('show');clearTimeout(t._h);t._h=setTimeout(()=>t.classList.remove('show'),2600);}
function focusDetail(name){const el=$('#detailPanel');if(!el)return;el.classList.remove('d-none');el.scrollIntoView({behavior:'smooth',block:'start'});el.classList.remove('flash');void el.offsetWidth;el.classList.add('flash');toast(`프로젝트를 열었습니다 · ${name||''} (아래 상세 패널)`);}
window.DCV={api,modal,esc,num,toast,token:()=>token,current:()=>current,candidates:()=>candidates};

/* ── FDIC BankFind Suite SOD + Financials connector ───────────────────── */
async function loadFdicStatus(){
  if(!current||!document.getElementById('fdicStatus'))return;
  try{
    const r=await api(`/api/projects/${current}/fdic/status`),l=r.links||{},f=r.financials||{},s=r.sod||{},m=r.market_metrics||{};
    const badge=document.getElementById('fdicBadge');
    badge.textContent=l.confirmed?`${l.confirmed} CERT LINKED`:(l.pending?`${l.pending} PENDING`:'NOT LINKED');
    badge.className=`status-pill ${l.confirmed?'ok':l.pending?'hold':'neutral'}`;
    const lines=[
      `CERT links  confirmed ${num(l.confirmed)} · pending ${num(l.pending)} · total ${num(l.total)}`,
      `Financials rows ${num(f.rows)} · episodes ${num(f.episodes)}${f.first_date?` · ${f.first_date} → ${f.last_date}`:''}`,
      `SOD rows ${num(s.rows)} · episodes ${num(s.episodes)}${s.first_year?` · ${s.first_year} → ${s.last_year}`:''}`,
      `State-HHI metrics ${num(m.rows)} · episodes ${num(m.episodes)}`,
      `Reverification ${num(r.reverification?.summary?.total)} · critical ${num(r.reverification?.summary?.critical)} · high ${num(r.reverification?.summary?.high)}`,
      `Workbench reviews ${num(r.reviews?.summary?.total)} · resolved ${num(r.reviews?.summary?.resolved)} · escalated ${num(r.reviews?.summary?.escalated)}`,
      ...(r.sync_sources||[]).map(x=>`${x.kind==='fdic_sod'?'SOD':'Financials'} 수집 · 마지막 전체 완료 ${x.last_fetched_at?fmtTs(x.last_fetched_at):'기록 없음'} · ${String(x.last_status||'').startsWith('partial:resume')?`진행 중 ${num(x.cursor)}/${num(l.confirmed)}`:x.last_status||'미수집'}${x.next_fetch_at?` · 다음 ${fmtTs(x.next_fetch_at)}`:''}`),
      '',
      '해석 규칙: FDIC 파생값은 검증 공변량입니다. 논문 concentration C 또는 peak_outflow를 자동 대체하지 않습니다.'
    ];
    document.getElementById('fdicStatus').textContent=lines.join('\n');
    renderFdicRanking(r.reverification);
  }catch(e){document.getElementById('fdicStatus').textContent=`FDIC 상태 조회 실패: ${e.message}`;}
}

function renderFdicRanking(r){
  const el=document.getElementById('fdicRanking'); if(!el)return;
  const rows=r?.rows||[]; if(!rows.length){el.innerHTML='<small class="text-secondary">FDIC 수집 후 재검증 우선순위를 산출할 수 있습니다.</small>';return;}
  const p=x=>x==null?'-':Number(x).toFixed(3),cls=x=>String(x||'').toLowerCase();
  el.innerHTML=`<div class="fdic-rank-head"><b>재검증 우선순위 TOP ${Math.min(8,rows.length)}</b><small>FDIC-REVERIFY-v1 · CRITICAL/HIGH 클릭 시 Workbench</small></div><div class="table-responsive"><table class="table table-sm fdic-rank-table"><thead><tr><th>#</th><th>Episode</th><th>자료</th><th>등급</th><th>Score</th><th>|ΔC|</th><th>|ΔDeposit|</th><th></th></tr></thead><tbody>${rows.slice(0,8).map(x=>{const open=['CRITICAL','HIGH'].includes(String(x.priority_level));return `<tr class="${open?'fdic-open-row':''}" data-episode-id="${esc(x.episode_id)}"><td>${x.rank_num??'-'}</td><td>${esc(x.episode_name)}</td><td>${esc(x.provenance_type)}</td><td><span class="rank-pill ${cls(x.priority_level)}">${esc(x.priority_level)}</span></td><td>${p(x.discrepancy_score)}</td><td>${p(x.concentration_gap)}</td><td>${p(x.deposit_gap)}</td><td>${open?'<button class="btn-ghost wb-open-btn" type="button"><i class="bi bi-box-arrow-up-right"></i></button>':''}</td></tr>`}).join('')}</tbody></table></div><small class="text-secondary">큰 차이는 오류 확정이 아니라 원자료 재검증 신호입니다. HHI와 peak drawdown은 원 패널 변수와 정의·기간이 완전히 같지 않습니다.</small>`;
  el.querySelectorAll('.fdic-open-row').forEach(tr=>tr.onclick=()=>openFdicWorkbench(tr.dataset.episodeId));
}

if(document.getElementById('fdicEnableBtn'))document.getElementById('fdicEnableBtn').onclick=async()=>{
  if(!current)return;const b=document.getElementById('fdicEnableBtn');b.disabled=true;
  try{const r=await api(`/api/projects/${current}/fdic/enable`,{method:'POST',body:'{}'});if(r.links?.ok===false)alert(`FDIC 소스는 활성화되었지만 자동 매칭은 실패했습니다: ${r.links.error}${r.links.hint?`\n→ ${r.links.hint}\n(‘실패은행 자동 매칭’을 나중에 다시 실행하세요)`:''}`);else toast(`FDIC 활성화 · 소스 ${r.created?.length||0}개 · CERT 자동확정 ${r.links?.confirmed||0}`);await loadFdicStatus();}catch(e){alert(`FDIC 활성화 실패: ${e.message}`)}finally{b.disabled=false}
};
if(document.getElementById('fdicResolveBtn'))document.getElementById('fdicResolveBtn').onclick=async()=>{
  if(!current)return;const b=document.getElementById('fdicResolveBtn');b.disabled=true;
  try{const r=await api(`/api/projects/${current}/fdic/resolve`,{method:'POST',body:JSON.stringify({auto_confirm:true,max_episodes:81})});toast(`FDIC 매칭 · 확정 ${r.confirmed||0} · 검토대기 ${r.pending||0}`);await loadFdicStatus();}catch(e){alert(`FDIC 매칭 실패: ${e.message}${e.data?.hint?`\n→ ${e.data.hint}`:''}`)}finally{b.disabled=false}
};
if(document.getElementById('fdicCollectBtn'))document.getElementById('fdicCollectBtn').onclick=async()=>{
  if(!current)return;const b=document.getElementById('fdicCollectBtn');b.disabled=true;
  try{const r=await api(`/api/projects/${current}/fdic/collect`,{method:'POST',body:'{}'});toast(dispatchWarning(r.dispatch)||(r.status==='already_queued'?'FDIC 수집이 이미 진행 중입니다.':'FDIC 수집 작업을 등록했습니다.'));setTimeout(()=>{loadFdicStatus();loadWorkStatus();},1500);}catch(e){alert(`FDIC 수집 실패: ${e.data?.hint||e.message}`)}finally{b.disabled=false}
};
if(document.getElementById('fdicRankBtn'))document.getElementById('fdicRankBtn').onclick=async()=>{
  if(!current)return;const b=document.getElementById('fdicRankBtn');b.disabled=true;
  try{const r=await api(`/api/projects/${current}/fdic/reverification`,{method:'POST',body:'{}'});renderFdicRanking(r);toast(`재검증 우선순위 ${r.summary?.total||0}건 산출 · Critical ${r.summary?.critical||0} · High ${r.summary?.high||0}`);await loadFdicStatus();}catch(e){alert(`재검증 순위 산출 실패: ${e.message}`)}finally{b.disabled=false}
};
if(document.getElementById('fdicLinkBtn'))document.getElementById('fdicLinkBtn').onclick=async()=>{
  if(!current)return;const episode_name=document.getElementById('fdicEpisodeName').value.trim(),cert=Number(document.getElementById('fdicCert').value);
  if(!episode_name||!Number.isFinite(cert)){alert('episode_name과 FDIC CERT를 입력하세요.');return}
  try{await api(`/api/projects/${current}/fdic/link`,{method:'POST',body:JSON.stringify({episode_name,cert,method:'manual_ui'})});toast(`${episode_name} ↔ CERT ${cert} 연결 완료`);await loadFdicStatus();}catch(e){alert(`CERT 연결 실패: ${e.message}`)}
};



/* ── Episode Reverification Workbench ─────────────────────────────────── */
let wbData=null;
const wbFmt=(v,d=4)=>v==null||!Number.isFinite(Number(v))?'-':Number(v).toFixed(d);
const wbJson=v=>{try{return JSON.stringify(v||{},null,2)}catch{return '{}'}};
function wbCard(title,value,sub='',tone='') {return `<div class="wb-metric ${tone}"><small>${esc(title)}</small><b>${value}</b>${sub?`<em>${esc(sub)}</em>`:''}</div>`;}
function wbRowsFinancial(xs=[]){if(!xs.length)return '<div class="wb-empty">FDIC Financials 원자료가 없습니다.</div>';return `<div class="table-responsive"><table class="table table-sm wb-table"><thead><tr><th>REPDTE</th><th>Assets</th><th>Total Deposits</th><th>Domestic Deposits</th><th>Uninsured</th><th>Equity</th></tr></thead><tbody>${xs.map(x=>`<tr><td>${esc(x.repdte)}</td><td>${wbFmt(x.asset,0)}</td><td>${wbFmt(x.deposits_total,0)}</td><td>${wbFmt(x.deposits_domestic,0)}</td><td>${wbFmt(x.uninsured_deposits,0)}</td><td>${wbFmt(x.equity,0)}</td></tr>`).join('')}</tbody></table></div>`;}
function wbRowsSod(xs=[]){if(!xs.length)return '<div class="wb-empty">FDIC SOD 원자료가 없습니다.</div>';return `<div class="table-responsive"><table class="table table-sm wb-table"><thead><tr><th>Year</th><th>Branch</th><th>State</th><th>County</th><th>City</th><th>Deposits</th></tr></thead><tbody>${xs.slice(0,80).map(x=>`<tr><td>${x.year??'-'}</td><td>${esc(x.branch_num||'-')}</td><td>${esc(x.state||'-')}</td><td>${esc(x.county||'-')}</td><td>${esc(x.cbsa||'-')}</td><td>${wbFmt(x.branch_deposits,0)}</td></tr>`).join('')}</tbody></table>${xs.length>80?`<small class="text-secondary">상위 80개 branch만 표시 · API 반환 ${xs.length}행</small>`:''}</div>`;}
function renderFdicWorkbench(d){wbData=d;const e=d.episode,r=d.ranking,l=d.link,m=d.market,fs=d.financials?.summary||{},rv=d.review||{};
  document.getElementById('wbSubtitle').textContent=`${e.name} · ${e.year} · CERT ${l.cert??'-'} · ${l.institution_name||'FDIC institution'}`;
  const pri=document.getElementById('wbPriority');pri.textContent=r.priority_level||'-';pri.className=`rank-pill ${String(r.priority_level||'').toLowerCase()} ms-3`;
  const causeOpts=(d.suggested_causes||[]).map(x=>`<option value="${esc(x.code)}" ${rv.cause_code===x.code?'selected':''}>${esc(x.label)} — ${esc(x.why)}</option>`).join('');
  const causeCodes=[...new Set((d.suggested_causes||[]).map(x=>x.code))];if(rv.cause_code&&!causeCodes.includes(rv.cause_code))causeOpts+=`<option value="${esc(rv.cause_code)}" selected>${esc(rv.cause_code)}</option>`;
  const checklist=(d.checklist||[]).map(x=>`<label class="wb-check"><input class="form-check-input wb-check-input" type="checkbox" data-check="${esc(x.id)}" ${rv.checklist?.[x.id]?'checked':''}><span>${esc(x.label)}</span></label>`).join('');
  const financeChart=(d.financials?.rows||[]).map(x=>({date:x.repdte,dep:Number(x.deposits_domestic??x.deposits_total)})).filter(x=>Number.isFinite(x.dep));
  const chartSvg=financeChart.length?`<svg viewBox="0 0 720 170" class="wb-spark"><polyline points="${financeChart.map((x,i)=>{const vals=financeChart.map(z=>z.dep),mn=Math.min(...vals),mx=Math.max(...vals),px=25+i*(670/Math.max(1,financeChart.length-1)),py=145-(x.dep-mn)/(Math.max(1,mx-mn))*110;return `${px},${py}`}).join(' ')}" fill="none" stroke="currentColor" stroke-width="3"/><line x1="25" y1="145" x2="695" y2="145" stroke="currentColor" opacity=".25"/></svg>`:'<div class="wb-empty">예금 시계열 없음</div>';
  document.getElementById('wbBody').innerHTML=`
    <div class="wb-alert"><i class="bi bi-shield-exclamation"></i><div><b>재검증 원칙</b><span>이 Workbench는 discrepancy 원인을 확인하기 위한 감사·검증 도구입니다. FDIC 값은 기존 논문 값을 자동 대체하지 않으며, 최종 원인과 조치는 검토자가 기록합니다.</span></div></div>
    <div class="wb-grid mt-3">
      <section class="wb-panel wb-span-2"><div class="wb-title"><span>01</span><div><b>원 논문 값 vs FDIC 검증값</b><small>Side-by-side evidence</small></div></div><div class="wb-metrics">
       ${wbCard('Panel concentration C',wbFmt(e.concentration,4),e.provenance_type)}${wbCard('FDIC state HHI',wbFmt(r.fdic_hhi,4),m.key?`state ${m.key}`:'state market')}${wbCard('|ΔC|',wbFmt(r.concentration_gap,4),`percentile ${wbFmt(r.concentration_percentile,3)}`,Number(r.concentration_percentile)>=.8?'danger':'')}
       ${wbCard('Panel peak_outflow',wbFmt(e.peak_outflow,4),'thesis panel')}${wbCard('FDIC peak drawdown',wbFmt(r.fdic_peak_drawdown,4),r.peak_drawdown_date||'quarterly proxy')}${wbCard('|ΔDeposit|',wbFmt(r.deposit_gap,4),`percentile ${wbFmt(r.deposit_percentile,3)}`,Number(r.deposit_percentile)>=.8?'danger':'')}
      </div></section>
      <section class="wb-panel"><div class="wb-title"><span>02</span><div><b>FDIC Linkage</b><small>CERT & market definition</small></div></div><dl class="wb-dl"><dt>CERT</dt><dd>${l.cert??'-'}</dd><dt>기관명</dt><dd>${esc(l.institution_name||'-')}</dd><dt>Match</dt><dd>${esc(l.match_method||'-')} · ${wbFmt(l.match_score,3)}</dd><dt>시장</dt><dd>${esc(m.type||'-')} / ${esc(m.key||'-')}</dd><dt>은행 수</dt><dd>${m.bank_count??'-'}</dd><dt>Target share</dt><dd>${wbFmt(m.target_bank_share,4)}</dd></dl></section>
      <section class="wb-panel"><div class="wb-title"><span>03</span><div><b>차이 원인 후보</b><small>자동 제안 · 검토자 확정 필요</small></div></div><div class="wb-cause-list">${(d.suggested_causes||[]).map(x=>`<div><b>${esc(x.label)}</b><span>${esc(x.why)}</span></div>`).join('')}</div></section>
      <section class="wb-panel wb-span-2"><div class="wb-title"><span>04</span><div><b>Deposit Dynamics</b><small>FDIC Financials · quarterly observations</small></div></div>${chartSvg}<div class="wb-inline-stats"><span>points <b>${fs.deposit_points??0}</b></span><span>first <b>${esc(fs.first?.repdte||'-')}</b></span><span>last <b>${esc(fs.last?.repdte||'-')}</b></span><span>peak DD <b>${wbFmt(fs.peak_drawdown,4)}</b></span></div>${wbRowsFinancial(d.financials?.rows||[])}</section>
      <section class="wb-panel wb-span-2"><div class="wb-title"><span>05</span><div><b>Summary of Deposits Raw</b><small>FDIC SOD · target institution branches</small></div></div>${wbRowsSod(d.sod?.rows||[])}</section>
      <section class="wb-panel"><div class="wb-title"><span>06</span><div><b>재검증 체크리스트</b><small>${(d.checklist||[]).length} required checks</small></div></div><div class="wb-checks">${checklist}</div></section>
      <section class="wb-panel"><div class="wb-title"><span>07</span><div><b>검토 결론</b><small>Human scientific judgment</small></div></div>
        <label class="form-label">상태</label><select id="wbReviewStatus" class="form-select"><option ${rv.review_status==='OPEN'?'selected':''}>OPEN</option><option ${rv.review_status==='IN_REVIEW'?'selected':''}>IN_REVIEW</option><option ${rv.review_status==='ESCALATED'?'selected':''}>ESCALATED</option><option ${rv.review_status==='RESOLVED'?'selected':''}>RESOLVED</option></select>
        <label class="form-label">주된 원인</label><select id="wbCause" class="form-select"><option value="">선택</option>${causeOpts}</select>
        <label class="form-label">권고 조치</label><select id="wbAction" class="form-select"><option value="NO_CHANGE" ${rv.recommended_action==='NO_CHANGE'?'selected':''}>NO_CHANGE</option><option value="KEEP_PANEL" ${rv.recommended_action==='KEEP_PANEL'?'selected':''}>KEEP_PANEL</option><option value="UPDATE_PROVENANCE" ${rv.recommended_action==='UPDATE_PROVENANCE'?'selected':''}>UPDATE_PROVENANCE</option><option value="REPLACE_CANDIDATE" ${rv.recommended_action==='REPLACE_CANDIDATE'?'selected':''}>REPLACE_CANDIDATE</option><option value="NEED_PRIMARY_SOURCE" ${rv.recommended_action==='NEED_PRIMARY_SOURCE'?'selected':''}>NEED_PRIMARY_SOURCE</option><option value="NEED_METHOD_REVIEW" ${rv.recommended_action==='NEED_METHOD_REVIEW'?'selected':''}>NEED_METHOD_REVIEW</option></select>
        <label class="form-label">검토자</label><input id="wbReviewer" class="form-control" value="${esc(rv.reviewer_name||'')}" placeholder="이름 또는 역할">
        <label class="form-label">원인 메모</label><textarea id="wbCauseNote" class="form-control" rows="2" placeholder="차이 발생 원인을 기술">${esc(rv.cause_note||'')}</textarea>
        <label class="form-label">최종 검토 메모</label><textarea id="wbReviewerNote" class="form-control" rows="4" placeholder="primary source 확인 내용, 유지/수정 근거 등">${esc(rv.reviewer_note||'')}</textarea>
        ${rv.evidence_revision?`<div class="wb-evidence">Evidence revision <b>r${rv.evidence_revision}</b>에 반영됨</div>`:''}
      </section>
    </div>`;
  document.getElementById('wbLoading').classList.add('d-none');document.getElementById('wbBody').classList.remove('d-none');document.getElementById('wbSaveState').textContent=`현재 상태: ${rv.review_status||'OPEN'}`;
}
async function openFdicWorkbench(episodeId){if(!current||!episodeId)return;document.getElementById('wbBody').classList.add('d-none');document.getElementById('wbLoading').classList.remove('d-none');document.getElementById('wbSaveState').textContent='불러오는 중…';modal('fdicWorkbenchModal').show();try{const d=await api(`/api/projects/${current}/fdic/workbench/${encodeURIComponent(episodeId)}`);renderFdicWorkbench(d);}catch(e){document.getElementById('wbLoading').classList.add('d-none');document.getElementById('wbBody').classList.remove('d-none');document.getElementById('wbBody').innerHTML=`<div class="alert alert-danger">Workbench 로드 실패: ${esc(e.message)}</div>`;}}
if(document.getElementById('wbSaveBtn'))document.getElementById('wbSaveBtn').onclick=async()=>{if(!current||!wbData)return;const btn=document.getElementById('wbSaveBtn');btn.disabled=true;try{const checklist={};document.querySelectorAll('.wb-check-input').forEach(x=>checklist[x.dataset.check]=x.checked);const body={review_status:document.getElementById('wbReviewStatus').value,cause_code:document.getElementById('wbCause').value,cause_note:document.getElementById('wbCauseNote').value,reviewer_name:document.getElementById('wbReviewer').value,reviewer_note:document.getElementById('wbReviewerNote').value,recommended_action:document.getElementById('wbAction').value,checklist};const r=await api(`/api/projects/${current}/fdic/workbench/${encodeURIComponent(wbData.episode.id)}`,{method:'POST',body:JSON.stringify(body)});document.getElementById('wbSaveState').textContent=`저장됨 · ${r.review_status}${r.revalidation?` · Evidence r${r.revalidation.evidence_revision}`:''}`;toast(r.review_status==='RESOLVED'?'재검증 완료 · 증거 revision에 반영되었습니다.':'Workbench 검토 내용이 저장되었습니다.');const fresh=await api(`/api/projects/${current}/fdic/workbench/${encodeURIComponent(wbData.episode.id)}`);renderFdicWorkbench(fresh);await loadFdicStatus();if(r.revalidation)await openProject(current,false,{skipCandidates:true});}catch(e){alert(`검토 저장 실패: ${e.message}`)}finally{btn.disabled=false}};

/* ── Work status: what is waiting now AND when the same work last finished ── */
function dispatchWarning(d){
  if(!d)return '';
  const last=['dispatch_failed','dispatch_network_error','not_configured'].includes(d.status)?d:d.status==='dispatch_cooldown'?d.last_dispatch:null;
  if(!last||!last.status||last.status==='dispatched')return '';
  if(last.status==='not_configured')return '실행기 즉시 호출 불가: GITHUB_ACTIONS_TOKEN 미설정. GitHub 정기 실행 때 처리됩니다.';
  if(last.status==='dispatch_network_error')return '실행기 호출 실패: GitHub에 연결하지 못했습니다. 정기 실행 때 처리됩니다.';
  const why={401:'토큰이 만료되었거나 잘못되었습니다',403:'토큰 권한(Actions: write)이 부족하거나 호출이 제한되었습니다',404:'저장소·워크플로를 찾지 못했거나 토큰에 접근 권한이 없습니다',422:'워크플로가 비활성화되었거나 브랜치 설정이 다릅니다'}[last.http_status]||'GitHub가 요청을 거부했습니다';
  return `실행기 호출 실패(HTTP ${last.http_status||'-'}): ${why}.${d.target?` 호출 대상: ${d.target}.`:''} 즉시 실행만 안 되며, GitHub 5분 정기 실행으로는 계속 처리됩니다.`;
}
function workLine(label,w){
  const a=w?.active,done=w?.last_done,bad=w?.last_failed;
  const parts=[a?(a.status==='running'?`실행 중 · ${fmtTs(a.updated_at)} 시작`:`대기 ${num(a.count)}건 · ${fmtTs(a.created_at)} 등록`):'대기 작업 없음',`마지막 완료 ${done?fmtTs(done.updated_at):'없음(최근 3일)'}`];
  if(bad&&(!done||String(bad.updated_at)>String(done.updated_at)))parts.push(`최근 실패 ${fmtTs(bad.updated_at)}: ${String(bad.last_error||'').slice(0,120)}`);
  return `${label} · ${parts.join(' · ')}`;
}
async function loadWorkStatus(){
  const el=document.getElementById('workStatus');if(!el||!current)return;const pid=current;
  try{
    const w=await api(`/api/projects/${pid}/work-status`);if(current!==pid)return;const r=w.runner||{};
    const lines=[workLine('자동 진행',w.advance),workLine('FDIC 수동 수집',w.fdic),workLine('외부 데이터 정기 수집',w.collect),workLine('보고서 생성',w.report_job),
      w.report?`최신 보고서 · 생성 ${fmtTs(w.report.created_at)} · Cycle ${num(w.report.research_cycle)} · Evidence r${w.report.evidence_revision}${w.report.stale_at?' · 이전 증거 기준':''}`:'최신 보고서 · 아직 생성된 보고서 없음'];
    if(w.executor==='hybrid')lines.push(`실행기(GitHub Actions) · ${r.runner_active?'실행 중':'대기'} · 마지막 실행 완료 ${r.last_completed_at?fmtTs(r.last_completed_at):'기록 없음'}`);
    const warn=w.executor==='hybrid'?dispatchWarning(r.configured===false?{status:'not_configured'}:r.last_dispatch&&{...r.last_dispatch,target:r.target}):'';if(warn)lines.unshift(`⚠ ${warn}`);
    el.textContent=lines.join('\n');
  }catch(e){el.textContent=`작업 상태 조회 실패: ${e.message}`;}
}

/* ── Official multi-source data layers: BIS CPMI → ECB → ECOS / Case B ── */
async function loadOfficialStatus(){
  if(!current||!document.getElementById('officialStatus'))return;
  try{
    const r=await api(`/api/projects/${current}/official-sources/status`),src=r.sources||[],layers=r.layers||[],maps=r.mappings||[];
    const ready=src.filter(x=>x.last_status==='ok').length;
    const stale=src.filter(x=>String(x.last_status||'').startsWith('degraded:')).length;
    const pending=src.filter(x=>String(x.last_status||'').startsWith('retry:')).length;
    const errs=src.filter(x=>String(x.last_status||'').startsWith('error:')).length;
    document.getElementById('officialBadge').className=`status-pill ${errs||stale||pending?'warn':ready?'good':'neutral'}`;
    document.getElementById('officialBadge').textContent=errs?`${errs} ERROR`:stale||pending?`${stale+pending} RETRY`:ready?`${ready}/${src.length} SYNCED`:src.length?`${src.length} CONFIGURED`:'NOT CONFIGURED';
    const sourceLine=x=>{
      const state=String(x.last_status||'');
      const status=state.startsWith('degraded:')?'일시 장애 · 이전 수집자료 유지':state.startsWith('retry:')?'일시 장애 · 아직 수집된 자료 없음':x.readiness||state||'not fetched';
      const detail=(state.startsWith('degraded:')||state.startsWith('retry:'))?`${x.last_error?` · ${x.last_error.hint||x.last_error.error}`:''}${x.next_fetch_at?` · 다음 시도 ${fmtTs(x.next_fetch_at)}`:''}`:x.last_error?` · 최근 오류: ${x.last_error.error}${x.last_error.hint?` (${x.last_error.hint})`:''}`:'';
      return `${x.case_layer}/${x.connector_id} · ${x.data_role||'-'} · ${status}${x.requires_secret?` · ${x.secret_name} ${x.secret_configured?'✓':'미설정'}`:''}${detail} · rows ${x.coverage?.rows||0} · ${x.coverage?.first_period||'-'}~${x.coverage?.last_period||'-'}${x.coverage?.via==='bis_bulk_csv'?' · 공식 bulk 파일로 수집(API 장애 대체)':''}`;
    };
    const mlines=maps.map(x=>{const p=x.payload||{},c=x.components||{};if(x.mapping_key==='D_CPMI')return `MAP D_CPMI · ${x.method_version} · ${x.period||'-'} · D*=${Number(x.value_num).toFixed(3)} · level=${Number(c.historical_level_percentile??NaN).toFixed(3)} · fast-share=${Number(c.fast_payment_share??NaN).toFixed(3)}`;if(x.mapping_key==='R_ECB')return `MAP R_ECB · ${x.method_version} · ${x.period||'-'} · R=${Number(x.value_num).toFixed(3)} · θ*=${Number(p.theta_external??NaN).toFixed(3)} · LCR=${Number(c.lcr_pct??NaN).toFixed(1)} · CET1=${Number(c.cet1_pct??NaN).toFixed(1)}`;return `MAP ${x.mapping_key} · ${x.value_num}`;});
    document.getElementById('officialStatus').textContent=[...layers.map(x=>`${x.layer_code} · ${x.case_name} · ${x.status}`),...src.map(sourceLine),...mlines,...(()=>{const pl=r.pipeline;if(!pl||!src.some(x=>x.readiness==='QUEUED_OR_NOT_FETCHED'))return [];const out=[];if(pl.executor==='hybrid'&&pl.collect_jobs_queued){out.push(`※ 수집 작업 ${pl.collect_jobs_queued}건이 GitHub Actions 러너 대기 중${pl.github_actions_configured===false?' (GITHUB_ACTIONS_TOKEN 미설정 → 자동 기동 불가)':pl.github_runner_active?'':' (러너 비활성)'}. ‘공식 데이터 수집’ 버튼을 누르면 Worker에서 즉시 수집합니다.`);}else out.push('※ 아직 수집 전입니다. ‘공식 데이터 수집’ 버튼으로 즉시 실행할 수 있습니다(5분마다 자동 수집됨).');return out;})()].join('\n')||'공식 데이터 계층이 없습니다.';
  }catch(e){document.getElementById('officialStatus').textContent=`공식 데이터 상태 조회 실패: ${e.message}`;}
}
// Same rule as Figure 6: an empty cell of a candidate that already stopped is final, not pending.
function matrixCell(code,stopped){const off=code==='NA'&&stopped;return `<td><span class="matrix-cell ${off?`matrix-off matrix-off-${stopped.toLowerCase()}`:matrixClass(code)}">${off?(stopped==='REJECTED'?'탐색 탈락':'경계 보류'):code==='NA'?'대기':esc(code)}</span></td>`;}
function matrixClass(code){return code==='PASS'?'matrix-pass':code==='FAIL'?'matrix-fail':code==='HOLD'?'matrix-hold':code==='PARTIAL'?'matrix-partial':'matrix-missing';}
async function loadExternalMatrix(){
  const sum=document.getElementById('externalMatrixSummary'),box=document.getElementById('externalMatrixTable'),badge=document.getElementById('externalMatrixBadge');
  if(!current||!sum||!box||!badge)return;
  try{
    const vm=await api(`/api/projects/${current}/validation-matrix`),rows=vm.rows||[],dims=vm.dimensions||[];
    if(!rows.length){const g3=(currentGateSnapshot?.gates||[]).find(g=>g.id==='G3')?.status||'WAIT',g5=(currentGateSnapshot?.gates||[]).find(g=>g.id==='G5')?.status||'WAIT';badge.className='status-pill neutral';badge.textContent='NO DATA';sum.innerHTML=`<small class="text-secondary"><b>현재 Evidence r${vm.current_revision??vm.revision??'-'} 기준:</b> ${g3==='PASS'?'G3 Robust Validation은 완료되었으나 Matrix snapshot 생성/동기화를 기다리는 중입니다.':'G3 Robust Validation 완료 후 Matrix/Funnel이 생성됩니다.'} ${g5==='PASS'?'Human 열까지 확정됩니다.':'G5 Recompute 완료 시 Human 열까지 확정됩니다.'}</small>`;box.innerHTML='';const funnel=document.getElementById('externalFunnel'),fm=document.getElementById('externalFunnelMeta');if(fm)fm.textContent=`${vm.project_name||'현재 프로젝트'} · Cycle ${vm.current_cycle??vm.cycle??'-'} · Evidence r${vm.current_revision??vm.revision??'-'} · G3 후 생성 / G5 후 Human 확정`;if(funnel)funnel.innerHTML=`<small class="text-secondary">${g3==='PASS'?'현재 snapshot 동기화 대기':'G3 Robust Validation 대기'} · G5 완료 전 Human은 N/A일 수 있습니다.</small>`;return;}
    if(vm.stale){badge.className='status-pill warn';badge.textContent=`STALE r${vm.revision} → r${vm.current_revision}`;}
    const sd=vm.summary?.dimensions||{};
    if(!vm.stale){badge.className=`status-pill ${vm.summary?.FAIL?'warn':vm.summary?.PASS?'good':'neutral'}`;badge.textContent=`${rows.length} CANDIDATES`;}
    const staleBanner=vm.stale?`<div class="matrix-stale-banner"><b>재검증 진행 중</b> · 현재 Evidence r${vm.current_revision} / 표시 snapshot r${vm.revision}. 직전 유효 Matrix를 보존 표시하며 최신 검증 완료 후 자동 교체됩니다.</div>`:'';
    sum.innerHTML=staleBanner+dims.map(k=>{const x=sd[k]||{},obs=(x.PASS||0)+(x.HOLD||0)+(x.FAIL||0);return `<div class="ext-matrix-chip"><span>${esc(k)}</span><b>${num(x.PASS||0)}/${num(obs)}</b><small>${(()=>{const off=rows.filter(r=>r.stopped&&(r[`${k.toLowerCase()}_status`]||'NA')==='NA').length;return `H ${num(x.HOLD||0)} · F ${num(x.FAIL||0)} · 비대상 ${num(off)} · 대기 ${num(Math.max(0,(x.NA||0)-off))}`;})()}</small></div>`;}).join('')+`<div class="ext-matrix-chip"><span>Overall</span><b>${num(vm.summary?.PASS||0)} PASS</b><small>${num(vm.summary?.PARTIAL||0)} partial · ${num(vm.summary?.HOLD||0)} hold · ${num(vm.summary?.FAIL||0)} fail</small></div>`;
    const headers=['Candidate',...dims,'Overall'];
    box.innerHTML=`<table class="matrix-table"><thead><tr>${headers.map((h,i)=>`<th${i===0?' style="min-width:225px"':''}>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(r=>`<tr><td><div class="${r.overall_status==='PASS'?'matrix-overall-pass':r.overall_status==='FAIL'?'matrix-overall-fail':r.overall_status==='HOLD'?'matrix-overall-hold':''}"><b>${esc(String(r.estimator||'').toUpperCase())}</b> σ=${num(r.sigma,3)} α=${num(r.alpha,3)} K=${num(r.authority_k)} d=${num(r.delay_d,2)}</div></td>${dims.map(k=>{const code=r[`${k.toLowerCase()}_status`]||'NA';return matrixCell(code,r.stopped)}).join('')}${matrixCell(r.overall_status||'NA',r.stopped)}</tr>`).join('')}</tbody></table>`;
    const funnel=document.getElementById('externalFunnel'),fm=document.getElementById('externalFunnelMeta');if(fm)fm.textContent=vm.stale?`${vm.project_name||'현재 프로젝트'} · 표시 snapshot Cycle ${vm.cycle} / Evidence r${vm.revision} · 현재 r${vm.current_revision} 재검증 중 · ${rows.length}개 후보 · ${vm.snapshot_updated_at||''}`:`${vm.project_name||'현재 프로젝트'} · Cycle ${vm.cycle??'-'} · Evidence r${vm.revision??'-'} · ${rows.length}개 현재 후보에서 계산 · 예시값 없음 · ${vm.generated_at||''}`;if(funnel){const order=['Synthetic','Historical','Adversarial','BIS','ECB','Human'];let pool=[...rows];const steps=[{stage:'Candidate pool',survivors:pool.length,state:'pool'}];
// 단계 상태(색 결정): na(미검증·회색) → partial(일부 검증·주황) → done(검증 완료·파랑) / zero(전원 탈락·빨강) / blocked(앞 단계 통과 0·보라회색).
// 관측 여부는 '앞 단계를 통과한 후보(pool)' 기준으로만 판단한다. 통과 확정 수는 strict cumulative PASS 그대로이며 N/A 를 PASS 로 바꾸지 않는다.
for(const k of order){const field=`${k.toLowerCase()}_status`,before=pool.length;
if(!before){const seen=rows.filter(r=>(r[field]||'NA')!=='NA').length;steps.push({stage:k,survivors:0,state:'blocked',before:0,seen});continue;}
const observed=pool.filter(r=>(r[field]||'NA')!=='NA').length;
// Synthetic: 확인 단계 실행이 없는 후보도 탐색에서 이미 탈락/경계보류로 종결됐을 수 있다. 실제로 계산이 남은 후보만 '부분 검증'이다.
if(k==='Synthetic'&&observed){const open=pool.filter(r=>['pending','unresolved','provisionally_feasible'].includes(r.candidate_status)).length,passed=pool.filter(r=>r[field]==='PASS'),rejected=pool.filter(r=>r[field]==='FAIL'||(r[field]!=='PASS'&&['infeasible','confirmation_failed'].includes(r.candidate_status))).length;
if(!open&&passed.length){steps.push({stage:k,survivors:passed.length,state:'done',before,observed:before,failN:rejected,holdN:before-passed.length-rejected,settled:true});pool=passed;continue;}}
if(!observed){steps.push({stage:k,survivors:before,state:'na',before,observed:0});continue;}
const failN=pool.filter(r=>(r[field]||'NA')==='FAIL').length,holdN=pool.filter(r=>(r[field]||'NA')==='HOLD').length;
const underpowered=pool.filter(r=>(r[field]||'NA')==='HOLD'&&/UNDERPOWERED/.test(String(((r.detail||{})[k.toLowerCase()]||{}).reason||''))).length;
pool=pool.filter(r=>(r[field]||'NA')==='PASS');
// v0.10.14: 통과 0이어도 탈락(FAIL)과 보류(HOLD·증거 부족)를 구분한다. 보류만 있으면 '전원 탈락'이 아니다.
steps.push({stage:k,survivors:pool.length,state:pool.length===0?(failN?'zero':'hold'):observed<before?'partial':'done',before,observed,failN,holdN,underpowered});}
const initial=Math.max(1,rows.length);
if(fm && steps.some(x=>x.state==='na'))fm.textContent+=' · 회색 단계는 검증 결과 없음(앞 단계 후보 수 이월, 통과 확정 아님)';
if(fm && steps.some(x=>x.state==='blocked'))fm.textContent+=' · 보라빛 회색 단계는 앞 단계 통과 후보가 0이라 도달 후보 없음';
if(fm && steps.some(x=>x.state==='partial'))fm.textContent+=' · 주황 단계는 일부 후보만 검증됨(미검증 후보는 통과로 세지 않음)';
if(fm && steps.some(x=>x.state==='hold'))fm.textContent+=' · 노란 단계는 탈락이 아니라 보류(신뢰구간이 제약을 아직 못 넘음)';
if(fm && Number(vm.refresh_pending||0)>0)fm.textContent+=` · 매트릭스 ${num(vm.refresh_pending)}개 후보 갱신 중`;
const cls={na:'funnel-na',partial:'funnel-partial',zero:'funnel-zero',hold:'funnel-hold',blocked:'funnel-blocked'};
const sub=x=>x.state==='na'?`미검증 · ${num(x.survivors)} 대기`:x.state==='blocked'?`차단 · 앞 단계 통과 0${x.seen?` · 탈락 후보 관측 ${num(x.seen)}`:''}`:x.state==='partial'?`부분 검증 · ${num(x.observed)}/${num(x.before)} · ${Math.round(100*x.survivors/initial)}%`:x.state==='zero'?`통과 0 · 탈락 ${num(x.failN)}${x.holdN?` · 보류 ${num(x.holdN)}`:''}`:x.state==='hold'?`전원 보류 ${num(x.holdN)}${x.underpowered?` · 표본 부족 ${num(x.underpowered)}`:''} · 탈락 0`:x.settled?`${Math.round(100*x.survivors/initial)}% · 탈락 ${num(x.failN)} · 경계 보류 ${num(x.holdN)} · 계산 완료`:`${Math.round(100*x.survivors/initial)}%`;
funnel.innerHTML=steps.map(x=>`<div class="funnel-step ${cls[x.state]||''}" data-state="${x.state}" style="width:${Math.max(28,100*Math.sqrt(x.survivors/initial))}%"><span>${esc(x.stage)}</span><b>${x.state==='na'?'—':num(x.survivors)}</b><small>${esc(sub(x))}</small></div>`).join('');}
  }catch(e){badge.className='status-pill warn';badge.textContent='ERROR';sum.innerHTML=`<small class="text-danger">External Validation Matrix 로드 실패: ${esc(e.message)}</small>`;box.innerHTML='';const funnel=document.getElementById('externalFunnel');if(funnel)funnel.innerHTML='';}
}
const _dcvOpenProjectCore=openProject;
const auxSnapshotCache=new Map(),auxSnapshotPending=new Map();
// Figure 7 is a live read-only view. Keep it current while the user is on
// the dashboard; refresh is independent of expensive simulation scheduling.
// Avoid overlapping calls and polling in background browser tabs.
let funnelPollBusy=false;
if(typeof setInterval==='function')setInterval(async()=>{
  if(document.hidden||!current||funnelPollBusy)return;
  const panel=document.getElementById('externalFunnel');
  if(!panel||!panel.getClientRects().length)return;
  funnelPollBusy=true;
  try{await loadExternalMatrix();}catch(_){/* the loader reports API errors */}
  finally{funnelPollBusy=false;}
},60000);   // v0.10.16: 20 s -> 60 s (each poll reads D1; the matrix changes at job cadence, not seconds)

function scheduleProjectAux(d,force=false){
  if(!d?.project)return;
  const id=d.project.id,cycle=Number(d.project.research_cycle||1),rev=Number(d.project.evidence_revision||0);
  const key=`${id}|${cycle}|${rev}`;
  if(!force&&auxSnapshotCache.get(id)===key)return;
  if(!force&&auxSnapshotPending.get(id)===key)return;
  auxSnapshotPending.set(id,key);
  const loadAux=async()=>{
    loadWorkStatus();
    const results=await Promise.allSettled([loadFdicStatus(),loadOfficialStatus(),loadExternalMatrix()]);
    auxSnapshotPending.delete(id);
    if(results.every(x=>x.status==='fulfilled')) auxSnapshotCache.set(id,key);
    else {auxSnapshotCache.delete(id);setTimeout(()=>{if(current===id)scheduleProjectAux(d,true);},700);}
    syncDashboardHeights();
  };
  if('requestIdleCallback' in window)requestIdleCallback(loadAux,{timeout:250});
  else setTimeout(loadAux,0);
}
openProject=async function(id,focus,opts={}){
  const d=await _dcvOpenProjectCore(id,focus,opts);
  scheduleProjectAux(d,!!opts.refreshAux);
  return d;
};
if(document.getElementById('caseAEnableBtn'))document.getElementById('caseAEnableBtn').onclick=async()=>{if(!current)return;const b=document.getElementById('caseAEnableBtn');b.disabled=true;try{const ecos={status:'READY',stat_code:document.getElementById('ecosStatCode').value.trim()||'102Y004',cycle:document.getElementById('ecosCycle').value.trim()||'M',start_period:document.getElementById('ecosStart').value.trim()||'200310',end_period:'latest',item_code1:document.getElementById('ecosItem1').value.trim()||'ABA1',metric_code:'ecos.monetary_base.sa.avg',jurisdiction:'KR'};await api(`/api/projects/${current}/official-sources/enable`,{method:'POST',body:JSON.stringify({connector_ids:['bis_cpmi','ecb_supervisory','bok_ecos'],configs:{bok_ecos:ecos}})});toast('Case A 활성화 · BIS CPMI / ECB / ECOS 102Y004');await loadOfficialStatus();}catch(e){alert(`Case A 활성화 실패: ${e.message}`)}finally{b.disabled=false}};
if(document.getElementById('caseBEnableBtn'))document.getElementById('caseBEnableBtn').onclick=async()=>{if(!current)return;const b=document.getElementById('caseBEnableBtn');b.disabled=true;try{const openf={status:'READY',endpoint_url:document.getElementById('openFiscalEndpoint').value.trim()||'https://openapi.openfiscaldata.go.kr/OPFI156',auth_query_name:'Key',response_type:'xml',account_year:document.getElementById('openFiscalYear').value.trim()||'latest',page_size:1000,metric_code:'openfiscal.revenue.structure',period_path:'ACNT_YR',value_path:'SUM_NASS_TREV_BDG_AMT',series_key_fields:['BDG_FND_DIV_NM','ACNT_DIV_NM','SMOK_DIV_NM'],unit:'source_reported',jurisdiction:'KR'};const bojo={endpoint_url:document.getElementById('bojoEndpoint').value.trim(),auth_query_name:'serviceKey',rows_path:document.getElementById('bojoRows').value.trim(),period_path:document.getElementById('bojoPeriod').value.trim(),value_path:document.getElementById('bojoValue').value.trim(),metric_code:'bojo.budget.by_sector',unit:'KRW',jurisdiction:'KR',status:document.getElementById('bojoEndpoint').value.trim()?'READY':'CONFIG_REQUIRED'};await api(`/api/projects/${current}/official-sources/enable`,{method:'POST',body:JSON.stringify({connector_ids:['openfiscal','bojo_openapi'],configs:{openfiscal:openf,bojo_openapi:bojo}})});toast('Case B 데이터 계층 생성 완료 · 열린재정 OPFI156');await loadOfficialStatus();}catch(e){alert(`Case B 활성화 실패: ${e.message}`)}finally{b.disabled=false}};

async function testConfiguredOfficial(connector_id,config){
  if(!current)return;const out=document.getElementById('officialConnectionTest');if(out)out.textContent=`${connector_id} 연결 확인 중...`;
  try{const r=await api(`/api/projects/${current}/official-sources/test`,{method:'POST',body:JSON.stringify({connector_id,config})});if(r.ok===false){const msg=`${r.error||'unknown_error'}${r.hint?`\n→ ${r.hint}`:''}`;if(out)out.textContent=`${connector_id} 연결 실패 [${r.code||'error'}] · ${r.error||''}${r.hint?` — ${r.hint}`:''}`;alert(`${connector_id} 연결 테스트 실패\n${msg}`);return;}const meta=r.meta||{};if(out)out.textContent=`${connector_id} 연결 정상 · rows ${r.fetched} · ${r.first_period||'-'}~${r.last_period||'-'}${meta.code?` · ${meta.code}`:''}${meta.year?` · ${meta.year}`:''}`;toast(`${connector_id} 연결 정상 · ${r.fetched}건`);}
  catch(e){if(out)out.textContent=`${connector_id} 연결 실패 · ${e.message}`;alert(`${connector_id} 연결 테스트 실패: ${e.message}`);}
}
if(document.getElementById('ecosTestBtn'))document.getElementById('ecosTestBtn').onclick=()=>testConfiguredOfficial('bok_ecos',{stat_code:document.getElementById('ecosStatCode').value.trim()||'102Y004',cycle:document.getElementById('ecosCycle').value.trim()||'M',start_period:document.getElementById('ecosStart').value.trim()||'200310',end_period:'latest',item_code1:document.getElementById('ecosItem1').value.trim()||'ABA1',metric_code:'ecos.monetary_base.sa.avg',jurisdiction:'KR'});
if(document.getElementById('openFiscalTestBtn'))document.getElementById('openFiscalTestBtn').onclick=()=>testConfiguredOfficial('openfiscal',{endpoint_url:document.getElementById('openFiscalEndpoint').value.trim()||'https://openapi.openfiscaldata.go.kr/OPFI156',auth_query_name:'Key',response_type:'xml',account_year:document.getElementById('openFiscalYear').value.trim()||'latest',page_size:1000,metric_code:'openfiscal.revenue.structure',unit:'source_reported',jurisdiction:'KR'});

if(document.getElementById('officialCollectBtn'))document.getElementById('officialCollectBtn').onclick=async()=>{if(!current)return;const b=document.getElementById('officialCollectBtn'),lbl=b.textContent;b.disabled=true;try{b.textContent='수집 중...';const r=await api(`/api/projects/${current}/official-sources/collect`,{method:'POST',body:'{}'});const at=r.inline?.attempted||[];const lines=at.map(x=>x.ok===true?`✓ ${x.connector_id} · ${x.fetched}행${x.partial?' (일부, 다시 실행하면 계속)':''}`:x.ok===false?`✗ ${x.connector_id} · [${x.code}] ${x.error}${x.hint?`\n   → ${x.hint}`:''}`:`… ${x.connector_id} · 시간 초과로 건너뜀(다시 실행)`);if(r.inline?.error)lines.push(`수집 오류: ${r.inline.error}`);toast(`공식 데이터 수집 완료 · 성공 ${at.filter(x=>x.ok===true).length} / 실패 ${at.filter(x=>x.ok===false).length}`);if(lines.length&&at.some(x=>x.ok!==true))alert(lines.join('\n'));await loadOfficialStatus();}catch(e){alert(`공식 데이터 수집 실패: ${e.message}`)}finally{b.disabled=false;b.textContent=lbl;}};

/* v0.5.19 bootstrap: run only after every project wrapper / auxiliary loader is registered. */
let _dcvBooted=false;
async function bootstrapDCV(){
  if(_dcvBooted)return;
  _dcvBooted=true;
  workflow();
  try{const saved=JSON.parse(localStorage.getItem('dcv_human_login')||'null');if(saved?.project_id&&saved?.participant_hash){saveHumanLoginState(saved);enterHumanMode(saved,{restore:true});return;}}catch{}
  void loadSourcePresets();
  for(let attempt=0;attempt<3;attempt++){
    const ok=await load();
    if(ok)return;
    await new Promise(r=>setTimeout(r,[250,650,1200][attempt]||1200));
  }
}
// v0.10.13: pool prior-cycle completed main_v2 participants (opt-in; refused for replication cycles)
(function(){try{const btn=document.querySelector('#humanPoolBtn');if(!btn)return;let st=null,busy=false;
const paint=()=>{if(!st)return;btn.textContent=st.enabled?`분석 적격 ${st.poolable_total}/${st.required_participants}명 · ${st.eligibility_status}`:`과거 재검증 ${st.poolable_total}/${st.required_participants}명 · ${st.eligibility_status}`;btn.title=`현재 주기 ${st.research_cycle} · 이전 주기 포함 ${st.prior_included}명 · 동일인 중복 제외 ${st.deduped_same_subject} · 과제설정 불일치 제외 ${st.prior_excluded_protocol_mismatch} · 신원검증 불가 ${st.prior_excluded_identity_unverified} · 미완료 ${st.prior_excluded_incomplete} · 부족 ${st.shortfall}명`;};
const refresh=async()=>{if(!current||busy)return;busy=true;try{st=await api(`/api/projects/${current}/human-pool`);paint();document.dispatchEvent(new CustomEvent('dcv:human-pool',{detail:{project:current,...st}}));}catch(_){}finally{busy=false;}};
btn.onclick=async()=>{if(!current)return;await refresh();if(!st)return;const on=!st.enabled;
 if(on&&st.replication_cycle){alert('독립 복제 주기는 새로운 인간표본이 필요해 합산할 수 없습니다.');return;}
 if(!confirm(on?`이전 주기에서 완료한 main_v2 참가자를 현재 표본에 합산합니다.\n합산 가능 ${st.poolable_total}명 (기준 ${st.required_participants}명)\n동일 과제설정·품질 및 교차주기 신원검증 통과·동일인 1회만 포함됩니다.\n계속할까요?`:'이전 주기 합산을 해제합니다. 현재 주기 참가자만으로 다시 계산됩니다.'))return;
 try{st=await api(`/api/projects/${current}/human-pool`,{method:'POST',body:JSON.stringify({enabled:on})});paint();}catch(e){alert(`합산 설정을 바꾸지 못했습니다: ${e.message||e}`);}};
const info=document.querySelector('#participantCountInfo');if(info&&window.MutationObserver)new MutationObserver(()=>refresh()).observe(info,{childList:true,characterData:true,subtree:true});
btn.addEventListener?.('dcv:refresh',()=>refresh());if(typeof setTimeout==='function')setTimeout(refresh,2000);}catch(_){}})();
// v0.10.12: human-experiment freeze toggle (blocks new research cycles while participants are being recruited)
(function(){try{const btn=document.querySelector('#humanFreezeBtn');if(!btn)return;let busy=false,state=null;
const paint=()=>{const f=!!state?.human_freeze;btn.classList.toggle('is-frozen',f);btn.textContent=f?'\u{1F512} 동결 중 · 해제':'\u{1F513} 실험 동결';btn.title=f?`연구주기 ${state.human_freeze_cycle} 고정됨. 눌러서 해제`:'참가자 모집 중 새 연구주기 생성을 막습니다';};
const refresh=async()=>{if(!current||busy)return;busy=true;try{state=await api(`/api/projects/${current}/human-freeze`);paint();}catch(_){}finally{busy=false;}};
btn.onclick=async()=>{if(!current)return;const on=!state?.human_freeze;
 if(!confirm(on?'실험을 동결합니다.\n동결 중에는 설계·데이터·시나리오 변경과 자동 프로토콜 복구가 새 연구주기를 만들지 못합니다.\n참가자 모집이 끝나면 해제하세요.':'동결을 해제합니다. 이후 설계/데이터 변경은 새 연구주기를 만들고 미사용 초대코드는 무효가 됩니다. 계속할까요?'))return;
 try{state=await api(`/api/projects/${current}/human-freeze`,{method:'POST',body:JSON.stringify({enabled:on,reason:on?'participant recruitment':null})});state={...state,human_freeze_cycle:state.research_cycle};paint();}catch(e){alert(`동결 상태를 바꾸지 못했습니다: ${e.message||e}`);}};
const info=document.querySelector('#participantCountInfo');if(info&&window.MutationObserver)new MutationObserver(()=>refresh()).observe(info,{childList:true,characterData:true,subtree:true});
if(typeof setTimeout==='function')setTimeout(refresh,1500);}catch(_){}})();
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',bootstrapDCV,{once:true});else bootstrapDCV();

// Explicit refresh avoids extra D1 reads on every dashboard polling cycle.
$('#researchDecisionLoad')?.addEventListener('click',async()=>{const out=$('#researchDecisionOutput'),id=current;if(!id){out.textContent='프로젝트를 선택하세요.';return;}try{out.textContent='분석 중…';const d=await api(`/api/projects/${encodeURIComponent(id)}/research-decision`);if(current!==id){out.textContent='프로젝트 변경됨. 다시 조회하세요.';return;}out.textContent=JSON.stringify(d,null,2);const summary=$('#researchDecisionSummary');if(summary)summary.textContent=`시스템 ${d.system} | 후보 ${d.candidate_basis} | 연구 분석 ${d.research_analysis_status||'IN_PROGRESS'} | 도입 적합성 ${d.deployment_eligibility||'NOT_ESTABLISHED'} | 연구 권고 ${d.recommendation} | 명제 ${d.hypotheses.map(h=>h.id+': '+h.status).join(' / ')}`;}catch(e){out.textContent=e.message;}});
window.addEventListener('dcv:project-loaded',()=>{const out=$('#researchDecisionOutput');if(out)out.textContent='현재 증거 분석 버튼을 눌러 조회하세요.';const summary=$('#researchDecisionSummary');if(summary)summary.textContent='';});

$('#researchFreezeBudget')?.addEventListener('click',async()=>{const id=current;if(!id)return;const max_runs=Number($('#researchRunBudget').value);if(!Number.isSafeInteger(max_runs)||max_runs<1)return;if(!confirm(`현재 연구주기의 추가 실행 예산 ${max_runs}건을 동결하시겠습니까? 자동 중단하지 않습니다.`))return;try{await api(`/api/projects/${encodeURIComponent(id)}/research-stopping`,{method:'POST',body:JSON.stringify({max_runs})});if(current===id)$('#researchDecisionLoad').click();}catch(e){toast(e.message,true);}});

for(const [selector,action] of [['#researchConfirmFreeze','freeze'],['#researchConfirmRun','run']])$(selector)?.addEventListener('click',async()=>{const id=current;if(!id)return;try{const body=action==='freeze'?JSON.parse($('#researchConfirmSpec').value):{};if(!confirm(action==='freeze'?'현재 증거의 프로토콜을 변경 불가 상태로 저장합니까?':'독립 계산 작업을 예약합니까?'))return;await api(`/api/projects/${encodeURIComponent(id)}/research-confirm/${action}`,{method:'POST',body:JSON.stringify(body)});if(current===id)$('#researchDecisionLoad').click();}catch(e){toast(e.message,true);}});

// Immutable human-discrimination boundary extension.
const hbPct=(x,unit='%')=>x==null?'-':(100*x).toFixed(2)+unit;
const hbBase=()=>{if(!current)throw Error('프로젝트를 선택하세요.');return '/api/projects/'+encodeURIComponent(current)+'/human-boundary';};
const hbPath=()=>{const h=$('#hbStudy').value;if(!h)throw Error('등록 연구를 선택하세요.');return hbBase()+'/'+encodeURIComponent(h);};
const hbPost=(path,body={})=>api(path,{method:'POST',body:JSON.stringify(body)});
async function hbList(preferred){const id=current,d=await api(hbBase());if(current!==id)return;const select=$('#hbStudy');select.replaceChildren(new Option('연구 선택',''));for(const s of d.studies)select.add(new Option('Cycle '+s.research_cycle+' / r'+s.evidence_revision+' / '+s.hash.slice(0,12)+(s.human_input_hash?' / 인간모형 연결':''),s.hash));select.value=preferred||d.studies[0]?.hash||'';if(select.value)await hbRefresh();}
async function hbRefresh(){const path=hbPath(),d=await api(path);if(path!==hbPath())return;const p=d.progress;
 $('#hbStatus').textContent=d.status+' · 완료 '+p.completed+'/'+p.total+' · 대기 '+p.queued+' · 실행 '+p.running+' · 실패 '+p.failed+' · 실제 인간 성능 '+(d.human?.performance||'미연결')+' · 누락 환경: '+(d.missing_environment.join(', ')||'없음')+(d.errors?.length?' · 오류: '+d.errors.map(x=>x.last_error+' ('+x.n+')').join('; '):'');
 const region=c=>c?c.pass+'/'+c.fail+'/'+c.hold+' ('+hbPct(c.lower)+'~'+hbPct(c.upper)+')':'미확보';
 const rows=d.profiles.map(h=>'<tr><td>'+esc(h.id+' '+h.label)+'</td><td>'+esc(h.origin||'인간모형 대기')+'</td><td>'+hbPct(h.H,'%p')+'</td><td>'+hbPct(h.correct_accept)+'</td><td>'+hbPct(h.false_accept)+'</td><td>'+region(d.integrated[h.id])+'</td>'+Object.values(d.environment).map(g=>'<td>'+region(g?.[h.id])+'</td>').join('')+'</tr>');
 $('#hbResults').innerHTML='<p class="small">'+esc(d.scope)+'</p><table class="table table-sm"><thead><tr><th>조건</th><th>출처</th><th>H</th><th>정답 수용</th><th>오답 수용</th><th>통합 (PASS/FAIL/HOLD)</th>'+Object.keys(d.environment).map(g=>'<th>'+esc(g)+'</th>').join('')+'</tr></thead><tbody>'+rows.join('')+'</tbody></table><h5>가설 판정</h5><table class="table table-sm"><tbody>'+Object.entries(d.hypotheses).map(([id,h])=>'<tr><td>'+esc(id+' '+h.higher+'−'+h.lower)+'</td><td>'+esc(h.status)+'</td><td>'+hbPct(h.lower,'%p')+' ~ '+hbPct(h.upper,'%p')+'</td></tr>').join('')+'</tbody></table><h5>정책 심사 이력</h5>'+d.policy_reviews.map(r=>'<p>'+esc(r.decision+' / '+r.reviewer+' / '+r.rationale)+'</p>').join('');
 const sel=$('#hbCandidate'),old=sel.value;sel.replaceChildren(new Option('전체',''));for(const row of d.region){const c=row.candidate;sel.add(new Option('K='+c.authority_k+' σ='+c.sigma+' '+c.estimator+' '+c.id.slice(0,16)+' / H3 '+row.states.H3,c.id));}sel.value=old||'';
}
function hbAction(selector,fn){$(selector)?.addEventListener(selector==='#hbStudy'?'change':'click',async()=>{const b=$(selector);if(b.disabled)return;b.disabled=true;try{await fn();}catch(e){$('#hbStatus').textContent=e.message;}finally{b.disabled=false;}});}
hbAction('#hbList',()=>hbList());
hbAction('#hbStudy',hbRefresh);
hbAction('#hbRefresh',hbRefresh);
hbAction('#hbFreeze',async()=>{if(!confirm('현재 후보·환경·분석 기준을 새 연구 스냅샷으로 확정하시겠습니까?'))return;const n=id=>Number($(id).value);const d=await hbPost(hbBase()+'/freeze',{blocks:n('#hbBlocks'),minimum_region_gain:n('#hbGain')/100,acceptance_anchor:n('#hbAnchor')/100,inverse_H:n('#hbInverse')/100,medium_H:n('#hbMedium')/100,high_H:n('#hbHigh')/100,fatigue_decay:n('#hbFatigue')/100,support_gain:n('#hbSupport')/100});await hbList(d.hash);});
hbAction('#hbAttach',async()=>{await hbPost(hbPath()+'/attach-human');await hbRefresh();});
hbAction('#hbRun',async()=>{await hbPost(hbPath()+'/run');await hbRefresh();});
hbAction('#hbReport',async()=>{const d=await api(hbPath()+'/report');const u=URL.createObjectURL(new Blob([d.markdown],{type:'text/markdown;charset=utf-8'}));const a=document.createElement('a');a.href=u;a.download='DCV_boundary_'+d.hash.slice(0,12)+'.md';a.click();setTimeout(()=>URL.revokeObjectURL(u),1000);});
hbAction('#hbPolicy',async()=>{await hbPost(hbPath()+'/policy',{candidate_id:$('#hbCandidate').value,decision:$('#hbDecision').value,reviewer:$('#hbReviewer').value,rationale:$('#hbRationale').value});await hbRefresh();});
window.addEventListener('dcv:project-loaded',()=>{if($('#hbStudy')){$('#hbStudy').replaceChildren(new Option('등록 연구 조회',''));$('#hbResults').textContent='';$('#hbStatus').textContent='';$('#hbCandidate').replaceChildren(new Option('전체',''));}});

/* ── v1.0.7 G4 diagnosis: why the human criterion failed, and the preregistered next experiment ── */
(function(){
 const btn=document.querySelector('#humanDiagnosisBtn'),box=document.querySelector('#humanDiagnosis');if(!btn||!box)return;
 const n3=x=>x==null?'-':Number(x).toFixed(3),pc=x=>x==null?'-':`${(100*x).toFixed(0)}%`,range=x=>x?.estimate==null?'-':x.lo==null?n3(x.estimate):`${n3(x.estimate)} (${n3(x.lo)}~${n3(x.hi)})`;
 const cause={
  CONFIDENCE_FOLLOWING:'참가자는 위험 단서가 아니라 AI가 표시한 신뢰도를 따라 수용했습니다.',
  WEAK_CUE_USE:'참가자가 위험 단서를 사용하긴 했지만 기준을 넘을 만큼 충분하지 않았습니다.',
  NO_CUE_USE:'참가자의 수용 여부가 위험 단서와도, 표시 신뢰도와도 관련이 없었습니다. 단서의 뜻이 전달되지 않았거나 문항에 집중하지 않았을 수 있으며, 이 자료만으로는 구분할 수 없습니다. 예비시험으로 확인하세요.',
  CRITERION_MET:'판별력 기준을 충족했습니다.',NO_DATA:'분석 가능한 응답이 없습니다.',NOT_ESTIMATED:'서버 계산 한도 때문에 원인별 신뢰구간은 생략했습니다. G4 수치는 저장된 정식 결과입니다. 잠시 뒤 다시 누르면 전체 진단을 볼 수 있습니다.'};
 const errors={human_freeze_active:'인간 실험이 동결 상태입니다. 동결을 해제한 뒤 다시 시도하세요.',wait_for_running_job:'실행 중인 작업이 있습니다. 끝난 뒤 다시 시도하세요.',improved_protocol_already_active:'이미 개선 규약을 사용 중입니다.',improvement_not_allowed_in_replication_cycle:'독립 재현 주기에서는 규약을 바꿀 수 없습니다.'};
 let shown=null;
 btn.onclick=async()=>{
  if(!current)return;const pid=current;btn.disabled=true;box.hidden=false;box.textContent='저장된 응답을 분석하는 중입니다.';
  try{
   const path=`/api/projects/${pid}/human-diagnosis`,d=await api(path).catch(x=>{if(x.status!==503)throw x;return api(path+'?quick=1');});if(current!==pid){box.hidden=true;return;}shown=pid;
   const c=d.criterion,s=d.sample,e=d.answers.effects,misleading=!d.protocol.confidence_matches_accuracy;
   box.innerHTML=`<h4>G4 ${esc(d.performance_status)}</h4><p>${esc(cause[d.cause]||d.cause)}</p>
    <table><tbody><tr><th>판별력(정답 수용률 − 오답 수용률)</th><td>${n3(c.estimate)} (${n3(c.lo)}~${n3(c.hi)})</td></tr><tr><th>통과 기준(95% 하한)</th><td>${n3(c.minimum)} 이상</td></tr>${d.cue_rule_ceiling?`<tr><th>단서만 따라도 가능한 판별력</th><td>${n3(d.cue_rule_ceiling)}</td></tr>`:''}<tr><th>단서가 권고와 일치할 때 수용률 증가</th><td>${range(e.cue_effect)}</td></tr><tr><th>표시 신뢰도가 높을 때 수용률 증가</th><td>${range(e.confidence_effect)}</td></tr><tr><th>신뢰도 영향을 뺀 판별력</th><td>${range(e.within_confidence)}</td></tr></tbody></table>
    <table><thead><tr><th>표시 신뢰도</th><td>실제 AI 정답률</td><td>참가자 수용률</td></tr></thead><tbody>${d.answers.by_confidence.map(x=>`<tr><th>${pc(x.confidence)}</th><td>${pc(x.ai_accuracy)}</td><td>${pc(x.accept_rate)}</td></tr>`).join('')}</tbody></table>
    ${misleading&&d.cause==='CONFIDENCE_FOLLOWING'?'<p>현행 과제에서는 표시 신뢰도가 실제 정답률과 연결돼 있지 않아, 신뢰도를 믿을수록 판별력이 0에 가까워집니다.</p>':''}
    ${d.more_of_the_same_can_pass===false?'<p><b>같은 과제로 참가자를 더 모아도 통과를 기대하기 어렵습니다.</b> 신뢰구간 상한이 이미 기준보다 낮습니다.</p>':''}
    <p>현재 주기 참가: 완료 ${num(s.current_cycle_completed)}명 · 시작 ${num(s.current_cycle_started)}명 · 미사용 초대코드 ${num(s.unused_invites)}개 · 마지막 응답 ${s.last_answer_at?fmtTs(s.last_answer_at):'없음'}. 새 참가자가 완료하기 전에는 인간 수치가 바뀌지 않습니다.</p>
    ${d.improvement.available&&d.performance_status!=='PASS'?`<button id="humanImproveBtn" class="btn-future w-100" type="button" ${d.improvement.frozen?'disabled':''}>개선 규약으로 새 주기 시작</button><p><small>${d.improvement.frozen?'실험 동결을 해제해야 시작할 수 있습니다.':`새 참가자 ${num(d.improvement.planned_participants)}명이 필요합니다. 기준 ${n3(d.improvement.minimum)}은 그대로이며 이번 결과는 보존됩니다.`}</small></p>`:''}`;
   const go=box.querySelector('#humanImproveBtn');if(go)go.onclick=async()=>{
    if(current!==shown){box.hidden=true;return;}
    if(!confirm(`Cycle ${d.improvement.next_cycle}을 시작할까요?\n\n· 후보 전체를 처음부터 다시 계산합니다.\n· 기존 초대코드는 쓸 수 없고 새 참가자 ${d.improvement.planned_participants}명이 필요합니다.\n· 이번 주기의 G4 ${d.performance_status} 결과는 기록으로 남습니다.\n· 이전 주기로 되돌릴 수 없습니다.`))return;
    go.disabled=true;try{const r=await api(`/api/projects/${shown}/human-improvement`,{method:'POST',body:JSON.stringify({confirm:'NEW_HUMAN_CYCLE'})});box.textContent=`Cycle ${r.research_cycle}을 시작했습니다. 새 초대코드를 발급해 참가자를 모집하세요.`;await openProject(shown);}catch(x){go.disabled=false;toast(x.status===503?'서버가 응답하지 않았습니다. 화면을 새로 고쳐 주기 번호가 바뀌었는지 먼저 확인하세요.':errors[x.message]||x.message,true);}
   };
  }catch(x){box.textContent=x.status===503?'서버 계산 한도에 걸렸습니다. 1분 뒤 다시 눌러 주세요. 저장된 데이터는 바뀌지 않았습니다.':`진단 실패: ${x.message}`;}finally{btn.disabled=false;}
 };
})();

/* ── v1.0.8 pilot of the improved task: separate tables, never part of the analysis ── */
(function(){
 const btn=document.querySelector('#humanPilotBtn'),box=document.querySelector('#humanPilot');if(!btn||!box)return;
 const pc=x=>x==null?'-':`${(100*x).toFixed(0)}%`;
 const decision={
  COLLECTING:d=>`판단하기에는 아직 이릅니다. 최소 ${d.minimum}명이 완료해야 합니다(현재 ${d.completed}명).`,
  GO:()=>'참가자가 단서를 충분히 사용했습니다. 개선 규약으로 새 주기를 시작할 만합니다.',
  UNCERTAIN:d=>`단서 사용이 경계 수준입니다. ${d.completed<d.maximum?`${d.maximum}명까지 더 확인하세요.`:'문항 설명을 보완하는 편이 안전합니다.'}`,
  REVISE:()=>'설명을 넣어도 단서를 거의 쓰지 않았습니다. 새 주기를 시작하지 말고 문항을 먼저 고치세요.',
  ENGAGEMENT:()=>'불성실 응답이 3분의 1을 넘습니다. 문항보다 참여 방식(보상, 시간, 안내)을 먼저 고치세요.'};
 const errors={pilot_label_exists:'이미 사용한 번호입니다. 다른 번호를 입력하세요.',pilot_limit_reached:'예비시험 최대 인원에 도달했습니다.',pilot_schema_pending:'DB 업데이트가 아직 적용되지 않았습니다. 몇 분 뒤 다시 시도하세요.',pilot_label_required:'참가자 번호를 입력하세요.'};
 const flag={ATTENTION:'주의확인 실패',TOO_FAST:'너무 빠른 응답',SAME_ANSWER:'같은 답 반복'},means={stop:'이해함',allow:'반대로 이해',unsure:'모름'},basis={risk_cue:'위험 단서',anomaly:'이상징후',confidence:'AI 신뢰도',recommendation:'AI 권고 자체',habit:'거의 같은 답'};
 let link='';
 async function load(){
  const pid=current,d=await api(`/api/projects/${pid}/human-pilot`);if(current!==pid)return;
  box.innerHTML=`<h4>개선 문항 예비시험</h4><p>${esc(decision[d.decision]?.(d)||d.decision)}</p>
   <table><tbody><tr><th>완료 · 유효</th><td>${num(d.completed)}명 · ${num(d.usable)}명</td></tr><tr><th>단서로 판단한 문항 비율(추정)</th><td>${pc(d.cue_share.estimate)}${d.cue_share.lo==null?'':` (${pc(d.cue_share.lo)}~${pc(d.cue_share.hi)})`}</td></tr><tr><th>시작 기준 · 수정 기준</th><td>${pc(d.rule.go)} 이상 · ${pc(d.rule.revise)} 미만</td></tr><tr><th>'위험 높음'의 뜻을 이해함</th><td>${num(d.understood_cue)}/${num(d.completed)}명</td></tr></tbody></table>
   ${d.participants.map(p=>`<div class="pilot-person"><b>${esc(p.label)}</b> ${p.status==='done'?`완료 · 단서 사용 ${pc(p.cue_share)}`:p.status==='started'?`진행 ${num(p.answered)}/${num(d.total_questions)}`:'링크 발급됨'}${p.flags.length?` · <span class="text-danger">${p.flags.map(x=>flag[x]).join(', ')}</span>`:''}${p.feedback?`<br><small>단서 뜻: ${means[p.feedback.high_risk_means]} · 판단 근거: ${esc(p.feedback.basis.map(x=>basis[x]).join(', ')||'응답 없음')}${p.feedback.comment?` · “${esc(p.feedback.comment)}”`:''}</small>`:''}</div>`).join('')}
   <label for="pilotLabel">예비 참가자 번호</label><div class="pilot-issue"><input id="pilotLabel" class="form-control" maxlength="40" value="예비-${String(d.participants.length+1).padStart(2,'0')}"><button id="pilotIssue" class="btn-future" type="button">링크 만들기</button></div>
   ${link?`<div class="pilot-link"><code>${esc(link)}</code><button id="pilotCopy" class="btn-ghost" type="button">링크 복사</button><small>이 링크는 지금만 표시됩니다. 한 사람에게 하나씩 보내세요.</small></div>`:''}
   <p><small>본 연구 데이터와 분리해 저장하며 G4·보고서·연구주기를 바꾸지 않습니다. 예비 참가자는 본 실험에 다시 참여시키지 마세요.</small></p>`;
  box.querySelector('#pilotIssue').onclick=async e=>{e.target.disabled=true;try{const r=await api(`/api/projects/${pid}/human-pilot`,{method:'POST',body:JSON.stringify({label:box.querySelector('#pilotLabel').value})});link=`${location.origin}/pilot.html#${r.token}`;await load();}catch(x){e.target.disabled=false;toast(errors[x.message]||x.message,true);}};
  const copy=box.querySelector('#pilotCopy');if(copy)copy.onclick=async()=>{try{await navigator.clipboard.writeText(link);toast('링크를 복사했습니다.');}catch{toast('복사하지 못했습니다. 주소를 길게 눌러 복사하세요.',true);}};
 }
 btn.onclick=async()=>{if(!current)return;btn.disabled=true;link='';box.hidden=false;box.textContent='예비시험 현황을 불러오는 중입니다.';try{await load();}catch(x){box.textContent=errors[x.message]||`불러오기 실패: ${x.message}`;}finally{btn.disabled=false;}};
})();

/* ── v1.0.10 participant numbers: explain sessions counted as one person and correct a mistyped number ── */
(function(){
 const box=document.querySelector('#humanSubjects');if(!box)return;let seen='';
 const errors={subject_not_shared:'이미 다른 번호로 분리되어 있습니다.',already_changed:'다른 화면에서 이미 변경했습니다.',reason_required:'확인한 근거를 적어야 합니다.'};
 function paint(pid,d){
  const hidden=d.eligible_sessions-d.distinct_people;if(!d.shared.length){box.hidden=true;return;}box.hidden=false;
  box.innerHTML=`<h4>같은 참가자 번호로 묶인 응답이 있습니다</h4><p>${hidden>0?`새 주기의 적격 완료 ${num(d.eligible_sessions)}건 중 ${num(hidden)}건이 같은 번호라서 ${num(d.distinct_people)}명으로 계산됩니다.`:'지금은 인원 계산에 영향이 없지만, 다른 사람이라면 번호를 분리하세요.'}</p>
   ${d.shared.map(g=>g.members.map((m,i)=>`<div class="pilot-person"><b>응답 ${i+1}</b> ${esc(m.label||'')}<br><small>시작 ${fmtTs(m.started_at)} · ${m.completed?`완료 ${fmtTs(m.finished_at)}`:'미완료'}${m.excluded?' · 품질 기준 제외':''} · 접속환경 ${num(m.environment)}</small>${i?`<br><button class="btn-ghost btn-sm" type="button" data-separate="${esc(m.invite_id)}">다른 사람입니다 · 번호 분리</button>`:'<br><small>기존 번호 유지</small>'}</div>`).join('')).join('')}
   <p><small>접속환경 번호가 같으면 같은 기기와 네트워크에서 응답한 것입니다. 실제로 서로 다른 사람인 경우에만 분리하세요. 분리 내역은 감사기록에 남습니다.</small></p>`;
  box.querySelectorAll('[data-separate]').forEach(b=>b.onclick=async()=>{
   const reason=prompt('서로 다른 사람임을 어떻게 확인했나요? 감사기록에 남습니다. 이름이나 연락처는 적지 마세요.\n예: 모집 명단에서 두 사람에게 각각 발송한 것을 확인','');if(!reason?.trim())return;
   b.disabled=true;try{const r=await api(`/api/projects/${pid}/human-subjects`,{method:'POST',body:JSON.stringify({invite_id:b.dataset.separate,confirm:'DIFFERENT_PERSON',reason})});toast(`${r.subject_key} 번호로 분리했습니다.`);if(current===pid){paint(pid,r);document.querySelector('#humanPoolBtn')?.dispatchEvent(new Event('dcv:refresh'));}}catch(x){b.disabled=false;toast(errors[x.message]||x.message,true);}});
 }
 document.addEventListener('dcv:human-pool',async e=>{const s=e.detail,key=`${s.project}|${s.research_cycle}|${s.poolable_total}|${s.deduped_same_subject}`;if(key===seen)return;seen=key;
  if(!s.deduped_same_subject){box.hidden=true;return;}try{const d=await api(`/api/projects/${s.project}/human-subjects`);if(current===s.project)paint(s.project,d);}catch{seen='';}});
})();
