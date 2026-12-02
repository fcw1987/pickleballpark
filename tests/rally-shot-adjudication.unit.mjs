import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyLanding, netSupportRuling, isLegalServeFoot } from '../court-geometry.js';
import { GENERATED_GROUNDED_SOLE_V1 } from '../generated-grounded-sole.js';
import { receivingServiceBox } from '../rally-state.js';
import { resolveModel2OutcomeCandidates } from '../play-outcome-v2.js';
import { validateRallyRules } from '../rally-rules.js';
import { solveFlightV2 } from '../play-physics-v2.js';
import { compileDocument } from '../play-compiler.js';
import { previewDocumentV2 } from '../play-compiler-v2.js';
import { readModel2Fixture } from './fixtures/model2/cases.mjs';

const version=GENERATED_GROUNDED_SOLE_V1.version;
function completed(source) {
  const derived=previewDocumentV2(source).derivedOutcome;
  assert.ok(derived,'represented physical outcome');
  source.outcome=derived;
  source.ending=derived.winner===source.players[source.shots.at(-1).hitter].team?'winner':'fault';
  const compiled=compileDocument(source);
  assert.equal(compiled.validShotCount,source.shots.length,JSON.stringify(compiled.findings));
  assert.equal(validateRallyRules(compiled.play,compiled.timeline).expectedOutcomes.length,1);
  return compiled;
}

for(const hitterTeam of ['green','orange']) for(const court of ['left','right']) {
  test('service court edges, kitchen line, and whole-sole serve contact '+hitterTeam+'/'+court,()=>{
    const near=hitterTeam==='green', line=near?29:15, direction=near?1:-1, baseline=near?44:0;
    const service={court,courtConvention:'server-perspective-v1',servingTeam:hitterTeam};
    const box=receivingServiceBox(service);
    const landing=(x,y)=>classifyLanding({point:{x,y},hitterTeam,serveBox:box});
    assert.equal(landing(10,baseline),null);
    assert.equal(landing(box.minX,line+direction*1e-9),null);
    // The sideline and centerline both meet the closed NVZ line. 8.B/8.C
    // distinguish the service fault from an in-bounds ordinary landing.
    for(const x of [box.minX,box.maxX]) {
      assert.equal(landing(x,line).ruleRef,'7.E.2');
      assert.equal(classifyLanding({point:{x,y:line},hitterTeam}),null);
      assert.equal(landing(x,line+direction*1e-9),null);
    }
    assert.equal(landing(10,baseline+direction*1e-9).ruleRef,'7.E.1');
    assert.equal(landing(box.minX===0?10+1e-9:10-1e-9,baseline).reason,'serve-target');
    const foot={x:box.minX===0?15:5,y:(near?0:44)-direction*.25};
    assert.ok(isLegalServeFoot(foot,hitterTeam,box));
    assert.equal(isLegalServeFoot(foot,hitterTeam,box,version),false);
    foot.y-=direction*.25;
    assert.ok(isLegalServeFoot(foot,hitterTeam,box,version));
  });
}

test('exact flight landing survives inversion along all court and service seams',()=>{
  for(const x of [-1e-10,0,1e-10,10,20,20+1e-10]) for(const y of [29,29+1e-10,44,44+1e-10]) {
    const s=solveFlightV2({family:'return',from:{x:6.54,y:2.3,heightFeet:3},target:{x,y},physics:{apexFeet:11}});
    assert.deepEqual([s.landing.x,s.landing.y],[x,y]);
  }
});

test('a failed around-post return can actually strike the post; post, bar and returning under the mesh have distinct rulings',()=>{
  const source=readModel2Fixture('around-the-post');
  source.ending='fault';
  source.shots[0].target={x:2.4,y:32};
  assert.equal(completed(source).timeline.outcome.ruleRef,'10.C.4');
  for(const [kind,serve,ref,disposition] of [['post',true,'7.E.3','fault'],['support-before-crossing',false,'13.B.1','fault'],
      ['support-after-crossing',true,'13.B.1','fault'],['support-after-crossing',false,'13.B.2','replay'],
      ['net-gap',false,'13.D.1','fault'],['under-net',false,'13.E.1','fault']]) {
    assert.deepEqual(netSupportRuling(kind,serve),{reason:kind,ruleRef:ref,disposition});
  }
});

test('serve second-bounce evidence can only assess the designated receiver after the first bounce',()=>{
  const source=readModel2Fixture('serve-hits-receiver-partner');
  Object.assign(source.initialLayout,{player2:{x:1,y:1},player3:{x:18,y:43},player4:{x:17,y:36}});
  const compiled=completed(source), outcome=compiled.timeline.outcome;
  assert.equal(outcome.ruleRef,'10.B.1');
  assert.deepEqual(outcome.reach.players.map(p=>p.actor),['player3']);
  assert.ok(outcome.reach.players[0].closestSampleSeconds>=solveFlightV2(compiled.timeline.segments[0].step.shot.physicsV2).firstLandingTime);
});

test('full sole and historical point-foot evidence remain distinguishable in observed momentum',()=>{
  const source=readModel2Fixture('nvz-momentum-after-dead'), evidence=source.shots[0].contactEvidence;
  for(const foot of evidence.momentum.feet) foot.y=14.8;
  assert.equal(completed(source).timeline.outcome.reason,'long');
  evidence.footprintModel=version;
  const changed=completed(source);
  assert.equal(changed.timeline.outcome.reason,'nvz-momentum');
  assert.equal(changed.timeline.outcome.evidenceObservedTime-changed.timeline.outcome.time,1.5);
});

test('competing simultaneous faults have no certified winner; momentum uses the first physical stop across both teams',()=>{
  const make=(contact,observe,winner,id)=>({reason:'nvz-momentum',time:contact,evidenceObservedTime:observe,winner,shotId:id});
  const first=make(1,4,'green','a'), second=make(2,3,'orange','b');
  assert.equal(resolveModel2OutcomeCandidates([],[first,second]).decision.physicalDeadTime,3);
  assert.equal(resolveModel2OutcomeCandidates([],[first,second]).decision.winner,'green');
  second.time=1;
  const tied=resolveModel2OutcomeCandidates([],[first,second]).decision;
  assert.equal(tied.winner,null);
  assert.equal(tied.disposition,'unresolved');
});

test('matching a physical landing cannot score an invalid declared receiver',()=>{
  const source=readModel2Fixture('long');
  source.shots[0].receiver=source.shots[0].hitter;
  const preview=previewDocumentV2(source);
  assert.equal(preview.derivedOutcome,null);
  const rules=validateRallyRules(preview.play,preview.timeline);
  assert.ok(rules.violations.some(v=>v.code==='same-team-receiver'));
  assert.deepEqual(rules.expectedOutcomes,[]);
});


test('partner touching the NVZ only faults the volleyer when physical contact is attested and supported',()=>{
  const base=readModel2Fixture('nvz-momentum-after-dead');
  base.initialLayout.player2={x:9,y:15.6};
  const observed={actor:'player2',feet:[{x:8.58,y:15.6},{x:9.42,y:15.6}]};
  const evidence=base.shots[0].contactEvidence;
  evidence.footprintModel=version;
  evidence.momentum.feet=structuredClone(evidence.feet);
  assert.equal(completed(base).timeline.outcome.reason,'long');

  const later=structuredClone(base);
  later.shots[0].contactEvidence.momentum.partnerContact=observed;
  const fault=completed(later).timeline.outcome;
  assert.equal(fault.reason,'nvz-momentum');
  assert.equal(fault.ruleRef,'11.A.2');
  assert.equal(fault.faultingActor,'player1');
  assert.ok(fault.evidenceObservedTime>fault.physicalDeadTime);

  evidence.partnerContact=observed;
  const direct=completed(base).timeline.outcome;
  assert.equal(direct.ruleRef,'11.A.1');
  assert.equal(direct.faultingActor,'player1');
  assert.equal(direct.time,direct.evidenceObservedTime);

  evidence.partnerContact={...observed,actor:'player3'};
  assert.equal(previewDocumentV2(base).derivedOutcome,null);
  evidence.partnerContact={...observed,feet:observed.feet.map(f=>({...f,y:20}))};
  assert.equal(previewDocumentV2(base).derivedOutcome,null);
});

test('both grounded soles must clear the NVZ; one foot on the edge still faults and a disputed reset cannot certify a point',()=>{
  const base=readModel2Fixture('nvz-momentum-after-dead'), evidence=base.shots[0].contactEvidence;
  evidence.footprintModel=version;
  delete evidence.momentum;
  evidence.feet[1].y=15-GENERATED_GROUNDED_SOLE_V1.halfDepthFeet;
  assert.equal(completed(base).timeline.outcome.ruleRef,'11.A.1');
  evidence.feet[1].y-=1e-8;
  evidence.feetEstablishedOutsideNVZ=false;
  const disputed=previewDocumentV2(base);
  assert.equal(disputed.derivedOutcome,null);
  assert.ok(validateRallyRules(disputed.play,disputed.timeline).violations.some(issue=>issue.code==='unsupported-reset-history'));
  evidence.feetEstablishedOutsideNVZ=true;
  assert.equal(completed(base).timeline.outcome.reason,'long');
});

test('a score needs a known designated receiver when a served ball bounces twice',()=>{
  const source=readModel2Fixture('serve-hits-receiver-partner');
  Object.assign(source.initialLayout,{player2:{x:1,y:1},player3:{x:18,y:43},player4:{x:17,y:36}});
  delete source.service;
  source.shots[0].receiver='auto';
  const preview=previewDocumentV2(source);
  assert.equal(preview.derivedOutcome,null);
  const rules=validateRallyRules(preview.play,preview.timeline);
  assert.equal(rules.valid,false);
  assert.deepEqual(rules.expectedOutcomes,[]);
});
