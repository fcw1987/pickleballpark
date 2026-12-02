import test from 'node:test';
import assert from 'node:assert/strict';
import { readModel2Fixture } from './fixtures/model2/cases.mjs';
import { proposeFamilyChange, compileEffectiveCandidate } from '../rally-proposals.js';
import { createStarterDocument } from '../play-document.js';

function drive() {
  const doc=readModel2Fixture('long');
  doc.ending='stop';
  delete doc.outcome;
  const shot=doc.shots[0];
  shot.target={x:9,y:40};
  shot.authoring={ownership:'automatic',fields:['intent','target','arc','pace','physics','narration']};
  return doc;
}

test('generated family edit recomputes the actual delivery, label and landing without changing its immutable source',async()=>{
  const source=drive(), old=structuredClone(source);
  const result=await proposeFamilyChange(source,{index:0,family:'drop'});
  const changed=result.document?.shots[0];
  assert.ok(changed,result.reason);
  assert.equal(changed.intent,'drop');
  assert.equal(changed.narration.label,'Drop');
  assert.equal(changed.pace,'soft');
  assert.ok(changed.target.y>22 && changed.target.y<29);
  assert.notDeepEqual(changed.physics,source.shots[0].physics);
  const timeline=doc=>compileEffectiveCandidate(doc).timeline.segments[0].trajectory.solved;
  const before=timeline(source), after=timeline(result.document);
  assert.deepEqual(source,old);
  assert.ok(after.launchSpeedMph<before.launchSpeedMph);
  assert.deepEqual(after.target,changed.target);
});

test('custom numeric delivery, target and source copy stay authored after an edit',async()=>{
  const source=drive(),shot=source.shots[0];
  shot.authoring.fields=['intent'];
  const {document}=await proposeFamilyChange(source,{index:0,family:'drop'});
  assert.equal(document.shots[0].intent,'drop');
  for(const field of ['physics','target','arc','pace','narration']) assert.deepEqual(document.shots[0][field],shot[field]);
});

test('model 1 shot edits retain historical geometry and avoid adding model 2 evidence',async()=>{
  const doc=createStarterDocument();
  const proposal=await proposeFamilyChange(doc,{index:2,family:'drive'});
  assert.deepEqual(proposal.document.shots[2],{...doc.shots[2],family:'drive'});
});

test('a bounced volley and a low overhead produce physical-model findings',()=>{
  for(const family of ['volley','overhead']) {
    const doc=drive();doc.shots[0].family=family;doc.shots[0].contactMode='bounced';
    if(family==='overhead') doc.shots[0].contactStyle='short-hop';
    const compiled=compileEffectiveCandidate(doc);
    assert.ok(compiled.findings.some(f=>f.kind==='feasibility' && /volley requires|overhead contact window/.test(f.message)),family);
  }
});
