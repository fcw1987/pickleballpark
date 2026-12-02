import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {simulateRally} from '../rally-engine.js';
import {proposeSmartAdd} from '../smart-rally-generator.js';
import {compileEffectiveCandidate} from '../rally-proposals.js';
import {sampleActorPresentation,emeraldTeaching,emeraldReachFindings} from '../three-d-presentation.js';
import {validateDocument} from '../play-document.js';
import {reviewDocument} from '../tools/emerald-review/examples.mjs';
import {isInNonVolleyZone} from '../court-geometry.js';

const source=JSON.parse(readFileSync(new URL('../docs/builder/examples/eight-shot-drive-drop.json',import.meta.url)));
function feed(key,hand) {
    const doc=reviewDocument(key,hand,source);
    doc.shots=doc.shots.slice(0,1);
    delete doc.shots[0].playerMovement;
    doc.ending='stop';delete doc.outcome;
    return doc;
}
const actor=(timeline,segment,t,hand)=>sampleActorPresentation({timeline,segment,localTime:t,playerId:'player1',
    handedness:hand,instructionalMovement:true,articulatedMotion:true});

test('Smart Add plays the physical lob with the available partner, legal feet and actual bounce order',async()=>{
    for(const hand of ['right','left'])for(const key of ['overhead','lob-chase','lob-miss','lob-out','partner']){
        const doc=feed(key==='partner'?'lob-chase':key,hand),before=structuredClone(doc);
        if(key==='partner'){doc.initialLayout.player2={x:13,y:5};doc.initialLayout.player1={x:3,y:14};}
        const input=structuredClone(doc);
        const proposal=await proposeSmartAdd(doc,{seed:7,...(['lob-out','lob-miss'].includes(key)?{lobAction:'leave'}:{})});
        assert.ok(proposal.ok,proposal.reason);assert.deepEqual(doc,input);validateDocument(proposal.document);
        const compiled=compileEffectiveCandidate(proposal.document),tl=compiled.timeline;
        assert.equal(compiled.validShotCount,proposal.document.shots.length,key);
        const contacts=tl.events.filter(e=>e.type==='contact'),bounces=tl.events.filter(e=>e.type==='bounce');
        if(key==='lob-miss'||key==='lob-out'){
            assert.equal(contacts.length,1);assert.equal(tl.outcome.reason,key==='lob-miss'?'second-bounce':'long');
            assert.ok(tl.events.find(e=>e.type==='dead'));
            if(key==='lob-miss')assert.ok(tl.events.find(e=>e.type==='second-bounce').time>bounces[0].time);
        }else{
            assert.deepEqual(proposal.document.shots[0],before.shots[0]);assert.equal(contacts.length,2);
            assert.equal(contacts[1].actor,key==='partner'?'player2':'player1');
            for(const axis of ['x','y','z'])assert.ok(Math.abs(contacts[1].position[axis]-tl.segments[0].trajectory.end[axis])<1e-8);
            if(key==='lob-chase'){
                assert.ok(bounces[0].time<contacts[1].time);
                assert.equal(tl.segments[1].shotSemantics.contact.kind,'groundstroke');
                assert.equal(proposal.document.shots.at(-1).family,'drop');
                const s=tl.segments[0],run=actor(tl,s,s.duration*.53,hand),plant=actor(tl,s,s.duration,hand);
                assert.ok(run.chasingLob && run.pickupFacing.z<-.7,'turned to run');assert.ok(plant.pickupFacing.z>.9,'set for the return');
            }else if(key==='overhead'){
                const shot=tl.segments[1].shotSemantics;
                assert.ok(!bounces.some(b=>b.time<contacts[1].time));assert.equal(shot.shotType,'overhead');
                assert.ok(shot.contact.feet.every(p=>!isInNonVolleyZone(p)));assert.ok(shot.contact.point.heightFeet<4.66);
            }
        }
    }
});

test('a protected retreat and the saved high overhead retain their geometry',async()=>{
    const doc=feed('lob-chase','right'),movement={intent:'manual',pinned:true,target:{...doc.initialLayout.player1}};
    doc.shots[0].playerMovement={player1:movement,player2:{intent:'hold',pinned:true}};
    const unavailable=await proposeSmartAdd(doc,{seed:5});
    assert.equal(unavailable.ok,false,'No physical interception was established on the pinned routes.');
    const reply=await proposeSmartAdd(doc,{seed:5,lobAction:'leave'});
    assert.ok(reply.ok,reply.reason);assert.deepEqual(reply.document.shots,doc.shots);assert.equal(reply.document.shots.length,1);
    const locked=reviewDocument('grounded','right',source);locked.shots[0].contactEvidence={
        feet:[{x:9.5,y:14},{x:10.5,y:14}],feetEstablishedOutsideNVZ:true};
    const saved=JSON.stringify(locked),{timeline}=compileEffectiveCandidate(locked);
    const s=timeline.segments[0],a=actor(timeline,s,s.contactTime,'right');
    assert.equal(JSON.stringify(locked),saved);assert.deepEqual(s.shotSemantics.contact.feet,locked.shots[0].contactEvidence.feet);
    assert.equal(s.shotSemantics.contact.point.heightFeet,7.5);assert.equal(emeraldReachFindings(timeline)[0].severity,'warning');
    assert.match(emeraldTeaching(timeline,a).title,/out of reach/);
});

test('a runner with only a backhand path reaches the first rebound on either end with either hand', async () => {
    for (const seat of [0, 2]) for (const hand of ['right', 'left']) {
        const doc = reviewDocument('lob-chase', hand, source, seat);
        const runner = 'player' + (seat + 1), partner = 'player' + (seat + 2);
        const flipX = (seat === 2) !== (hand === 'left');
        const point = (x, y) => ({x:flipX ? 20-x : x, y:seat === 2 ? 44-y : y});
        doc.shots = doc.shots.slice(0, 1);
        const lob = doc.shots[0];
        delete lob.playerMovement;
        doc.ending = 'stop';
        delete doc.outcome;
        doc.initialLayout[runner] = point(9,14);
        doc.initialLayout[partner] = point(2,14);
        lob.target = point(13,4);
        if (hand === 'left') doc.players[lob.hitter].handedness = 'left';
        const proposal = await proposeSmartAdd(doc,{seed:7});
        assert.ok(proposal.ok, proposal.reason);
        assert.equal(proposal.document.shots.length, 2);
        const reply = proposal.document.shots[1];
        assert.equal(reply.hitter, runner);
        assert.equal(reply.contactStyle, 'backhand');
        assert.equal(reply.family, 'drop');
        const {timeline, validShotCount} = compileEffectiveCandidate(proposal.document);
        assert.equal(validShotCount, 2);
        assert.equal(timeline.segments[1].shotSemantics.contact.kind, 'groundstroke');
        const bounce = timeline.events.find(e => e.type === 'bounce');
        const hit = timeline.events.find(e => e.type === 'contact' && e.actor === runner);
        assert.ok(hit.time > bounce.time && Math.abs(hit.time-bounce.time-reply.contactTiming.afterBounceSeconds) < 1e-6);
    }
});


for(const version of ['planted-v1','planted-v2']) test(version+' preserves its natural-point lob envelope in the replay recipe',async()=>{
    const fixture=JSON.parse(readFileSync(new URL('./fixtures/model2/generated-timed-stance-9060-v1.json',import.meta.url)));
    const input=structuredClone(fixture.input);
    input.options={...input.options,lobRecovery:version};
    const result=await simulateRally(input);
    assert.equal(result.status,'complete');
    assert.equal(result.document.generation.input.options.lobRecovery,version);
    const compiled=compileEffectiveCandidate(result.document),legs=compiled.timeline.segments;
    const replies=legs.filter((s,i)=>i>0 && legs[i-1].shotSemantics.shotType==='lob' && (version==='planted-v2' || s.shotSemantics.playerId==='player1'));
    assert.ok(replies.length>0);
    for(const s of replies){
        const prior=legs[s.rallyLeg-2];
        assert.ok(s.shotSemantics.contact.point.heightFeet<=4.651);
        if(s.shotSemantics.contact.kind==='volley'){
            const id=s.shotSemantics.playerId,forward=result.document.players[id].team==='green'?1:-1;
            assert.ok((s.shotSemantics.contact.point.y-prior.previous.positions[id].y)*forward>=-.301);
        }else assert.ok(compiled.timeline.events.some(e=>e.rallyLeg===prior.rallyLeg && e.type==='bounce'));
    }
});


test('an airborne lob projected wide can be played or left from the identical untouched prefix',async()=>{
    const doc=feed('overhead','right');
    doc.shots[0].target.x=20.1;
    doc.initialLayout.player1={x:19,y:10};
    const before=structuredClone(doc);
    const hit=await proposeSmartAdd(doc,{seed:7,lobAction:'intercept'});
    const leave=await proposeSmartAdd(doc,{seed:7,lobAction:'leave'});
    assert.ok(hit.ok,hit.reason);assert.ok(leave.ok,leave.reason);
    assert.deepEqual(doc,before);
    assert.deepEqual(hit.document.shots.slice(0,-1),doc.shots);
    assert.equal(hit.document.shots.at(-1).family,'overhead');
    assert.deepEqual(leave.document.shots,doc.shots);
    assert.equal(leave.document.outcome.reason,'wide');
});

test('a failed interception of a long lob cannot award the leave outcome',async()=>{
    const doc=feed('lob-out','right'),before=structuredClone(doc);
    const intercept=await proposeSmartAdd(doc,{seed:7,lobAction:'intercept'});
    assert.equal(intercept.ok,false);
    assert.deepEqual(doc,before);
    const leave=await proposeSmartAdd(doc,{seed:7,lobAction:'leave'});
    assert.ok(leave.ok,leave.reason);
    assert.equal(leave.document.outcome.reason,'long');
    assert.deepEqual(leave.document.shots,doc.shots);
});
