// Regulation court geometry in the board's native feet coordinate system.

import { groundedSoleClearsServeV1 } from './generated-grounded-sole.js';

const freezePoint = point => Object.freeze({ x: point.x, y: point.y });
const line = (name, from, to) => Object.freeze({
    name,
    from: freezePoint(from),
    to: freezePoint(to),
    lineWidthFeet: 1 / 6
});

export const COURT_DIMENSIONS = Object.freeze({
    widthFeet: 20,
    lengthFeet: 44,
    kitchenDepthFeet: 7,
    nearKitchenLineY: 15,
    netY: 22,
    farKitchenLineY: 29,
    netCenterHeightFeet: 34 / 12,
    netSidelineHeightFeet: 36 / 12,
    lineWidthFeet: 1 / 6,
    ballDiameterMeters: 0.074
});

export const COURT_LINES = Object.freeze([
    line('near-baseline', { x: 0, y: 0 }, { x: 20, y: 0 }),
    line('far-baseline', { x: 0, y: 44 }, { x: 20, y: 44 }),
    line('left-sideline', { x: 0, y: 0 }, { x: 0, y: 44 }),
    line('right-sideline', { x: 20, y: 0 }, { x: 20, y: 44 }),
    line('near-kitchen-line', { x: 0, y: 15 }, { x: 20, y: 15 }),
    line('far-kitchen-line', { x: 0, y: 29 }, { x: 20, y: 29 }),
    line('near-centerline', { x: 10, y: 0 }, { x: 10, y: 15 }),
    line('far-centerline', { x: 10, y: 29 }, { x: 10, y: 44 })
]);

export function isFiniteBoardPoint(point) {
    return Boolean(point && Number.isFinite(point.x) && Number.isFinite(point.y));
}

export function isOnCourt(point) {
    return isFiniteBoardPoint(point) && point.x >= 0 && point.x <= COURT_DIMENSIONS.widthFeet &&
        point.y >= 0 && point.y <= COURT_DIMENSIONS.lengthFeet;
}

// Non-volley-zone lines are part of the non-volley zone.
export function isInNonVolleyZone(point) {
    return isFiniteBoardPoint(point) && point.x >= 0 && point.x <= COURT_DIMENSIONS.widthFeet &&
        point.y >= COURT_DIMENSIONS.nearKitchenLineY && point.y <= COURT_DIMENSIONS.farKitchenLineY;
}

export function serviceBoxForServer(serverPoint) {
    if (!isFiniteBoardPoint(serverPoint)) throw new TypeError('A finite server point is required.');
    const servesTowardFarEnd = serverPoint.y < COURT_DIMENSIONS.netY;
    const targetIsLeft = serverPoint.x > COURT_DIMENSIONS.widthFeet / 2;
    return Object.freeze({
        minX: targetIsLeft ? 0 : COURT_DIMENSIONS.widthFeet / 2,
        maxX: targetIsLeft ? COURT_DIMENSIONS.widthFeet / 2 : COURT_DIMENSIONS.widthFeet,
        minY: servesTowardFarEnd ? COURT_DIMENSIONS.farKitchenLineY : 0,
        maxY: servesTowardFarEnd ? COURT_DIMENSIONS.lengthFeet : COURT_DIMENSIONS.nearKitchenLineY
    });
}

export function isInServiceBox(point, box) {
    return isFiniteBoardPoint(point) && point.x >= box.minX && point.x <= box.maxX &&
        point.y >= box.minY && point.y <= box.maxY;
}


// Court dimensions refer to the outside edges of the painted lines. The ball's
// ground contact is one point. A serve excludes the entire closed NVZ.
export function classifyLanding({ point, hitterTeam, serveBox = null }) {
    if (!isFiniteBoardPoint(point) || !['green','orange'].includes(hitterTeam))
        throw new TypeError('Landing requires a finite point and a known hitter end.');
    if (point.y < 0 || point.y > COURT_DIMENSIONS.lengthFeet)
        return { reason: 'long', ruleRef: serveBox ? '7.E.1' : '10.C.1' };
    if (point.x < 0 || point.x > COURT_DIMENSIONS.widthFeet)
        return { reason: 'wide', ruleRef: serveBox ? '7.E.1' : '10.C.1' };
    if (serveBox && isInNonVolleyZone(point)) return { reason: 'serve-target', ruleRef: '7.E.2' };
    if (hitterTeam === 'green' ? point.y <= COURT_DIMENSIONS.netY : point.y >= COURT_DIMENSIONS.netY)
        return serveBox ? { reason: 'serve-target', ruleRef: '7.E.1' } : { reason: 'own-side-landing', ruleRef: '10.C.2' };
    if (serveBox && !isInServiceBox(point, serveBox)) return { reason: 'serve-target', ruleRef: '7.E.1' };
    return null;
}

// The outside post is a permanent object. In-court net supports have
// different rulings before and after an otherwise successful crossing.
export function netSupportRuling(kind, serve = false) {
    const rules = { post: serve ? '7.E.3' : '10.C.4', 'net-gap': '13.D.1', 'under-net': '13.E.1',
        'support-before-crossing': '13.B.1', 'support-after-crossing': serve ? '13.B.1' : '13.B.2' };
    if (!Object.hasOwn(rules, kind)) return null;
    return { reason: kind, ruleRef: rules[kind], disposition: !serve && kind === 'support-after-crossing' ? 'replay' : 'fault' };
}


export function isLegalServeFoot(foot, team, receivingBox, footprintModel) {
    if (!isFiniteBoardPoint(foot)) return false;
    const near = team === 'green', low = receivingBox.minX === 0 ? 10 : 0;
    if (footprintModel === 'generated-grounded-sole-v1') {
        const court = near === (low === 0) ? 'right' : 'left';
        return groundedSoleClearsServeV1(foot, {team, court});
    }
    return (near ? foot.y < 0 : foot.y > 44) && foot.x >= low && foot.x <= low + 10;
}

// Plausibility bound for an explicit observation of two standing players
// touching. Being inside this span alone never establishes player contact.
export const PARTNER_CONTACT_SPAN_FEET = 4;

// Rule 13.F.1 requires the entire ball to cross the vertical plane. The
// wind/backspin exception needs an observed return crossing (13.I.2),
// which the constant-gravity, flat-flight model does not generate.
export function ballEntirelyInOwnEnd(point,team) {
    if (!isFiniteBoardPoint(point) || !['green','orange'].includes(team)) return false;
    const radiusFeet=COURT_DIMENSIONS.ballDiameterMeters/.3048/2;
    return (team==='green' ? COURT_DIMENSIONS.netY-point.y : point.y-COURT_DIMENSIONS.netY) >= radiusFeet-1e-12;
}
