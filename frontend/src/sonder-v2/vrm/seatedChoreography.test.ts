import { describe, expect, it } from "vitest";

import {
  createSeatedChoreographer,
  type ChoreographyInput,
  type ChoreographyOutput,
} from "./seatedChoreography";
import { computeScheduleRefreshDelayMs } from "./types";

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

  it("settles main activities to matching act_* weights > 0.85 and emits procedural channels", () => {
    const laptopChoreo = createSeatedChoreographer(11);
    const laptopFrames = runSeconds(laptopChoreo, 3.5, { activity: "laptop" }, 0);
    expect(laptopFrames[laptopFrames.length - 1].weights.act_laptop).toBeGreaterThan(0.85);
    expect(Math.max(...laptopFrames.map((f) => f.laptopTapL))).toBeGreaterThan(0.1);
    expect(Math.max(...laptopFrames.map((f) => f.laptopTapR))).toBeGreaterThan(0.1);

    const drawingChoreo = createSeatedChoreographer(22);
    const drawingFrames = runSeconds(drawingChoreo, 6, { activity: "drawing" }, 0);
    expect(drawingFrames[drawingFrames.length - 1].weights.act_drawing).toBeGreaterThan(0.85);
    expect(Math.max(...drawingFrames.map((f) => Math.abs(f.drawStrokeX)))).toBeGreaterThan(0.1);
    expect(Math.max(...drawingFrames.map((f) => Math.abs(f.drawStrokeZ)))).toBeGreaterThan(0.1);
    const settledDraw = drawingFrames.slice(Math.floor(drawingFrames.length / 3));
    expect(Math.max(...settledDraw.map((f) => f.drawStrokePressure))).toBeGreaterThan(0.75);
    expect(Math.min(...settledDraw.map((f) => f.drawStrokePressure))).toBeLessThan(0.55);
    for (const f of drawingFrames) {
      expect(f.drawStrokePressure).toBeGreaterThanOrEqual(0);
      expect(f.drawStrokePressure).toBeLessThanOrEqual(1);
    }

    const idleChoreo = createSeatedChoreographer(23);
    const idleFrames = runSeconds(idleChoreo, 2, { mood: "idle" }, 0);
    expect(Math.max(...idleFrames.map((f) => f.drawStrokePressure))).toBe(0);

    const gamingChoreo = createSeatedChoreographer(33);
    const gamingFrames = runSeconds(gamingChoreo, 3.5, { activity: "gaming" }, 0);
    expect(gamingFrames[gamingFrames.length - 1].weights.act_gaming).toBeGreaterThan(0.85);
    expect(Math.max(...gamingFrames.map((f) => Math.abs(f.gameThumbL)))).toBeGreaterThan(0.1);
    expect(Math.max(...gamingFrames.map((f) => Math.abs(f.gameThumbR)))).toBeGreaterThan(0.1);

    const readingChoreo = createSeatedChoreographer(44);
    const readingFrames = runSeconds(readingChoreo, 6, { activity: "reading" }, 0);
    expect(readingFrames[readingFrames.length - 1].weights.act_reading).toBeGreaterThan(0.85);
    expect(Math.max(...readingFrames.map((f) => f.pageTurnPhase))).toBeGreaterThan(0.5);
  });

  it("plays tea micro-action on trigger, ramps teaStage 0 -> 2 -> 0, and returns to main activity", () => {
    const choreo = createSeatedChoreographer(61);
    runSeconds(choreo, 2.5, { activity: "laptop" }, 0);

    const trigger = { kind: "tea" as const, seq: 1 };
    const teaFrames = runSeconds(
      choreo,
      17.5,
      { activity: "laptop", microActionTrigger: trigger },
      2.5,
    );

    expect(teaFrames[0].activeMicroAction).toBe("tea");
    expect(Math.max(...teaFrames.map((f) => f.weights.micro_tea_reach))).toBeGreaterThan(0.6);
    expect(Math.max(...teaFrames.map((f) => f.weights.micro_tea_sip))).toBeGreaterThan(0.7);
    expect(Math.max(...teaFrames.map((f) => f.teaStage))).toBeGreaterThan(1.85);

    // Check 14.0s cadence checkpoints (dt = 0.05s => index 27 is ~1.4s, 99 is ~5.0s, 229 is ~11.5s, 289 is ~14.5s)
    expect(teaFrames[27].teaStage).toBeGreaterThan(0.8);
    expect(teaFrames[27].weights.micro_tea_reach).toBeGreaterThan(0.85);
    expect(teaFrames[99].teaStage).toBeGreaterThan(1.85);
    expect(teaFrames[99].weights.micro_tea_sip).toBeGreaterThan(0.85);
    expect(teaFrames[229].weights.micro_tea_reach).toBeGreaterThan(0.8);
    expect(teaFrames[289].activeMicroAction).toBe("none");
    expect(teaFrames[289].teaStage).toBeLessThan(0.05);

    const peakIdx = teaFrames.reduce(
      (best, cur, idx, arr) => (cur.teaStage > arr[best].teaStage ? idx : best),
      0,
    );
    expect(teaFrames[0].teaStage).toBeLessThan(0.4);
    expect(teaFrames[peakIdx].teaStage).toBeGreaterThan(1.85);

    const endFrame = teaFrames[teaFrames.length - 1];
    expect(endFrame.activeMicroAction).toBe("none");
    expect(endFrame.teaStage).toBeLessThan(0.05);
    expect(endFrame.weights.act_laptop).toBeGreaterThan(0.85);
  });

  it("plays relaxing micro-action with lean_back > 0.7 and returns to main activity", () => {
    const choreo = createSeatedChoreographer(62);
    runSeconds(choreo, 2.5, { activity: "reading" }, 0);

    const trigger = { kind: "relaxing" as const, seq: 2 };
    const relaxFrames = runSeconds(
      choreo,
      17,
      { activity: "reading", microActionTrigger: trigger },
      2.5,
    );

    expect(relaxFrames[0].activeMicroAction).toBe("relaxing");
    expect(Math.max(...relaxFrames.map((f) => f.weights.lean_back))).toBeGreaterThan(0.7);

    const endFrame = relaxFrames[relaxFrames.length - 1];
    expect(endFrame.activeMicroAction).toBe("none");
    expect(endFrame.weights.act_reading).toBeGreaterThan(0.85);
  });

  it("interrupts sleep desk_nap and mid-tea immediately when mood switches to texting or speaking", () => {
    const sleepChoreo = createSeatedChoreographer(71);
    const asleep = runSeconds(sleepChoreo, 3, { mood: "idle", activity: "sleep" }, 0);
    expect(asleep[asleep.length - 1].weights.desk_nap).toBeGreaterThan(0.85);

    const interruptText = runSeconds(
      sleepChoreo,
      0.8,
      { mood: "texting", activity: "sleep" },
      3,
    );
    expect(interruptText[interruptText.length - 1].weights.desk_nap).toBeLessThan(0.15);

    for (const wakeMood of ["speaking", "woken", "poked"] as const) {
      const c = createSeatedChoreographer(75);
      runSeconds(c, 3, { mood: "idle", activity: "sleep" }, 0);
      const wakeFrames = runSeconds(
        c,
        0.8,
        { mood: wakeMood, activity: "sleep" },
        3,
      );
      expect(wakeFrames[wakeFrames.length - 1].weights.desk_nap).toBeLessThan(0.15);
    }

    const teaChoreo = createSeatedChoreographer(72);
    runSeconds(
      teaChoreo,
      7,
      { activity: "laptop", microActionTrigger: { kind: "tea", seq: 1 } },
      0,
    );
    const interrupted = runSeconds(
      teaChoreo,
      0.8,
      {
        mood: "speaking",
        speechLevel: 0.5,
        activity: "laptop",
        microActionTrigger: { kind: "tea", seq: 1 },
      },
      7,
    );
    expect(interrupted[0].activeMicroAction).toBe("none");
    expect(interrupted[interrupted.length - 1].teaStage).toBeLessThan(0.15);
  });

  it("keeps all new outputs finite and bounded across 180s and computes schedule refresh delays", () => {
    const choreo = createSeatedChoreographer(88);
    const frames = [
      ...runSeconds(choreo, 60, { activity: "laptop" }, 0),
      ...runSeconds(choreo, 60, { activity: "drawing" }, 60),
      ...runSeconds(choreo, 60, { activity: "gaming" }, 120),
    ];

    for (const f of frames) {
      const vals = [
        f.teaStage,
        f.drawStrokeX,
        f.drawStrokeZ,
        f.gameThumbL,
        f.gameThumbR,
        f.pageTurnPhase,
        f.laptopTapL,
        f.laptopTapR,
      ];
      for (const v of vals) {
        expect(Number.isFinite(v)).toBe(true);
      }
      expect(f.teaStage).toBeGreaterThanOrEqual(0);
      expect(f.teaStage).toBeLessThanOrEqual(2);
      expect(f.pageTurnPhase).toBeGreaterThanOrEqual(0);
      expect(f.pageTurnPhase).toBeLessThanOrEqual(1);
      expect(f.laptopTapL).toBeGreaterThanOrEqual(0);
      expect(f.laptopTapL).toBeLessThanOrEqual(1);
      expect(f.laptopTapR).toBeGreaterThanOrEqual(0);
      expect(f.laptopTapR).toBeLessThanOrEqual(1);
      expect(Math.abs(f.drawStrokeX)).toBeLessThanOrEqual(1);
      expect(Math.abs(f.drawStrokeZ)).toBeLessThanOrEqual(1);
      expect(Math.abs(f.gameThumbL)).toBeLessThanOrEqual(1);
      expect(Math.abs(f.gameThumbR)).toBeLessThanOrEqual(1);
    }

    const now = Date.UTC(2026, 11, 31, 10, 0, 0);
    const futureIso = new Date(now + 12_000).toISOString();
    const pastIso = new Date(now - 5_000).toISOString();

    expect(computeScheduleRefreshDelayMs(futureIso, now)).toBe(12_500);
    expect(computeScheduleRefreshDelayMs(pastIso, now)).toBe(50);
    expect(computeScheduleRefreshDelayMs(null, now)).toBeNull();
    expect(computeScheduleRefreshDelayMs(undefined, now)).toBeNull();
    expect(computeScheduleRefreshDelayMs("", now)).toBeNull();
    expect(computeScheduleRefreshDelayMs("not-a-date", now)).toBeNull();

    // Deterministic PRNG triggers a micro-action within 150-270s during awake activity
    const prngChoreo = createSeatedChoreographer(2026);
    const longFrames = runSeconds(prngChoreo, 275, { activity: "laptop" }, 0);
    const sawAutoMicro = longFrames.some((f) => f.activeMicroAction !== "none");
    expect(sawAutoMicro).toBe(true);
  });
});
