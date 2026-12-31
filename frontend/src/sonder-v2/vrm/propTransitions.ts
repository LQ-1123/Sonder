import type { DeskActivityId } from "./types";

export type LaptopSlot = "active" | "center" | "side";
export type LaptopParkSlot = "center" | "side";

export type PropTransitionStage =
  | "steady"
  | "laptop_close_lid"
  | "laptop_slide_park"
  | "laptop_release"
  | "laptop_reach_park"
  | "laptop_slide_active"
  | "laptop_open_lid"
  | "laptop_nudge_side"
  | "book_reach_desk"
  | "book_lift_open"
  | "book_close_lower"
  | "book_release_desk"
  | "console_reach_cradle"
  | "console_lift"
  | "console_lower_cradle"
  | "console_release_cradle"
  | "sketch_reach_park"
  | "sketch_slide_active"
  | "pencil_pick"
  | "pencil_put_down"
  | "sketch_slide_park"
  | "sketch_release";

export interface PropTransitionInput {
  dt: number;
  desiredActivity: DeskActivityId;
  paused: boolean;
}

export interface PropTransitionOutput {
  phase: "steady" | "stowing" | "fetching";
  stage: PropTransitionStage;
  stageT: number;
  activePropActivity: DeskActivityId;
  choreoActivity: DeskActivityId;
  laptopParkSlot: LaptopParkSlot;
  laptopSlideFrom: LaptopSlot;
  laptopSlideTo: LaptopSlot;
  laptopSlideT: number;
  laptopLidOpen: number;
  sketchSlideT: number;
  pencilInHand: boolean;
  pencilCarryT: number;
  consoleInHand: boolean;
  consoleCarryT: number;
  bookInHand: boolean;
  bookCarryT: number;
  bookOpenT: number;
  gazeTarget: { yaw: number; pitch: number; weight: number };
  torsoTarget: { spinePitch: number; spineYaw: number; chestPitch: number; weight: number };
}

export interface PropTransitionController {
  step: (input: PropTransitionInput) => PropTransitionOutput;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const u = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return u * u * (3 - 2 * u);
}

function isPhysicalPropActivity(activity: DeskActivityId): boolean {
  return (
    activity === "laptop" ||
    activity === "drawing" ||
    activity === "gaming" ||
    activity === "reading"
  );
}

function stowDuration(activity: DeskActivityId): number {
  switch (activity) {
    case "laptop":
      return 1.35;
    case "reading":
      return 1.25;
    case "gaming":
      return 1.2;
    case "drawing":
      return 1.3;
    default:
      return 0;
  }
}

function fetchDuration(activity: DeskActivityId, laptopSlot: LaptopParkSlot): number {
  switch (activity) {
    case "laptop":
      return 1.35;
    case "reading":
      return 1.35;
    case "gaming":
      return 1.3;
    case "drawing":
      return laptopSlot === "center" ? 1.85 : 1.5;
    default:
      return 0;
  }
}

export function createPropTransitionController(): PropTransitionController {
  let initialized = false;
  let phase: "steady" | "stowing" | "fetching" = "steady";
  let deployedActivity: DeskActivityId = "idle";
  let pendingTarget: DeskActivityId = "idle";
  let laptopParkSlot: LaptopParkSlot = "center";
  let progress = 0;
  let fetchNeedsNudge = false;
  let stowLaptopDest: LaptopParkSlot = "center";

  const makeOutput = (
    overrides: Partial<PropTransitionOutput>,
  ): PropTransitionOutput => {
    const steadyLaptopSlot: LaptopSlot =
      deployedActivity === "laptop" ? "active" : laptopParkSlot;
    return {
      phase,
      stage: "steady",
      stageT: 1,
      activePropActivity: deployedActivity,
      choreoActivity: deployedActivity,
      laptopParkSlot,
      laptopSlideFrom: steadyLaptopSlot,
      laptopSlideTo: steadyLaptopSlot,
      laptopSlideT: 1,
      laptopLidOpen: deployedActivity === "laptop" ? 1 : 0,
      sketchSlideT: deployedActivity === "drawing" ? 1 : 0,
      pencilInHand: deployedActivity === "drawing",
      pencilCarryT: deployedActivity === "drawing" ? 1 : 0,
      consoleInHand: deployedActivity === "gaming",
      consoleCarryT: deployedActivity === "gaming" ? 1 : 0,
      bookInHand: deployedActivity === "reading",
      bookCarryT: deployedActivity === "reading" ? 1 : 0,
      bookOpenT: deployedActivity === "reading" ? 1 : 0,
      gazeTarget: { yaw: 0, pitch: 0, weight: 0 },
      torsoTarget: { spinePitch: 0, spineYaw: 0, chestPitch: 0, weight: 0 },
      ...overrides,
    };
  };

  const evaluateStow = (p: number): PropTransitionOutput => {
    const u = clamp(p, 0, 1);

    if (deployedActivity === "laptop") {
      if (u < 0.46) {
        const sub = smoothstep(0, 0.46, u);
        return makeOutput({
          stage: "laptop_close_lid",
          stageT: sub,
          choreoActivity: "idle",
          laptopSlideFrom: "active",
          laptopSlideTo: stowLaptopDest,
          laptopSlideT: 0,
          laptopLidOpen: 1 - sub,
          gazeTarget: { yaw: -0.04, pitch: 0.2, weight: 0.85 },
          torsoTarget: { spinePitch: 0.09, spineYaw: 0, chestPitch: 0.03, weight: 0.7 },
        });
      }
      if (u < 0.88) {
        const sub = smoothstep(0.46, 0.88, u);
        return makeOutput({
          stage: "laptop_slide_park",
          stageT: sub,
          choreoActivity: "idle",
          laptopSlideFrom: "active",
          laptopSlideTo: stowLaptopDest,
          laptopSlideT: sub,
          laptopLidOpen: 0,
          gazeTarget: {
            yaw: stowLaptopDest === "side" ? -0.22 : -0.05,
            pitch: 0.22,
            weight: 0.85,
          },
          torsoTarget: {
            spinePitch: 0.08 + sub * 0.08,
            spineYaw: stowLaptopDest === "side" ? sub * 0.12 : 0,
            chestPitch: 0.03,
            weight: 0.85,
          },
        });
      }
      const sub = smoothstep(0.88, 1, u);
      return makeOutput({
        stage: "laptop_release",
        stageT: sub,
        choreoActivity: "idle",
        laptopSlideFrom: "active",
        laptopSlideTo: stowLaptopDest,
        laptopSlideT: 1,
        laptopLidOpen: 0,
        gazeTarget: { yaw: 0, pitch: 0.14, weight: 1 - sub },
        torsoTarget: {
          spinePitch: 0.16,
          spineYaw: stowLaptopDest === "side" ? 0.12 : 0,
          chestPitch: 0.03,
          weight: 1 - sub,
        },
      });
    }

    if (deployedActivity === "reading") {
      if (u < 0.72) {
        const sub = smoothstep(0, 0.72, u);
        const closeT = smoothstep(0, 0.6, sub);
        return makeOutput({
          stage: "book_close_lower",
          stageT: sub,
          choreoActivity: "idle",
          bookInHand: true,
          bookCarryT: 1 - sub,
          bookOpenT: 1 - closeT,
          gazeTarget: { yaw: 0.26 * sub, pitch: 0.22, weight: 0.9 },
          torsoTarget: {
            spinePitch: 0.06 + sub * 0.1,
            spineYaw: -0.14 * sub,
            chestPitch: 0.02,
            weight: 0.9,
          },
        });
      }
      const sub = smoothstep(0.72, 1, u);
      return makeOutput({
        stage: "book_release_desk",
        stageT: sub,
        choreoActivity: "idle",
        bookInHand: false,
        bookCarryT: 0,
        bookOpenT: 0,
        gazeTarget: { yaw: 0.26, pitch: 0.2, weight: 1 - sub },
        torsoTarget: { spinePitch: 0.16, spineYaw: -0.14, chestPitch: 0.02, weight: 1 - sub },
      });
    }

    if (deployedActivity === "gaming") {
      if (u < 0.72) {
        const sub = smoothstep(0, 0.72, u);
        return makeOutput({
          stage: "console_lower_cradle",
          stageT: sub,
          choreoActivity: "idle",
          consoleInHand: true,
          consoleCarryT: 1 - sub,
          gazeTarget: { yaw: 0.3 * sub, pitch: 0.22, weight: 0.9 },
          torsoTarget: {
            spinePitch: 0.04 + sub * 0.06,
            spineYaw: -0.1 * sub,
            chestPitch: 0.02,
            weight: 0.85,
          },
        });
      }
      const sub = smoothstep(0.72, 1, u);
      return makeOutput({
        stage: "console_release_cradle",
        stageT: sub,
        choreoActivity: "idle",
        consoleInHand: false,
        consoleCarryT: 0,
        gazeTarget: { yaw: 0.3, pitch: 0.2, weight: 1 - sub },
        torsoTarget: { spinePitch: 0.1, spineYaw: -0.1, chestPitch: 0.02, weight: 1 - sub },
      });
    }

    // drawing
    if (u < 0.34) {
      const sub = smoothstep(0, 0.34, u);
      return makeOutput({
        stage: "pencil_put_down",
        stageT: sub,
        choreoActivity: "idle",
        sketchSlideT: 1,
        pencilInHand: true,
        pencilCarryT: 1 - sub,
        gazeTarget: { yaw: -0.05, pitch: 0.24, weight: 0.9 },
        torsoTarget: { spinePitch: 0.1, spineYaw: 0, chestPitch: 0.04, weight: 0.85 },
      });
    }
    if (u < 0.8) {
      const sub = smoothstep(0.34, 0.8, u);
      return makeOutput({
        stage: "sketch_slide_park",
        stageT: sub,
        choreoActivity: "idle",
        sketchSlideT: 1 - sub,
        pencilInHand: false,
        pencilCarryT: 0,
        gazeTarget: { yaw: -0.28 * sub, pitch: 0.22, weight: 0.9 },
        torsoTarget: {
          spinePitch: 0.1 + 0.02 * sub,
          spineYaw: 0.1 * sub,
          chestPitch: 0.03,
          weight: 0.85,
        },
      });
    }
    const sub = smoothstep(0.8, 1, u);
    return makeOutput({
      stage: "sketch_release",
      stageT: sub,
      choreoActivity: "idle",
      sketchSlideT: 0,
      pencilInHand: false,
      pencilCarryT: 0,
      gazeTarget: { yaw: -0.28, pitch: 0.2, weight: 1 - sub },
      torsoTarget: { spinePitch: 0.12, spineYaw: 0.1, chestPitch: 0.03, weight: 1 - sub },
    });
  };

  const evaluateFetch = (p: number): PropTransitionOutput => {
    const u = clamp(p, 0, 1);

    if (deployedActivity === "laptop") {
      if (u < 0.26) {
        const sub = smoothstep(0, 0.26, u);
        return makeOutput({
          stage: "laptop_reach_park",
          stageT: sub,
          choreoActivity: "idle",
          laptopSlideFrom: laptopParkSlot,
          laptopSlideTo: "active",
          laptopSlideT: 0,
          laptopLidOpen: 0,
          gazeTarget: {
            yaw: laptopParkSlot === "side" ? -0.22 : -0.05,
            pitch: 0.22,
            weight: sub * 0.9,
          },
          torsoTarget: {
            spinePitch: 0.16,
            spineYaw: laptopParkSlot === "side" ? 0.12 : 0,
            chestPitch: 0.03,
            weight: sub,
          },
        });
      }
      if (u < 0.66) {
        const sub = smoothstep(0.26, 0.66, u);
        return makeOutput({
          stage: "laptop_slide_active",
          stageT: sub,
          choreoActivity: "idle",
          laptopSlideFrom: laptopParkSlot,
          laptopSlideTo: "active",
          laptopSlideT: sub,
          laptopLidOpen: 0,
          gazeTarget: {
            yaw: laptopParkSlot === "side" ? -0.22 * (1 - sub) : -0.05,
            pitch: 0.22,
            weight: 0.9,
          },
          torsoTarget: {
            spinePitch: 0.16 - sub * 0.08,
            spineYaw: laptopParkSlot === "side" ? 0.12 * (1 - sub) : 0,
            chestPitch: 0.03,
            weight: 0.9,
          },
        });
      }
      const sub = smoothstep(0.66, 1, u);
      return makeOutput({
        stage: "laptop_open_lid",
        stageT: sub,
        choreoActivity: sub > 0.25 ? "laptop" : "idle",
        laptopSlideFrom: laptopParkSlot,
        laptopSlideTo: "active",
        laptopSlideT: 1,
        laptopLidOpen: sub,
        gazeTarget: { yaw: -0.03, pitch: 0.18, weight: 1 - sub * 0.5 },
        torsoTarget: {
          spinePitch: 0.09,
          spineYaw: 0,
          chestPitch: 0.03,
          weight: 1 - sub * 0.4,
        },
      });
    }

    if (deployedActivity === "reading") {
      if (u < 0.4) {
        const sub = smoothstep(0, 0.4, u);
        return makeOutput({
          stage: "book_reach_desk",
          stageT: sub,
          choreoActivity: "idle",
          bookInHand: false,
          bookCarryT: 0,
          bookOpenT: 0,
          gazeTarget: { yaw: 0.28, pitch: 0.22, weight: sub * 0.95 },
          torsoTarget: {
            spinePitch: 0.16,
            spineYaw: -0.14,
            chestPitch: 0.02,
            weight: sub,
          },
        });
      }
      const sub = smoothstep(0.4, 1, u);
      const openT = smoothstep(0.18, 0.96, sub);
      return makeOutput({
        stage: "book_lift_open",
        stageT: sub,
        choreoActivity: sub > 0.15 ? "reading" : "idle",
        bookInHand: true,
        bookCarryT: sub,
        bookOpenT: openT,
        gazeTarget: { yaw: 0.28 * (1 - sub), pitch: 0.22, weight: 0.95 * (1 - sub * 0.4) },
        torsoTarget: {
          spinePitch: 0.16 - sub * 0.1,
          spineYaw: -0.14 * (1 - sub),
          chestPitch: 0.02,
          weight: 1 - sub * 0.5,
        },
      });
    }

    if (deployedActivity === "gaming") {
      if (u < 0.4) {
        const sub = smoothstep(0, 0.4, u);
        return makeOutput({
          stage: "console_reach_cradle",
          stageT: sub,
          choreoActivity: "idle",
          consoleInHand: false,
          consoleCarryT: 0,
          gazeTarget: { yaw: 0.32, pitch: 0.22, weight: sub * 0.95 },
          torsoTarget: {
            spinePitch: 0.1,
            spineYaw: -0.1,
            chestPitch: 0.02,
            weight: sub,
          },
        });
      }
      const sub = smoothstep(0.4, 1, u);
      return makeOutput({
        stage: "console_lift",
        stageT: sub,
        choreoActivity: sub > 0.15 ? "gaming" : "idle",
        consoleInHand: true,
        consoleCarryT: sub,
        gazeTarget: { yaw: 0.32 * (1 - sub), pitch: 0.22, weight: 0.95 * (1 - sub * 0.4) },
        torsoTarget: {
          spinePitch: 0.1 - sub * 0.06,
          spineYaw: -0.1 * (1 - sub),
          chestPitch: 0.02,
          weight: 1 - sub * 0.5,
        },
      });
    }

    // drawing (optional laptop_nudge_side first when closed laptop sits in center)
    if (fetchNeedsNudge) {
      if (u < 0.26) {
        const sub = smoothstep(0, 0.26, u);
        return makeOutput({
          stage: "laptop_nudge_side",
          stageT: sub,
          choreoActivity: "idle",
          laptopParkSlot: "center",
          laptopSlideFrom: "center",
          laptopSlideTo: "side",
          laptopSlideT: sub,
          laptopLidOpen: 0,
          sketchSlideT: 0,
          pencilInHand: false,
          pencilCarryT: 0,
          gazeTarget: { yaw: -0.18, pitch: 0.22, weight: 0.9 },
          torsoTarget: {
            spinePitch: 0.16,
            spineYaw: sub * 0.12,
            chestPitch: 0.03,
            weight: 0.9,
          },
        });
      }
      if (u < 0.46) {
        const sub = smoothstep(0.26, 0.46, u);
        return makeOutput({
          stage: "sketch_reach_park",
          stageT: sub,
          choreoActivity: "idle",
          laptopParkSlot: "side",
          laptopSlideFrom: "side",
          laptopSlideTo: "side",
          laptopSlideT: 1,
          laptopLidOpen: 0,
          sketchSlideT: 0,
          pencilInHand: false,
          pencilCarryT: 0,
          gazeTarget: { yaw: -0.28, pitch: 0.22, weight: 0.9 },
          torsoTarget: {
            spinePitch: 0.12,
            spineYaw: 0.1,
            chestPitch: 0.03,
            weight: 0.9,
          },
        });
      }
      if (u < 0.78) {
        const sub = smoothstep(0.46, 0.78, u);
        return makeOutput({
          stage: "sketch_slide_active",
          stageT: sub,
          choreoActivity: "idle",
          laptopParkSlot: "side",
          laptopSlideFrom: "side",
          laptopSlideTo: "side",
          laptopSlideT: 1,
          laptopLidOpen: 0,
          sketchSlideT: sub,
          pencilInHand: false,
          pencilCarryT: 0,
          gazeTarget: { yaw: -0.28 * (1 - sub), pitch: 0.24, weight: 0.9 },
          torsoTarget: {
            spinePitch: 0.12 - sub * 0.02,
            spineYaw: 0.1 * (1 - sub),
            chestPitch: 0.04,
            weight: 0.9,
          },
        });
      }
      const sub = smoothstep(0.78, 1, u);
      return makeOutput({
        stage: "pencil_pick",
        stageT: sub,
        choreoActivity: sub > 0.15 ? "drawing" : "idle",
        laptopParkSlot: "side",
        laptopSlideFrom: "side",
        laptopSlideTo: "side",
        laptopSlideT: 1,
        laptopLidOpen: 0,
        sketchSlideT: 1,
        pencilInHand: true,
        pencilCarryT: sub,
        gazeTarget: { yaw: -0.04, pitch: 0.24, weight: 0.9 * (1 - sub * 0.3) },
        torsoTarget: {
          spinePitch: 0.1,
          spineYaw: 0,
          chestPitch: 0.05,
          weight: 1 - sub * 0.5,
        },
      });
    }

    // drawing without laptop nudge
    if (u < 0.28) {
      const sub = smoothstep(0, 0.28, u);
      return makeOutput({
        stage: "sketch_reach_park",
        stageT: sub,
        choreoActivity: "idle",
        sketchSlideT: 0,
        pencilInHand: false,
        pencilCarryT: 0,
        gazeTarget: { yaw: -0.28, pitch: 0.22, weight: sub * 0.9 },
        torsoTarget: {
          spinePitch: 0.12,
          spineYaw: 0.1,
          chestPitch: 0.03,
          weight: sub,
        },
      });
    }
    if (u < 0.7) {
      const sub = smoothstep(0.28, 0.7, u);
      return makeOutput({
        stage: "sketch_slide_active",
        stageT: sub,
        choreoActivity: "idle",
        sketchSlideT: sub,
        pencilInHand: false,
        pencilCarryT: 0,
        gazeTarget: { yaw: -0.28 * (1 - sub), pitch: 0.24, weight: 0.9 },
        torsoTarget: {
          spinePitch: 0.12 - sub * 0.02,
          spineYaw: 0.1 * (1 - sub),
          chestPitch: 0.04,
          weight: 0.9,
        },
      });
    }
    const sub = smoothstep(0.7, 1, u);
    return makeOutput({
      stage: "pencil_pick",
      stageT: sub,
      choreoActivity: sub > 0.15 ? "drawing" : "idle",
      sketchSlideT: 1,
      pencilInHand: true,
      pencilCarryT: sub,
      gazeTarget: { yaw: -0.04, pitch: 0.24, weight: 0.9 * (1 - sub * 0.3) },
      torsoTarget: {
        spinePitch: 0.1,
        spineYaw: 0,
        chestPitch: 0.05,
        weight: 1 - sub * 0.5,
      },
    });
  };

  const step = (input: PropTransitionInput): PropTransitionOutput => {
    const dt = clamp(input.dt, 0, 0.1);
    const { desiredActivity, paused } = input;

    if (!initialized) {
      initialized = true;
      deployedActivity = desiredActivity;
      pendingTarget = desiredActivity;
      laptopParkSlot = desiredActivity === "drawing" ? "side" : "center";
      phase = "steady";
      progress = 0;
      return makeOutput({});
    }

    if (paused) {
      if (phase === "stowing") return evaluateStow(progress);
      if (phase === "fetching") return evaluateFetch(progress);
      return makeOutput({});
    }

    if (phase === "steady") {
      if (desiredActivity !== deployedActivity) {
        if (isPhysicalPropActivity(deployedActivity)) {
          phase = "stowing";
          progress = 0;
          pendingTarget = desiredActivity;
          if (deployedActivity === "laptop") {
            stowLaptopDest = desiredActivity === "drawing" ? "side" : "center";
          }
          return evaluateStow(0);
        }
        if (isPhysicalPropActivity(desiredActivity)) {
          deployedActivity = desiredActivity;
          pendingTarget = desiredActivity;
          fetchNeedsNudge =
            desiredActivity === "drawing" && laptopParkSlot === "center";
          phase = "fetching";
          progress = 0;
          return evaluateFetch(0);
        }
        // Non-physical swap (idle <-> sleep)
        deployedActivity = desiredActivity;
        pendingTarget = desiredActivity;
      }
      return makeOutput({});
    }

    if (phase === "stowing") {
      if (desiredActivity === deployedActivity) {
        // Reverse smoothly without prop teleportation
        phase = "fetching";
        progress = clamp(1 - progress, 0, 1);
        fetchNeedsNudge = false;
        pendingTarget = desiredActivity;
        return evaluateFetch(progress);
      }
      pendingTarget = desiredActivity;
      if (deployedActivity === "laptop" && stowLaptopDest === "center" && desiredActivity === "drawing") {
        stowLaptopDest = "side";
      }
      const dur = Math.max(0.1, stowDuration(deployedActivity));
      progress = Math.min(1, progress + dt / dur);
      if (progress < 1) {
        return evaluateStow(progress);
      }

      // Stow complete: commit parked slot
      if (deployedActivity === "laptop") {
        laptopParkSlot = stowLaptopDest;
      }
      const next = pendingTarget;
      deployedActivity = next;
      progress = 0;
      if (isPhysicalPropActivity(next)) {
        fetchNeedsNudge = next === "drawing" && laptopParkSlot === "center";
        phase = "fetching";
        return evaluateFetch(0);
      }
      phase = "steady";
      return makeOutput({});
    }

    // phase === "fetching"
    if (desiredActivity !== deployedActivity) {
      // Reverse smoothly into stow without teleporting prop
      phase = "stowing";
      progress = clamp(1 - progress, 0, 1);
      pendingTarget = desiredActivity;
      if (deployedActivity === "laptop") {
        stowLaptopDest = desiredActivity === "drawing" ? "side" : "center";
      }
      return evaluateStow(progress);
    }

    const dur = Math.max(
      0.1,
      fetchDuration(deployedActivity, fetchNeedsNudge ? "center" : "side"),
    );
    progress = Math.min(1, progress + dt / dur);
    if (fetchNeedsNudge && deployedActivity === "drawing" && progress >= 0.26) {
      laptopParkSlot = "side";
    }
    if (progress < 1) {
      return evaluateFetch(progress);
    }

    phase = "steady";
    fetchNeedsNudge = false;
    return makeOutput({});
  };

  return { step };
}
