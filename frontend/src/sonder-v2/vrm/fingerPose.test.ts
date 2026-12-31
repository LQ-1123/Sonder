import { describe, expect, it } from "vitest";

import {
  blendHandFingerPose,
  blendWeightedHandFingerPoses,
  computeGamingFingerPose,
  computeIdleFingerPose,
  computeLaptopFingerPose,
  computeLeftDrawingFingerPose,
  computeReadingFingerPose,
  computeRightDrawingFingerPose,
  computeSleepNapFingerPose,
  computeSoftCupFingerPose,
  computeTeaLeftFingerPose,
  computeWaveFingerPose,
  scalarCurlToHandPose,
  type HandFingerPose,
} from "./fingerPose";

function assertAllFinite(pose: HandFingerPose): void {
  for (const f of pose.fingers) {
    expect(Number.isFinite(f.prox)).toBe(true);
    expect(Number.isFinite(f.inter)).toBe(true);
    expect(Number.isFinite(f.dist)).toBe(true);
    expect(Number.isFinite(f.splay)).toBe(true);
  }
  expect(Number.isFinite(pose.thumb.metaOpp)).toBe(true);
  expect(Number.isFinite(pose.thumb.metaFlex)).toBe(true);
  expect(Number.isFinite(pose.thumb.prox)).toBe(true);
  expect(Number.isFinite(pose.thumb.dist)).toBe(true);
}

describe("fingerPose", () => {
  it("matches legacy scalar applyHandCurl ratios and clamps", () => {
    const mid = scalarCurlToHandPose(0.5, 0.04);
    expect(mid.fingers[0].prox).toBeCloseTo(0.56 * 0.5 * 0.9, 6);
    expect(mid.fingers[1].inter).toBeCloseTo(0.78 * 0.5 * 1.0, 6);
    expect(mid.fingers[2].dist).toBeCloseTo(0.46 * 0.5 * 1.06, 6);
    expect(mid.fingers[3].prox).toBeCloseTo(0.56 * 0.5 * 1.12, 6);
    expect(mid.fingers[0].splay).toBe(0);
    expect(mid.thumb.metaOpp).toBeCloseTo(0.16 * 0.5, 6);
    expect(mid.thumb.metaFlex).toBe(0);
    expect(mid.thumb.prox).toBeCloseTo(0.28 * 0.5 + 0.04, 6);
    expect(mid.thumb.dist).toBeCloseTo(0.22 * 0.5 + 0.028, 6);

    const hi = scalarCurlToHandPose(3.0, 0);
    for (const f of hi.fingers) {
      expect(f.prox).toBeLessThanOrEqual(1.05);
      expect(f.inter).toBeLessThanOrEqual(1.25);
      expect(f.dist).toBeLessThanOrEqual(0.85);
    }

    const lo = scalarCurlToHandPose(0, -1);
    expect(lo.thumb.prox).toBe(0.02);
    expect(lo.thumb.dist).toBe(0.02);
    expect(lo.fingers[0].prox).toBe(0);
  });

  it("blends poses at endpoints, midpoint, and clamps t to [0, 1]", () => {
    const a = scalarCurlToHandPose(0.2);
    const b = computeRightDrawingFingerPose({
      strokeX: 0,
      strokeZ: 0,
      strokePressure: 1,
      elapsed: 0,
    });

    const at0 = blendHandFingerPose(a, b, -0.5);
    const at1 = blendHandFingerPose(a, b, 1.5);
    const mid = blendHandFingerPose(a, b, 0.5);

    expect(at0.fingers[0].prox).toBeCloseTo(a.fingers[0].prox, 6);
    expect(at1.fingers[0].prox).toBeCloseTo(b.fingers[0].prox, 6);
    expect(at1.thumb.metaOpp).toBeCloseTo(b.thumb.metaOpp, 6);
    expect(mid.fingers[2].inter).toBeCloseTo(
      (a.fingers[2].inter + b.fingers[2].inter) * 0.5,
      6,
    );
    expect(mid.thumb.metaFlex).toBeCloseTo(
      (a.thumb.metaFlex + b.thumb.metaFlex) * 0.5,
      6,
    );
  });

  it("produces right-hand tripod hierarchy, strong thumb opposition, and stroke articulation", () => {
    const neutral = computeRightDrawingFingerPose({
      strokeX: 0,
      strokeZ: 0,
      strokePressure: 0.9,
      elapsed: 0,
    });
    assertAllFinite(neutral);

    const [index, middle, ring, little] = neutral.fingers;
    expect(ring.prox).toBeGreaterThan(middle.prox);
    expect(middle.prox).toBeGreaterThan(index.prox);
    expect(little.prox).toBeGreaterThan(middle.prox);
    expect(neutral.thumb.metaOpp).toBeGreaterThan(0.4);
    expect(neutral.thumb.metaFlex).toBeGreaterThan(0.25);

    const strokePull = computeRightDrawingFingerPose({
      strokeX: 0,
      strokeZ: -1,
      strokePressure: 1,
      elapsed: 0.4,
    });
    const strokePush = computeRightDrawingFingerPose({
      strokeX: 0,
      strokeZ: 1,
      strokePressure: 1,
      elapsed: 0.4,
    });
    expect(strokePull.fingers[0].inter - strokePush.fingers[0].inter).toBeGreaterThan(
      0.25,
    );
    expect(strokePull.thumb.prox - strokePush.thumb.prox).toBeGreaterThan(0.15);

    const strokeLeft = computeRightDrawingFingerPose({
      strokeX: -1,
      strokeZ: 0,
      strokePressure: 1,
      elapsed: 0.4,
    });
    const strokeRight = computeRightDrawingFingerPose({
      strokeX: 1,
      strokeZ: 0,
      strokePressure: 1,
      elapsed: 0.4,
    });
    expect(Math.abs(strokeRight.fingers[0].splay - strokeLeft.fingers[0].splay)).toBeGreaterThan(
      0.06,
    );
    expect(Math.abs(strokeRight.thumb.prox - strokeLeft.thumb.prox)).toBeGreaterThan(0.06);
  });

  it("produces left-hand natural cascade and gentle time-varying micro-motion", () => {
    const t0 = computeLeftDrawingFingerPose({
      strokeX: 0,
      strokeZ: 0,
      strokePressure: 0.7,
      elapsed: 0,
    });
    const t1 = computeLeftDrawingFingerPose({
      strokeX: 0,
      strokeZ: 0,
      strokePressure: 0.7,
      elapsed: 1.4,
    });
    assertAllFinite(t0);
    assertAllFinite(t1);

    const [index, middle, ring, little] = t0.fingers;
    expect(little.inter).toBeGreaterThan(ring.inter);
    expect(ring.inter).toBeGreaterThan(middle.inter);
    expect(middle.inter).toBeGreaterThan(index.inter);

    const maxDelta = Math.max(
      Math.abs(t1.fingers[0].prox - t0.fingers[0].prox),
      Math.abs(t1.fingers[1].prox - t0.fingers[1].prox),
      Math.abs(t1.fingers[2].prox - t0.fingers[2].prox),
      Math.abs(t1.fingers[3].prox - t0.fingers[3].prox),
    );
    expect(maxDelta).toBeGreaterThan(0.01);
    expect(maxDelta).toBeLessThan(0.08);
  });

  it("blends weighted poses and falls back cleanly when total weight is zero", () => {
    const fallback = scalarCurlToHandPose(0.2);
    const a = scalarCurlToHandPose(0.0);
    const b = scalarCurlToHandPose(1.0);

    const empty = blendWeightedHandFingerPoses(
      [
        { weight: 0, pose: a },
        { weight: -1, pose: b },
      ],
      fallback,
    );
    expect(empty.fingers[0].prox).toBeCloseTo(fallback.fingers[0].prox, 6);

    const blended = blendWeightedHandFingerPoses(
      [
        { weight: 1, pose: a },
        { weight: 3, pose: b },
      ],
      fallback,
    );
    expect(blended.fingers[1].prox).toBeCloseTo(b.fingers[1].prox * 0.75, 6);
  });

  it("generates independent staggered typing fingers for laptop", () => {
    const l0 = computeLaptopFingerPose("left", { tapIntensity: 0.8, elapsed: 0.2 });
    const l1 = computeLaptopFingerPose("left", { tapIntensity: 0.8, elapsed: 0.45 });
    const r0 = computeLaptopFingerPose("right", { tapIntensity: 0.8, elapsed: 0.2 });
    assertAllFinite(l0);
    assertAllFinite(l1);
    assertAllFinite(r0);

    // Fingers are not locked to a uniform curl at a single moment
    const spread =
      Math.max(...l0.fingers.map((f) => f.prox)) -
      Math.min(...l0.fingers.map((f) => f.prox));
    expect(spread).toBeGreaterThan(0.12);

    // Staggered animation produces visible deltas over time
    const moved = l0.fingers.some((f, i) => Math.abs(f.prox - l1.fingers[i].prox) > 0.03);
    expect(moved).toBe(true);
  });

  it("generates gaming bumper/grip/thumb poses for both hands", () => {
    const gL = computeGamingFingerPose("left", { thumbSignal: 0.8, elapsed: 0.4 });
    const gR = computeGamingFingerPose("right", { thumbSignal: -0.7, elapsed: 0.4 });
    const gL2 = computeGamingFingerPose("left", { thumbSignal: -0.8, elapsed: 0.9 });
    assertAllFinite(gL);
    assertAllFinite(gR);
    assertAllFinite(gL2);

    expect(gL.fingers[1].inter).toBeGreaterThan(0.65);
    expect(gL.fingers[2].prox).toBeGreaterThan(gL.fingers[1].prox);
    expect(Math.abs(gL.thumb.prox - gL2.thumb.prox)).toBeGreaterThan(0.12);
    expect(gR.fingers[0].splay).toBeGreaterThan(0);
  });

  it("extends right index finger during reading page turn while steadying middle finger", () => {
    const restR = computeReadingFingerPose("right", { pageTurnPhase: 0, elapsed: 0.5 });
    const turnR = computeReadingFingerPose("right", { pageTurnPhase: 1, elapsed: 0.5 });
    const turnL = computeReadingFingerPose("left", { pageTurnPhase: 1, elapsed: 0.5 });
    assertAllFinite(restR);
    assertAllFinite(turnR);
    assertAllFinite(turnL);

    expect(restR.fingers[0].prox - turnR.fingers[0].prox).toBeGreaterThan(0.18);
    expect(turnR.fingers[0].splay).toBeGreaterThan(restR.fingers[0].splay);
    expect(Math.abs(turnR.fingers[1].inter - restR.fingers[1].inter)).toBeLessThan(0.08);
    expect(turnL.thumb.prox).toBeGreaterThan(0.24);
  });

  it("opens teacup hand on reach, wraps handle firmly, and keeps pinky gracefully poised", () => {
    const reach = computeTeaLeftFingerPose({ teaStage: 0.1, elapsed: 0 });
    const hold = computeTeaLeftFingerPose({ teaStage: 1.0, elapsed: 0 });
    const sip = computeTeaLeftFingerPose({ teaStage: 2.0, elapsed: 0 });
    assertAllFinite(reach);
    assertAllFinite(hold);
    assertAllFinite(sip);

    expect(hold.fingers[1].inter).toBeGreaterThan(reach.fingers[1].inter + 0.25);
    expect(hold.fingers[2].inter).toBeGreaterThan(hold.fingers[3].inter + 0.2);
    expect(sip.thumb.metaOpp).toBeGreaterThanOrEqual(hold.thumb.metaOpp);
  });

  it("produces natural idle cascade, fanned wave, soft cup, and sleep nap poses", () => {
    const idle = computeIdleFingerPose("right", { tapSignal: 0, elapsed: 0.2 });
    const tap = computeIdleFingerPose("right", { tapSignal: 0.16, elapsed: 0.2 });
    const wave = computeWaveFingerPose({ wavePhase: 0.8, elapsed: 0.3 });
    const cup = computeSoftCupFingerPose(0.9, 0.3);
    const nap = computeSleepNapFingerPose(0.3);
    [idle, tap, wave, cup, nap].forEach(assertAllFinite);

    expect(idle.fingers[3].inter).toBeGreaterThan(idle.fingers[0].inter + 0.2);
    expect(
      tap.fingers.some((f, i) => f.prox > idle.fingers[i].prox + 0.02),
    ).toBe(true);
    expect(wave.fingers[0].splay).toBeGreaterThan(idle.fingers[0].splay);
    expect(wave.fingers[3].splay).toBeLessThan(idle.fingers[3].splay);
    expect(nap.fingers[2].inter).toBeGreaterThan(idle.fingers[2].inter);
  });
});
