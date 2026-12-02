import assert from 'node:assert/strict';
import test from 'node:test';
import { initialScore, scoreResult } from '../rally-shot-score.js';
import { createShotSession, restoreShotSession } from '../rally-shot-session.js';

const roster = {
    player1: {team: 'green'}, player2: {team: 'green'},
    player3: {team: 'orange'}, player4: {team: 'orange'}
};
const singles = {player1: roster.player1, player3: roster.player3};

function start(input, {mode = 'doubles', court = 'right'} = {}) {
    const players = mode === 'singles' ? singles : roster;
    const service = {server:'player1',receiver:'player3',servingTeam:'green',court,courtConvention:'server-perspective-v1'};
    return {mode,players,service,score:initialScore(input,players,service,mode)};
}
function play(state, winner) {
    const result = scoreResult(state,{disposition:'fault',reason:'second-bounce',winner,faultingTeam:winner==='green'?'orange':'green'});
    return {...state,...result};
}

test('doubles opens at zero-zero-two and serving winners retain service and change courts', () => {
    const state = start();
    const green = play(state,'green');
    assert.deepEqual(green.score.points,{green:1,orange:0});
    assert.equal(green.score.serverNumber,2);
    assert.deepEqual(green.service,{...state.service,server:'player1',receiver:'player4',court:'left'});
    assert.deepEqual(state.score.points,{green:0,orange:0});
    const orange = play(green,'orange');
    assert.equal(orange.pointsAwarded,0);
    assert.equal(orange.score.serverNumber,1);
    assert.deepEqual(orange.service,{...state.service,servingTeam:'orange',server:'player3',receiver:'player2'});
    assert.deepEqual(initialScore(orange.score,roster,orange.service,'doubles'),orange.score);
});

test('a lost first serve changes partner; losing that second serve changes team', () => {
    const state = start({points:{green:6,orange:5},serverNumber:1},{court:'left'});
    const second = play(state,'orange');
    assert.deepEqual(second.score.points,state.score.points);
    assert.equal(second.score.serverNumber,2);
    assert.deepEqual(second.service,{...state.service,server:'player2',receiver:'player4',court:'right'});
    const sideOut = play(second,'orange');
    assert.deepEqual(sideOut.score.points,state.score.points);
    assert.equal(sideOut.score.serverNumber,1);
    assert.deepEqual(sideOut.service,{...second.service,server:'player4',receiver:'player2',servingTeam:'orange'});
});

test('singles uses the serving player’s score for court on serve and side out', () => {
    const state = start({points:{green:3,orange:5}},{mode:'singles',court:'left'});
    const green = play(state,'green');
    assert.equal(green.pointsAwarded,1);
    assert.equal(green.service.court,'right');
    const orange = play(green,'orange');
    assert.equal(orange.service.court,'left');
    assert.equal(orange.score.serverNumber,1);
    assert.equal(orange.service.server,'player3');
    assert.equal(orange.service.receiver,'player1');
    assert.deepEqual(orange.score.points,{green:4,orange:5});
    assert.throws(() => start({points:{green:3,orange:4}},{mode:'singles'}),/service court/);
});

test('a win-by-two game has no next service after the point that wins it', () => {
    const tenAll = start({points:{green:10,orange:10},serverNumber:1});
    const elevenTen = play(tenAll,'green');
    assert.equal(elevenTen.score.gameWinner,null);
    const won = play(elevenTen,'green');
    assert.deepEqual(won.score.points,{green:12,orange:10});
    assert.equal(won.score.gameWinner,'green');
    assert.equal(won.service,null);
    assert.equal(play(won,'green').pointsAwarded,0);
    assert.throws(() => start({points:{green:12,orange:10}}),/completed game/);
});

test('previewing an impossible shot leaves game point live; observing the second bounce wins it once', () => {
    const session = createShotSession({opening:'midrally',contactCount:5,lastHitter:'player1',recovery:'hold',
        score:{points:{green:10,orange:8},serverNumber:1},
        flightInput:{from:{x:8,y:14,heightFeet:4.5},target:{x:8,y:41},family:'drive',physics:{apexFeet:6}}});
    const before = session.state;
    assert.equal(session.options({actor:'player1',family:'overhead'}).choices.length,0);
    assert.equal(session.state,before);
    const {stateId,choices} = session.options({action:'leave'});
    assert.ok(session.commit(stateId,choices[0].id).ok);
    assert.equal(session.state.result.reason,'second-bounce');
    assert.equal(session.state.result.pointsAwarded,1);
    assert.equal(session.state.result.nextService,null);
    assert.deepEqual(session.state.score.points,{green:11,orange:8});
    assert.equal(session.state.score.gameWinner,'green');
    const result = session.state;
    assert.equal(session.commit(stateId,choices[0].id).ok,false);
    assert.equal(session.state,result);
    assert.equal(session.options().choices.length,0);
    assert.deepEqual(restoreShotSession(session.checkpoint()).state,result);
});

test('unresolved play, replay, and inconsistent fault records retain both score and service', () => {
    const state = start({points:{green:9,orange:8},serverNumber:2});
    for (const result of [
        null, {disposition:'unresolved',winner:null}, {disposition:'replay'}, {disposition:'fault'},
        {disposition:'fault',winner:'green',faultingTeam:'green'}
    ]) {
        assert.deepEqual(scoreResult(state,result),{score:state.score,service:state.service,pointsAwarded:0});
    }
});
