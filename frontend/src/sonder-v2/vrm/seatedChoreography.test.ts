import { describe, expect, it } from "vitest";

import {
  createSeatedChoreographer,
  type ChoreographyInput,
  type ChoreographyOutput,
} from "./seatedChoreography";

function runSeconds(
  choreo: ReturnType<typeof createSeatedChoreographer>,
  seconds: number,
  overrides: Partial<ChoreographyInput> = {},
  startElapsed = 0,
): ChoreographyOutput[] {
  const dt = 0.05;
  const steps = Math.ceil(seconds / dt);
  const out: ChoreographyOutput[] = [];
  for (let i = 0; i < steps; i += 1) {
    const elapsed = startElapsed + (i + 1) * dt;
    out.push(
      choreo.step({
        dt,
        elapsed,
        mood: "idle",
        stageMode: "desk",
        speechLevel: 0,
        userMicLevel: 0,
        pointerX: 0,
        pointerY: 0,
        pokeCount: 0,
        ...overrides,
      }),
    );
  }
  return out;
}

describe("seatedChoreography", () => {
  it("starts casually in desk_relaxed with normalized finite posture weights", () => {
    const choreo = createSeatedChoreographer(42);
    const frame = choreo.step({
      dt: 0.016,
      elapsed: 0.016,
      mood: "idle",
      stageMode: "desk",
      speechLevel: 0,
      userMicLevel: 0,
      pointerX: 0,
      pointerY: 0,
      pokeCount: 0,
    });

    const sum =
      frame.weights.desk_relaxed +
      frame.weights.chin_rest +
      frame.weights.lean_back +
      frame.weights.desk_nap +
      frame.weights.wave_hi;

    expect(frame.weights.desk_relaxed).toBeGreaterThan(0.95);
    expect(sum).toBeCloseTo(1, 4);
    expect(Number.isFinite(frame.spinePitch)).toBe(true);
    expect(Number.isFinite(frame.headYaw)).toBe(true);
  });

  it("cycles organically through chin_rest and lean_back and triggers glances and stretches during idle", () => {
    const choreo = createSeatedChoreographer(101);
    const frames = runSeconds(choreo, 50);

    const maxChin = Math.max(...frames.map((f) => f.weights.chin_rest));
    const maxLean = Math.max(...frames.map((f) => f.weights.lean_back));
    const maxGlanceYaw = Math.max(...frames.map((f) => Math.abs(f.headYaw)));
    const maxStretchBlink = Math.max(...frames.map((f) => f.stretchBlink));

    expect(maxChin).toBeGreaterThan(0.8);
    expect(maxLean).toBeGreaterThan(0.8);
    expect(maxGlanceYaw).toBeGreaterThan(0.18);
    expect(maxStretchBlink).toBeGreaterThan(0.3);
  });

  it("switches to chin_rest when thinking and desk_nap when sleeping", () => {
    const choreo = createSeatedChoreographer(7);

    const thinkFrames = runSeconds(choreo, 3, { mood: "thinking" }, 0);
    expect(thinkFrames[thinkFrames.length - 1].weights.chin_rest).toBeGreaterThan(0.85);

    const sleepFrames = runSeconds(choreo, 3, { mood: "sleeping" }, 3);
    expect(sleepFrames[sleepFrames.length - 1].weights.desk_nap).toBeGreaterThan(0.85);
    expect(sleepFrames[sleepFrames.length - 1].headPitch).toBeGreaterThan(0.18);
  });

  it("triggers friendly wave_hi on first poke and alternates to playful tilt on second poke", () => {
    const choreo = createSeatedChoreographer(99);
    runSeconds(choreo, 1, { pokeCount: 0 }, 0);

    // First poke -> friendly wave
    const poke1 = runSeconds(choreo, 1.0, { pokeCount: 1 }, 1);
    const maxWave1 = Math.max(...poke1.map((f) => f.weights.wave_hi));
    const maxWavePhase = Math.max(...poke1.map((f) => Math.abs(f.wavePhase)));
    expect(maxWave1).toBeGreaterThan(0.8);
    expect(maxWavePhase).toBeGreaterThan(0.7);

    // Let wave finish, then second poke -> curious head tilt (no wave)
    runSeconds(choreo, 2.5, { pokeCount: 1 }, 2);
    const poke2 = runSeconds(choreo, 0.8, { pokeCount: 2 }, 4.5);
    const maxWave2 = Math.max(...poke2.map((f) => f.weights.wave_hi));
    const maxTiltRoll = Math.max(...poke2.map((f) => Math.abs(f.headRoll)));
    expect(maxWave2).toBeLessThan(0.15);
    expect(maxTiltRoll).toBeGreaterThan(0.08);
  });

  it("keeps all output angles finite and safely bounded across 120 seconds", () => {
    const choreo = createSeatedChoreographer(555);
    const frames = runSeconds(choreo, 120);

    for (const f of frames) {
      const vals = [
        f.spinePitch,
        f.spineYaw,
        f.spineRoll,
        f.chestPitch,
        f.headYaw,
        f.headPitch,
        f.headRoll,
        f.eyeOffsetX,
        f.eyeOffsetY,
        f.wavePhase,
        f.fingerTapL,
        f.fingerTapR,
        f.stretchBlink,
        f.smileBoost,
        f.relaxedBoost,
      ];
      for (const v of vals) {
        expect(Number.isFinite(v)).toBe(true);
      }
      expect(Math.abs(f.spinePitch)).toBeLessThanOrEqual(0.25);
      expect(Math.abs(f.headYaw)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(f.headRoll)).toBeLessThanOrEqual(0.3);
    }
  });
});
