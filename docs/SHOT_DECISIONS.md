# Shot decisions in Pickleball Park

The 3D builder exposes `playBuilder.createShotSession({seed})` for a standalone point. It takes the active roster, hands and service context from the current document. A fresh point uses a serving formation when a lesson starts midrally. To study an incoming ball, supply its flight, hitter, launch time, contact count and player positions. The session has its own frozen state. Previewing and committing choices leaves the authored document, timeline and storage untouched.

## Try a branch

Run this from the repository root with Node 24. Both branches start from the same observed return.

```sh
node --input-type=module <<'NODE'
import { createShotSession, restoreShotSession } from './rally-shot-session.js';

function play(session, request) {
  const {stateId, choices, unavailable} = session.options(request);
  if (!choices.length) throw new Error(JSON.stringify(unavailable));
  const result = session.commit(stateId, choices[0].id);
  if (!result.ok) throw new Error(result.reason);
  return result.state;
}

const point = createShotSession({seed:7});
play(point, {actor:'player1', family:'serve', serveMethod:'volley'});
play(point, {actor:'player3', family:'return', contactMode:'bounced', target:{x:5,y:3}});
const soft = restoreShotSession(point.checkpoint());
play(point, {actor:'player1', intent:'drive', contactMode:'bounced', target:{x:6,y:38}});
play(point, {actor:'player4', intent:'block', contactMode:'volley'});
play(point, {actor:'player2', intent:'drop', contactMode:'bounced', target:{x:7,y:27}});
play(soft, {actor:'player1', intent:'drop', contactMode:'bounced', target:{x:6,y:27}});
play(soft, {actor:'player4', intent:'dink', contactMode:'bounced'});
for (const branch of [point, soft]) {
  console.log(branch.state.events.filter(e => e.type === 'contact').map(e => e.intent));
  console.log('Next choices', [...new Set(branch.options().choices.map(c => c.intent ?? c.action))]);
}
NODE
```

The exchange tests also play a fourth-shot reset, compare overheads with deep-lob recoveries, give the deeper partner a contact, and let a projected long ball land. Run `node --test tests/shot-decision-exchanges.unit.mjs`. Repeat the seeded solver/flight comparisons with `node tools/qa-shot-decisions.mjs`.

## Choosing and playing a ball

| Stage | Data and behavior |
| --- | --- |
| Checkpoint | Mode, active player IDs, positions in board feet, handedness, grounded footprints and kitchen history, designated server and receiver, actual incoming flight and launch time, next contact index, side-out score, seeded execution index and prior observed actions. |
| Request | Combine actor, shot family, tactical intent, forehand or backhand, contact mode, soft/medium/firm pace, arc, relative placement or exact target. Time uses absolute session seconds. A request can specify a serve method or a short-hop, rising or falling contact window. |
| Evaluation | Apply service roles and required bounces. Sample the actual incoming trajectory on the player's side. Find a reachable stance, budget time to move and establish feet, verify the standing stroke can reach contact, solve the outgoing flight, and reject a contact preempted by a physical event. Each offer includes the contact, route, feet, target, nominal flight and measurements. |
| Coaching | A separate score orders the available offers. Use `ranked:false` for a stable unranked listing. A family or placement can be tactically weak and still appear. An unavailable reason identifies a rule, timing or reach constraint, an earlier event, or a limitation of the model. |
| Commit | Supply the frozen checkpoint ID and the advertised choice ID. The engine moves from that checkpoint, samples execution once, records the delivered impulse and runs Model 2 physics. A custom query can be supplied explicitly when recreating an offer on another instance. A stale or unknown choice leaves the session intact. |
| Next choice | The new flight and the players' actual finishing positions determine the next menu. A hold advances to the first legal bounce. A chase offers a checked route toward that bounce and at least one reachable later reply. A leave lets the ball run to its first decisive event. |
| End of point | Resolve the earliest represented decisive event. Overlapping faults with competing winners can leave the ruling unresolved. A confirmed fault applies traditional side-out scoring once. Service and receiver for the next point are in `state.result.nextService`, which is null when the game ends. A replay or unresolved ruling preserves the score. |

A checkpoint contains a version, the original configuration, observed commands and final identity. `restoreShotSession` reconstructs the actual choices and checks that identity. This also preserves exact-target requests and volley follow-through observations. Repeated previews, changing ranks and passive actions consume no execution draws.

## Rules and physical assumptions

The 2026 standing-play rules distinguish the serve's kitchen-line exception from ordinary rally landings (§§7.E and 8.B–C), require the first two balls to bounce (§10.A), and require both feet completely outside after kitchen contact before a volley (§11.A.3). A volley can fault through a partner touching the zone, including on an unbalanced follow-through after the ball is dead (§11.A.1–2). The fault belongs to the volleyer. The service box and the NVZ share their respective boundary decisions across the solver and adjudicator. [2026 USA Pickleball Official Rulebook](https://usapickleball.org/docs/rules/USAP-Official-Rulebook.pdf)

A choice is evidence for one supported realization. The quick menu uses representative times and targets. More specific requests can find other realizations. A failed search keeps the point live. Park models a ball under gravity, a fixed restitution, a standing trainer with planted soles, bounded reaction and rest-to-rest movement, and a swept torso. Reach caps, modeled waist height, reset dwell, preferred recovery lanes and shot rankings are coaching or physics assumptions. Authored historical point-foot evidence keeps its original interpretation. The engine does not simulate wind, spin-driven reversal over the net, airborne footwork, or referee judgments about a live player's balance.

To attest that the volleyer physically touched the partner at contact, pass a fourth argument containing `{partnerContact:{actor,feet}}`. The partner’s reported feet must match the planted checkpoint footprints. This can decide the point immediately under §11.A.1.

An application with an observed follow-through can pass a fourth argument to `commit`: `{momentum:{balanced:false, afterContactSeconds, feet}}`. For observed physical contact with the active partner add `partnerContact:{actor,feet}` inside `momentum`. Supply two observed foot centers for each actor. The session checks travel and standing reach. The model cannot infer this contact from proximity or determine when a human regains balance. A physical stoppage and a later momentum observation have separate timestamps.
