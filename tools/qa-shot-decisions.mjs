// Run with Node 24 from the checkout: node tools/qa-shot-decisions.mjs
import assert from 'node:assert/strict';
import { createShotSession, restoreShotSession } from '../rally-shot-session.js';
import { solveFlightV2 } from '../play-physics-v2.js';
import { groundedSoleClearsNVZV1 } from '../generated-grounded-sole.js';

function close(a, b) {
  assert.ok(Math.abs(a - b) < 1e-7, `expected ${a} to match ${b}`);
}

function checkStrike(choice, state, incoming) {
  const planned = solveFlightV2(choice.flightInput);
  assert.equal(planned.obstruction, null);
  close(planned.landing.x, choice.target.x);
  close(planned.landing.y, choice.target.y);
  assert.ok(state.activeIds.includes(choice.actor));
  if (incoming) {
    const t = choice.contactTime - state.launchTime;
    const sample = incoming.sampleBoard(t);
    for (const axis of ['x', 'y', 'heightFeet']) close(choice.contact[axis], sample[axis]);
    assert.ok(t < incoming.totalDuration);
    assert.equal(t > incoming.firstLandingTime, choice.contactMode === 'bounced');
  }
  if (choice.contactMode === 'volley') assert.ok(choice.feet.every(groundedSoleClearsNVZV1));
}

function runPoint(mode, seed, stats) {
  const near = seed % 2 === 0;
  const session = createShotSession({mode, seed, service:{
    server:near ? 'player1' : 'player3', receiver:near ? 'player3' : 'player1',
    court:(seed >> 1) % 2 === 0 ? 'right' : 'left'
  }});
  stats.sessions++;
  for (let depth = 0; depth < 6; depth++) {
    const old = session.state;
    const incoming = old.flightInput && solveFlightV2(old.flightInput);
    const request = depth === 0 ? {serveMethod:seed % 3 === 0 ? 'drop' : 'volley'} : depth === 1 ? {family:'return'} : {};
    const menu = session.options(request);
    stats.previews++;
    assert.equal(session.state, old);
    assert.deepEqual(menu, session.options(request));
    const strikes = menu.choices.filter(c => c.action === 'serve' || c.action === 'strike');
    for (const choice of strikes) checkStrike(choice, old, incoming);
    stats.witnesses += strikes.length;
    if (!strikes.length) break;
    const choice = strikes[(seed + 3 * depth) % strikes.length];
    assert.equal(session.commit(old.id, choice.id, request).ok, true);
    const next = session.state;
    assert.deepEqual(next.history.slice(0, -1), old.history);
    assert.equal(next.executionCount, old.executionCount + 1);
    assert.equal(next.lastHitter, choice.actor);
    if (depth) {
      assert.notEqual(next.players[choice.actor].team, old.players[old.lastHitter].team);
      stats.replies++;
    } else {
      stats.serves++;
    }
    assert.equal(session.commit(old.id, choice.id).ok, false);
    assert.equal(session.state, next);
    if (depth === 2 || depth === 4) {
      assert.deepEqual(restoreShotSession(session.checkpoint()).state, next);
      stats.restores++;
    }
  }
  const before = session.state, request = {action:'leave'};
  const leave = session.options(request).choices.find(c => c.action === 'leave');
  assert.ok(leave);
  assert.equal(session.commit(before.id, leave.id, request).ok, true);
  assert.equal(session.state.executionCount, before.executionCount);
  const reason = session.state.result.reason;
  stats.ends[reason] = (stats.ends[reason] ?? 0) + 1;
}

function runMirror(mode, seed, rotate, mirror) {
  const points = [[7,14], [16,13.75], [7.8,29.95], [16,30.25]];
  const transform = ({x, y, ...rest}) => ({...rest, x:rotate !== mirror ? 20 - x : x, y:rotate ? 44 - y : y});
  const id = index => 'player' + ((index + (rotate ? 2 : 0)) % 4 + 1);
  const players = {};
  for (const [index, [x,y]] of points.entries()) {
    if (mode === 'singles' && index % 2) continue;
    const actor = id(index);
    players[actor] = {team:['player1','player2'].includes(actor) ? 'green' : 'orange',
      handedness:mirror ? 'left' : 'right', position:transform({x,y})};
  }
  const session = createShotSession({seed, mode, players, opening:'midrally', contactCount:5,
    lastHitter:id(0), flightInput:{family:'volley', from:transform({x:7, y:14, heightFeet:4.3}),
      target:transform({x:7, y:35}), physics:{apexFeet:4.3}}});
  const request = {actor:id(2), intent:'block', contactMode:'volley', target:transform({x:7, y:6}), strokeSide:'backhand'};
  const [shot] = session.options(request).choices;
  assert.ok(shot);
  assert.equal(session.commit(session.state.id, shot.id, request).ok, true);
  const {target} = session.state.flightInput;
  return {quality:session.state.history.at(-1).execution.quality,
    values:[shot.contactTime, shot.travelFeet, shot.measured.launchSpeedMph, shot.contact.heightFeet,
      ...[shot.contact,shot.stance,target].flatMap(p => [transform(p).x,transform(p).y])]};
}

const stats = {sessions:0, previews:0, witnesses:0, serves:0, replies:0, restores:0, ends:{}, symmetryRuns:0};
for (const mode of ['singles','doubles']) for (let seed = 0; seed < 16; seed++) {
  runPoint(mode, seed, stats);
  let reference;
  for (const rotate of [false,true]) for (const mirror of [false,true]) {
    const actual = runMirror(mode, seed, rotate, mirror);
    reference ??= actual;
    assert.equal(actual.quality, reference.quality);
    actual.values.forEach((value, i) => close(value, reference.values[i]));
    stats.symmetryRuns++;
  }
}
console.log(stats);
