export interface FingerJointAngles {
  prox: number;
  inter: number;
  dist: number;
  /** Radial/ulnar spread in radians: > 0 toward thumb (radial), < 0 toward pinky (ulnar). */
  splay: number;
}

export interface ThumbJointAngles {
  metaOpp: number;
  metaFlex: number;
  prox: number;
  dist: number;
}

export interface HandFingerPose {
  /** Ordered [index, middle, ring, little]. */
  fingers: [
    FingerJointAngles,
    FingerJointAngles,
    FingerJointAngles,
    FingerJointAngles,
  ];
  thumb: ThumbJointAngles;
}

export interface DrawingFingerAnimInput {
  strokeX: number;
  strokeZ: number;
  strokePressure: number;
  elapsed: number;
}

export interface WeightedHandFingerPose {
  weight: number;
  pose: HandFingerPose;
}

const FINGER_SCALES = [0.9, 1.0, 1.06, 1.12] as const;

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const u = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return u * u * (3 - 2 * u);
}

function blendFinger(
  a: FingerJointAngles,
  b: FingerJointAngles,
  t: number,
): FingerJointAngles {
  return {
    prox: lerp(a.prox, b.prox, t),
    inter: lerp(a.inter, b.inter, t),
    dist: lerp(a.dist, b.dist, t),
    splay: lerp(a.splay, b.splay, t),
  };
}

/**
 * Exact baseline equivalence to the legacy scalar `applyHandCurl`.
 */
export function scalarCurlToHandPose(
  curlAmount: number,
  thumbTap = 0,
): HandFingerPose {
  const makeFinger = (scale: number): FingerJointAngles => {
    const s = curlAmount * scale;
    return {
      prox: clamp(0.56 * s, 0, 1.05),
      inter: clamp(0.78 * s, 0, 1.25),
      dist: clamp(0.46 * s, 0, 0.85),
      splay: 0,
    };
  };

  return {
    fingers: [
      makeFinger(FINGER_SCALES[0]),
      makeFinger(FINGER_SCALES[1]),
      makeFinger(FINGER_SCALES[2]),
      makeFinger(FINGER_SCALES[3]),
    ],
    thumb: {
      metaOpp: 0.16 * curlAmount,
      metaFlex: 0,
      prox: Math.max(0.02, 0.28 * curlAmount + thumbTap),
      dist: Math.max(0.02, 0.22 * curlAmount + thumbTap * 0.7),
    },
  };
}

export function blendHandFingerPose(
  a: HandFingerPose,
  b: HandFingerPose,
  t: number,
): HandFingerPose {
  const u = clamp(t, 0, 1);
  return {
    fingers: [
      blendFinger(a.fingers[0], b.fingers[0], u),
      blendFinger(a.fingers[1], b.fingers[1], u),
      blendFinger(a.fingers[2], b.fingers[2], u),
      blendFinger(a.fingers[3], b.fingers[3], u),
    ],
    thumb: {
      metaOpp: lerp(a.thumb.metaOpp, b.thumb.metaOpp, u),
      metaFlex: lerp(a.thumb.metaFlex, b.thumb.metaFlex, u),
      prox: lerp(a.thumb.prox, b.thumb.prox, u),
      dist: lerp(a.thumb.dist, b.thumb.dist, u),
    },
  };
}

/**
 * Dynamic tripod pen grip + live sketching articulation for the right hand.
 */
export function computeRightDrawingFingerPose(
  input: DrawingFingerAnimInput,
): HandFingerPose {
  const lateral = clamp(input.strokeX, -1, 1);
  const flex = -clamp(input.strokeZ, -1, 1);
  const pressure = clamp(input.strokePressure, 0, 1);
  const breath = Math.sin(input.elapsed * 1.7);

  return {
    fingers: [
      // Index: curved top-guide arch that flexes/extends visibly with stroke
      {
        prox: clamp(0.44 + flex * 0.16 + pressure * 0.05, 0.22, 0.78),
        inter: clamp(0.78 + flex * 0.24 - pressure * 0.04, 0.45, 1.12),
        dist: clamp(0.3 + flex * 0.12 + pressure * 0.06, 0.12, 0.56),
        splay: clamp(0.04 + lateral * 0.05, -0.06, 0.14),
      },
      // Middle: lower shaft cradle curled slightly deeper than index
      {
        prox: clamp(0.62 + flex * 0.13 + lateral * 0.03, 0.42, 0.9),
        inter: clamp(0.92 + flex * 0.19 - lateral * 0.02, 0.64, 1.24),
        dist: clamp(0.44 + flex * 0.1, 0.26, 0.72),
        splay: clamp(0.07 + lateral * 0.03, -0.02, 0.15),
      },
      // Ring: tucked underneath palm as stabilizing cushion
      {
        prox: clamp(0.94 + flex * 0.04 + breath * 0.015, 0.8, 1.12),
        inter: clamp(1.16 + flex * 0.04 + breath * 0.015, 0.98, 1.34),
        dist: clamp(0.66 + flex * 0.03, 0.52, 0.84),
        splay: -0.02,
      },
      // Little: deeply tucked underneath palm
      {
        prox: clamp(
          1.04 + flex * 0.03 + Math.sin(input.elapsed * 1.7 + 0.5) * 0.015,
          0.9,
          1.18,
        ),
        inter: clamp(1.24 + flex * 0.03, 1.06, 1.38),
        dist: clamp(0.72 + flex * 0.02, 0.58, 0.88),
        splay: -0.06,
      },
    ],
    thumb: {
      metaOpp: clamp(0.54 + flex * 0.06 + pressure * 0.04, 0.36, 0.68),
      metaFlex: clamp(0.38 + flex * 0.05, 0.22, 0.52),
      prox: clamp(0.36 + flex * 0.14 + lateral * 0.05, 0.16, 0.58),
      dist: clamp(0.18 + flex * 0.1 + pressure * 0.05, 0.04, 0.44),
    },
  };
}

/**
 * Relaxed paper-steadying hand with natural cascade + subtle living micro-motion.
 */
export function computeLeftDrawingFingerPose(
  input: DrawingFingerAnimInput,
): HandFingerPose {
  const pressure = clamp(input.strokePressure, 0, 1);
  const settle = (pressure - 0.5) * 0.06;
  const t = input.elapsed;
  const w0 = Math.sin(t * 1.35) * 0.025;
  const w1 = Math.sin(t * 1.35 + 0.8) * 0.028;
  const w2 = Math.sin(t * 1.15 + 1.7) * 0.03;
  const w3 = Math.sin(t * 1.05 + 2.4) * 0.032;

  return {
    fingers: [
      {
        prox: 0.14 + settle + w0,
        inter: 0.26 + settle * 1.2 + w0,
        dist: 0.14 + w0 * 0.6,
        splay: 0.07,
      },
      {
        prox: 0.2 + settle + w1,
        inter: 0.36 + settle * 1.2 + w1,
        dist: 0.2 + w1 * 0.6,
        splay: 0.01,
      },
      {
        prox: 0.28 + w2,
        inter: 0.46 + w2,
        dist: 0.26 + w2 * 0.6,
        splay: -0.05,
      },
      {
        prox: 0.38 + w3,
        inter: 0.58 + w3,
        dist: 0.34 + w3 * 0.6,
        splay: -0.11,
      },
    ],
    thumb: {
      metaOpp: 0.24 + settle * 0.4,
      metaFlex: 0.14 + w0 * 0.4,
      prox: 0.18 + settle * 0.5,
      dist: 0.12 + w0 * 0.3,
    },
  };
}

/**
 * Normalized convex blend of weighted poses. Falls back to `fallback` when total weight <= 1e-4.
 */
export function blendWeightedHandFingerPoses(
  entries: ReadonlyArray<WeightedHandFingerPose>,
  fallback: HandFingerPose,
): HandFingerPose {
  let total = 0;
  for (const e of entries) {
    if (Number.isFinite(e.weight) && e.weight > 1e-4) total += e.weight;
  }
  if (total <= 1e-4) return fallback;

  const fingers: [
    FingerJointAngles,
    FingerJointAngles,
    FingerJointAngles,
    FingerJointAngles,
  ] = [
    { prox: 0, inter: 0, dist: 0, splay: 0 },
    { prox: 0, inter: 0, dist: 0, splay: 0 },
    { prox: 0, inter: 0, dist: 0, splay: 0 },
    { prox: 0, inter: 0, dist: 0, splay: 0 },
  ];
  const thumb: ThumbJointAngles = { metaOpp: 0, metaFlex: 0, prox: 0, dist: 0 };

  for (const e of entries) {
    if (!Number.isFinite(e.weight) || e.weight <= 1e-4) continue;
    const w = e.weight / total;
    for (let i = 0; i < 4; i += 1) {
      fingers[i].prox += e.pose.fingers[i].prox * w;
      fingers[i].inter += e.pose.fingers[i].inter * w;
      fingers[i].dist += e.pose.fingers[i].dist * w;
      fingers[i].splay += e.pose.fingers[i].splay * w;
    }
    thumb.metaOpp += e.pose.thumb.metaOpp * w;
    thumb.metaFlex += e.pose.thumb.metaFlex * w;
    thumb.prox += e.pose.thumb.prox * w;
    thumb.dist += e.pose.thumb.dist * w;
  }

  return { fingers, thumb };
}

/**
 * Arched home-row typing pose with 8 independent staggered keystroke pulses + spacebar thumb press.
 */
export function computeLaptopFingerPose(
  side: "left" | "right",
  input: { tapIntensity: number; elapsed: number },
): HandFingerPose {
  const t = input.elapsed;
  const burst =
    clamp(Math.sin(t * 0.85) * 0.6 + 0.78, 0.15, 1) *
    clamp(0.45 + input.tapIntensity * 0.75, 0.25, 1.15);

  const baseProx = [0.24, 0.28, 0.34, 0.42] as const;
  const baseInter = [0.48, 0.56, 0.6, 0.64] as const;
  const baseDist = [0.26, 0.3, 0.32, 0.34] as const;
  const baseSplay = [0.08, 0.02, -0.04, -0.1] as const;

  const freqs =
    side === "left" ? ([7.8, 9.3, 6.9, 5.4] as const) : ([8.4, 10.1, 7.3, 5.9] as const);
  const phases =
    side === "left" ? ([0.0, 1.9, 3.7, 5.1] as const) : ([1.1, 2.8, 4.4, 0.4] as const);

  const buildFinger = (i: number): FingerJointAngles => {
    const raw = Math.max(0, Math.sin(t * freqs[i] + phases[i]));
    const pulse = raw * raw * raw * raw * burst;
    return {
      prox: clamp(baseProx[i] + pulse * 0.22 - (1 - pulse) * 0.04, 0.12, 0.68),
      inter: clamp(baseInter[i] + pulse * 0.1, 0.34, 0.88),
      dist: clamp(baseDist[i] + pulse * 0.06, 0.16, 0.52),
      splay: baseSplay[i],
    };
  };

  const spaceRaw = Math.max(0, Math.sin(t * 2.6 + (side === "right" ? 0.7 : 2.3)));
  const spacePulse =
    Math.pow(spaceRaw, 6) * (side === "right" ? 1 : 0.35) * burst;

  return {
    fingers: [buildFinger(0), buildFinger(1), buildFinger(2), buildFinger(3)],
    thumb: {
      metaOpp: 0.26,
      metaFlex: clamp(0.12 + spacePulse * 0.14, 0.06, 0.34),
      prox: clamp(0.14 + spacePulse * 0.14, 0.06, 0.36),
      dist: clamp(0.08 + spacePulse * 0.08, 0.04, 0.24),
    },
  };
}

/**
 * Handheld console grip: index fingers tap L/R bumpers, back 3 wrap chassis, thumbs steer stick/ABXY.
 */
export function computeGamingFingerPose(
  side: "left" | "right",
  input: { thumbSignal: number; elapsed: number },
): HandFingerPose {
  const t = input.elapsed;
  const s = clamp(input.thumbSignal, -1, 1);
  const triggerRaw = Math.max(
    0,
    Math.sin(t * (side === "left" ? 3.4 : 4.1) + (side === "left" ? 0.4 : 2.1)),
  );
  const trigger = Math.pow(triggerRaw, 4);
  const tension = Math.sin(t * 2.2 + (side === "left" ? 0 : 1.3)) * 0.025;

  const index: FingerJointAngles = {
    prox: clamp(0.42 + trigger * 0.14, 0.32, 0.64),
    inter: clamp(0.68 + trigger * 0.16, 0.56, 0.92),
    dist: clamp(0.36 + trigger * 0.1, 0.26, 0.54),
    splay: 0.08,
  };

  const middle: FingerJointAngles = {
    prox: clamp(0.5 + tension, 0.42, 0.62),
    inter: clamp(0.76 + tension, 0.66, 0.88),
    dist: clamp(0.46 + tension * 0.6, 0.38, 0.58),
    splay: 0.01,
  };
  const ring: FingerJointAngles = {
    prox: clamp(0.58 + tension, 0.5, 0.7),
    inter: clamp(0.86 + tension, 0.76, 0.98),
    dist: clamp(0.52 + tension * 0.6, 0.44, 0.64),
    splay: -0.02,
  };
  const little: FingerJointAngles = {
    prox: clamp(0.66 + tension, 0.58, 0.78),
    inter: clamp(0.94 + tension, 0.84, 1.06),
    dist: clamp(0.56 + tension * 0.6, 0.48, 0.68),
    splay: -0.05,
  };

  if (side === "left") {
    return {
      fingers: [index, middle, ring, little],
      thumb: {
        metaOpp: clamp(0.34 + s * 0.14, 0.16, 0.54),
        metaFlex: clamp(0.18 + Math.cos(t * 3.8) * 0.09, 0.06, 0.34),
        prox: clamp(0.26 + s * 0.14, 0.08, 0.48),
        dist: clamp(0.2 + Math.abs(s) * 0.1, 0.08, 0.38),
      },
    };
  }

  const tapRaw = Math.max(0, Math.sin(t * 6.8 + 0.9));
  const tap = Math.pow(tapRaw, 4) * (0.5 + 0.5 * Math.abs(s));
  return {
    fingers: [index, middle, ring, little],
    thumb: {
      metaOpp: clamp(0.36 + s * 0.08, 0.22, 0.5),
      metaFlex: clamp(0.2 + tap * 0.14, 0.1, 0.38),
      prox: clamp(0.28 + tap * 0.18 + s * 0.06, 0.1, 0.52),
      dist: clamp(0.22 + tap * 0.14, 0.1, 0.42),
    },
  };
}

/**
 * Open hardcover reading grip with right-index page flick during `pageTurnPhase`.
 */
export function computeReadingFingerPose(
  side: "left" | "right",
  input: { pageTurnPhase: number; elapsed: number },
): HandFingerPose {
  const turn = clamp(input.pageTurnPhase, 0, 1);
  const drift = Math.sin(input.elapsed * 1.15 + (side === "left" ? 0 : 1.1)) * 0.018;

  if (side === "right") {
    return {
      fingers: [
        {
          prox: clamp(lerp(0.3, 0.06, turn) + drift * (1 - turn), 0.04, 0.42),
          inter: clamp(lerp(0.48, 0.12, turn) + drift * (1 - turn), 0.08, 0.62),
          dist: clamp(lerp(0.28, 0.08, turn), 0.04, 0.4),
          splay: lerp(0.06, 0.16, turn),
        },
        {
          prox: clamp(0.38 + drift * 0.5, 0.3, 0.48),
          inter: clamp(0.58 - 0.06 * turn + drift * 0.5, 0.46, 0.68),
          dist: clamp(0.34 + drift * 0.4, 0.26, 0.44),
          splay: 0.01,
        },
        {
          prox: clamp(0.46 + drift * 0.5, 0.38, 0.56),
          inter: clamp(0.68 + drift * 0.5, 0.58, 0.78),
          dist: clamp(0.4 + drift * 0.4, 0.32, 0.5),
          splay: -0.04,
        },
        {
          prox: clamp(0.54 + drift * 0.5, 0.46, 0.64),
          inter: clamp(0.76 + drift * 0.5, 0.66, 0.86),
          dist: clamp(0.46 + drift * 0.4, 0.38, 0.56),
          splay: -0.08,
        },
      ],
      thumb: {
        metaOpp: clamp(0.38 - 0.14 * turn, 0.18, 0.46),
        metaFlex: clamp(0.16 - 0.04 * turn, 0.08, 0.24),
        prox: clamp(0.24 - 0.12 * turn, 0.08, 0.34),
        dist: clamp(0.16 - 0.06 * turn, 0.06, 0.24),
      },
    };
  }

  return {
    fingers: [
      {
        prox: clamp(0.3 + drift, 0.22, 0.42),
        inter: clamp(0.48 + drift, 0.38, 0.6),
        dist: clamp(0.28 + drift * 0.6, 0.2, 0.38),
        splay: 0.06,
      },
      {
        prox: clamp(0.38 + drift * 0.8, 0.3, 0.48),
        inter: clamp(0.58 + drift * 0.8, 0.48, 0.68),
        dist: clamp(0.34 + drift * 0.5, 0.26, 0.44),
        splay: 0.01,
      },
      {
        prox: clamp(0.46 + drift * 0.6, 0.38, 0.56),
        inter: clamp(0.68 + drift * 0.6, 0.58, 0.78),
        dist: clamp(0.4 + drift * 0.4, 0.32, 0.5),
        splay: -0.04,
      },
      {
        prox: clamp(0.54 + drift * 0.6, 0.46, 0.64),
        inter: clamp(0.76 + drift * 0.6, 0.66, 0.86),
        dist: clamp(0.46 + drift * 0.4, 0.38, 0.56),
        splay: -0.08,
      },
    ],
    thumb: {
      metaOpp: 0.38,
      metaFlex: clamp(0.16 + 0.05 * turn, 0.1, 0.26),
      prox: clamp(0.24 + 0.05 * turn, 0.16, 0.34),
      dist: 0.16,
    },
  };
}

/**
 * Left-hand stoneware teacup grip: opens before reaching, wraps handle firmly, subtle pinky poise.
 */
export function computeTeaLeftFingerPose(input: {
  teaStage: number;
  elapsed: number;
}): HandFingerPose {
  const gripT = smoothstep(0.35, 0.92, input.teaStage);
  const sipT = smoothstep(1.5, 2.0, input.teaStage);
  const drift = Math.sin(input.elapsed * 1.4) * 0.012;

  return {
    fingers: [
      {
        prox: lerp(0.24, 0.44, gripT) + drift,
        inter: lerp(0.34, 0.68, gripT) + drift,
        dist: lerp(0.2, 0.42, gripT),
        splay: lerp(0.07, 0.03, gripT),
      },
      {
        prox: lerp(0.3, 0.52, gripT) + drift,
        inter: lerp(0.42, 0.78, gripT) + drift,
        dist: lerp(0.24, 0.46, gripT),
        splay: lerp(0.02, 0.01, gripT),
      },
      {
        prox: lerp(0.36, 0.58, gripT) + drift * 0.8,
        inter: lerp(0.48, 0.8, gripT) + drift * 0.8,
        dist: lerp(0.28, 0.48, gripT),
        splay: lerp(-0.04, -0.03, gripT),
      },
      {
        prox: lerp(0.38, 0.4, gripT) + drift * 0.6,
        inter: lerp(0.5, 0.52, gripT) + drift * 0.6,
        dist: lerp(0.28, 0.3, gripT),
        splay: lerp(-0.09, -0.11, gripT),
      },
    ],
    thumb: {
      metaOpp: lerp(0.22, 0.42 + sipT * 0.04, gripT),
      metaFlex: lerp(0.1, 0.2 + sipT * 0.04, gripT),
      prox: lerp(0.14, 0.26 + sipT * 0.04, gripT),
      dist: lerp(0.1, 0.16, gripT),
    },
  };
}

/**
 * Relaxed resting cascade with staggered breathing micro-drift and piano-like desk tapping.
 */
export function computeIdleFingerPose(
  side: "left" | "right",
  input: { tapSignal: number; elapsed: number },
): HandFingerPose {
  const t = input.elapsed;
  const sidePhase = side === "left" ? 0 : 1.1;
  const tapEnv = clamp(input.tapSignal * 5.0, 0, 1);

  const baseProx = [0.14, 0.21, 0.29, 0.38] as const;
  const baseInter = [0.24, 0.34, 0.44, 0.54] as const;
  const baseDist = [0.14, 0.2, 0.26, 0.32] as const;
  const baseSplay = [0.06, 0.01, -0.04, -0.09] as const;

  const build = (i: number): FingerJointAngles => {
    const breath = Math.sin(t * 1.1 + sidePhase + i * 0.75) * 0.022;
    const tap =
      i < 3 && tapEnv > 0.005
        ? Math.max(0, Math.sin(t * 5.6 + sidePhase + i * 0.85)) * tapEnv
        : 0;
    return {
      prox: clamp(baseProx[i] + breath + tap * 0.16, 0.04, 0.65),
      inter: clamp(baseInter[i] + breath + tap * 0.12, 0.1, 0.78),
      dist: clamp(baseDist[i] + breath * 0.6 + tap * 0.06, 0.06, 0.52),
      splay: baseSplay[i],
    };
  };

  return {
    fingers: [build(0), build(1), build(2), build(3)],
    thumb: {
      metaOpp: 0.22,
      metaFlex: clamp(0.12 + Math.sin(t * 1.0 + sidePhase) * 0.015, 0.06, 0.22),
      prox: clamp(0.16 + Math.sin(t * 1.0 + sidePhase) * 0.018, 0.08, 0.28),
      dist: 0.1,
    },
  };
}

/**
 * Cheerful open fanned hand for `wave_hi` and `wake_stretch`.
 */
export function computeWaveFingerPose(input: {
  wavePhase: number;
  elapsed: number;
}): HandFingerPose {
  const ripple = (i: number) =>
    input.wavePhase * 0.04 + Math.sin(input.elapsed * 2.1 + i * 0.5) * 0.012;
  return {
    fingers: [
      {
        prox: clamp(0.04 + ripple(0), 0, 0.18),
        inter: clamp(0.08 + ripple(0), 0.02, 0.22),
        dist: clamp(0.06, 0.02, 0.16),
        splay: 0.13,
      },
      {
        prox: clamp(0.06 + ripple(1), 0, 0.2),
        inter: clamp(0.1 + ripple(1), 0.02, 0.24),
        dist: clamp(0.08, 0.02, 0.18),
        splay: 0.03,
      },
      {
        prox: clamp(0.09 + ripple(2), 0, 0.22),
        inter: clamp(0.14 + ripple(2), 0.04, 0.28),
        dist: clamp(0.1, 0.02, 0.2),
        splay: -0.06,
      },
      {
        prox: clamp(0.12 + ripple(3), 0, 0.26),
        inter: clamp(0.18 + ripple(3), 0.06, 0.32),
        dist: clamp(0.12, 0.04, 0.22),
        splay: -0.14,
      },
    ],
    thumb: {
      metaOpp: 0.06,
      metaFlex: 0.04,
      prox: 0.06,
      dist: 0.04,
    },
  };
}

/**
 * Gently cupped adducted hand for `chin_rest` and `yawn_cover`.
 */
export function computeSoftCupFingerPose(
  intensity: number,
  elapsed: number,
): HandFingerPose {
  const k = clamp(intensity, 0.3, 1.2);
  const b = Math.sin(elapsed * 1.35) * 0.015;
  return {
    fingers: [
      {
        prox: clamp(0.22 * k + b, 0.08, 0.45),
        inter: clamp(0.32 * k + b, 0.12, 0.6),
        dist: clamp(0.18 * k, 0.08, 0.36),
        splay: 0.02,
      },
      {
        prox: clamp(0.25 * k + b, 0.1, 0.48),
        inter: clamp(0.36 * k + b, 0.14, 0.64),
        dist: clamp(0.2 * k, 0.08, 0.38),
        splay: 0,
      },
      {
        prox: clamp(0.29 * k + b, 0.12, 0.52),
        inter: clamp(0.42 * k + b, 0.16, 0.68),
        dist: clamp(0.23 * k, 0.1, 0.42),
        splay: -0.02,
      },
      {
        prox: clamp(0.34 * k + b, 0.14, 0.56),
        inter: clamp(0.48 * k + b, 0.18, 0.72),
        dist: clamp(0.26 * k, 0.1, 0.46),
        splay: -0.04,
      },
    ],
    thumb: {
      metaOpp: clamp(0.24 * k, 0.1, 0.36),
      metaFlex: clamp(0.14 * k, 0.06, 0.24),
      prox: clamp(0.18 * k, 0.08, 0.3),
      dist: clamp(0.12 * k, 0.04, 0.22),
    },
  };
}

/**
 * Softly curled resting hands while napping on the desk.
 */
export function computeSleepNapFingerPose(elapsed: number): HandFingerPose {
  const b = Math.sin(elapsed * 0.95) * 0.018;
  return {
    fingers: [
      { prox: 0.28 + b, inter: 0.42 + b, dist: 0.24, splay: 0.04 },
      { prox: 0.34 + b, inter: 0.5 + b, dist: 0.28, splay: 0.0 },
      { prox: 0.4 + b, inter: 0.58 + b, dist: 0.32, splay: -0.03 },
      { prox: 0.46 + b, inter: 0.66 + b, dist: 0.36, splay: -0.06 },
    ],
    thumb: {
      metaOpp: 0.28,
      metaFlex: 0.16 + b * 0.4,
      prox: 0.22 + b * 0.5,
      dist: 0.14,
    },
  };
}
