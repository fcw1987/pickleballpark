import assert from 'node:assert/strict';
import test from 'node:test';
import { createShotSession, restoreShotSession } from '../rally-shot-session.js';
import { solveFlightV2 } from '../play-physics-v2.js';
import { generationDistanceBudgetV1 } from '../generated-motion-limits.js';

function play(session, request, matches = () => true) {
  const previous = session.state;
  const offered = session.options(request);
  const q = offered.choices.find(matches);
  assert.ok(q, `${JSON.stringify(request)}: ${JSON.stringify(offered.unavailable)}`);
  if (q.action === 'strike') {
    const contact = solveFlightV2(previous.flightInput).sampleBoard(q.contactTime - previous.launchTime);
    for (const axis of ['x', 'y', 'heightFeet']) assert.ok(Math.abs(contact[axis] - q.contact[axis]) < 1e-6);
    assert.equal(contact.bounced, q.contactMode === 'bounced');
  }
  const result = session.commit(offered.stateId, q.id, request);
  assert.ok(result.ok, JSON.stringify(result.reason));
  return q;
}

function servicePrefix(seed) {
  const s = createShotSession({ seed });
  play(s, { actor: 'player1', family: 'serve', serveMethod: 'volley' });
  assert.equal(s.options({ action: 'strike', actor: 'player4' }).choices.length, 0);
  assert.equal(s.options({ action: 'strike', contactMode: 'volley' }).choices.length, 0);
  play(s, { actor: 'player3', family: 'return', contactMode: 'bounced', target: { x: 5, y: 3 } });
  assert.equal(s.options({ action: 'strike', contactMode: 'volley' }).choices.length, 0);
  return s;
}

test('same serve and return can lead to drive/block/fifth-shot drop, a soft reset, or drop/bounced dink', () => {
  const s = servicePrefix(7);
  const softThird = restoreShotSession(s.checkpoint());
  assert.deepEqual(s.state, softThird.state);
  const prefix = s.state.events.filter(e => e.type === 'contact');
  play(s, { actor: 'player1', intent: 'drive', contactMode: 'bounced', target: { x: 6, y: 38 } });
  play(softThird, { actor: 'player1', intent: 'drop', contactMode: 'bounced', target: { x: 6, y: 27 } });
  assert.notDeepEqual(s.state.flightInput, softThird.state.flightInput);
  assert.deepEqual(softThird.state.events.filter(e => e.type === 'contact').slice(0, 2), prefix);

  const reset = restoreShotSession(s.checkpoint());
  play(reset, { actor: 'player4', intent: 'reset', contactMode: 'volley', target: { x: 5, y: 12.5 } });
  play(s, { actor: 'player4', intent: 'block', contactMode: 'volley' });
  assert.notDeepEqual(reset.state.flightInput.target, s.state.flightInput.target);
  assert.ok(reset.options({ action: 'strike', actor: 'player1', intent: 'drive' }).choices.length);

  const before = s.state;
  play(s, { actor: 'player2', intent: 'drop', contactMode: 'bounced', target: { x: 7, y: 27 } });
  const contacts = s.state.events.filter(e => e.type === 'contact');
  assert.deepEqual(contacts.map(e => e.actor), ['player1', 'player3', 'player1', 'player4', 'player2']);
  assert.deepEqual(contacts.map(e => e.intent), ['serve', 'return', 'drive', 'block', 'drop']);
  const recovery = s.state.history.at(-1).routes.player3;
  assert.deepEqual(recovery.from, before.players.player3.position);
  assert.deepEqual(recovery.to, s.state.players.player3.position);
  assert.ok(recovery.to.y < recovery.from.y && recovery.to.y >= 29);
  const distance = Math.hypot(recovery.to.x - recovery.from.x, recovery.to.y - recovery.from.y);
  assert.ok(distance <= generationDistanceBudgetV1(recovery.endTime - recovery.startTime) + 1e-7);

  play(softThird, { actor: 'player4', intent: 'dink', contactMode: 'bounced' });
  assert.deepEqual(softThird.state.events.filter(e => e.type === 'contact').map(e => e.intent), ['serve', 'return', 'drop', 'dink']);
});

const player = (team, x, y) => ({ team, handedness: 'right', position: { x, y } });
function lob({ defender = [4, 14], target, partner = null } = {}) {
  const players = { player1: player('green', ...defender), player3: player('orange', 7, 31) };
  if (partner) {
    players.player2 = player('green', ...partner);
    players.player4 = player('orange', 17, 30);
  }
  return createShotSession({
    seed: 13, mode: partner ? 'doubles' : 'singles', opening: 'midrally', contactCount: 4, lastHitter: 'player3', players,
    flightInput: { family: 'lob', from: { x: 7.6, y: 30, heightFeet: 2.5 }, target, physics: { apexFeet: 18 } }
  });
}

test('a shorter lob permits a reachable pre-bounce overhead in singles', () => {
  const s = lob({ defender: [5, 14], target: { x: 6, y: 13 } });
  const q = play(s, { actor: 'player1', contactMode: 'volley', intent: 'overhead' });
  assert.ok(q.contact.heightFeet >= 4.15);
  assert.ok(q.contact.y > q.stance.y);
  assert.equal(s.state.lastHitter, 'player1');
});

test('a deep lob needs a turn/run/bounce from the kitchen; a moving wait keeps the later retrieval live', () => {
  const s = lob({ target: { x: 14, y: 2 } });
  const origin = s.state;
  assert.equal(s.options({ action: 'strike', actor: 'player1', intent: 'overhead', contactMode: 'volley' }).choices.length, 0);
  const chase = play(s, { actor: 'player1', action: 'wait' }, q => q.intent === 'move-to-bounce');
  assert.ok(s.state.time > origin.time && s.state.players.player1.position.y < origin.players.player1.position.y);
  assert.equal(s.state.contactCount, origin.contactCount);
  assert.ok(s.state.events.some(e => e.type === 'bounce' && Math.abs(e.time - chase.contactTime) < 1e-7));
  const q = play(s, { actor: 'player1', action: 'strike', intent: 'drive', contactMode: 'bounced' });
  assert.ok(q.contactTime > chase.contactTime);
  assert.equal(s.state.contactCount, origin.contactCount + 1);
});

test('the deeper doubles partner can intercept a lob that the kitchen defender must let bounce', () => {
  const s = lob({ target: { x: 14, y: 2 }, partner: [17, 5] });
  const ground = restoreShotSession(s.checkpoint());
  assert.equal(s.options({ action: 'strike', actor: 'player1', intent: 'overhead', contactMode: 'volley' }).choices.length, 0);
  play(s, { actor: 'player2', intent: 'overhead', contactMode: 'volley' });
  play(ground, { actor: 'player1', intent: 'drive', contactMode: 'bounced' });
  assert.notEqual(s.state.lastHitter, ground.state.lastHitter);
  assert.ok(s.state.time < ground.state.time);
});

test('predicted-long lob permits either an overhead before landing or a leave, and no bounced contact', () => {
  const s = lob({ defender: [11, 0], target: { x: 14, y: -2 } });
  const noTouch = restoreShotSession(s.checkpoint());
  assert.equal(s.options({ action: 'strike', contactMode: 'bounced' }).choices.length, 0);
  play(s, { actor: 'player1', intent: 'overhead', contactMode: 'volley' });
  play(noTouch, { action: 'leave' });
  assert.equal(s.state.phase, 'live');
  assert.equal(noTouch.state.phase, 'terminal');
  assert.equal(noTouch.state.result.reason, 'long');
  assert.equal(noTouch.state.result.winner, 'green');
  assert.equal(noTouch.state.contactCount, 4);
});

for (const seed of [1, 7, 13]) {
  test(`ranked, unranked and wing-filtered previews leave delivery unchanged at seed ${seed}`, () => {
    const s = servicePrefix(seed);
    const other = restoreShotSession(s.checkpoint());
    const request = { action: 'strike', actor: 'player1', intent: 'drive', contactMode: 'bounced', target: { x: 6, y: 38 } };
    const ranked = s.options(request).choices;
    const unranked = s.options({ ...request, ranked: false }).choices;
    assert.ok(ranked.length);
    assert.deepEqual(ranked.map(q => q.id).sort(), unranked.map(q => q.id).sort());
    s.options({ ...request, strokeSide: 'backhand' });
    const selected = ranked[0];
    const repeated = other.options(request).choices.find(q => q.id === selected.id);
    assert.deepEqual(repeated, selected);
    assert.deepEqual(s.commit(s.state.id, selected.id, request), other.commit(other.state.id, selected.id, request));
    assert.deepEqual(s.state.history.at(-1).execution.deliveredTarget, s.state.flightInput.target);
    assert.deepEqual(s.state.history.at(-1).execution.nominalTarget, selected.target);
  });
}
