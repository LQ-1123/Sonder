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

  it("plays wake_stretch with chest arch and squinted blink when mood is woken", () => {
    const choreo = createSeatedChoreographer(33);
    const frames = runSeconds(choreo, 3.6, { mood: "woken" }, 0);

    const maxStretchWeight = Math.max(...frames.map((f) => f.weights.wake_stretch));
    const minChestPitch = Math.min(...frames.map((f) => f.chestPitch));
    const minSpinePitch = Math.min(...frames.map((f) => f.spinePitch));
    const maxStretchBlink = Math.max(...frames.map((f) => f.stretchBlink));
    const maxYawnOh = Math.max(...frames.map((f) => f.yawnOh));

    expect(maxStretchWeight).toBeGreaterThan(0.7);
    expect(minChestPitch).toBeLessThan(0);
    expect(minSpinePitch).toBeLessThan(0);
    expect(maxStretchBlink).toBeGreaterThan(0.5);
    expect(maxYawnOh).toBeGreaterThan(0.1);
  });

  it("plays yawning mouth/blink/yawn_cover and head nod-off droop + snap-back when mood is drowsy", () => {
    const choreo = createSeatedChoreographer(77);
    const frames = runSeconds(choreo, 20, { mood: "drowsy" }, 0);

    expect(Math.max(...frames.map((f) => f.yawnAa))).toBeGreaterThan(0.7);
    expect(Math.max(...frames.map((f) => f.yawnOh))).toBeGreaterThan(0.4);
    expect(Math.max(...frames.map((f) => f.yawnBlink))).toBeGreaterThan(0.7);
    expect(Math.max(...frames.map((f) => f.weights.yawn_cover))).toBeGreaterThan(0.7);
    expect(Math.max(...frames.map((f) => f.drowsyBlink))).toBeGreaterThan(0.6);

    // Verify nod-off droop (> 0.18) followed by a snap-back (< 0.08)
    let sawPeak = false;
    let sawSnapBack = false;
    for (const f of frames) {
      if (f.headPitch > 0.18) sawPeak = true;
      else if (sawPeak && f.headPitch < 0.08) {
        sawSnapBack = true;
        break;
      }
    }
    expect(sawPeak).toBe(true);
    expect(sawSnapBack).toBe(true);
  });

  it("returns smoothly to normal idle cycle with zero yawn/drowsy bleed when leaving drowsy", () => {
    const choreo = createSeatedChoreographer(123);
    runSeconds(choreo, 10, { mood: "drowsy" }, 0);
    const recovered = runSeconds(choreo, 4, { mood: "idle" }, 10);
    const last = recovered[recovered.length - 1];

    expect(last.yawnAa).toBeLessThan(0.05);
    expect(last.yawnOh).toBeLessThan(0.05);
    expect(last.yawnBlink).toBeLessThan(0.05);
    expect(last.drowsyBlink).toBeLessThan(0.05);
    expect(last.weights.yawn_cover).toBeLessThan(0.05);
  });

  it("keeps all output angles finite and safely bounded across 120 seconds", () => {
    const choreo = createSeatedChoreographer(555);
    const frames = [
      ...runSeconds(choreo, 40, { mood: "idle" }, 0),
      ...runSeconds(choreo, 20, { mood: "woken" }, 40),
      ...runSeconds(choreo, 60, { mood: "drowsy" }, 60),
    ];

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
        f.yawnAa,
        f.yawnOh,
        f.yawnBlink,
        f.drowsyBlink,
        f.smileBoost,
        f.relaxedBoost,
      ];
      for (const v of vals) {
        expect(Number.isFinite(v)).toBe(true);
      }
      for (const b of [f.yawnAa, f.yawnOh, f.yawnBlink, f.drowsyBlink]) {
        expect(b).toBeGreaterThanOrEqual(0);
        expect(b).toBeLessThanOrEqual(1);
      }
      expect(Math.abs(f.spinePitch)).toBeLessThanOrEqual(0.25);
      expect(Math.abs(f.headYaw)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(f.headRoll)).toBeLessThanOrEqual(0.3);
    }
  });
});
