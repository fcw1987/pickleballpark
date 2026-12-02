// Traditional side-out scoring for a single standing singles or doubles game.
// The rally adjudicator supplies a confirmed fault before this module changes service.
import { oppositeTeam } from './rally-state.js';

const teams = ['green', 'orange'];

function partner(players, id) {
    return Object.keys(players).find(other => other !== id && players[other].team === players[id].team);
}

function winsGame(score, team) {
    return score.points[team] >= score.target &&
        score.points[team] - score.points[oppositeTeam(team)] >= score.winBy;
}

export function initialScore(input, players, service, mode) {
    const supplied = input ?? {};
    if (supplied.system !== undefined && supplied.system !== 'side-out') {
        throw new TypeError('Only standard side-out scoring is supported.');
    }
    const points = { green: 0, orange: 0, ...supplied.points };
    for (const team of teams) {
        if (!Number.isSafeInteger(points[team]) || points[team] < 0) {
            throw new TypeError('Score must use nonnegative safe integers.');
        }
    }
    const target = supplied.target ?? 11, winBy = supplied.winBy ?? 2;
    if (!Number.isSafeInteger(target) || target < 1 || !Number.isSafeInteger(winBy) || winBy < 1) {
        throw new TypeError('Choose a positive game target and win margin.');
    }
    const serverNumber = supplied.serverNumber ?? (mode === 'singles' ? 1 : 2);
    if (serverNumber !== 1 && (mode !== 'doubles' || serverNumber !== 2)) {
        throw new TypeError('Invalid server number.');
    }
    if (mode === 'singles' && supplied.points &&
        service.court !== (points[service.servingTeam] % 2 ? 'left' : 'right')) {
        throw new TypeError('Singles service court must match the serving score.');
    }
    const right = {};
    for (const id of [service.server, service.receiver]) {
        const team = players[id].team;
        right[team] = mode === 'singles' || service.court === 'right' ? id : partner(players, id);
        if (supplied.right && supplied.right[team] !== right[team]) {
            throw new TypeError('Service roles disagree with the supplied court assignments.');
        }
    }
    const score = { system: 'side-out', points, serverNumber, right, target, winBy, gameWinner: null };
    if (supplied.gameWinner != null || teams.some(team => winsGame(score, team))) {
        throw new TypeError('A completed game cannot start another rally.');
    }
    return score;
}

export function scoreResult(state, result) {
    const score = structuredClone(state.score);
    const service = { ...state.service };
    if (score.gameWinner) return { score, service: null, pointsAwarded: 0 };
    if (result?.disposition !== 'fault' || !teams.includes(result.winner) ||
        result.faultingTeam !== oppositeTeam(result.winner)) {
        return { score, service, pointsAwarded: 0 };
    }

    const serving = service.servingTeam, singles = state.mode === 'singles';
    const playerAt = (team, court) => singles || court === 'right' ?
        score.right[team] : partner(state.players, score.right[team]);
    const pointsAwarded = Number(serving === result.winner);
    if (pointsAwarded) {
        if (!Number.isSafeInteger(score.points[serving] + 1)) throw new RangeError('Score exceeds supported precision.');
        score.points[serving]++;
        if (winsGame(score, serving)) {
            score.gameWinner = serving;
            return { score, service: null, pointsAwarded };
        }
        if (!singles) score.right[serving] = partner(state.players, score.right[serving]);
        service.court = service.court === 'right' ? 'left' : 'right';
    } else if (!singles && score.serverNumber === 1) {
        score.serverNumber = 2;
        service.server = partner(state.players, service.server);
        service.court = service.server === score.right[serving] ? 'right' : 'left';
    } else {
        service.servingTeam = oppositeTeam(serving);
        score.serverNumber = 1;
        service.court = singles && score.points[service.servingTeam] % 2 ? 'left' : 'right';
        service.server = playerAt(service.servingTeam, service.court);
    }
    service.receiver = playerAt(oppositeTeam(service.servingTeam), service.court);
    return { score, service, pointsAwarded };
}
