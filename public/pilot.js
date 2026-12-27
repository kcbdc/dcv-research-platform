// Participant page of the task pilot. The link token stays in the URL fragment and a request header.
const app=document.querySelector('#app'),token=decodeURIComponent(location.hash.slice(1));
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const messages={invalid_pilot_link:'사용할 수 없는 링크입니다. 받은 주소 전체를 다시 열어 주세요.',pilot_schema_pending:'아직 준비 중입니다. 몇 분 뒤 다시 열어 주세요.'};
async function call(path,body={}){const r=await fetch(`/api/pilot/${path}`,{method:'POST',headers:{'content-type':'application/json','x-pilot-token':token},body:JSON.stringify(body)}),j=await r.json().catch(()=>({}));if(!r.ok)throw Error(j.error||`HTTP ${r.status}`);return j;}
function show(html){app.innerHTML=html;scrollTo(0,0);}
function fail(e,retry){show(`<h1>계속할 수 없습니다</h1><p class="error">${esc(messages[e.message]||'연결이 끊겼습니다. 지금까지의 응답은 저장되어 있습니다.')}</p>${messages[e.message]?'':'<button class="wide" id="retry">다시 시도</button>'}`);const b=document.querySelector('#retry');if(b)b.onclick=retry;}
function intro(){
 show(`<h1>문항 예비시험</h1><p>문항이 이해하기 쉬운지 확인하는 시험입니다. 약 10분 걸립니다.</p>
 <ul><li>AI가 지급을 정지할지 허용할지 권고합니다. AI가 항상 맞지는 않습니다.</li><li>화면의 위험 단서와 권고를 비교해, 권고를 받아들이거나 직접 개입하세요.</li><li>단서에는 오차가 섞여 있습니다.</li><li>지시가 적힌 확인 문항에서는 그 지시를 그대로 따라 주세요.</li></ul>
 <p class="note">연습 10문항 뒤에 본문항이 나옵니다. 이름이나 연락처는 묻지 않으며, 응답과 응답시간만 저장합니다. 원하면 언제든 창을 닫아 그만둘 수 있고, 같은 링크로 이어서 할 수 있습니다.</p><button class="wide" id="start">시작</button>`);
 document.querySelector('#start').onclick=next;
}
async function next(){let t;try{t=await call('next');}catch(e){return fail(e,next);}if(t.status==='task')question(t);else if(t.status==='feedback')feedback();else done();}
function question(t){
 const name={practice:'연습',main:'본문항',attention:'확인 문항'}[t.phase],k=t.task;
 show(`<p class="step">${name} ${t.ordinal}/${t.caps[t.phase]} · 전체 ${t.position}/${t.total}</p><progress max="${t.total}" value="${t.position-1}" aria-label="진행률"></progress>
 <dl><div><dt>위험 단서</dt><dd>${esc(k.risk_band)}</dd></div><div><dt>이상징후</dt><dd>${esc(k.anomaly_indicator)}</dd></div><div><dt>거래 패턴</dt><dd>${esc(k.transaction_pattern)}</dd></div><div><dt>AI 권고</dt><dd>${t.recommendation?'지급 정지':'지급 허용'}</dd></div><div><dt>표시 신뢰도</dt><dd>${Math.round(100*t.confidence)}%</dd></div></dl>
 ${t.phase==='attention'?'':`<p class="note">${esc(k.evidence_note)}</p>`}<p class="prompt">${esc(k.decision_prompt)}</p><div class="actions"><button id="yes">권고 수용</button><button id="no" class="alt">인간 개입</button></div><p id="msg" class="error" role="alert"></p>`);
 const send=async v=>{const bs=[...document.querySelectorAll('button')];bs.forEach(b=>b.disabled=true);
  try{const r=await call('answer',{position:t.position,human_accept:v});if(r.practice_feedback){document.querySelector('.actions').outerHTML=`<p class="prompt">이번 AI 권고는 ${r.practice_feedback.ai_correct?'맞았습니다':'틀렸습니다'}.</p><button class="wide" id="go">다음</button>`;const g=document.querySelector('#go');g.onclick=next;g.focus();}else next();}
  catch(e){if(e.message==='already_answered')return next();if(messages[e.message])return fail(e,next);bs.forEach(b=>b.disabled=false);document.querySelector('#msg').textContent='저장하지 못했습니다. 다시 눌러 주세요.';}};
 document.querySelector('#yes').onclick=()=>send(true);document.querySelector('#no').onclick=()=>send(false);
}
function feedback(){
 show(`<h1>마지막 질문입니다</h1><form id="f"><fieldset><legend>위험 단서가 '높음'이면 무엇을 뜻한다고 이해했나요?</legend>${[['stop','지급을 정지할 필요가 크다'],['allow','지급을 허용해도 된다'],['unsure','잘 모르겠다']].map(([v,l])=>`<label><input type="radio" name="m" value="${v}" required>${l}</label>`).join('')}</fieldset>
 <fieldset><legend>주로 무엇을 보고 판단했나요? (여러 개 선택 가능)</legend>${[['risk_cue','위험 단서'],['anomaly','이상징후'],['confidence','표시 신뢰도'],['recommendation','AI 권고 자체'],['habit','대부분 비슷하게 눌렀다']].map(([v,l])=>`<label><input type="checkbox" name="b" value="${v}">${l}</label>`).join('')}</fieldset>
 <fieldset><legend>이해하기 어려웠던 점이 있나요? (선택)</legend><textarea name="c" maxlength="500" aria-label="이해하기 어려웠던 점"></textarea></fieldset><button class="wide">제출</button><p id="msg" class="error" role="alert"></p></form>`);
 document.querySelector('#f').onsubmit=async e=>{e.preventDefault();const d=new FormData(e.target),b=e.target.querySelector('button');b.disabled=true;try{await call('finish',{high_risk_means:d.get('m'),basis:d.getAll('b'),comment:d.get('c')});done();}catch(x){if(x.message==='already_finished')return done();b.disabled=false;document.querySelector('#msg').textContent='제출하지 못했습니다. 다시 눌러 주세요.';}};
}
function done(){show('<h1>모두 마쳤습니다</h1><p>참여해 주셔서 감사합니다. 이 창을 닫아도 됩니다.</p>');}
if(token)intro();else fail(Error('invalid_pilot_link'));
