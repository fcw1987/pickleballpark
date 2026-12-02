// Absolute rally time in seconds, board positions in feet. Routes begin at the
// current checkpoint. An action can never change a completed segment of play.
import { classifyLanding, netSupportRuling, PARTNER_CONTACT_SPAN_FEET } from './court-geometry.js';
import { receivingServiceBox, oppositeTeam } from './rally-state.js';
import { firstTorsoContact, EVENT_TIME_EPSILON } from './rally-body-contact.js';
import { generationDistanceBudgetV1 } from './generated-motion-limits.js';
import { groundedSoleClearsNVZV1 } from './generated-grounded-sole.js';

const EPS = EVENT_TIME_EPSILON;
const clamp = (v, low, high) => Math.max(low, Math.min(high, v));

export function positionOnRoute(position, route, time) {
    if (!route || time <= route.startTime) return position;
    if (time >= route.endTime) return route.to;
    const fraction = (time - route.startTime) / (route.endTime - route.startTime);
    const eased = fraction < .5 ? 2 * fraction ** 2 : 1 - 2 * (1 - fraction) ** 2;
    return {
        x: route.from.x + (route.to.x - route.from.x) * eased,
        y: route.from.y + (route.to.y - route.from.y) * eased
    };
}

export function routesForOption(state, choice) {
    const endTime = choice.contactTime;
    const routes = {};
    if (choice.actor && choice.stance) {
        routes[choice.actor] = { from: state.players[choice.actor].position, to: choice.stance,
            startTime: choice.routeStartTime ?? state.time, endTime: choice.arrivalTime ?? endTime };
    }
    if (!state.flightInput || state.recovery === 'hold' || endTime <= state.time + .12) return routes;
    if (state.opening === 'serve' && state.contactCount === 1) return routes;

    // Gentle recovery of the team that sent the incoming ball is a modeling
    // choice. Every route uses the same planted rest-to-rest motion budget.
    const hittingTeam = state.players[state.lastHitter].team;
    const advance = ['return', 'drop', 'reset', 'dink'].includes(state.flightInput.family);
    const duration = endTime - state.time - .12;
    const budget = Math.min(generationDistanceBudgetV1(duration), 4 * duration);
    const near = hittingTeam === 'green', direction = near ? 1 : -1, baseline = near ? 0 : 44;
    const wide = clamp((state.flightInput.target.x - 10) * .22, -1.7, 1.7);
    for (const id of state.activeIds) {
        const player = state.players[id], from = player.position;
        if (routes[id] || player.team !== hittingTeam) continue;
        const depth = advance ? 13.4 : clamp((from.y - baseline) * direction, 0, 13.4);
        const lane = state.activeIds.length === 2 || from.x === 10 ? 10 : from.x < 10 ? 5.5 : 14.5;
        const dx = lane + wide - from.x, dy = baseline + direction * depth - from.y;
        const fraction = Math.min(1, budget / (Math.hypot(dx, dy) || 1));
        const to = { x: from.x + dx * fraction, y: from.y + dy * fraction };
        routes[id] = { from, to, startTime: state.time + .12, endTime };
    }
    return routes;
}

function firstBodyTouch(state, flight, actor, until, route) {
    const from = state.players[actor].position;
    return firstTorsoContact(flight, {
        launchTime: state.launchTime, startTime: state.time, endTime: until,
        positionAt: time => positionOnRoute(from, route, time),
        routeBreaks: route ? [route.startTime, (route.startTime + route.endTime) / 2, route.endTime] : [],
        ignoreInitialContact: actor === state.lastHitter && state.time === state.launchTime
    });
}

function unresolved(time, physicalDeadTime = time, observedTime = time) {
    return { disposition: 'unresolved', reason: 'simultaneous-competing-events', ruleRef: null,
        faultingActor: null, faultingTeam: null, winner: null, time, physicalDeadTime, observedTime };
}

function groundedPartner(state, momentum) {
    const contact = momentum.partnerContact;
    if (!contact || contact.actor === momentum.actor || !state.activeIds.includes(contact.actor) ||
        state.players[contact.actor].team !== state.players[momentum.actor].team) return null;
    const [left, right] = momentum.feet, [otherLeft, otherRight] = contact.feet;
    const span = Math.hypot(left.x + right.x - otherLeft.x - otherRight.x,
        left.y + right.y - otherLeft.y - otherRight.y) / 2;
    return span <= PARTNER_CONTACT_SPAN_FEET && contact.feet.some(foot => !groundedSoleClearsNVZV1(foot)) ? contact : null;
}

export function includeMomentum(state, decision, until) {
    // 11.A.2 relates a subsequently observed unbalanced NVZ entry to the
    // originating volley. Evidence can outlive the ball's physical motion.
    const faults = (state.momentum ?? []).filter(m => m.balanced === false &&
        (m.feet.some(foot => !groundedSoleClearsNVZV1(foot)) || groundedPartner(state, m)));
    const cutoff = Math.min(decision?.physicalDeadTime ?? Infinity, ...faults.map(m => m.observedTime));
    if (cutoff > until + EPS) return decision;
    const liable = faults.filter(m => m.contactTime <= cutoff + EPS).sort((a,b) => a.contactTime - b.contactTime);
    if (!liable.length) return decision;
    const first = liable[0], faultingTeam = state.players[first.actor].team;
    const winner = oppositeTeam(faultingTeam);
    const simultaneous = liable.filter(m => Math.abs(m.contactTime - first.contactTime) <= EPS);
    const competingVolley = simultaneous.some(m => state.players[m.actor].team !== faultingTeam);
    const competingEvent = decision && Math.abs(decision.time - first.contactTime) <= EPS && decision.winner !== winner;
    if (competingVolley || competingEvent) {
        return unresolved(first.contactTime, cutoff, Math.max(cutoff, ...simultaneous.map(m => m.observedTime)));
    }
    const contact = groundedPartner(state, first);
    return { reason: 'nvz-momentum', ruleRef: '11.A.2', disposition: 'fault', time: first.contactTime,
        observedTime: first.observedTime, physicalDeadTime: cutoff, faultingTeam, faultingActor: first.actor, winner,
        ...(contact ? { partnerContact: contact } : {}) };
}

export function firstFlightDecision(state, flight, untilAbsoluteTime, routes = {}) {
    const hitter = state.lastHitter, team = state.players[hitter].team;
    const serve = state.opening === 'serve' && state.contactCount === 1 && state.flightInput.family === 'serve';
    const candidates = [];
    function add(time, reason, ruleRef, faultingTeam, faultingActor = null, extra = {}) {
        if (time < state.time - EPS || time > untilAbsoluteTime + EPS) return;
        candidates.push({ time, physicalDeadTime: time, observedTime: time, reason, ruleRef, faultingActor,
            faultingTeam, winner: oppositeTeam(faultingTeam), disposition: 'fault', ...extra });
    }

    if (flight.obstruction && flight.obstruction.kind !== 'net') {
        const ruling = netSupportRuling(flight.obstruction.kind, serve);
        if (ruling) {
            const fault = ruling.disposition === 'fault';
            add(state.launchTime + flight.obstruction.time, ruling.reason, ruling.ruleRef,
                fault ? team : null, fault ? hitter : null, ruling);
        }
    }
    const first = state.launchTime + flight.firstLandingTime;
    const serveBox = serve ? receivingServiceBox(state.service, flight.from) : null;
    const landingRule = classifyLanding({ point: flight.landing, hitterTeam: team, serveBox });
    if (flight.terminal || landingRule) {
        const reason = flight.terminal?.reason ?? landingRule.reason;
        add(first, reason, landingRule?.ruleRef ?? '10.C.2', team, hitter);
    }
    if (flight.secondBounceTime != null) {
        const receivingTeam = oppositeTeam(team);
        const receiver = serve ? state.service.receiver : state.mode === 'singles' ?
            state.activeIds.find(id => state.players[id].team === receivingTeam) : null;
        add(state.launchTime + flight.secondBounceTime, 'second-bounce', '10.B.1', receivingTeam, receiver);
    }

    const physicalEnd = Math.min(untilAbsoluteTime, state.launchTime + flight.totalDuration, ...candidates.map(c => c.time));
    for (const actor of state.activeIds) {
        const time = firstBodyTouch(state, flight, actor, physicalEnd, routes[actor]);
        if (time == null) continue;
        const struckTeam = state.players[actor].team;
        const servingContact = serve && struckTeam === team;
        const receivingContact = serve && struckTeam !== team && time < first - EPS;
        add(time, 'body', servingContact ? '7.E.4' : receivingContact ? '7.E.5' : '10.C.3',
            struckTeam, servingContact ? hitter : receivingContact ? state.service.receiver : actor, { struckActor: actor });
    }
    candidates.sort((a, b) => a.time - b.time);
    let decision = candidates[0] ?? null;
    if (decision && candidates.some(c => Math.abs(c.time - decision.time) <= EPS && c.winner !== decision.winner)) {
        decision = unresolved(decision.time);
    }
    return includeMomentum(state, decision, untilAbsoluteTime);
}
