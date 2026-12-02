import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultFeetAtV1, GENERATED_DEFAULT_FOOT_STATE_V1 } from '../generated-foot-state.js';
import { groundedSoleBoundsV1, groundedSoleClearsNVZV1 } from '../generated-grounded-sole.js';
import { solveFlightV2 } from '../play-physics-v2.js';
import { listShotOptions } from '../rally-shot-options.js';

const point = ([x, y]) => ({ x, y });
const nearly = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-7, `${actual} differs from ${expected}`);

function fixture(positions, flightInput, extra = {}) {
  const players = Object.fromEntries(positions.map((position, i) => [`player${i + 1}`, {
    team: i < 2 ? 'green' : 'orange', style: 'advanced', handedness: 'right', position: point(position)
  }]));
  const footState = Object.fromEntries(Object.entries(players).map(([id, player]) => {
    const feet = defaultFeetAtV1(player.position, GENERATED_DEFAULT_FOOT_STATE_V1);
    return [id, { feet, establishedOutsideNVZ: feet.every(groundedSoleClearsNVZV1) }];
  }));
  return {
    id: 'options-fixture', time: 4, launchTime: 4, mode: 'doubles', phase: 'live', opening: 'midrally',
    contactCount: 3, lastHitter: 'player3', players, activeIds: Object.keys(players), footState, flightInput,
    service: { server: 'player1', receiver: 'player3', servingTeam: 'green', court: 'right', courtConvention: 'server-perspective-v1' },
    ...extra
  };
}

function witness(state, request) {
  const found = listShotOptions(state, request);
  assert.ok(found.choices.length, `${JSON.stringify(request)}: ${JSON.stringify(found.unavailable)}`);
  const q = found.choices[0];
  if (state.phase === 'live') {
    const sample = solveFlightV2(state.flightInput).sampleBoard(q.contactTime - state.launchTime);
    for (const axis of ['x', 'y', 'heightFeet']) nearly(sample[axis], q.contact[axis]);
    assert.equal(sample.bounced, q.contactMode === 'bounced');
  }
  const outgoing = solveFlightV2(q.flightInput);
  assert.equal(outgoing.obstruction, null);
  for (const axis of ['x', 'y', 'heightFeet']) nearly(outgoing.from[axis], q.contact[axis]);
  nearly(outgoing.landing.x, q.target.x);
  nearly(outgoing.landing.y, q.target.y);
  return q;
}

const seed13 = {
  positions: [[5.762664114, -.793751194], [15, -1], [14.287743301, 32.170058734], [4.702065036, 29.78929064]],
  from: { x: 7.500247407273224, y: -.32385301407085354, heightFeet: 3.0236773431920434 },
  target: { x: 14.018362097, y: 33.23304052 }
};

for (const rotate of [false, true]) for (const mirror of [false, true]) {
  test(`seed 13 third-shot drive permits a defensive lob (rotate=${rotate}, mirror=${mirror})`, () => {
    const transform = p => ({ ...p, x: rotate !== mirror ? 20 - p.x : p.x, y: rotate ? 44 - p.y : p.y });
    let positions = seed13.positions.map(coords => {
      const p = transform(point(coords));
      return [p.x, p.y];
    });
    if (rotate) positions = [...positions.slice(2), ...positions.slice(0, 2)];
    const state = fixture(positions, {
      family: 'drive', intent: 'drive', from: transform(seed13.from), target: transform(seed13.target),
      physics: { launchVerticalFeetPerSecond: 9.681785533 }, pace: 'firm', arc: 'low', quality: 'neutral'
    }, { lastHitter: rotate ? 'player3' : 'player1' });
    if (mirror) for (const player of Object.values(state.players)) player.handedness = 'left';
    const request = { actor: rotate ? 'player1' : 'player3', intent: 'lob', contactMode: 'volley', target: transform({ x: 8, y: 4 }) };
    const before = structuredClone(state);
    const q = witness(state, request);
    assert.equal(q.actor, request.actor);
    assert.equal(q.intent, 'lob');
    assert.ok(q.feet.every(groundedSoleClearsNVZV1));
    assert.ok(solveFlightV2(q.flightInput).metadata.apexFeet >= 15);
    const repeat = witness(state, request);
    assert.deepEqual(repeat, q);
    assert.deepEqual(state, before);
  });
}

const servePositions = [[5, -1], [15, -1], [15, 45], [5, 29.8]];
test('the designated server may hit the diagonal corner; the kitchen line and wrong server are explained', () => {
  const state = fixture(servePositions, null, { phase: 'serve', opening: 'serve', contactCount: 0, lastHitter: null });
  witness(state, { actor: 'player1', intent: 'serve', target: { x: 20, y: 44 } });
  for (const request of [{ actor: 'player2' }, { target: { x: 15, y: 29 } }, { target: { x: 5, y: 41 } }]) {
    const { choices, unavailable } = listShotOptions(state, { intent: 'serve', ...request });
    assert.equal(choices.length, 0, JSON.stringify(request));
    assert.ok(unavailable.some(reason => typeof reason.code === 'string' && reason.message));
  }
});

test('volley-serve contact is bounded by the modeled waist and drop preparation is independently realized', () => {
  const config = { phase: 'serve', opening: 'serve', contactCount: 0, lastHitter: null };
  const high = fixture(servePositions, null, { ...config, serveContact: { x: 4.2, y: 0, heightFeet: 6 } });
  assert.equal(listShotOptions(high, { serveMethod: 'volley' }).choices.length, 0);
  const ordinary = fixture(servePositions, null, config);
  const q = witness(ordinary, { serveMethod: 'drop' });
  assert.equal(q.serveMethod, 'drop');
  assert.ok(q.contactTime > ordinary.time);
});

function kitchen(intent) {
  const start = intent === 'erne' ? [2, 32] : [7, 30];
  const target = intent === 'erne' ? [-1.5, 17] : intent === 'around-the-post' ? [.1, 20] : [2, 16];
  return fixture([[.5, 14.25], [15, 14.25], start, [15, 29.75]], {
    family: 'dink', intent: 'dink', from: { ...point(start), heightFeet: 2.5 }, target: point(target),
    physics: { apexFeet: 6 }, arc: 'high', quality: 'neutral', pace: 'soft'
  });
}

test('an Erne witness has both planted soles entirely outside the sideline', () => {
  const q = witness(kitchen('erne'), { actor: 'player1', intent: 'erne', contactMode: 'volley' });
  assert.ok(q.feet.every(foot => groundedSoleBoundsV1(foot).maxX < 0));
});

test('an around-the-post witness actually crosses the net plane outside the post', () => {
  const q = witness(kitchen('around-the-post'), { actor: 'player1', intent: 'around-the-post' });
  assert.ok(solveFlightV2(q.flightInput).events.some(e => e.type === 'net-crossing' && e.aroundPost));
});

test('a bounced attack is a groundstroke and soft/firm dinks change actual pace at fixed contact and target', () => {
  const state = kitchen('dink');
  const attack = witness(state, { actor: 'player1', intent: 'speed-up', contactMode: 'bounced' });
  assert.equal(attack.family, 'drive');
  const request = { actor: 'player1', intent: 'dink', contactMode: 'bounced', target: { x: 12, y: 27 } };
  const soft = witness(state, { ...request, pace: 'soft' });
  const hard = witness(state, { ...request, contactTime: soft.contactTime, strokeSide: soft.strokeSide, pace: 'firm' });
  const softSpeed = solveFlightV2(soft.flightInput).launchSpeedMph;
  assert.ok(solveFlightV2(hard.flightInput).launchSpeedMph > softSpeed, 'fixed-geometry firm launch must outrun the soft launch');
  const literalVolley = listShotOptions(state, { actor: 'player1', family: 'volley', intent: 'volley', contactMode: 'bounced' });
  assert.equal(literalVolley.choices.length, 0);
});

test('an exact emergency retrieval must reach a live incoming contact before the second bounce', () => {
  const state = kitchen('dink');
  const q = witness(state, { actor: 'player1', intent: 'emergency-retrieval', contactMode: 'bounced' });
  const end = state.launchTime + solveFlightV2(state.flightInput).secondBounceTime;
  assert.ok(q.contactTime < end);
  assert.equal(listShotOptions(state, { actor: q.actor, intent: q.intent, contactTime: end }).choices.length, 0);
});

test('serve lane, depth and arc select distinct legal flights, while the upward serve tangent belongs to the paddle', () => {
  for (const team of ['green', 'orange']) for (const court of ['left', 'right']) {
    const near = team === 'green', leftBox = near !== (court === 'right');
    const x = leftBox ? 15 : 5, server = near ? 'player1' : 'player3', receiver = near ? 'player3' : 'player1';
    const green = [near ? [x,-1] : [20-x,2], [near ? 20-x : x,near ? -1 : 14]];
    const orange = [near ? [20-x,42] : [x,45], [near ? x : 20-x,near ? 30 : 45]];
    const state = fixture([...green,...orange], null, { phase:'serve',opening:'serve',contactCount:0,lastHitter:null,
      service:{server,receiver,servingTeam:team,court,courtConvention:'server-perspective-v1'} });
    const request = {actor:server, serveMethod:'volley', strokeSide:'forehand'};
    const tee = witness(state, {...request,placement:'tee'}), wide = witness(state, {...request,placement:'wide'});
    assert.ok(Math.abs(wide.target.x-10)>Math.abs(tee.target.x-10));
    assert.equal(Math.sign(tee.target.x-10),Math.sign(wide.target.x-10));
    const short = witness(state, {...request,placement:'short'});
    assert.ok(Math.abs(short.target.y-22)<Math.abs(tee.target.y-22));
    const low = witness(state, {...request,arc:'low'}), high = witness(state, {...request,arc:'high'});
    assert.ok(high.measured.apexFeet>low.measured.apexFeet+1);
    assert.equal(low.serveEvidence.upwardFeetPerSecond,high.serveEvidence.upwardFeetPerSecond);
    assert.ok(low.serveEvidence.upwardFeetPerSecond>0);
    assert.notEqual(low.serveEvidence.upwardFeetPerSecond,solveFlightV2(low.flightInput).stages[0].vy);
    assert.ok(low.serveEvidence.paddleHeadTopFeet<=low.serveEvidence.wristFeet);
    assert.ok(low.contact.heightFeet<=low.serveEvidence.supportedWaistFeet);
  }
});

test('named shot variations enforce their advertised wing and pace', () => {
  const state = kitchen('dink');
  assert.equal(witness(state, {actor:'player1',intent:'backhand-dink'}).strokeSide,'backhand');
  assert.equal(listShotOptions(state, {actor:'player1',intent:'backhand-dink',strokeSide:'forehand'}).choices.length,0);
  const fast = fixture([[7,14],[16,13.75],[7.8,29.95],[16,30.25]],
    {family:'volley',from:{x:7,y:14,heightFeet:4.3},target:{x:7,y:35},physics:{apexFeet:4.3}}, {lastHitter:'player1'});
  assert.equal(witness(fast, {actor:'player3',intent:'firm-volley'}).pace,'firm');
  assert.equal(listShotOptions(fast, {actor:'player3',intent:'firm-volley',pace:'soft'}).choices.length,0);
});

test('ATP interception on either end waits until the entire ball clears the plane', () => {
  for (const rotate of [false,true]) {
    const transform = ({x,y,...rest}) => ({...rest,x:rotate ? 20-x : x, y:rotate ? 44-y : y});
    const from = transform({x:-2,y:12,heightFeet:2.5}), target = transform({x:-2,y:32});
    const positions = [[-2,12],[10,2],[-2.9,23],[10,40]].map(([x,y]) => {
      const t = transform({x,y});
      return [t.x,t.y];
    });
    if (rotate) positions.push(...positions.splice(0,2));
    const state = fixture(positions, {family:'drive',from,target,physics:{apexFeet:3.3}},
      {lastHitter:rotate ? 'player3':'player1'});
    const actor = rotate ? 'player1':'player3', flight = solveFlightV2(state.flightInput);
    const query = distance => {
      const y = transform({x:0,y:22+distance}).y;
      return {actor, intent:'around-the-post', contactMode:'volley', target:transform({x:1,y:9}),
        contactTime:state.launchTime+(y-from.y)/flight.stages[0].vz};
    };
    const halfCrossed = listShotOptions(state,query(.05));
    assert.equal(halfCrossed.choices.length,0);
    assert.ok(halfCrossed.unavailable.some(r => r.ruleRef === '13.F.1'));
    witness(state,query(.122));
  }
});

test('both kitchen corners reject the serve under 7.E.2 and admit an ordinary rally landing', () => {
  const server = fixture(servePositions, null, {phase:'serve', opening:'serve', contactCount:0, lastHitter:null});
  const rally = kitchen('dink');
  for (const x of [0,20]) {
    const target = {x, y:29};
    const menu = listShotOptions(server, {target});
    assert.equal(menu.choices.length,0);
    assert.ok(menu.unavailable.some(r => r.code === 'serve-target' && r.ruleRef === '7.E.2'));
    witness(rally,{actor:'player1',intent:'drop',target});
  }
});
