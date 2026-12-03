# The ring on a chain

The ball's cuff threads onto an authored chain and hangs from it, and the ball's weight goes into the chain.

Asked by Tris on 2026-12-03.
Body #113 of `ball.json` (StaticBody2D25, a rigid platform the editor numbered #260 until that day) hangs from a chain that should be drawn as rope and grabbed as the other ropes are; chains drawn as chains should be grabbable too, with the cuff sliding down them as it does on a low-friction rail.

## Requirements

- **The ball's weight applies forces to the chain.** Tris's example: a chain strung level between two objects, the player hanging from it, pulls the chain down at the ring and the two objects toward each other.
- **Two rings**: one that slides (`"slide"`, Coulomb, low friction) and one that does not slide at all (`"fixed"`).
- **Two looks**: forged links (`"chain"`) and a laid rope (`"rope"`), chosen per chain in the editor, independent of the ring: either look takes either ring.
- **Heavy loads, long chains.** The authored chain is a `RopeRow` of the island solver, which carries a 200 kg platform with the ball on it and costs one row however long the chain is. Vines were rejected for exactly this: a body per link, and a light link in series between heavy bodies.
- **Opt-in.** A chain naming no ring is passed through as before, so no level and no recording made before this changes (`ring-off`).

## Data

`ChainData` gains three fields, none of them a length (`scaleLevelData` copies them):

- `look?: "chain" | "rope"` - render-only.
- `ring?: "slide" | "fixed"` - absent, the hook passes through.
- `ringFriction?: number` - the sliding ring's Coulomb coefficient; absent `DEFAULT_CHAIN_RING_FRICTION` (0.1, a guess to be played).

The `Chain` node carries them unchanged (`ChainNode` is `ChainData` less its anchors), and the editor's chain panel gets a Look select, a Ring select and a friction field.

## The solve

### Why not one combined row

The obvious form eliminates the massless ring into ONE row: the ball's chain terms plus each run's terms weighted by the force balance at the ring (`wA·uA + wB·uB = -u1`).
It is exact while the three directions are spread, and it fails in the case this was asked for.
With the platform and the ball both hanging below the ring, the ball's chain and the platform's run are near one line, the 2x2 is singular, and the feasible set has a CORNER there: two constraints are active at once (the ball cannot fall, and neither can the platform).
One row can only hold one of them.

### The ring as a block

The ring J is a point, never a body of the world.
Every row that meets it is solved TOGETHER, once per pass, with J's velocity eliminated:

- the ball's chain from the ball to J (its `BallChainRow`, winch and all);
- for a fixed ring, the chain's run A→J held at `s` and the run J→B held at `L - s`;
- for a sliding ring, the two runs as ONE row held at `L`, whose direction at J is the bisector `uA + uB`.

Each row `i` has a rate `e_i` at which its far bodies close it with J standing still (bias included), a compliance `w_i` (its far bodies' effective inverse mass over the soft step's mass scale; zero for a run to a static post), its accumulated impulse `λ_i`, the soft step's impulse scale `s_i`, and a direction `d_i` moving J along which shortens it.
Its soft-step update, times `w_i`, is `w_i·λ'_i = w_i·(1 - s_i)·λ_i - e_i - d_i·v`, and J, of mass `M`, starting the substep at `v0`, moves at `v = v0 + (x + Σ λ'_j·d_j) / M` (`x` the drum's impulse, which no row of the block owns).
Substituted, the rows that pull solve `(diag(w) + D·Dᵀ/M)·λ' = w·(1 - s)·λ - e - D·(v0 + x/M)`: at most 3x3, every entry of the order of the compliances and `1/M`, and J's balance holds by construction.

It is solved for the IMPULSES and not for J's velocity on purpose.
The velocity form (`K·v = r`, a 2x2) was the first draft: there a run to a static post enters as an effective MASS, unbounded, floored at 1e7 kg, and the solve's round-off times that left 1e-4 N·s of J's balance unaccounted for, which the `ring-unsolved` invariant (then `ring-imbalance`) caught on `ring-fixed`.

**Which rows pull** is a linear complementarity problem, solved as Box2D's two-point block solver solves its two: every subset of the rows is tried as the active set, the largest first, and the first consistent with itself wins (every active row pulling, every inactive row content to be slack).
The first draft's heuristic, solve all, drop the most negative, solve again, dropped the WRONG row: a slack ball's chain, solved as if it pulled, drove J sideways at 20 m/s, which made the platform's own run read as the most negative, and the platform fell for three frames (`ring-heavy`).

**J is dragged toward the chain's own motion** (`RING_DRAG`, 240 N·s/m: half a kilogram's worth a substep), and the route there is worth keeping.
Strictly free, J is unresisted wherever the rows pull along one line and nearly so a hair off it: the platform below the ring and the ball beside it left J a 0.01 kg stiffness across the line against the ball's 52 kg along it, and one pass flung J a metre sideways (`ring-heavy`, the first draft).
The second draft gave J a MASS, 0.5 kg, which every case passed and Tris's first play did not: half a kilogram between two runs at a 282 kg platform's 2.6 kN is a transverse spring at 131 rad/s, 21 Hz, nothing damped it, and J buzzed on the chain from the moment it threaded on (`session-271f`, "it vibrates rapidly when I attach": J's speed across the chain +4.1, +0.4, -1.8, -0.2, +1.1 m/s frame to frame, 74 mm of second difference at worst, 22 mm at the 90th percentile).
So J carries no momentum: its motion is resisted by a viscous drag toward the velocity of the chain's material where it stands (`chainVelocity`, the nodes either side weighted by nearness), whose impulse over a substep is `D·h·(v - v_chain)` - in the block exactly a mass of `D·h` whose substep starts at the chain's velocity rather than its own, so it regularises the same direction the mass did and nothing carries between substeps to ring.
On the same session the worst second difference is 24 mm, once, where the ball's slack chain snaps taut and catches it; the 90th percentile 4.9 mm.
The drag is between J and the chain, so its reaction goes into the bodies at the chain's nodes either side of J, in the shares the chain's velocity was read in (`pushChain`): applied to nothing it was a force from outside the world wherever those bodies moved, and on the swinging platform it did work, 537 J in 54 unforced frames (`ball-chain-ring`'s `energy-gained`); internal, it only takes energy out.
`RingBuzzMonitor` (`ring-buzz`, in the replay and the playtests) flags J's acceleration reversing five times in twelve frames past 5 mm; `session-271f` is in the corpus (`playtests/regressions/session-271f-ring.json.gz`), 14 violations with the mass and none with the drag.

J moves with the velocity the biased pass solved, before the relax pass reads the rows, as the island moves its bodies after the biased pass.
The impulses go to the far-side bodies through each row's own terms (`applyTerm`), so the platform feels the ball with its real mass, and nothing about it depends on the chain's length.

### Where the ball's row meets it

`BallChainRow.solve` is one scalar impulse plus the drum's motor impulse.
The ring's block takes the ball's row as one of its rows (`BallRowAtRing`): its slack, rate and response as the row reads them with J standing still - J's own term adds nothing to either, being on a static frame - and the direction moving J shortens it.
The drum's motor impulse is solved by the row as before, with J standing still, and enters the block as an impulse on J the runs must carry.
Everything else the row does before its solve (the take-up, the lease, the jam, `room`) reads the ball's side of the path and is unchanged.
The cuff's stop where it jams on the ring is a further row of the block, pushing only and driven by its own gap, or the ball's row made two-sided where the reach is past the chain's length; [scene-chains](../docs/scene-chains.md#the-ring-on-a-chain) has it and the two drafts that failed (`session-173f`, `session-307f`).

### Sliding

A sliding ring is solved IN the block, not stepped beside it.
The rail's ring is moved positionally at each substep's opening because, solved as a light body with its friction applied apart from its row, it ran ahead of the ball and stuck (`BallChainRow.ring`); here J's half kilogram is already in the block, and the friction can be solved with the rows it acts against.
So a sliding ring's rows are not the two runs but their SUM, held at the chain's length (`coef` A + B: the chain passing through the ring), and their DIFFERENCE (A - B: the friction, a rigid row on the chain's slip through the ring).
The difference's direction at J is `dA - dB`, along the chain; the sum's is `dA + dB`, across it.
Coulomb's law as the rail states it - what the chain pulls the ring with along itself at most `μ` times what it pulls it with across - bounds the difference's impulse at `μ·λ_sum·|dA + dB| / |dA - dB|`, read from the sum's impulse as the pass finds it (Box2D's friction reads its normal row's the same way); a straight chain presses on the ring with nothing and holds it with nothing, and neither run may be driven to push.
That makes the block a mixed LCP - the friction boxed both ways - solved by the same trying of cases (`solveBlock`: each row free, on its lower bound or on its upper).
At each substep's opening the split follows J: run A as it measures plus its share of the difference between the chain and the two runs, slack or stretch alike (`resplit`), so the runs' own lengths stay what the chain says of them, for the digest, the drawing, the stops and the release.
Until 2026-12-03 only slack was shared, so a stretched chain charged its whole stretch to run B, and the ring read as at its stop while B measured longer (`session-204f`); [scene-chains](../docs/scene-chains.md#the-ring-on-a-chain) has the numbers.
The split stops a cuff's reach short of either anchor (`RING_STOP`), where the ring is held as a fixed one for the substep: the anchors are closed ends, and a ring never runs off a chain (`ring-slide-stop`: 5.4 cm from the low anchor of a taut sloping chain, against the cuff's 5.3).
Frictionless, the ring runs to where the pull is along the bisector, which on two fixed posts is the bottom of the ellipse (`ring-slide`); with friction it stops inside its cone, having slid (`ring-slide-cone`).

**The softness is the far bodies', and the coupling through J is rigid.**
Box2D's block form, `K·Δ = -Ms·(Ċ + bias) - K·S·λ` over the whole effective mass, put the half kilogram of ring into every run's effective mass: the soft spring holding a 200 kg platform's run was a half-kilogram spring at 60 Hz, and the platform sagged 10 mm on it (`ring-heavy`, against 0.4 mm). How stiff a chain is has nothing to do with what the ring on it weighs; each row's softness scales its far bodies' compliance, `W_ij/ms_i`, and on one row the update is `ropeImpulse`'s exactly.

### The chain while the ring holds it

The chain's `Rope` is split at J into two ropes, A→J and J→B, each keeping its own wrap points so either run still bends around the scenery.
J's contact is on a shapeless frame body outside the world (a `RopeChainRing`'s contact), moved to J each substep; the wrap scans never see it.
The chain's own `RopeRow` stands down for the hold (`standDown`: no rows) and the block carries the chain; the bodies the runs hold join the ball's island (`BallChainRow.sync`).
On release the two runs are joined back into the chain's one `Rope` (wraps A then B, `maxRopeLength` unchanged) and its `RopeRow` resumes warm-started at the smaller of the runs' tensions, the larger having carried the ball, so the platform is not twanged (`ring-release`: 5 mm/s on the release frame against 7 mm/s of its own swing).
The level releases the hold the frame the ball's chain stops ending in its ring, whatever let it go (`BallLevel.syncChainHold`).

Not yet: the pin friction a chain has where it hooks a body that turns (`RopePins`) is left out of the runs, since it would read the moving J as a fixed static; and the runs' leases are not carried back into the chain on release.

## The hook

A chain is no body, so the hook's sweep gains a pass over the chains that take a ring and are not already held (`BallHook.sweepChains`): the cuff's bar swept against each span of the chain's path as a thin quad `CHAIN_GRAB_RADIUS` (5 cm) either side of the line, the grab width rather than the drawn one, as a vine link's grab circle is fat.
A strike threads on at the point of the chain's path nearest the CUFF's centre, as a vine's ring does, never nearer an anchor than the cuff's reach (`ChainRingHold.thread`).
An attach on a body and on a chain in the same step: the earlier wins, and a tie goes to the body (it is the surface the cuff stops on).

**Where along the chain** is the fraction of the path: an authored chain may have slack (its length more than its path), and is drawn straight between its nodes, so the point a third of the way along the path is a third of the way along the chain.

## Drawing

- Both renderers draw an authored chain along `SceneChain.renderPath`: the two runs through J while a ring holds it, its own path otherwise (2D `drawSceneChains`, 3D `ChainVisual`, and `cli render`'s SVG).
- `look: "rope"`: the chain is a `VineCord` (`SceneChain.ropeCord`) and is drawn exactly as a rope vine - in 2D by `drawRopeCord`, pulled out of `drawVines` for it, in 3D by the vine layer's laid-rope tube (`cordsOf` in `render3d/scene.ts`), and skipped by the link layer.
  Its path is resampled every 2 cm along its spans (`resampleChainPath`): the rope is drawn through a smoothed curve, which on a three-point path cut the ring's corner by 6 cm, the cord's body a U above the strands and the cuff in the V; every node is a sample, and the count is set by the chain's length rather than the path's, since the 3D tube rebuilds its mesh whenever its point count changes, which a sliding ring would otherwise do every frame.
- The cuff at J: `ringEnd` answers for a `RopeChainRing` as for a vine's ring - square to the chain through J (`tangent`, from the runs' nodes either side), on the side the ball's chain leaves, with the vine ring's `RIM_FLIP_LEAN` hysteresis (`seat`, once a frame) - so the drawn cuff faces the chain and the slack drape pins to its rim.
- **The drape** (`classes/sceneChainDrape.ts`, `SceneChain.stepDrape`): what both renderers draw is a visual-only Verlet rope of the chain's length, one node per 4 cm, pinned where the sim holds the chain - its anchors, its wrap points and the ring while one holds it, at their arcs along it - and free between, so slack sags and a V the ring lets go of falls back under its own weight (Tris, `session-69f`: "when I let go of the rope it shouldn't immediately snap back"; the V now relaxes over about ten frames as the platform takes up the length). A taut chain is drawn onto its straight line over a few frames. Stepped last in the frame and one-way, as the ball's `SlackChain`; cheap by construction - flat arrays, no step at all for a chain the sim has asleep with no ring and a drape at rest, a taut drape on its line set there - measured in bun at 1.1 µs a frame for `testing.json`'s eleven chains at rest, 1.4 µs for BALL's three, 20 µs while a ring holds one, against sim frames of 0.2-1.5 ms.
- **Interior pins hold the point of the rope at their arc**, between the two nodes either side, each moved by its share of the least correction; only the chain's ends hold nodes outright. Snapped to the nearest node, the ring stood up to half a span off its place along the chain, one side's nodes were spaced wider than the other's, and the rope's lay - laid a share of the length per point - was drawn stretched there as the cuff threaded on (`session-207f`: spans 40% uneven, 7% now and only on the attach frame; `ring-drape-even` red at 1.75 with nearest-node pins).
- **One stretch of the chain's own links** (`sceneChainLinks`, both renderers): an authored chain is drawn as many links as its LENGTH holds, at whatever pitch fills its drawn polyline exactly, anchor to anchor, through the ring and after it - never two pieces meeting at the ring, and never a count that follows the drape's breathing length (Tris: "it's important that the stretch of rope/chain is rendered as one single stretch - particularly relevant for chain links"). Counted from the polyline at a fixed pitch, the far end of a held chain was drawn up to 9.8 mm bare (`ring-links-one-stretch`). The rope look is one cord the same way, its lay against the chain's length.
- **A rope-look chain is drawn in the plane** (`VineCord.atPlane`), where chain-look chains and the cuff are, not set back 25 cm with the vines it borrows its tube from: there the cuff was drawn in front of the rope rather than round it (`session-207f`).
- The editor's chain panel has a **Look** select, a **Ring** select (none, fixed, slide) and, for a sliding ring, its **friction**; on the canvas a chain the cuff threads onto is drawn whole rather than dashed (dashed is what nothing touches), and a rope-look chain with no colour in the rope's.

## Detectors

- Digest: `WorldDigest.ring` (`RingDigest`: the chain, the split, J and its velocity, the runs' impulses), written only while a ring holds, under `finished`'s rule.
- Invariants: `ring-run-over-length` (either run past the authored chains' 50 mm bar), `ring-nan`, `ring-unsolved` (the block found no consistent active set). Sabotaged to always take the full active set, they fire 10-119 times a case; restored, none.
- `cli rings` (`src/sim/chainRingCases.ts`); each stage that turns a case green deletes its `expectedFail` marker.

Nothing damps a ball hung from a ring, as nothing damps one hung from a rail, so the cases read equilibria as the centre a swing turns about (the midpoint of its extremes over two periods) and assert that the late swing is no faster than the early one: a hold that adds energy fails that.

## Stages

0. **Done 2026-12-03.** The case suite, red: `ring-off` green (the opt-in), the other seven `expectedFail`. `ChainData` fields, `RopeChainRing` stub.
1. **Done 2026-12-03, unplayed.** The hook threads onto a chain: sweep, `RopeChainRing`, the split and the join, the block (`level/chainRing.ts`), digest and invariants. `ring-fixed` hangs 0.0 mm from the runs' meet; `ring-pulls-ends-fixed` draws the two weights 69 cm together, symmetric to the millimetre; `ring-heavy` holds the 200 kg platform's chain to 0.4 mm; `ring-release` mends without a twang. A sliding ring is a fixed one until stage 2.
2. **Done 2026-12-03, unplayed.** The sliding ring, in the block (above). `ring-slide` swings about the ellipse's bottom, `ring-slide-cone` stops inside its cone having slid, `ring-slide-stop` stops a reach from the low anchor, `ring-pulls-ends-slide` runs from an off-centre strike to the middle and draws the weights together within a millimetre of symmetric.
3. **Done 2026-12-03, unjudged.** Drawing (above), checked with `cli shot` in 2D and 3D on the strung-chain rig and on BALL.
4. **Done 2026-12-03 in the worktree, unplayed.** `ball.json`'s Chain3 (`0ve44krb`, StaticBody2D33 to StaticBody2D25, body #113) set to `ring: "fixed"`, `look: "rope"`, and a checkpoint `ring` placed on the swing platform beside it (`?checkpoint=ring`). A browser bundle played in headless Chromium from there threads onto it and `cli diverge` finds no divergence (1005 frames, every field within 1e-9; `cli replay` HEALTHY). `playtests/ball-chain-ring.json` plays the same throw headlessly in `bun run test`.

## Not decided

- Whether a ring on a chain with WRAP POINTS (`via`) may slide past one. The split keeps them, and J stopping at a wrap node is the simple answer; sliding round a post is the physical one.
- Whether the drawn chain sags under its own weight. A `Rope` is massless and straight between nodes; the slack drape (`SlackChain`) draws the ball's chain with length to spare, and could draw each run.
