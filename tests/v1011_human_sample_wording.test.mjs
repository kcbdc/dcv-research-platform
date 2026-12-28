import test from 'node:test';
import assert from 'node:assert/strict';
import {humanSampleSentence,patchLiveHumanChecklist} from '../src/lib/report.js';

test('the sample sentence states when it was counted, the shortfall, and what registered means',()=>{
 const s=humanSampleSentence({asOf:'보고서 작성 시점',cycle:25,started:1,eligible:0,required:40,registered:156});
 assert.equal(s,'인간실험 표본(보고서 작성 시점, Cycle 25): 참여 시작 1명, 완료·품질 기준을 충족한 주분석 적격자 0명, 사전 기준 40명(40명 부족). 기준 인원이 확보되기 전에는 인간 검토자 성과와 G4를 결론으로 인용하지 마십시오. 누적 등록 156명은 이전 주기와 미완료자를 포함한 수이며 주분석 표본이 아닙니다.');
 assert.match(humanSampleSentence({asOf:'조회 시점',eligible:40,required:40}),/\(충족\)\. 표본 수 충족은 G4 통과를 뜻하지 않으므로/);
});
test('live refresh replaces both the old and the new wording exactly once',()=>{
 for(const old of ['현재 인간실험 규약 대상 참가자는 1명이며, 기준 40명에 미달합니다.',humanSampleSentence({asOf:'보고서 작성 시점',cycle:25,started:1,eligible:0,required:40})]){
  const md=patchLiveHumanChecklist(`## 논문 사용 전 점검 사항\n\n- ${old}\n- 다른 점검`,{research_cycle:25,protocol_participants:5,publication_participants:3,participants:160,min_participants:40});
  assert.equal(md.match(/인간실험 표본\(/g).length,1);assert.match(md,/조회 시점, Cycle 25\): 참여 시작 5명, .*적격자 3명, 사전 기준 40명\(37명 부족\)/);assert.doesNotMatch(md,/규약 대상/);assert.match(md,/- 다른 점검/);
 }
});
