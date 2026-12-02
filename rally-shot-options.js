// Grounded, standing-play choices on a frozen court checkpoint.
import { eligibleHitters, contactRequiresBounce, receivingServiceBox } from './rally-state.js';
import { classifyLanding, ballEntirelyInOwnEnd } from './court-geometry.js';
import { flightReachCriticalTimesV2, solveFlightV2, sampleFlightVelocityV2, solveServePreparationV2, PHYSICS_V2 } from './play-physics-v2.js';
import { contactFeetCandidatesV1 } from './rally-movement.js';
import { assessGeneratedTrainerSupportV1 } from './generated-trainer-support.js';
import { generationDistanceBudgetV1 } from './generated-motion-limits.js';
import { defaultFeetAtV1, GENERATED_DEFAULT_FOOT_STATE_V1 } from './generated-foot-state.js';
import { groundedSoleClearsNVZV1, groundedSoleClearsServeV1, GENERATED_GROUNDED_SOLE_V1 as SOLE } from './generated-grounded-sole.js';
import { planRallyFlightV1 } from './rally-flight-planner.js';
import { UNDERHAND_SERVE } from './human-athlete-profile.js';
import { routesForOption, firstFlightDecision } from './rally-shot-events.js';

const wings=['forehand','backhand'], paces=['soft','medium','firm'], arcs=['low','medium','high'];
const placements=['line','crosscourt','middle','deep','short','body','feet','open','backhand','post','inside-out','wide','tee'];
const EPS=1e-9;
const distance=(a,b)=>Math.hypot(a.x-b.x,a.y-b.y);
const xy=p=>({x:p.x,y:p.y});
const forward=team=>team==='green'?1:-1;
const clamp=(n,a,b)=>Math.max(a,Math.min(n,b));
const point=p=>p && Number.isFinite(p.x) && Number.isFinite(p.y);
const profiles=[
  ['serve','serve','serve','medium','deep'],['return','return','bounced','medium','deep'],
  ['drive','drive','bounced','firm','deep'],['drop','drop','either','soft','short'],
  ['dink','dink','either','soft','crosscourt'],['reset','reset','either','soft','short'],
  ['reset','block','volley','soft','middle'],['volley','volley','volley','medium','deep'],
  ['volley','counter','volley','firm','body'],['volley','speed-up','volley','firm','body'],
  ['drive','speed-up','bounced','firm','body'],['drive','counter','bounced','firm','body'],['drive','put-away','bounced','firm','open'],['volley','put-away','volley','firm','open'],
  ['lob','lob','either','medium','deep'],['lob','defensive-lob','either','medium','deep'],
  ['overhead','overhead','volley','firm','open'],['drop','emergency-retrieval','either','soft','short'],
  ['dink','around-the-post','either','medium','line'],['volley','erne','volley','firm','line']
].map(([family,intent,mode,pace,placement])=>({family,intent,mode,pace,placement}));
const aliases={
  'third-shot-drive':['drive','deep'],'third-shot-drop':['drop','short'],'deep-return':['return','deep'],
  'crosscourt-dink':['dink','crosscourt'],'cross-court-dink':['dink','crosscourt'],'backhand-dink':['dink','crosscourt'],'straight-dink':['dink','line'],'middle-dink':['dink','middle'],'down-the-line':['drive','line'],'firm-volley':['volley','deep']
};
const mph={serve:[22,28,38],return:[20,26,35],drive:[22,30,38],drop:[12,17,24],dink:[7,11,18],
  reset:[8,14,21],volley:[15,24,38],lob:[17,21,27],overhead:[23,31,42]};
const supportReasons={
  'ball-not-across-net':'The whole ball must cross the plane of the net before the paddle can meet it.',
  'two-bounce':'The serve and its return must each bounce before the next contact.',
  'ineligible-actor':'This player is outside the active receiving role for this ball.',
  'no-solved-target-flight':'The trajectory search found no clear flight to this target within the selected pace and height limits.',
  'unsupported-grounded-pose':'The standing trainer could not reach the ball with this hand, wing and footing.',
  'no-live-contact-window':'No matching contact was found while the ball was live on the receiving side.',
  'insufficient-time-to-reset-feet':'Both soles must re-establish outside the kitchen after entering it.',
  'volley-serve-waist':'This contact is above the modeled server’s waist.'
};
function reason(code,category,ruleRef=null) {
  return {code,category,message:supportReasons[code]??code.split('-').join(' '),...(ruleRef?{ruleRef}:{})};
}
function configurationError(req) {
  for(const [key,options] of Object.entries({pace:paces,arc:arcs,strokeSide:wings,serveMethod:['volley','drop'],
      contactMode:['serve','volley','bounced'],placement:placements,timing:['short-hop','rising','falling']})) {
    if(req[key]!==undefined && !options.includes(req[key])) return 'unsupported-'+key;
  }
  if(req.target!==undefined && !point(req.target)) return 'invalid-target';
  if(req.contactTime!==undefined && !Number.isFinite(req.contactTime)) return 'invalid-contact-time';
  return null;
}
function selectProfiles(state,req) {
  let selected=profiles;
  if(Object.hasOwn(aliases,req.intent)) {
    if(req.intent.startsWith('third-shot-') && (state.opening!=='serve' || state.contactCount!==2)) return [];
    const [family,placement]=aliases[req.intent];
    selected=[{...profiles.find(p=>p.family===family),intent:req.intent,placement}];
  }
  return selected.filter(p=>(p.family==='serve')===(state.phase==='serve') &&
    (p.family!=='return' || state.opening==='serve' && state.contactCount===1) &&
    (!req.family || p.family===req.family) && (!req.intent || p.intent===req.intent));
}

function targetFor(state,player,profile,contact,placement) {
  const near=player.team==='green', side=contact.x<10?-1:1;
  let x=clamp(contact.x,3,17), depth=['dink','drop','reset'].includes(profile.family)?5:17;
  if(profile.family==='serve') {
    const box=receivingServiceBox(state.service,contact);
    const receiver=state.players[state.service.receiver];
    const boxSign=box.minX===10?1:-1, center=(box.minX+box.maxX)/2;
    let serveX=center, serveDepth=17;
    if(['wide','crosscourt','inside-out'].includes(placement)) serveX=center+boxSign*4;
    if(['middle','tee'].includes(placement)) serveX=center-boxSign*4;
    if(placement==='short') serveDepth=9;
    if(['body','feet','open','backhand'].includes(placement) && receiver) {
      serveX=receiver.position.x;
      if(placement==='open') serveX=center+(serveX>=center?-4:4);
      if(placement==='backhand') serveX+=forward(receiver.team)*(receiver.handedness==='left'?-1:1)*2;
      if(placement==='feet') serveDepth=clamp(Math.abs(receiver.position.y-22),8,21);
      serveX=clamp(serveX,box.minX+.6,box.maxX-.6);
    }
    return {x:serveX,y:22+(near?serveDepth:-serveDepth)};
  }
  if(placement==='crosscourt' || placement==='inside-out') x=20-x;
  if(placement==='middle') x=10;
  if(placement==='deep') depth=17;
  if(placement==='short') depth=4;
  if(placement==='wide') x=10+side*8;
  if(['body','feet','backhand','open'].includes(placement)) {
    const defenders=state.activeIds.map(id=>state.players[id]).filter(p=>p.team!==player.team);
    const nearest=defenders.reduce((a,b)=>distance(a.position,contact)<=distance(b.position,contact)?a:b);
    x=nearest.position.x;
    if(placement==='open') x=x>=10?4:16;
    if(placement==='backhand') x+=forward(nearest.team)*(nearest.handedness==='left'?-1:1)*2;
    if(placement==='feet') depth=Math.abs(nearest.position.y-22);
    x=clamp(x,2,18);
  }
  if(profile.intent==='around-the-post' || placement==='post') {x=contact.x<10?.35:19.65;depth=14;}
  return {x,y:22+(near?depth:-depth)};
}

// Intersect the actual flight with representative heights as well as a coarse
// time lattice. An exact-time query evaluates its requested instant directly.
function liveWindows(state,flight,player,req,needsBounce,reject) {
  const land=flight.firstLandingTime, dead=flight.secondBounceTime??flight.totalDuration;
  const elapsed=state.time-state.launchTime, times=new Set();
  if(req.contactTime!==undefined) times.add(req.contactTime-state.launchTime);
  else {
    for(const t of flightReachCriticalTimesV2(flight,player.position,{reactionSeconds:.10,speedFeetPerSecond:9,paddleReachFeet:2.1})) times.add(t);
    for(const [lo,hi] of [[Math.max(0,elapsed),land],[Math.max(land,elapsed),dead]]) {
      if(hi>lo) for(let i=1;i<=16;i++) times.add(lo+(hi-lo)*i/17);
    }
    for(const stage of flight.stages) {
      const g=PHYSICS_V2.gravityFeetPerSecond2;
      for(const h of [.65,1,1.65,2.35,3,4.2,4.65,5.15,5.7,6.3]) {
        const d=stage.vy**2+2*g*(stage.from.heightFeet-h);
        if(d<0) continue;
        for(const sign of [-1,1]) {
          const t=(stage.vy+sign*Math.sqrt(d))/g;
          if(t>0 && t<stage.duration) times.add(stage.startTime+t);
        }
      }
    }
  }
  const windows=[];
  for(const t of [...times].sort((a,b)=>a-b)) {
    if(t<=elapsed+EPS || t>=dead-EPS || Math.abs(t-land)<=EPS) continue;
    const bounced=t>land, mode=bounced?'bounced':'volley';
    if(needsBounce && !bounced || req.contactMode && req.contactMode!==mode) continue;
    const contact=flight.sampleBoard(t);
    if(!ballEntirelyInOwnEnd(contact,player.team)) {
      if(req.contactTime!==undefined) reject('ball-not-across-net','rule','13.F.1');
      continue;
    }
    if(contact.heightFeet>8.5 ||
       contact.x< -8 || contact.x>28 || contact.y< -8 || contact.y>52) continue;
    const velocity=sampleFlightVelocityV2(flight,t), delay=bounced?t-land:null;
    const timing=bounced && delay<=.13?'short-hop':velocity.heightFeetPerSecond>0?'rising':'falling';
    if(req.timing && req.timing!==timing) continue;
    windows.push({contactTime:state.launchTime+t,relative:t,contact,contactMode:mode,timing,afterBounceSeconds:delay,incomingSpeedMph:velocity.speedMph});
  }
  return windows;
}

function serveWindows(state,player,wing,req) {
  if(req.contactMode && req.contactMode!=='serve' || req.timing) return [];
  const direction=forward(player.team), hand=(player.handedness==='right'?1:-1)*(wing==='forehand'?1:-1);
  const origin=state.serveContact??{x:player.position.x-.8*direction*hand,y:player.position.y+.8*direction};
  return (req.serveMethod?[req.serveMethod]:['volley','drop']).map(serveMethod=>{
    const prep=serveMethod==='drop'?solveServePreparationV2({point:origin}):null;
    return {serveMethod,contactTime:state.time+(prep?.totalDuration??.25),contactMode:'serve',
      contact:{...xy(origin),heightFeet:prep?.contactHeightFeet??origin.heightFeet??2.2},
      ...(prep?{servePreparation:{releaseHeightFeet:prep.releaseHeightFeet,reboundDuration:prep.reboundDuration,
        bounceTime:prep.bounceTime,totalDuration:prep.totalDuration}}:{})};
  }).filter(w=>req.contactTime===undefined || Math.abs(req.contactTime-w.contactTime)<=EPS);
}

// A linearly moving sole intersects the expanded closed kitchen rectangle
// precisely when its interval of x occupancy overlaps its interval of y occupancy.
function entersKitchen(from,to) {
  let lo=0,hi=1;
  for(const [axis,min,max] of [['x',-SOLE.halfWidthFeet,20+SOLE.halfWidthFeet],['y',15-SOLE.halfDepthFeet,29+SOLE.halfDepthFeet]]) {
    const delta=to[axis]-from[axis];
    if(delta===0) {if(from[axis]<min || from[axis]>max) return false;continue;}
    const a=(min-from[axis])/delta,b=(max-from[axis])/delta;
    lo=Math.max(lo,Math.min(a,b));hi=Math.min(hi,Math.max(a,b));
  }
  return lo<=hi;
}
function resetNeeded(state,actor,feet) {
  const footState=state.footState[actor];
  if(!footState.establishedOutsideNVZ) return true;
  const sort=soles=>[...soles].sort((a,b)=>a.x-b.x);
  const start=sort(footState.feet),end=sort(feet);
  return start.some((p,i)=>entersKitchen(p,end[i]));
}
function clearPartner(state,actor,to) {
  const player=state.players[actor],from=player.position;
  const dx=to.x-from.x,dy=to.y-from.y;
  return state.activeIds.every(id=>{
    if(id===actor || state.players[id].team!==player.team) return true;
    const p=state.players[id].position;
    const t=clamp(((p.x-from.x)*dx+(p.y-from.y)*dy)/(dx*dx+dy*dy||1),0,1);
    return Math.hypot(p.x-from.x-t*dx,p.y-from.y-t*dy)>=2.5;
  });
}

function selectPace(plan,pace,speed,requestedArc) {
  if(plan.status!=='solved') return null;
  let solutions=plan.solutions;
  // An explicit arc is a shape input. Only choose among actual solved
  // flights at the requested end of this contact/target's feasible range.
  if(requestedArc==='low' || requestedArc==='high') {
    const heights=solutions.map(s=>s.flight.metadata.apexFeet);
    const low=Math.min(...heights),high=Math.max(...heights);
    solutions=solutions.filter(s=>requestedArc==='high' ? s.flight.metadata.apexFeet>=high-(high-low)*.25 :
      s.flight.metadata.apexFeet<=low+(high-low)*.25);
  }
  const measure=s=>s.flight.horizontalAverageSpeedMph;
  const values=solutions.map(measure),lo=Math.min(...values),hi=Math.max(...values);
  const [a,b]=pace==='soft'?[0,.30]:pace==='firm'?[.70,1]:[.25,.75];
  const preferred=clamp(speed,lo+(hi-lo)*a,lo+(hi-lo)*b);
  return solutions.reduce((best,s)=>Math.abs(measure(s)-preferred)<Math.abs(measure(best)-preferred)?s:best);
}
function underhandWitness(support,heightFeet) {
  const {wrist,pelvis}=support.world;
  const {paddleRadial,paddleX,paddleNormal}=support.local;
  // Enclose the trainer's paddle head around the solved face in its actual
  // orientation. The neutral underhand trajectory is a supported template.
  const headExtent=(paddleRadial.y<0?.124:.156)*Math.abs(paddleRadial.y)+.139*Math.abs(paddleX.y)+.015*Math.abs(paddleNormal.y);
  const span=UNDERHAND_SERVE.durationSeconds*(UNDERHAND_SERVE.recoverRatio-UNDERHAND_SERVE.prepareRatio);
  const tangent=(UNDERHAND_SERVE.followHeightMetres-UNDERHAND_SERVE.prepareHeightMetres)/span;
  return {model:'standing-underhand-hermite',waistModel:'posed-pelvis-plus-0.13m',supportedWaistFeet:(pelvis.y+.13)/.3048,
    wristFeet:wrist.y/.3048,paddleHeadTopFeet:heightFeet+headExtent/.3048,upwardFeetPerSecond:tangent/.3048};
}
function canAttempt(profile,w,player) {
  if(profile.mode!=='either' && profile.mode!==w.contactMode) return false;
  if(profile.intent==='around-the-post' && w.contact.x>=0 && w.contact.x<=20) return false;
  if(profile.intent==='erne' && (w.contact.x>2 && w.contact.x<18 || Math.abs(w.contact.y-22)>8)) return false;
  if(profile.family==='overhead' && (w.contact.heightFeet<4.15 || (w.contact.y-player.position.y)*forward(player.team)<-.30)) return false;
  if(profile.intent==='block' && w.incomingSpeedMph<12) return false;
  if(['put-away','speed-up','counter'].includes(profile.intent) && w.contact.heightFeet<1.35) return false;
  return true;
}
function occurrenceKey(o) {
  return [o.actor,o.family,o.intent,o.contactMode,o.strokeSide,o.pace,o.arc,o.placement,o.serveMethod??''].join('/');
}
function choiceId(state,o) {
  return [state.id,occurrenceKey(o),o.contactTime,o.contact.x,o.contact.y,o.contact.heightFeet,
    o.target.x,o.target.y,o.routeStartTime,o.arrivalTime,o.stance.x,o.stance.y,...o.feet.flatMap(f=>[f.x,f.y]),
    o.flightInput.physics.launchVerticalFeetPerSecond].join('/');
}
function offer(state,player,actor,incoming,window,profile,wing,req,choices,reject,routeDecisions) {
  const {contact,contactMode,contactTime}=window,serve=contactMode==='serve';
  if(profile.intent==='backhand-dink' && wing!=='backhand') return;
  if(!canAttempt(profile,window,player)) return;
  if(profile.intent==='firm-volley' && req.pace && req.pace!=='firm') return reject('firm-volley-requires-firm-pace','request');
  if(serve && ['line','post'].includes(req.placement)) return reject('serve-placement-must-be-diagonal','rule','7.E.1');
  if(!serve && req.placement==='tee') return reject('tee-placement-on-serve-only','request');
  const pace=req.pace??(profile.intent==='firm-volley'?'firm':profile.pace), arc=req.arc??(profile.family==='lob'?'high':'medium');
  const placement=req.placement??profile.placement,target=req.target?xy(req.target):targetFor(state,player,profile,contact,placement);
  const ruling=classifyLanding({point:target,hitterTeam:player.team,serveBox:serve?receivingServiceBox(state.service,contact):null});
  if(ruling) return reject(serve?'serve-target':'target-outside-receiving-court','rule',ruling.ruleRef);
  const kind=serve?'serve':contactMode==='volley'?'volley':'groundstroke';
  const retreat=(contact.y-player.position.y)*forward(player.team)<-2;
  const reaction=.10+(retreat?.16:0);
  const routeStartTime=serve?state.time:Math.max(state.time,state.launchTime+reaction);
  if(contactTime<routeStartTime) return reject('reaction-time','reach');
  const route=profile.intent==='around-the-post'?'around-the-post':'over-net';
  const seed={action:serve?'serve':'strike',actor,family:profile.family,intent:profile.intent,contactMode,strokeSide:wing,
    pace,arc,placement,target,route,contact:window.contact,contactTime,routeStartTime,
    ...(window.serveMethod?{serveMethod:window.serveMethod}:{}),...(window.servePreparation?{servePreparation:window.servePreparation}:{}),
    ...(window.timing?{timing:window.timing,afterBounceSeconds:window.afterBounceSeconds}:{})};
  const key=occurrenceKey(seed),best=choices.get(key);
  // Cheap inclusive bound before constructing individual stances.
  const moveSeconds=contactTime-routeStartTime;
  if(!serve && distance(contact,player.position)>generationDistanceBudgetV1(moveSeconds)+3.8) return reject('insufficient-travel-time','reach');
  const plants=contactFeetCandidatesV1({contact,target,team:player.team,handedness:player.handedness,contactStyle:wing,kind,
    position:player.position,availableSeconds:moveSeconds,defaultFootState:GENERATED_DEFAULT_FOOT_STATE_V1});
  let planned;
  for(const plant of plants) {
    if(!plant.reachable || !serve && !plant.routeReachable || !plant.legalVolleyFeet) continue;
    const feet=serve?(state.footState?.[actor]?.feet??defaultFeetAtV1(player.position,GENERATED_DEFAULT_FOOT_STATE_V1)):plant.feet;
    if(serve) {
      const sign=(player.team==='green'?-1:1)*(player.handedness==='right'?1:-1);
      if((wing==='forehand'?1:-1)*(contact.x-plant.stance.x)*sign<-.01) return reject('serve-stroke-side','reach');
      if(!feet.every(f=>groundedSoleClearsServeV1(f,{team:player.team,court:state.service.court}))) return reject('serve-foot-position','rule','7.A');
    }
    const ownSide=p=>(22-p.y)*forward(player.team)>=SOLE.halfDepthFeet;
    if(!feet.every(ownSide) || !state.footState[actor].feet.every(ownSide)) {
      reject('feet-cross-before-contact','rule','13.I');
      continue;
    }
    if(kind==='volley' && !feet.every(groundedSoleClearsNVZV1)) continue;
    if(profile.intent==='erne' && !feet.every(p=>p.x< -SOLE.halfWidthFeet || p.x>20+SOLE.halfWidthFeet)) continue;
    if(profile.family==='overhead' && (contact.y-plant.stance.y)*forward(player.team)<.10) continue;
    if(!clearPartner(state,actor,plant.stance)) {reject('partner-route-overlap','reach');continue;}
    const reset=kind==='volley' && resetNeeded(state,actor,feet), arrivalTime=contactTime-(reset?.12:0);
    const budget=generationDistanceBudgetV1(Math.max(0,arrivalTime-routeStartTime)),travelFeet=distance(player.position,plant.stance);
    if(!serve && (arrivalTime<routeStartTime || travelFeet>budget+EPS)) {reject(reset?'insufficient-time-to-reset-feet':'insufficient-travel-time','reach');continue;}
    if(profile.intent==='emergency-retrieval' && contact.heightFeet>1.5 && budget-travelFeet>1) continue;
    if(best && (travelFeet>best.travelFeet+EPS || Math.abs(travelFeet-best.travelFeet)<=EPS && contactTime>=best.contactTime)) continue;
    const option={...seed,stance:xy(plant.stance),feet:feet.map(xy),arrivalTime,travelFeet,
      footwork:retreat?'turn-run-plant':travelFeet>.25?'move-and-plant':'planted',...(reset?{feetEstablishedAt:arrivalTime}:{})};
    const speed=mph[profile.family][paces.indexOf(pace)];
    if(planned===undefined) {
      const preferred={speedMph:speed};
      if(profile.family==='lob') preferred.apexFeet=arc==='high'?20:arc==='low'?15.5:17.5;
      else if(profile.family==='overhead') preferred.launchVerticalFeetPerSecond=pace==='firm'?-24:pace==='soft'?-9:-15;
      planned=selectPace(planRallyFlightV1({from:contact,target,family:profile.family,intent:profile.intent,style:player.style??'advanced',
        quality:'neutral',pace,arc,route,preferred,materialization:'all'}),pace,speed,req.arc);
    }
    if(!planned || planned.flight.obstruction) return reject('no-solved-target-flight','flight');
    if(incoming) {
      const id=[actor,contactTime,routeStartTime,arrivalTime,plant.stance.x,plant.stance.y].join('/');
      if(!routeDecisions.has(id)) routeDecisions.set(id,firstFlightDecision(state,incoming,contactTime,routesForOption(state,option)));
      const decisive=routeDecisions.get(id);
      if(decisive) {reject('earlier-'+decisive.reason,'event');continue;}
    }
    const support=assessGeneratedTrainerSupportV1({contact,feet,stance:plant.stance,handedness:player.handedness,strokeSide:wing,kind,
      nearCourt:player.team==='green',family:profile.family,outgoingFlight:planned.flight,incomingFlight:incoming,incomingTimeSeconds:window.relative??null});
    if(!support.supported || !support.feasible) {reject('unsupported-grounded-pose','model');continue;}
    if(serve && window.serveMethod==='volley') {
      const evidence=underhandWitness(support,contact.heightFeet);
      if(contact.heightFeet>evidence.supportedWaistFeet) {reject('volley-serve-waist','model','7.C.3');continue;}
      if(evidence.paddleHeadTopFeet>evidence.wristFeet) {reject('volley-serve-paddle-above-wrist','model','7.C.2');continue;}
      if(evidence.upwardFeetPerSecond<=0) {reject('volley-serve-not-upward','rule','7.C.1');continue;}
      option.serveEvidence=evidence;
    }
    option.measured={launchSpeedMph:planned.flight.launchSpeedMph,horizontalAverageSpeedMph:planned.flight.horizontalAverageSpeedMph,
      apexFeet:planned.flight.metadata.apexFeet,netClearanceInches:planned.flight.metadata.netClearanceInches};
    option.flightInput={from:{...contact},target:{...target},family:profile.family,intent:profile.intent,pace,arc,quality:'neutral',physics:{...planned.physics}};
    option.id=choiceId(state,option);
    option.coaching={score:(profile.family==='return'?3:0)+(profile.intent==='block' && window.incomingSpeedMph>20?2:0)
      + (window.contact.heightFeet>4.1 && profile.family==='overhead'?2:0)-travelFeet/4,
      basis:'Travel to the plant, ball height and incoming pace.'};
    choices.set(key,option);
    return;
  }
  if(!best) reject('no-supported-contact-route','reach');
}

/** A bounded request yields concrete witnesses, or reasons why no witness
 * was found. A coaching sort can change presentation order only. */
export function listShotOptions(state,request={}) {
  const choices=new Map(),unavailable=new Map(),routeDecisions=new Map();
  const reject=(code,category,ruleRef)=>unavailable.set(code,reason(code,category,ruleRef));
  const finish=()=>{
    const result=[...choices.values()];
    if(request.ranked!==false) result.sort((a,b)=>b.coaching.score-a.coaching.score || a.id.localeCompare(b.id));
    return {choices:result,unavailable:result.length?[]:[...unavailable.values()]};
  };
  if(!['live','serve'].includes(state.phase)) {reject('rally-ended','rule');return finish();}
  const invalid=configurationError(request);
  if(invalid) {reject(invalid,'request');return finish();}
  const players=Object.fromEntries(state.activeIds.map(id=>[id,state.players[id]]));
  const actors=eligibleHitters({players,service:state.service,opening:state.opening,contactIndex:state.contactCount,previousHitter:state.lastHitter});
  if(request.actor && !actors.includes(request.actor)) {reject('ineligible-actor','rule');return finish();}
  const needsBounce=contactRequiresBounce(state.contactCount,state.opening), serve=state.phase==='serve';
  if(needsBounce && request.contactMode==='volley') {reject('two-bounce','rule','10.A');return finish();}
  if(!serve && request.serveMethod) {reject('serve-method-outside-serve','rule');return finish();}
  const selected=selectProfiles(state,request), incoming=serve?null:solveFlightV2(state.flightInput);
  if(!selected.length) {reject('no-matching-technique','technique');return finish();}
  for(const actor of actors) {
    if(request.actor && request.actor!==actor) continue;
    const player=players[actor], windows=serve?null:liveWindows(state,incoming,player,request,needsBounce,reject);
    for(const wing of request.strokeSide?[request.strokeSide]:wings) {
      for(const window of windows??serveWindows(state,player,wing,request)) {
        for(const profile of selected) offer(state,player,actor,incoming,window,profile,wing,request,choices,reject,routeDecisions);
      }
    }
  }
  if(!choices.size && !unavailable.size) reject('no-live-contact-window','reach');
  return finish();
}
