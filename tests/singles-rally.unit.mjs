import assert from 'node:assert/strict';
import test from 'node:test';
import { activePlayerIds } from '../rally-state.js';
import { createStarterDocument, validateDocument } from '../play-document.js';
import { compileDocument } from '../play-compiler.js';
import { simulateRally } from '../rally-engine.js';
import { normalizeRallyInputV1 } from '../rally-recipe.js';
import { proposeSmartAdd, proposeRandomRally } from '../smart-rally-generator.js';
import { createTacticalSnapshot } from '../rally-tactics.js';
import { validGeneratedRouteCertificateShape, certifyGeneratedRouteExclusion } from '../generated-route-certificates.js';
import { solveFlightV2 } from '../play-physics-v2.js';

const active=['player1','player3'];
const options={lobRecovery:'planted-v3',pairPositioning:'ball-side-v1'};
test('the singles starter, four consecutive Adds and exact-length generator use the same active opponents',async()=>{
    const doc=createStarterDocument({mode:'singles',demonstrateTeamMovement:true});
    const compiled=compileDocument(doc);
    assert.equal(compiled.validShotCount,3);
    assert.equal(compiled.play.mode,'singles');
    assert.deepEqual(Object.keys(createTacticalSnapshot({play:compiled.play,timeline:compiled.timeline,document:doc}).players),active);
    assert.throws(()=>validateDocument({...doc,service:{...doc.service,receiver:'player4'}}));
    let point={...doc,shots:[]};
    for(const seed of [5,6,7,8]) {
        const next=await proposeSmartAdd(point,{seed});
        assert.ok(next.ok,next.reason);
        assert.deepEqual(next.document.shots.slice(0,-1),point.shots);
        assert.deepEqual(next.document.shots.map(s=>s.hitter),Array.from({length:next.document.shots.length},(_,i)=>active[i%2]));
        point=next.document;
    }
    const exact=await proposeRandomRally({sourceDocument:doc,seed:7,length:3});
    assert.ok(exact.ok,exact.reason);assert.equal(exact.document.mode,'singles');
    assert.deepEqual(exact.document.shots.map(s=>s.hitter),['player1','player3','player1']);
});

test('singles worker uses one eligible defender and no dormant actor can move, touch the ball or affect sampling',async()=>{
    assert.deepEqual(activePlayerIds({mode:'singles'}),active);
    assert.throws(()=>normalizeRallyInputV1({mode:'singles',seed:7,service:{server:'player2',receiver:'player3'}}));
    for(const seed of [7,13,26]){
        const result=await simulateRally({mode:'singles',seed,options});
        assert.equal(result.status,'complete',result.diagnostics?.message);
        assert.equal(result.document.generation.input.mode,'singles');
        const compiled=compileDocument(result.document);
        assert.equal(compiled.validShotCount,result.document.shots.length);
        for(const [i,s] of result.document.shots.entries()) {
            assert.equal(s.hitter,active[i%2]);
            assert.ok(Object.keys(s.playerMovement||{}).every(id=>active.includes(id)));
            assert.equal(s.contactEvidence.footprintModel,'generated-grounded-sole-v1');
            assert.ok(s.family!=='volley' || s.contactMode==='volley');
        }
        for(const step of compiled.play.steps) for(const id of ['player2','player4']) assert.deepEqual(step.positions[id],result.document.initialLayout[id]);
    }
});

test('singles seed 33 uses a separately versioned one-defender exclusion that cannot certify doubles',async()=>{
    const {document,outcome}=await simulateRally({mode:'singles',seed:33,options});
    const {play,timeline,validShotCount}=compileDocument(document);
    assert.equal(validShotCount,6);assert.equal(outcome.reason,'second-bounce');
    const proof=outcome.evidence.generatedRouteCertificate;
    assert.equal(proof.version,'generated-single-contact-endpoint-route-v3');
    assert.deepEqual(proof.actors.map(a=>a.actor),['player1']);
    assert.ok(proof.actors[0].continuousLowerBoundFeet>.44);
    assert.ok(validGeneratedRouteCertificateShape(proof));
    assert.equal(validGeneratedRouteCertificateShape({...proof,actors:[...proof.actors,...proof.actors]}),false);
    const segment=timeline.segments.at(-1),flight=solveFlightV2(segment.step.shot.physicsV2);
    assert.equal(certifyGeneratedRouteExclusion({...play,mode:'doubles'},segment,flight,{version:proof.version}),null);
});
