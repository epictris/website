// The number of links a shackled chain is drawn with, against browser runs
// in `playtests/links/`, replayed from their level and inputs. See "The links
// are counted by the chain's length" in docs/slack-chain-drape.md.
//
// One statement: a chain whose length does not change keeps its links. On
// every step the chain is shackled (no throw paying it out), and was on the
// step before with the same `maxRopeLength`, `ballChainLayout` lays the same
// number of links as it did then.
//
// - Red on `session-412f` before the count was taken from the ring's centre:
//   a 27 cm chain clamped on a rail, swung under it, was drawn with five
//   links, then seven, then five, 14 times, the straight distance from the
//   loop to the cuff's hinge pin growing and shrinking across 22.2 cm with
//   the angle the chain met the ring at.
// - Red on `session-268f` before the count was held (LINK_COUNT_HOLD): a
//   length 1.2 mm of wobble wide, lying across an even number of links,
//   flipped it once at a fixed length.
//
// Each run must still put a length across an even number of links while the
// chain's length holds - the drawn length or the one the count is taken
// from, for at least MIN_CROSSINGS steps - so a change that stops a
// recording reproducing its scene fails here rather than passing on nothing.

import { strict as assert } from "node:assert";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { levelFromRecording } from "../src/sim/replay";
import { recordingDeserializer } from "../src/sim/trace";
import { ballChainLayout } from "../src/render/ballChainPath";
import { CHAIN_LINK_LEN } from "../src/render/chainMetrics";
import { BallPlayer } from "../src/classes/ballPlayer";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DIR = join(ROOT, "playtests", "links");
const MIN_CROSSINGS = 1;

// Which band between two even numbers of links `length` lies in.
const band = (length: number): number => Math.floor(length / CHAIN_LINK_LEN / 2);

let failed = 0;
for (const file of readdirSync(DIR).filter((f) => f.endsWith(".json")).sort()) {
  const rec = JSON.parse(readFileSync(join(DIR, file), "utf8"));
  const level = levelFromRecording(rec);
  const de = recordingDeserializer(rec);
  let prev: { count: number | undefined; max: number; drawn: number; counted: number } | null = null;
  let crossings = 0;
  const changed: number[] = [];
  for (let f = 0; f < rec.frames.length; f++) {
    level.physicsProcess(de(rec.frames[f]), 1 / 60);
    const frame = f + 1;
    const ball = level.ball;
    const drape = ball.chainSlack;
    const chain = ball.chain;
    if (drape === null || chain === null || ball.hookInFlight !== null) {
      prev = null;
      continue;
    }
    const layout = ballChainLayout(ball, drape.pathLoopToAnchor(1), 1, {
      centre: ball.renderLoopCenter(1),
      inner: BallPlayer.LOOP_RADIUS,
      outer: BallPlayer.LOOP_RADIUS,
    });
    const now = {
      count: layout.count,
      max: chain.maxRopeLength,
      drawn: band(drape.chainLength(1)),
      counted: band(drape.linkCountLength()),
    };
    if (prev !== null && prev.max === now.max) {
      if (prev.drawn !== now.drawn || prev.counted !== now.counted) crossings++;
      if (prev.count !== now.count) changed.push(frame);
    }
    prev = now;
  }

  const lines: string[] = [];
  const check = (ok: boolean, what: string): void => {
    lines.push(`  ${ok ? "PASS" : "FAIL"}  ${what}`);
    if (!ok) failed++;
  };
  check(
    crossings >= MIN_CROSSINGS,
    `a length still crosses an even number of links at a fixed chain length (${crossings} steps >= ${MIN_CROSSINGS})`,
  );
  check(
    changed.length === 0,
    `a chain whose length does not change keeps its links (${changed.length} changes` +
      (changed.length > 0 ? `, at f${changed.slice(0, 8).join(", f")}` : "") + ")",
  );
  console.log(`${file}\n${lines.join("\n")}`);
}

assert.equal(failed, 0, `${failed} link count check(s) failed`);
console.log("RESULT: PASS");
