import test from 'node:test';
import assert from 'node:assert/strict';
import { createShotSession, restoreShotSession } from '../rally-shot-session.js';

const fastKitchen = {
  seed:7, opening:'midrally', contactCount:5, launchTime:2, lastHitter:'player1',
  players:Object.fromEntries([[7,14],[16,13.75],[7.8,29.95],[16,30.25]].map(([x,y],i) => ['player'+(i+1),{position:{x,y}}])),
  flightInput:{family:'volley',from:{x:7,y:14,heightFeet:4.3},target:{x:7,y:35},physics:{apexFeet:4.3}}
};

test('an advertised custom shot survives other previews, menu eviction and checkpoint replay', () => {
  const session = createShotSession({seed:7});
  const before = session.state, query = {serveMethod:'volley',target:{x:14.25,y:39.3}};
  const menu = session.options(query), choice = menu.choices[0];
  assert.ok(choice);
  for (let i=0; i<33; i++) session.options({serveMethod:'volley',target:{x:13+i/100,y:38}});
  query.target.y = 0;
  assert.strictEqual(session.state,before);
  assert.ok(Object.isFrozen(choice.flightInput.target));
  assert.equal(session.commit(menu.stateId,'missing').reason,'unavailable-choice');
  assert.ok(session.commit(menu.stateId,choice.id).ok);
  assert.deepEqual(session.state.history[0].execution.nominalTarget,{x:14.25,y:39.3});
  const after = session.state;
  assert.equal(session.commit(menu.stateId,choice.id).reason,'stale-checkpoint');
  assert.strictEqual(session.state,after);
  const checkpoint = JSON.parse(JSON.stringify(session.checkpoint()));
  assert.deepEqual(restoreShotSession(checkpoint).state,after);
  checkpoint.stateId += 'x';
  assert.throws(() => restoreShotSession(checkpoint),/identity/);
});

test('ranking leaves the same available strikes, holds, leaves and move-to-bounce routes', () => {
  const session = createShotSession(fastKitchen);
  const ids = menu => menu.choices.map(o => o.id).sort();
  assert.deepEqual(ids(session.options({ranked:false})),ids(session.options()));
  assert.ok(session.options({ranked:false}).choices.some(c => c.action === 'leave'));
  assert.equal(session.state.executionCount,0);
});

test('a raw launch cannot skip a dead event or assert a past volley momentum fault', () => {
  assert.throws(() => createShotSession({...fastKitchen,time:3}),/launch/);
  assert.throws(() => createShotSession({...fastKitchen,momentum:[{actor:'player2'}]}),/volley/);
  const session = createShotSession({seed:13,mode:'singles'});
  const menu = session.options({serveMethod:'volley'});
  const choice = menu.choices[0];
  assert.equal(session.commit(menu.stateId,choice.id,{}, {momentum:{balanced:false,feet:choice.feet,afterContactSeconds:.2}}).reason,'invalid-observation');
  assert.equal(session.state.executionCount,0);
  assert.ok(session.commit(menu.stateId,choice.id).ok);
  const hold = session.options({action:'wait'}).choices.find(c => c.intent === 'hold-through-bounce');
  assert.ok(session.commit(session.state.id,hold.id).ok);
  assert.equal(session.state.executionCount,1);
  assert.deepEqual(restoreShotSession(session.checkpoint()).state,session.state);
});

test('a volleyer outside can foul through a grounded partner after the ball is dead', () => {
  const session = createShotSession(fastKitchen);
  const menu = session.options({actor:'player3',intent:'block',contactMode:'volley'});
  const choice = menu.choices[0];
  const partnerContact = {actor:'player4',feet:[{x:choice.stance.x+.1,y:29},{x:choice.stance.x+.9,y:29}]};
  const evidence = {balanced:false,afterContactSeconds:3,feet:choice.feet,partnerContact};
  assert.equal(session.commit(menu.stateId,choice.id,{}, {momentum:{...evidence,partnerContact:{...partnerContact,actor:'player2'}}}).reason,'invalid-observation');
  assert.ok(session.commit(menu.stateId,choice.id,{}, {momentum:evidence}).ok);
  const leave = session.options({action:'leave'}).choices[0];
  assert.ok(session.commit(session.state.id,leave.id).ok);
  const {result,footState} = session.state;
  assert.equal(result.ruleRef,'11.A.2');
  assert.equal(result.faultingActor,'player3');
  assert.equal(result.partnerContact.actor,'player4');
  assert.ok(result.physicalDeadTime < result.observedTime);
  assert.equal(footState.player3.establishedOutsideNVZ,true);
  assert.equal(footState.player4.establishedOutsideNVZ,false);
  assert.deepEqual(restoreShotSession(session.checkpoint()).state,session.state);
});

test('only observed partner contact at the instant of the volley causes an 11.A.1 fault', () => {
  const config = structuredClone(fastKitchen);
  config.players.player4.position = {x:5,y:29.2};
  const ordinary = createShotSession(config), witnessed = createShotSession(config);
  const request = {actor:'player3',intent:'block',contactMode:'volley'};
  const menu = ordinary.options(request), choice = menu.choices[0];
  assert.ok(ordinary.commit(menu.stateId,choice.id).ok);
  assert.equal(ordinary.state.phase,'live');
  const partnerContact = {actor:'player4',feet:witnessed.state.footState.player4.feet};
  assert.ok(witnessed.commit(menu.stateId,choice.id,request,{partnerContact}).ok);
  assert.equal(witnessed.state.result.ruleRef,'11.A.1');
  assert.equal(witnessed.state.result.faultingActor,'player3');
  assert.equal(witnessed.state.result.physicalDeadTime,choice.contactTime);
  assert.equal(witnessed.state.executionCount,0);
  assert.deepEqual(witnessed.state.events.slice(-2).map(e => e.type),['contact','rally-end']);
  assert.deepEqual(restoreShotSession(witnessed.checkpoint()).state,witnessed.state);
});

test('passive choices explain serve, team leave and elapsed-bounce constraints without scoring', () => {
  const session=createShotSession({mode:'singles',seed:13});
  assert.equal(session.options({action:'wait'}).unavailable[0].code,'no-incoming-flight');
  const serve=session.options({serveMethod:'volley'}).choices[0];
  assert.ok(session.commit(session.state.id,serve.id).ok);
  assert.equal(session.options({action:'leave',actor:'player3'}).unavailable[0].code,'team-leave');
  const wait=session.options({action:'wait'}).choices.find(c=>c.intent==='hold-through-bounce');
  assert.ok(session.commit(session.state.id,wait.id).ok);
  assert.equal(session.options({action:'wait'}).unavailable[0].code,'already-bounced');
  assert.deepEqual(session.state.score.points,{green:0,orange:0});
  assert.equal(session.state.phase,'live');
});
