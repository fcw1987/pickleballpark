import test from 'node:test';
import assert from 'node:assert/strict';
import {readModel2Fixture} from './fixtures/model2/cases.mjs';
import {previewDocumentV2} from '../play-compiler-v2.js';
import {PHYSICS_V2, solveFlightV2, solveFlightForClearanceV2} from '../play-physics-v2.js';
import {firstFlightDecision, positionOnRoute, routesForOption} from '../rally-shot-events.js';

const radius = .6 + PHYSICS_V2.ballRadiusFeet;

// Supply the same world geometry to the live decider as the authored preview.
function evaluate(document) {
    const compiled = previewDocumentV2(document), segment = compiled.timeline.segments[0];
    const input = segment.step.shot.physicsV2;
    const flight = solveFlightV2(input), time = segment.startTime + segment.contactTime;
    const hitter = document.shots[0].hitter;
    const state = {time, launchTime:time, flightInput:input, contactCount:1, lastHitter:hitter, opening:document.opening,
        players:Object.fromEntries(Object.entries(document.players).map(([id,p]) => [id,{...p,position:document.initialLayout[id]}])),
        activeIds:Object.keys(document.players), service:{...document.service,servingTeam:document.players[hitter].team}, momentum:[]};
    return {compiled,state,flight,start:time,decide:(until = time+flight.totalDuration) => firstFlightDecision(state,flight,until)};
}

test('serve striking a partner attributes the physical contact and the service fault separately', () => {
    for (const [fixture, actor, fault, rule] of [
        ['serve-hits-server-partner','player2','player1','7.E.4'],
        ['serve-hits-receiver-partner','player4','player3','7.E.5']
    ]) {
        const {compiled,decide} = evaluate(readModel2Fixture(fixture));
        const live = decide();
        assert.equal(live.struckActor,actor);
        assert.equal(live.faultingActor,fault);
        assert.equal(live.ruleRef,rule);
        assert.equal(compiled.derivedOutcome.reason,'body');
        assert.equal(compiled.derivedOutcome.winner,live.winner);
    }
});

test('a blocked serve stays live until its NVZ landing and uses the service fault rule', () => {
    const document=readModel2Fixture('serve-hits-receiver-partner');
    document.shots[0].physics={apexFeet:2.2};
    document.initialLayout.player4={x:19,y:28};
    const {compiled,decide,start,flight}=evaluate(document);
    assert.equal(flight.terminal.reason,'net');
    assert.equal(decide(start+flight.events.find(e=>e.type==='net-touch').time),null);
    const live=decide(start+flight.firstLandingTime);
    assert.equal(live.reason,'net');
    assert.equal(live.ruleRef,'7.E.2');
    assert.equal(compiled.derivedOutcome?.ruleRef,live.ruleRef);
});

test('a grazing torso stops a long ball between sample instants', () => {
    const document = readModel2Fixture('long');
    document.shots[0].physics.apexFeet=5;
    document.initialLayout.player3={x:7+radius,y:37.482};
    const {compiled,decide,start,flight} = evaluate(document), live = decide();
    assert.equal(live.reason,'body');
    assert.equal(compiled.derivedOutcome?.reason,'body');
    assert.equal(compiled.derivedOutcome.faultingActor,live.faultingActor);
    assert.ok(Math.abs(compiled.derivedOutcome.evidence.afterContactSeconds+start-live.time)<1e-7);
    assert.ok(live.time<start+flight.firstLandingTime);

    document.initialLayout.player3.x+=1e-5;
    const miss=evaluate(document);
    assert.equal(miss.compiled.derivedOutcome?.reason,'long');
    assert.equal(miss.decide().reason,'long');
});

test('opposing fault candidates at the same post-body seam halt play without awarding a winner', () => {
    for (const [offset,reason] of [[-1e-5,'body'],[0,null],[1e-5,'post']]) {
        const document=readModel2Fixture('long'),shot=document.shots[0];
        Object.assign(document.initialLayout,{player1:{x:-1.1,y:18},ball:{x:-1.1,y:18},player3:{x:-1.1,y:22+radius+offset}});
        shot.target={x:-1.1,y:32}; shot.physics={apexFeet:2.2};
        const {compiled,decide}=evaluate(document), live=decide();
        if(reason) {
            assert.equal(compiled.derivedOutcome?.reason,reason);
            assert.equal(live.reason,reason);
            assert.equal(compiled.derivedOutcome.winner,live.winner);
        } else {
            assert.equal(live.disposition,'unresolved');
            assert.equal(live.winner,null);
            assert.equal(compiled.derivedOutcome,null);
        }
    }
});

test('a live tape crossing permits the simultaneous body hit and stops the ball then', () => {
    const document=readModel2Fixture('long'),shot=document.shots[0];
    shot.target={x:7,y:30};
    const tape=solveFlightForClearanceV2({from:{x:7,y:14,heightFeet:2.2},target:shot.target,family:'drive'},0);
    shot.physics={launchVerticalFeetPerSecond:tape.metadata.launchVerticalFeetPerSecond};
    document.initialLayout.player3={x:7,y:22+radius};
    const {compiled,decide,flight,start}=evaluate(document);
    assert.ok(flight.events.some(e => e.type==='net-touch' && e.remainsLive));
    const crossing=start+flight.netTime;
    assert.equal(decide(crossing-1e-6),null);
    assert.equal(decide(crossing).reason,'body');
    assert.equal(compiled.derivedOutcome.reason,'body');
    assert.ok(Math.abs(compiled.derivedOutcome.evidence.afterContactSeconds-flight.netTime)<1e-9);
});

function entry(actor,contactTime,observedTime) {
    return {actor,contactTime,observedTime,balanced:false,feet:[{x:8,y:15},{x:9,y:15}]};
}
test('later momentum evidence can award the earlier volley fault but cannot play beyond first stoppage', () => {
    const {state,start,decide}=evaluate(readModel2Fixture('long'));
    state.momentum=[entry('player1',start-.2,start+.45),entry('player3',start-.1,start+.25)];
    assert.equal(decide(start+.24),null);
    const live=decide(start+.25);
    assert.equal(live.winner,'orange');
    assert.equal(live.faultingActor,'player1');
    assert.equal(live.physicalDeadTime,start+.25);
    assert.equal(live.observedTime,start+.45);
});

test('an unbalanced volleyer makes post-dead contact with their partner who is standing on the NVZ', () => {
    const {state, start, decide}=evaluate(readModel2Fixture('long'));
    const landing=decide();
    assert.equal(landing.reason,'long');
    // Volleyer's own soles clear the closed zone. A sole of the contacted
    // partner extends onto it. Later evidence belongs to the original volley.
    const partnerContact={actor:'player4',feet:[{x:8,y:29.2},{x:9,y:29.7}]};
    const fault={...entry('player3',start-.1,landing.time+.3),feet:[{x:8,y:30},{x:9,y:30}],partnerContact};
    state.momentum=[fault];
    const live=decide();
    assert.equal(live.reason,'nvz-momentum');
    assert.equal(live.ruleRef,'11.A.2');
    assert.equal(live.faultingActor,'player3');
    assert.equal(live.winner,'green');
    assert.equal(live.physicalDeadTime,landing.time);
    assert.equal(live.observedTime,landing.time+.3);
    assert.deepEqual(live.partnerContact,partnerContact);

    for (const value of [{...fault,balanced:true},{...fault,partnerContact:{...partnerContact,actor:'player2'}},
        {...fault,partnerContact:{actor:'player4',feet:[{x:8,y:30},{x:9,y:30}]}}]) {
        state.momentum=[value];
        assert.equal(decide().reason,'long');
    }
});

test('a physical fault opposing a simultaneous volley momentum fault cannot certify a point', () => {
    const {state,decide}=evaluate(readModel2Fixture('long'));
    const first=decide();
    assert.equal(first.reason,'long');
    state.momentum=[entry('player3',first.time,first.time+.3)];
    const tie=decide();
    assert.equal(tie.disposition,'unresolved');
    assert.equal(tie.winner,null);
    assert.equal(tie.physicalDeadTime,first.time);
    assert.equal(tie.observedTime,first.time+.3);
});

test('a short bounce fault is attributed only to a designated or sole defender', () => {
    const {state,decide,flight,start}=evaluate(readModel2Fixture('second-bounce'));
    assert.equal(decide(start+flight.secondBounceTime-.00001),null);
    assert.equal(decide().faultingActor,null);
    state.activeIds=['player1','player3'];
    state.mode='singles';
    assert.equal(decide().faultingActor,'player3');
});

test('a witnessed early arrival dwells and a centrally recovering player stays laterally symmetric', () => {
    const {state,start}=evaluate(readModel2Fixture('second-bounce'));
    state.players.player1.position={x:10,y:2};
    state.flightInput={...state.flightInput,family:'drop',target:{x:10,y:26}};
    const choice={actor:'player3',stance:{x:11,y:31},contactTime:start+.8,routeStartTime:start+.1,arrivalTime:start+.6};
    const routes=routesForOption(state,choice);
    assert.equal(routes.player1.to.x,10);
    assert.deepEqual(positionOnRoute(state.players.player3.position,routes.player3,start+.7),choice.stance);
});
