// Headless decisions on an immutable standing-play court. Checkpoints replay
// the observed commands and delivery draws; consulting a menu consumes neither.
import { listShotOptions } from './rally-shot-options.js';
import { firstFlightDecision, includeMomentum, positionOnRoute, routesForOption } from './rally-shot-events.js';
import { initialScore, scoreResult } from './rally-shot-score.js';
import { solveFlightV2, sampleFlightVelocityV2, PHYSICS_V2 } from './play-physics-v2.js';
import { documentSourceIdentity } from './rally-proposals.js';
import { createRallyRandomV1 } from './rally-random.js';
import { assessPressureV1, sampleExecutionV1 } from './rally-quality.js';
import { resolveStyle } from './rally-styles.js';
import { generationFlightCeilingMphV1 } from './rally-flight-planner.js';
import { generationDistanceBudgetV1 } from './generated-motion-limits.js';
import { defaultFeetAtV1, GENERATED_DEFAULT_FOOT_STATE_V1 } from './generated-foot-state.js';
import { groundedSoleClearsNVZV1 } from './generated-grounded-sole.js';
import { PARTNER_CONTACT_SPAN_FEET } from './court-geometry.js';
import { SERVICE_COURT_CONVENTION, RALLY_PLAYER_IDS, oppositeTeam } from './rally-state.js';

export const SHOT_SESSION_VERSION = 'park-shot-session-v1';
const EPS = 1e-9;
const teams = ['green', 'orange'];
const point = p => p && Number.isFinite(p.x) && Number.isFinite(p.y);
const xy = p => ({ x: p.x, y: p.y });
const distance = (a,b) => Math.hypot(a.x-b.x,a.y-b.y);
const center = ([a,b]) => ({x:(a.x+b.x)/2,y:(a.y+b.y)/2});

function requireValue(valid, message) {
    if (!valid) throw new TypeError(message);
}
function freeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.values(value).forEach(freeze);
        Object.freeze(value);
    }
    return value;
}

function initialState(config) {
    const mode = config.mode ?? 'doubles', seed = config.seed ?? 0;
    requireValue(['singles','doubles'].includes(mode), 'Select singles or doubles.');
    requireValue(Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff, 'Seed must be a uint32.');
    const activeIds = config.activeIds ?? (mode === 'singles' ? ['player1','player3'] : RALLY_PLAYER_IDS);
    requireValue(Array.isArray(activeIds) && activeIds.length === (mode === 'singles' ? 2 : 4) &&
        activeIds.every(id => RALLY_PLAYER_IDS.includes(id)) && new Set(activeIds).size === activeIds.length, 'Invalid active roster.');
    const players = {}, footState = {};
    for (const id of activeIds) {
        const input = config.players?.[id];
        if (config.players) requireValue(input, 'Each active player needs a profile.');
        const team = input?.team ?? (['player1','player2'].includes(id) ? 'green' : 'orange');
        const handedness = input?.handedness ?? 'right', style = input?.style ?? 'advanced';
        requireValue(teams.includes(team) && ['right','left'].includes(handedness), 'Invalid team or hand.');
        resolveStyle(style);
        players[id] = {team, handedness, style};
    }
    for (const team of teams) requireValue(activeIds.filter(id => players[id].team === team).length === activeIds.length/2, 'Unbalanced roster.');
    const server = config.service?.server ?? activeIds.find(id => players[id].team === 'green');
    const receiver = config.service?.receiver ?? activeIds.find(id => players[id].team !== players[server]?.team);
    requireValue(players[server] && players[receiver] && players[server].team !== players[receiver].team, 'Choose opposing active service roles.');
    const servingTeam = players[server].team;
    const scoringCourt = mode === 'singles' && config.score?.points?.[servingTeam] % 2 === 1 ? 'left' : 'right';
    const court = config.service?.court ?? scoringCourt;
    requireValue(['right','left'].includes(court), 'Invalid service court.');
    if (mode === 'singles' && config.score?.points) requireValue(court === scoringCourt, 'Singles service court must match the serving score.');
    const service = {server, receiver, servingTeam, court, courtConvention:SERVICE_COURT_CONVENTION};
    const near = servingTeam === 'green', sx = near === (court === 'right') ? 5 : 15;
    for (const id of activeIds) {
        const serving = players[id].team === servingTeam;
        const position = config.players?.[id]?.position ?? {
            x:id === server || !serving && id !== receiver ? sx : 20-sx,
            y:serving ? (near ? -1 : 45) : id === receiver ? (near ? 42 : 2) : (near ? 30 : 14)
        };
        requireValue(point(position) && position.x >= -8 && position.x <= 28 && position.y >= -8 && position.y <= 52, 'Player position outside modeled apron.');
        players[id].position = xy(position);
        const given = config.footState?.[id];
        requireValue(!given || typeof given.establishedOutsideNVZ === 'boolean', 'Foot history must declare whether both feet re-established.');
        const feet = given?.feet ?? defaultFeetAtV1(position,GENERATED_DEFAULT_FOOT_STATE_V1);
        requireValue(feet.length === 2 && feet.every(point) && distance(center(feet),position) < 1e-6, 'Foot evidence must agree with player position.');
        footState[id] = {feet:feet.map(xy), establishedOutsideNVZ:feet.every(groundedSoleClearsNVZV1) && (given?.establishedOutsideNVZ ?? true)};
    }
    const flightInput = config.flightInput ? structuredClone(config.flightInput) : null;
    const launchTime = config.launchTime ?? 0, time = config.time ?? launchTime;
    const opening = config.opening ?? 'serve', contactCount = config.contactCount ?? (flightInput ? 1 : 0);
    const lastHitter = config.lastHitter ?? null;
    requireValue(['serve','midrally'].includes(opening) && Number.isSafeInteger(contactCount) && contactCount >= 0, 'Invalid rally phase.');
    requireValue(Number.isFinite(launchTime) && launchTime >= 0 && time === launchTime, 'Start at launch. Use restoreShotSession to resume observed play.');
    if (flightInput) {
        const flight = solveFlightV2(flightInput);
        requireValue(players[lastHitter] && contactCount > 0 && flight.totalDuration > 0, 'A live flight requires an active hitter.');
        if (opening === 'serve' && contactCount <= 2)
            requireValue(lastHitter === (contactCount === 1 ? server : receiver) && (contactCount === 1) === (flightInput.family === 'serve'), 'Opening flight disagrees with designated roles.');
        else requireValue(flightInput.family !== 'serve','A serve can only open a rally.');
    } else requireValue(opening === 'serve' && contactCount === 0 && !lastHitter, 'A midrally setup requires an incoming flight.');
    requireValue(!config.recovery || ['hold','auto'].includes(config.recovery), 'Unsupported recovery policy.');
    requireValue(config.momentum === undefined || Array.isArray(config.momentum) && config.momentum.length === 0,
        'Supply follow-through on the volley that caused it or restore the observed commands.');
    const serveContact = config.serveContact ? structuredClone(config.serveContact) : null;
    if (serveContact) requireValue(point(serveContact) && (serveContact.heightFeet === undefined ||
        Number.isFinite(serveContact.heightFeet) && serveContact.heightFeet >= PHYSICS_V2.ballRadiusFeet && serveContact.heightFeet <= 8.5), 'Invalid serve contact.');
    const state = {version:SHOT_SESSION_VERSION, mode, seed, executionCount:0, time, launchTime, opening, contactCount,
        phase:flightInput ? 'live' : 'serve', activeIds:[...activeIds], players, service, footState, flightInput, lastHitter,
        serveContact, score:initialScore(config.score,players,service,mode), recovery:config.recovery ?? 'auto',
        events:[], history:[], momentum:[], result:null};
    state.id = documentSourceIdentity(state);
    return freeze(state);
}

// Stage one evaluated the requested trajectory. Stage two delivers an impulse
// under this player's actual pressure, then solves where that ball will travel.
function execute(state, option, incoming) {
    const player = state.players[option.actor], available = option.contactTime-state.time;
    const nominal = solveFlightV2(option.flightInput);
    const random = createRallyRandomV1((state.seed + Math.imul(state.executionCount,0x9e3779b9)) >>> 0);
    const draws = {quality:random.execution(), error:random.execution(), lateral:random.execution(), depth:random.execution()};
    const pressure = assessPressureV1({contact:option.contact, position:player.position, availableSeconds:available,
        incomingFlight:incoming, incomingIntent:state.flightInput?.intent ?? null,
        incomingContactVelocity:incoming ? sampleFlightVelocityV2(incoming,option.contactTime-state.launchTime) : null,
        movementSpeedFeetPerSecond:distance(player.position,option.stance)/Math.max(.001,available), selfPaced:option.action === 'serve'});
    const phase = state.opening === 'serve' && state.contactCount < 3 ? ['serve','return','third'][state.contactCount] :
        state.flightInput?.family === 'lob' ? 'scramble' : Math.abs(option.contact.y-22) < 9 ? 'kitchen' : 'transition';
    const {quality,errorReason} = sampleExecutionV1({profile:resolveStyle(player.style), situation:{phase,pressure}, choice:option, draws});
    const first = nominal.stages[0];
    const scale = quality === 'excellent' ? .008 : quality === 'attackable' ? .045 : .02;
    const wing = (player.team === 'green' ? -1 : 1) * (player.handedness === 'right' ? 1 : -1);
    let vx = first.vx + (draws.lateral-.5)*2*scale*Math.max(4,Math.hypot(first.vx,first.vz))*wing;
    let vz = first.vz * (1+(draws.depth-.5)*2*scale);
    let vy = first.vy + (quality === 'attackable' ? 1.15 : (draws.depth-.5)*.35);
    if (errorReason === 'net') vy -= 4+3*draws.depth;
    if (errorReason === 'long') vz *= 1.18;
    if (errorReason === 'wide') vx += wing*(draws.lateral < .5 ? -5 : 5);
    const cap = generationFlightCeilingMphV1({family:option.family,intent:option.intent,style:player.style,quality})*(22/15);
    const factor = Math.min(1,cap/Math.hypot(vx,vy,vz));
    vx *= factor;
    vy *= factor;
    vz *= factor;
    const gravity = PHYSICS_V2.gravityFeetPerSecond2;
    const duration = (vy+Math.sqrt(vy*vy+2*gravity*(option.contact.heightFeet-PHYSICS_V2.ballRadiusFeet)))/gravity;
    const target = {x:option.contact.x+vx*duration, y:option.contact.y+vz*duration};
    const flightInput = {...option.flightInput, target, quality, physics:{launchVerticalFeetPerSecond:vy}};
    return {flightInput,execution:{version:'decision-impulse-v1',draws,quality,intendedError:errorReason,pressure:pressure.score,
        nominalTarget:option.target, deliveredTarget:target, launchSpeedMph:solveFlightV2(flightInput).launchSpeedMph}};
}

function observeMomentum(state, option, observation) {
    if (observation == null) return null;
    requireValue(typeof observation === 'object' && !Array.isArray(observation) &&
        Object.keys(observation).every(k => k === 'momentum' || k === 'partnerContact'), 'Unrecognized observation.');
    const evidence = observation.momentum;
    if (evidence === undefined) return null;
    requireValue(evidence && option.contactMode === 'volley' && evidence.balanced === false, 'Momentum requires an observed unbalanced volley.');
    const delay = evidence.afterContactSeconds;
    requireValue(Number.isFinite(delay) && delay > 0 && delay <= 5 && evidence.feet?.length === 2 &&
        evidence.feet.every((p,i) => point(p) && distance(p,option.feet[i]) <= 18*delay+EPS), 'Invalid follow-through time or footprint.');
    const result = {actor:option.actor,contactTime:option.contactTime,observedTime:option.contactTime+delay,feet:evidence.feet.map(xy),balanced:false};
    if (evidence.partnerContact !== undefined) {
        // An explicit observation of physical contact during follow-through.
        // Nearby partners alone do not establish a fault. The distance check
        // bounds what the standing body model can represent, not rule 11.A.2.
        const partner = evidence.partnerContact, profile = state.players[partner?.actor];
        requireValue(profile && partner.actor !== option.actor && profile.team === state.players[option.actor].team &&
            partner.feet?.length === 2 && partner.feet.every(point), 'Choose the active partner and observed footprints.');
        const elapsed = option.contactTime-state.time+delay;
        requireValue(partner.feet.every((foot,i) => distance(foot,state.footState[partner.actor].feet[i]) <= 18*elapsed+EPS) &&
            distance(center(partner.feet),center(evidence.feet)) <= PARTNER_CONTACT_SPAN_FEET, 'Partner contact outside modeled travel or reach.');
        result.partnerContact = {actor:partner.actor,feet:partner.feet.map(xy)};
    }
    return result;
}

function contactObservation(state, option, partner) {
    if (partner === undefined) return null;
    const actor = option.actor, team = state.players[actor]?.team;
    requireValue(option.contactMode === 'volley' && partner && partner.actor !== actor &&
        state.players[partner.actor]?.team === team && partner.feet?.length === 2 && partner.feet.every(point),
        'A volley contact observation identifies the active partner touching the volleyer.');
    // The receiving partner holds their current planted stance during the
    // approach to this contact. Later follow-through has its own observations.
    requireValue(partner.feet.every((p,i) => distance(p,state.footState[partner.actor].feet[i]) <= 1e-6) &&
        distance(center(partner.feet),option.stance) <= PARTNER_CONTACT_SPAN_FEET,
        'Partner observation disagrees with the frozen footprints or contact span.');
    if (partner.feet.every(groundedSoleClearsNVZV1)) return null;
    const time = option.contactTime;
    return {disposition:'fault',reason:'nvz-volley',ruleRef:'11.A.1',time,physicalDeadTime:time,observedTime:time,
        winner:oppositeTeam(team),faultingTeam:team,faultingActor:actor,partnerContact:{actor:partner.actor,feet:partner.feet.map(xy)}};
}

function contactEvent(option) {
    return {type:'contact',time:option.contactTime,actor:option.actor,position:option.contact,
        contactMode:option.contactMode,strokeSide:option.strokeSide,family:option.family,intent:option.intent};
}

function advance(state, option, incoming, momentum, atContact=null) {
    const routes = routesForOption(state,option);
    let decision = incoming ? firstFlightDecision(state,incoming,option.contactTime,routes) : null;
    const striking = option.action === 'serve' || option.action === 'strike';
    if (decision && striking) throw new Error('Advertised contact follows a decisive event.');
    if (atContact) decision = includeMomentum(state,atContact,option.contactTime);
    const end = decision?.physicalDeadTime ?? option.contactTime;
    const players = {}, footState = {};
    for (const id of state.activeIds) {
        const old = state.players[id], position = positionOnRoute(old.position,routes[id],end);
        players[id] = {...old, position};
        const feet = id === option.actor && option.feet ? option.feet : state.footState[id].feet.map(p =>
            ({x:p.x+position.x-old.position.x,y:p.y+position.y-old.position.y}));
        footState[id] = {feet, establishedOutsideNVZ:feet.every(groundedSoleClearsNVZV1) &&
            (state.footState[id].establishedOutsideNVZ || routes[id] && distance(position,old.position) > EPS ||
                option.actor === id && option.feetEstablishedAt !== undefined) === true};
    }
    const events = (incoming?.events ?? []).filter(e => {
        const at = state.launchTime+e.time;
        return at > state.time+EPS && at <= end+EPS;
    }).map(e => ({...e,time:state.launchTime+e.time}));
    const next = {...state,time:end,players,footState};
    let execution = null;
    if (momentum && !atContact) next.momentum = [...state.momentum,momentum];
    if (atContact) {
        events.push(contactEvent(option));
        next.contactCount++;
        next.lastHitter = option.actor;
    }
    if (decision) {
        const {score,service,pointsAwarded} = scoreResult(state,decision);
        next.result = {...decision,pointsAwarded,nextService:service};
        next.score = score;
        next.phase = decision.disposition === 'fault' ? 'terminal' : decision.disposition;
        next.time = Math.max(end,decision.observedTime);
        events.push({type:'rally-end',time:end,reason:decision.reason,winner:decision.winner});
        if (decision.reason === 'nvz-momentum') {
            const fault = state.momentum.find(m => m.actor === decision.faultingActor && m.observedTime === decision.observedTime);
            if (fault) {
                players[fault.actor] = {...players[fault.actor],position:center(fault.feet)};
                footState[fault.actor] = {feet:fault.feet,establishedOutsideNVZ:fault.feet.every(groundedSoleClearsNVZV1)};
                const partner = fault.partnerContact;
                if (partner) {
                    players[partner.actor] = {...players[partner.actor],position:center(partner.feet)};
                    footState[partner.actor] = {feet:partner.feet,establishedOutsideNVZ:partner.feet.every(groundedSoleClearsNVZV1)};
                }
                events.push({type:'momentum-observed',time:fault.observedTime,actor:fault.actor,feet:fault.feet,
                    ...(partner ? {partnerContact:partner} : {})});
            }
        }
    } else if (striking) {
        const delivery = execute(state,option,incoming);
        execution = delivery.execution;
        Object.assign(next,{flightInput:delivery.flightInput,contactCount:state.contactCount+1,lastHitter:option.actor,
            phase:'live',launchTime:end,executionCount:state.executionCount+1});
        if (option.servePreparation) events.push({type:'preparation-bounce',time:state.time+option.servePreparation.bounceTime,actor:option.actor});
        events.push(contactEvent(option));
    }
    const entry = {stateId:state.id,choice:option.id,action:option.action,startTime:state.time,endTime:next.time,
        actor:option.actor ?? null,routes,execution,events,momentum,result:next.result};
    next.id = documentSourceIdentity({previous:state.id,entry});
    next.events = [...state.events,...events];
    next.history = [...state.history,entry];
    return freeze(next);
}

function passiveChoice(state, flight, action, until, details={}) {
    const choice = {action,contactTime:until,...details,id:action+(details.actor ? '/'+details.actor : '')};
    const decision = firstFlightDecision(state,flight,until,routesForOption(state,choice));
    if (action === 'wait' && decision || action === 'leave' && !decision) return null;
    return choice;
}

function chaseChoices(state, flight, bounceAt, strikes, actor) {
    const choices = [], accepted = new Set();
    const physicalOrder = [...strikes].sort((a,b) => a.travelFeet-b.travelFeet || a.contactTime-b.contactTime || a.id.localeCompare(b.id));
    for (const reply of physicalOrder) {
        if (reply.contactMode !== 'bounced' || accepted.has(reply.actor) || actor && reply.actor !== actor) continue;
        const position = state.players[reply.actor].position, travel = distance(position,reply.stance);
        if (travel < .2 || reply.routeStartTime >= bounceAt) continue;
        const fraction = Math.min(1,generationDistanceBudgetV1(bounceAt-reply.routeStartTime)/travel);
        if (travel*fraction < .2) continue;
        const stance = {x:position.x+(reply.stance.x-position.x)*fraction,y:position.y+(reply.stance.y-position.y)*fraction};
        const chase = passiveChoice(state,flight,'wait',bounceAt,{actor:reply.actor,stance,routeStartTime:reply.routeStartTime,intent:'move-to-bounce'});
        if (!chase) continue;
        const atBounce = advance(state,chase,flight,null);
        const query = {actor:reply.actor,family:reply.family,contactMode:'bounced',strokeSide:reply.strokeSide,target:reply.target,contactTime:reply.contactTime};
        if (!listShotOptions(atBounce,query).choices.length) continue;
        chase.id += '/'+stance.x+'/'+stance.y+'/'+chase.routeStartTime;
        choices.push(chase);
        accepted.add(reply.actor);
    }
    return choices;
}

function available(state, flight, request) {
    const unavailableMenu = (code,category,message) => ({stateId:state.id,choices:[],unavailable:[{code,category,message}]});
    if (!['serve','live'].includes(state.phase)) return unavailableMenu('rally-ended','event','This point already has a recorded outcome.');
    const {action,...filter} = request, keys = Object.keys(filter).filter(key => key !== 'ranked');
    if (action && !['serve','strike','wait','leave'].includes(action))
        return unavailableMenu('unknown-action','request','Choose a stroke, a wait through the bounce, or a team leave.');
    const passive = action === 'wait' || action === 'leave';
    if (passive && !flight) return unavailableMenu('no-incoming-flight','event','The server has the ball. Waiting or leaving is available on an incoming flight.');
    if (action === 'leave' && keys.length)
        return unavailableMenu('team-leave','request','Leave lets the entire receiving team decline this ball. Select a teammate’s stroke to keep playing.');
    if (action === 'wait' && keys.some(key => key !== 'actor'))
        return unavailableMenu('wait-has-no-stroke','request','A wait can select a chasing player. Stroke details are chosen after the bounce.');
    const looked = passive ? {choices:[],unavailable:[]} : listShotOptions(state,filter);
    const choices = looked.choices.filter(o => !action || o.action === action);
    if (flight && !keys.length && (!action || action === 'leave')) {
        const leave = passiveChoice(state,flight,'leave',state.launchTime+flight.totalDuration);
        if (leave) choices.push(leave);
    }
    if (flight && (!action || action === 'wait') && keys.every(k => k === 'actor')) {
        const at = state.launchTime+flight.firstLandingTime;
        if (at > state.time+EPS) {
            if (!filter.actor) {
                const hold = passiveChoice(state,flight,'wait',at,{intent:'hold-through-bounce'});
                if (hold) choices.push(hold);
            }
            const strikes = passive ? listShotOptions(state,{...filter,contactMode:'bounced'}).choices : looked.choices;
            choices.push(...chaseChoices(state,flight,at,strikes,filter.actor));
        }
    }
    if (!choices.length && action === 'wait') {
        if (state.time >= state.launchTime + flight.firstLandingTime - EPS)
            return unavailableMenu('already-bounced','event','The first bounce has already happened. The next contact must precede the second bounce.');
        if (filter.actor) return unavailableMenu('no-verified-chase','reach','The search found no supported chase by this player with a playable contact after the bounce.');
        const stop = firstFlightDecision(state,flight,state.launchTime+flight.firstLandingTime);
        if (stop) return unavailableMenu('earlier-'+stop.reason,'event','Waiting through the bounce reaches a decisive event: '+stop.reason+'.');
    }
    if (!choices.length && !looked.unavailable.length)
        return unavailableMenu('no-supported-opportunity','model','The search found no matching opportunity from this checkpoint.');
    return {stateId:state.id,choices,unavailable:looked.unavailable};
}

export function createShotSession(config={}) {
    const initial = structuredClone(config), commands = [];
    let state = initialState(initial), flight = state.flightInput ? solveFlightV2(state.flightInput) : null;
    const menus = new Map(), offers = new Map();
    function options(request={}) {
        requireValue(request && typeof request === 'object' && !Array.isArray(request),'A shot request must be an object.');
        const key = documentSourceIdentity(request);
        if (!menus.has(key)) {
            if (menus.size >= 32) menus.delete(menus.keys().next().value);
            const menu = freeze(available(state,flight,request)), offeredRequest = structuredClone(request);
            for (const choice of menu.choices) {
                if (!offers.has(choice.id)) offers.set(choice.id,{choice,request:offeredRequest});
            }
            menus.set(key,menu);
        }
        return menus.get(key);
    }
    return Object.freeze({
        get state() {return state;}, options,
        checkpoint() {return structuredClone({version:SHOT_SESSION_VERSION,initial,commands,stateId:state.id});},
        commit(stateId,id,request={},observation=null) {
            if (stateId !== state.id) return {ok:false,reason:'stale-checkpoint',state};
            if (!offers.has(id)) options(request);
            const offer = offers.get(id);
            if (!offer) return {ok:false,reason:'unavailable-choice',state};
            let momentum, atContact;
            try {
                momentum = observeMomentum(state,offer.choice,observation);
                atContact = contactObservation(state,offer.choice,observation?.partnerContact);
            }
            catch { return {ok:false,reason:'invalid-observation',state}; }
            const next = advance(state,offer.choice,flight,momentum,atContact);
            flight = next.phase === 'live' ? solveFlightV2(next.flightInput) : null;
            commands.push(structuredClone({stateId,id,request:offer.request,observation}));
            state = next;
            menus.clear();
            offers.clear();
            return {ok:true,state};
        }
    });
}

export function restoreShotSession(checkpoint) {
    requireValue(checkpoint?.version === SHOT_SESSION_VERSION && Array.isArray(checkpoint.commands), 'Unsupported decision checkpoint.');
    const session = createShotSession(checkpoint.initial);
    for (const command of checkpoint.commands) {
        const result = session.commit(command.stateId,command.id,command.request,command.observation);
        requireValue(result.ok, 'Unable to replay checkpoint command.');
    }
    requireValue(session.state.id === checkpoint.stateId,'Replayed checkpoint identity mismatch.');
    return session;
}
