// Continuous torso proxy shared by live decisions and authored Model 2.
// Positions are in board feet, times in absolute seconds. Actor routes must
// supply each phase boundary of their piecewise quadratic movement.
import { PHYSICS_V2 } from './play-physics-v2.js';

export const EVENT_TIME_EPSILON = 1e-9;
const radius = PHYSICS_V2.ballRadiusFeet;
const torsoRadius = .6 + radius;
const tolerance = 1e-11;
const evaluate = (coefficients, x) => coefficients.reduceRight((sum, value) => sum*x + value, 0);

// Between consecutive derivative roots a polynomial is monotone. Including
// extrema themselves catches a tangent even if no fixed time sample hits it.
function roots(coefficients) {
    const c = [...coefficients];
    while (c.length > 1 && Math.abs(c.at(-1)) < 1e-14) c.pop();
    if (c.length === 1) return [];
    if (c.length === 2) {
        const t = -c[0]/c[1];
        return t >= 0 && t <= 1 ? [t] : [];
    }
    const cuts = [0, ...roots(c.slice(1).map((v,i) => v*(i+1))), 1].sort((a,b) => a-b);
    const answer = [];
    for (const t of cuts) if (Math.abs(evaluate(c,t)) < tolerance) answer.push(t);
    for (let i=1; i<cuts.length; i++) {
        let lo=cuts[i-1], hi=cuts[i];
        const lower=evaluate(c,lo);
        if (lower*evaluate(c,hi) >= 0) continue;
        for (let j=0; j<50; j++) {
            const mid=(lo+hi)/2;
            if ((evaluate(c,mid)>0) === (lower>0)) lo=mid;
            else hi=mid;
        }
        answer.push((lo+hi)/2);
    }
    return answer;
}

function quadratic(start, middle, end) {
    const a=2*(end+start-2*middle);
    return [start,end-start-a,a];
}

export function firstTorsoContact(flight, {launchTime, startTime, endTime, positionAt,
    routeBreaks=[], ignoreInitialContact=false}) {
    startTime=Math.max(startTime,launchTime);
    endTime=Math.min(endTime,launchTime+flight.totalDuration);
    if (endTime<startTime) return null;
    const breaks=[...new Set([startTime, ...routeBreaks,
        ...flight.stages.map(s=>launchTime+s.endTime), endTime]
        .filter(t=>Number.isFinite(t) && t>=startTime && t<=endTime))].sort((a,b)=>a-b);
    let cleared=!ignoreInitialContact;
    function inspect(t) {
        const ball=flight.sampleBoard(t-launchTime), actor=positionAt(t);
        const hit=ball.heightFeet+radius>=.7-tolerance && ball.heightFeet-radius<=5.5+tolerance &&
            Math.hypot(ball.x-actor.x,ball.y-actor.y)<=torsoRadius+tolerance;
        if (!hit) cleared=true;
        return hit && cleared;
    }
    if (inspect(startTime)) return startTime;
    for(let i=1;i<breaks.length;i++) {
        const begin=breaks[i-1], end=breaks[i], span=end-begin;
        const samples=[begin,(begin+end)/2,end].map(t=>{
            const b=flight.sampleBoard(t-launchTime), p=positionAt(t);
            return {x:b.x-p.x,y:b.y-p.y,h:b.heightFeet};
        });
        const poly=key=>quadratic(...samples.map(s=>s[key]));
        const x=poly('x'), y=poly('y'), h=poly('h');
        const squared=[-(torsoRadius**2),0,0,0,0];
        for(let j=0;j<3;j++) for(let k=0;k<3;k++) squared[j+k]+=x[j]*x[k]+y[j]*y[k];
        const cuts=[0,1,...roots(squared),...roots([h[0]+radius-.7,h[1],h[2]]),
            ...roots([h[0]-radius-5.5,h[1],h[2]])].sort((a,b)=>a-b);
        for(let j=0;j<cuts.length;j++) {
            const at=begin+span*cuts[j];
            if(inspect(at)) return at;
            if(j+1<cuts.length && inspect(begin+span*(cuts[j]+cuts[j+1])/2)) return at;
        }
    }
    return null;
}
