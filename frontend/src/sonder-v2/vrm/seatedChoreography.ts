import type { VrmMoodState, VrmStageMode } from "./types";

export type SeatedPostureId =
  | "desk_relaxed"
  | "chin_rest"
  | "lean_back"
  | "desk_nap"
  | "wave_hi"
  | "wake_stretch"
  | "yawn_cover";

export interface ChoreographyInput {
  dt: number;
  elapsed: number;
  mood: VrmMoodState;
  stageMode: VrmStageMode;
  speechLevel: number;
  userMicLevel: number;
  pointerX: number;
  pointerY: number;
  pokeCount: number;
}

export interface ChoreographyOutput {
  weights: Record<SeatedPostureId, number>;
  spinePitch: number;
  spineYaw: number;
  spineRoll: number;
  chestPitch: number;
  headYaw: number;
  headPitch: number;
  headRoll: number;
  eyeOffsetX: number;
  eyeOffsetY: number;
  wavePhase: number;
  fingerTapL: number;
  fingerTapR: number;
  stretchBlink: number;
  yawnAa: number;
  yawnOh: number;
  yawnBlink: number;
  drowsyBlink: number;
  smileBoost: number;
  relaxedBoost: number;
}

export interface SeatedChoreographer {
  step: (input: ChoreographyInput) => ChoreographyOutput;
}

const POSTURE_IDS: SeatedPostureId[] = [
  "desk_relaxed",
  "chin_rest",
  "lean_back",
  "desk_nap",
  "wave_hi",
  "wake_stretch",
  "yawn_cover",
];

// Organic idle posture rotation pattern (never freezes in one rigid stance!)
const IDLE_CYCLE: SeatedPostureId[] = [
  "desk_relaxed",
  "chin_rest",
  "desk_relaxed",
  "lean_back",
];

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function damp(cur: number, target: number, lambda: number, dt: number): number {
  return cur + (target - cur) * (1 - Math.exp(-lambda * dt));
}

/**
 * Deterministic seeded PRNG (Mulberry32) so idle choreography feels organic
 * while remaining reproducible and cleanly unit-testable.
 */
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Living seated idle & gesture choreographer.
 * Drives smooth transitions across relaxed desk postures, spontaneous window/mug glances
 * (eyes leading head), occasional shoulder/neck stretches, conversational speech emphasis,
 * thinking chin-rest, desk nap, and playful alternating poke reactions (friendly wave / tilt).
 */
export function createSeatedChoreographer(seed = 20261230): SeatedChoreographer {
  const rng = createRng(seed);
  const randRange = (min: number, max: number) => min + rng() * (max - min);

  // Smoothly blended posture weights
  const weights: Record<SeatedPostureId, number> = {
    desk_relaxed: 1,
    chin_rest: 0,
    lean_back: 0,
    desk_nap: 0,
    wave_hi: 0,
    wake_stretch: 0,
    yawn_cover: 0,
  };

  // Idle posture cycle state
  let cycleIdx = 0;
  let nextPostureAt = randRange(9.5, 13.0);

  // Spontaneous environmental glance state (window or coffee mug/notebook)
  let nextGlanceAt = randRange(6.5, 10.5);
  let glanceEndAt = -1;
  let glanceStartAt = -1;
  let glanceTargetYaw = 0;
  let glanceTargetPitch = 0;
  let returnSmileUntil = -1;

  // Spontaneous subtle shoulder relax / gentle neck roll
  let nextStretchAt = randRange(19.0, 27.0);
  let stretchStartAt = -1;
  let stretchEndAt = -1;
  let stretchDir = 1;

  // Subtle occasional finger-tapping rhythm on desk mat
  let nextTapAt = randRange(5.0, 9.5);
  let tapEndAt = -1;

  // Poke reaction tracker (alternates friendly wave & playful head tilt)
  let lastPokeCount = 0;
  let waveUntil = -1;
  let tiltUntil = -1;
  let waveStartAt = 0;

  // Waking big stretch envelope (~3.5s)
  let wasWoken = false;
  let wakeStretchStartAt = -1;

  // Drowsy yawn & head nod-off state
  let wasDrowsy = false;
  let nextYawnAt = -1;
  let yawnStartAt = -1;
  let yawnEndAt = -1;
  let nodCycleStartAt = -1;
  let nodCycleDur = 4.8;
  let nodTiltDir = 1;

  // Smoothed continuous channels
  let curSpinePitch = 0.05;
  let curSpineYaw = 0.04;
  let curSpineRoll = -0.02;
  let curChestPitch = 0.02;
  let curHeadYaw = 0;
  let curHeadPitch = 0;
  let curHeadRoll = 0;
  let curEyeX = 0;
  let curEyeY = 0;
  let curYawnAa = 0;
  let curYawnOh = 0;
  let curYawnBlink = 0;
  let curDrowsyBlink = 0;

  const step = (input: ChoreographyInput): ChoreographyOutput => {
    const dt = clamp(input.dt, 0.001, 0.08);
    const t = Math.max(0, input.elapsed);
    const { mood, stageMode, speechLevel, userMicLevel, pointerX, pointerY, pokeCount } = input;

    const sleeping = mood === "sleeping";
    const thinking = mood === "thinking";
    const texting = mood === "texting";
    const woken = mood === "woken";
    const drowsy = mood === "drowsy";
    const speaking = mood === "speaking" || speechLevel > 0.04;
    const isIdle = mood === "idle" && !speaking;

    // Detect fresh woken entry for big morning stretch (~3.5s)
    if (woken && !wasWoken) {
      wakeStretchStartAt = t;
    }
    wasWoken = woken;
    const wakeStretchDur = 3.5;
    const wakeStretchU = woken ? clamp((t - wakeStretchStartAt) / wakeStretchDur, 0, 1) : 0;
    const wakeStretchEnv = woken ? Math.sin(wakeStretchU * Math.PI) : 0;

    // Detect fresh drowsy entry: ensure first yawn fires inside 2.5–5.0s
    if (drowsy && !wasDrowsy) {
      nextYawnAt = t + randRange(2.5, 5.0);
      yawnStartAt = -1;
      yawnEndAt = -1;
      nodCycleStartAt = t;
      nodCycleDur = randRange(4.2, 6.0);
      nodTiltDir = rng() < 0.5 ? 1 : -1;
    }
    wasDrowsy = drowsy;

    // Drowsy yawn timer (3.2s duration, repeats every 9–15s)
    if (drowsy && !speaking) {
      if (t >= nextYawnAt && t > yawnEndAt) {
        yawnStartAt = t;
        yawnEndAt = t + 3.2;
        nextYawnAt = yawnEndAt + randRange(9.0, 15.0);
      }
    } else {
      yawnEndAt = -1;
    }
    const inYawn = drowsy && t >= yawnStartAt && t <= yawnEndAt;
    const yawnU = inYawn ? clamp((t - yawnStartAt) / 3.2, 0, 1) : 0;
    const yawnEnv = inYawn ? Math.sin(yawnU * Math.PI) : 0;

    // Drowsy head nod-off cycle (paused during active yawn)
    let nodPitch = 0;
    let nodRoll = 0;
    let nodBlinkTarget = 0;
    if (drowsy && !inYawn && !speaking) {
      if (nodCycleStartAt < 0 || t - nodCycleStartAt >= nodCycleDur) {
        nodCycleStartAt = t;
        nodCycleDur = randRange(4.2, 6.0);
        nodTiltDir = rng() < 0.5 ? 1 : -1;
      }
      const u = clamp((t - nodCycleStartAt) / nodCycleDur, 0, 1);
      if (u < 0.72) {
        // Slow heavy head droop + eyelids sinking
        const p = u / 0.72;
        const ease = p * p * (3 - 2 * p);
        nodPitch = 0.04 + ease * 0.22;
        nodRoll = nodTiltDir * ease * 0.085;
        nodBlinkTarget = 0.15 + ease * 0.63;
      } else if (u < 0.84) {
        // Quick wake-jerk snap back up
        const p = (u - 0.72) / 0.12;
        nodPitch = 0.26 * (1 - p) + 0.02 * p;
        nodRoll = nodTiltDir * 0.085 * (1 - p);
        nodBlinkTarget = 0.78 * (1 - p) + 0.05 * p;
      } else {
        // Brief groggy pause before next nod
        const p = (u - 0.84) / 0.16;
        nodPitch = 0.02 + p * 0.02;
        nodBlinkTarget = 0.05 + p * 0.1;
      }
    }

    // Detect fresh poke click/tap and alternate between friendly wave & playful tilt
    if (pokeCount > lastPokeCount) {
      lastPokeCount = pokeCount;
      if (!sleeping) {
        if (pokeCount % 2 === 1) {
          waveStartAt = t;
          waveUntil = t + 2.1;
          tiltUntil = -1;
        } else {
          tiltUntil = t + 1.9;
          waveUntil = -1;
        }
      }
    }

    const waveActive = !sleeping && !texting && !woken && t < waveUntil;
    const tiltActive = !sleeping && !texting && !woken && t < tiltUntil;

    // 1. Advance organic idle posture rotation
    if (isIdle && !waveActive && !tiltActive && t >= nextPostureAt) {
      cycleIdx = (cycleIdx + 1) % IDLE_CYCLE.length;
      const nextId = IDLE_CYCLE[cycleIdx];
      const dwell =
        nextId === "desk_relaxed" ? randRange(9.5, 13.5) : randRange(8.0, 12.0);
      nextPostureAt = t + dwell;
    }

    // Resolve target posture
    let targetPosture: SeatedPostureId = IDLE_CYCLE[cycleIdx];
    if (sleeping) {
      targetPosture = "desk_nap";
    } else if (woken) {
      targetPosture = "wake_stretch";
    } else if (inYawn) {
      targetPosture = "yawn_cover";
    } else if (waveActive) {
      targetPosture = "wave_hi";
    } else if (thinking) {
      targetPosture = "chin_rest";
    } else if (drowsy) {
      targetPosture = "desk_relaxed";
    } else if (speaking || texting || stageMode === "call") {
      targetPosture = "desk_relaxed";
    }

    // Smoothly blend posture weights (~1.1s organic ease; faster for wave/yawn/stretch response)
    const blendRate = waveActive || inYawn ? 5.8 : woken ? 4.8 : 2.3;
    let weightSum = 0;
    for (const id of POSTURE_IDS) {
      const targetW = id === targetPosture ? 1 : 0;
      weights[id] = damp(weights[id], targetW, blendRate, dt);
      weightSum += weights[id];
    }
    if (weightSum > 1e-4) {
      for (const id of POSTURE_IDS) {
        weights[id] /= weightSum;
      }
    } else {
      weights.desk_relaxed = 1;
    }

    // 2. Spontaneous environmental glances (window or coffee mug/notebook)
    if (isIdle && !waveActive && !tiltActive && stageMode !== "call") {
      if (t >= nextGlanceAt && t > glanceEndAt) {
        glanceStartAt = t;
        const dur = randRange(2.2, 3.4);
        glanceEndAt = t + dur;
        returnSmileUntil = glanceEndAt + 1.4;
        nextGlanceAt = glanceEndAt + randRange(7.0, 12.5);

        const pick = rng();
        if (pick < 0.45) {
          // Glance warmly out the sunlit window to the left/right
          glanceTargetYaw = (rng() < 0.5 ? -1 : 1) * randRange(0.28, 0.38);
          glanceTargetPitch = -randRange(0.02, 0.06);
        } else if (pick < 0.8) {
          // Glance down toward the stoneware coffee mug & notebook on the desk
          glanceTargetYaw = randRange(0.18, 0.28);
          glanceTargetPitch = randRange(0.14, 0.21);
        } else {
          // Glance slightly off-side thoughtfully
          glanceTargetYaw = -randRange(0.20, 0.30);
          glanceTargetPitch = randRange(0.04, 0.10);
        }
      }
    } else {
      glanceEndAt = -1;
    }

    const inGlance = t >= glanceStartAt && t <= glanceEndAt;
    // Eyes lead head by ~150ms when starting a glance, and settle back slightly earlier
    const glanceElapsed = t - glanceStartAt;
    const glanceRemain = glanceEndAt - t;
    const eyeGlanceEnv = inGlance
      ? clamp(Math.min(glanceElapsed / 0.22, glanceRemain / 0.32), 0, 1)
      : 0;
    const headGlanceEnv = inGlance
      ? clamp(Math.min(Math.max(0, glanceElapsed - 0.14) / 0.38, glanceRemain / 0.36), 0, 1)
      : 0;

    // 3. Spontaneous gentle shoulder relax & neck stretch roll
    if (isIdle && !waveActive && !inGlance && t >= nextStretchAt && t > stretchEndAt) {
      stretchStartAt = t;
      stretchEndAt = t + 2.6;
      stretchDir = rng() < 0.5 ? 1 : -1;
      nextStretchAt = stretchEndAt + randRange(20.0, 30.0);
    }
    const inStretch = isIdle && t >= stretchStartAt && t <= stretchEndAt;
    const stretchU = inStretch ? clamp((t - stretchStartAt) / 2.6, 0, 1) : 0;
    const stretchBell = inStretch ? Math.sin(stretchU * Math.PI) : 0;
    const stretchBlink = woken
      ? wakeStretchEnv * 0.82
      : inStretch && stretchU > 0.28 && stretchU < 0.62
        ? Math.sin(((stretchU - 0.28) / 0.34) * Math.PI) * 0.68
        : 0;

    // 4. Subtle occasional finger-tapping on desk mat in desk_relaxed
    if (isIdle && weights.desk_relaxed > 0.65 && t >= nextTapAt && t > tapEndAt) {
      tapEndAt = t + randRange(1.8, 3.0);
      nextTapAt = tapEndAt + randRange(7.5, 14.0);
    }
    const tapActive = isIdle && weights.desk_relaxed > 0.55 && t <= tapEndAt ? 1 : 0;
    const fingerTapL = tapActive * Math.max(0, Math.sin(t * 5.6)) * 0.16;
    const fingerTapR = tapActive * Math.max(0, Math.sin(t * 5.6 + 1.5)) * 0.18;

    // 5. Layered organic breathing + relaxed asymmetric torso offsets per posture
    const breathPrimary = Math.sin(t * (sleeping ? 1.05 : 1.72));
    const breathSecondary = Math.sin(t * 0.63 + 1.1) * 0.4;
    const breath = breathPrimary + breathSecondary;
    const sway = Math.sin(t * 0.58) * (sleeping ? 0.006 : 0.018);

    const wRelax = weights.desk_relaxed;
    const wChin = weights.chin_rest;
    const wLean = weights.lean_back;
    const wNap = weights.desk_nap;
    const wWave = weights.wave_hi;
    const wStretch = weights.wake_stretch;
    const wYawn = weights.yawn_cover;

    // Positive spinePitch = gentle forward cozy lean; negative = lean back / chest arch
    const targetSpinePitch =
      wRelax * 0.055 +
      wChin * 0.088 +
      wLean * -0.068 +
      wNap * 0.145 +
      wWave * 0.03 +
      wStretch * -0.08 +
      wYawn * -0.035 +
      (drowsy && !inYawn ? 0.04 : 0) +
      (speaking ? 0.025 + speechLevel * 0.03 : 0) +
      breath * 0.013 -
      stretchBell * 0.045;

    const targetSpineYaw =
      wRelax * 0.045 +
      wChin * -0.055 +
      wLean * -0.035 +
      wNap * 0.03 +
      wWave * 0.04 +
      wStretch * Math.sin(t * 2.2) * 0.035 +
      Math.sin(t * 0.34) * 0.022;

    const targetSpineRoll =
      wRelax * -0.02 +
      wChin * -0.048 +
      wLean * 0.026 +
      wNap * 0.038 +
      wWave * 0.028 +
      wStretch * Math.sin(t * 1.9) * 0.025 +
      sway;

    const targetChestPitch =
      wLean * -0.038 +
      wNap * 0.075 +
      wStretch * -0.07 +
      wYawn * -0.045 +
      breath * 0.016 -
      stretchBell * 0.055;

    // 6. Head & eye choreography (normalized downward-positive pitch; VrmCanvas multiplies by headDownSign)
    let targetHeadYaw =
      pointerX * 0.14 +
      Math.sin(t * 0.41) * 0.028 +
      glanceTargetYaw * headGlanceEnv +
      wChin * -0.05 +
      wLean * 0.04;

    let targetHeadPitch =
      pointerY * 0.075 +
      Math.sin(t * 0.62) * 0.015 +
      glanceTargetPitch * headGlanceEnv +
      wChin * 0.04 +
      wLean * -0.05 +
      wNap * 0.28;

    let targetHeadRoll =
      Math.sin(t * 0.49) * 0.026 +
      wChin * -0.105 +
      wLean * 0.045 +
      wNap * 0.11 +
      stretchDir * stretchBell * 0.13;

    if (thinking) {
      targetHeadYaw = -0.08 + Math.sin(t * 0.7) * 0.04;
      targetHeadPitch = -0.04;
      targetHeadRoll = -0.11;
    }
    if (woken) {
      targetHeadYaw = Math.sin(t * 1.8) * 0.03;
      targetHeadPitch = -0.09 * wakeStretchEnv;
      targetHeadRoll = Math.sin(t * 2.1) * 0.045 * wakeStretchEnv;
    } else if (inYawn) {
      targetHeadYaw = -0.03 * yawnEnv;
      targetHeadPitch = -0.085 * yawnEnv;
      targetHeadRoll = -0.05 * yawnEnv;
    } else if (drowsy) {
      targetHeadPitch = nodPitch;
      targetHeadRoll = nodRoll;
    }
    if (waveActive) {
      targetHeadYaw = 0.04;
      targetHeadPitch = -0.03;
      targetHeadRoll = 0.085;
    } else if (tiltActive || mood === "poked") {
      targetHeadYaw = 0;
      targetHeadPitch = -0.035;
      targetHeadRoll = 0.13;
    }
    if (speaking) {
      targetHeadPitch += Math.sin(t * 4.8) * (0.024 + speechLevel * 0.042);
      targetHeadYaw += Math.sin(t * 1.9) * 0.042;
      targetHeadRoll += Math.sin(t * 1.3) * 0.028;
    } else if (userMicLevel > 0.08 && !sleeping) {
      // Attentive listening nod when user talks
      targetHeadPitch += Math.sin(t * 4.2) * 0.048 * userMicLevel;
    }

    const targetEyeX = pointerX * 0.42 + glanceTargetYaw * 1.35 * eyeGlanceEnv;
    const targetEyeY = -pointerY * 0.26 - glanceTargetPitch * 1.05 * eyeGlanceEnv;

    curSpinePitch = clamp(damp(curSpinePitch, targetSpinePitch, 3.8, dt), -0.18, 0.24);
    curSpineYaw = clamp(damp(curSpineYaw, targetSpineYaw, 3.5, dt), -0.22, 0.22);
    curSpineRoll = clamp(damp(curSpineRoll, targetSpineRoll, 3.5, dt), -0.16, 0.16);
    curChestPitch = clamp(damp(curChestPitch, targetChestPitch, 4.0, dt), -0.16, 0.18);

    curHeadYaw = clamp(damp(curHeadYaw, targetHeadYaw, 5.2, dt), -0.48, 0.48);
    curHeadPitch = clamp(damp(curHeadPitch, targetHeadPitch, 5.2, dt), -0.28, 0.38);
    curHeadRoll = clamp(damp(curHeadRoll, targetHeadRoll, 5.0, dt), -0.26, 0.26);

    curEyeX = clamp(damp(curEyeX, targetEyeX, 8.5, dt), -0.75, 0.75);
    curEyeY = clamp(damp(curEyeY, targetEyeY, 8.5, dt), -0.45, 0.45);

    const targetYawnAa = inYawn ? yawnEnv * 0.84 : 0;
    const targetYawnOh = inYawn ? yawnEnv * 0.52 : woken ? wakeStretchEnv * 0.18 : 0;
    const targetYawnBlink = inYawn ? yawnEnv * 0.88 : 0;

    curYawnAa = clamp(damp(curYawnAa, targetYawnAa, 7.5, dt), 0, 1);
    curYawnOh = clamp(damp(curYawnOh, targetYawnOh, 7.5, dt), 0, 1);
    curYawnBlink = clamp(damp(curYawnBlink, targetYawnBlink, 8.0, dt), 0, 1);
    curDrowsyBlink = clamp(damp(curDrowsyBlink, nodBlinkTarget, 9.0, dt), 0, 1);

    const wavePhase = waveActive ? Math.sin((t - waveStartAt) * 8.6) : 0;
    const smileBoost =
      waveActive || tiltActive
        ? 0.62
        : t <= returnSmileUntil && isIdle
          ? 0.11
          : wChin > 0.5 && isIdle
            ? 0.06
            : 0;
    const relaxedBoost =
      wLean * 0.14 +
      stretchBell * 0.24 +
      (woken ? wakeStretchEnv * 0.2 : 0) +
      (drowsy ? 0.22 : 0) +
      (sleeping ? 0.32 : 0);

    return {
      weights: { ...weights },
      spinePitch: curSpinePitch,
      spineYaw: curSpineYaw,
      spineRoll: curSpineRoll,
      chestPitch: curChestPitch,
      headYaw: curHeadYaw,
      headPitch: curHeadPitch,
      headRoll: curHeadRoll,
      eyeOffsetX: curEyeX,
      eyeOffsetY: curEyeY,
      wavePhase,
      fingerTapL,
      fingerTapR,
      stretchBlink,
      yawnAa: curYawnAa,
      yawnOh: curYawnOh,
      yawnBlink: curYawnBlink,
      drowsyBlink: curDrowsyBlink,
      smileBoost,
      relaxedBoost,
    };
  };

  return { step };
}
