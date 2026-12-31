import { describe, expect, it } from "vitest";

import {
  createPropTransitionController,
  type PropTransitionOutput,
  type PropTransitionStage,
} from "./propTransitions";
import type { DeskActivityId } from "./types";

function runSteps(
  ctrl: ReturnType<typeof createPropTransitionController>,
  desiredActivity: DeskActivityId,
  seconds: number,
  paused = false,
  dt = 0.05,
): PropTransitionOutput[] {
  const count = Math.ceil(seconds / dt);
  const out: PropTransitionOutput[] = [];
  for (let i = 0; i < count; i += 1) {
    out.push(ctrl.step({ dt, desiredActivity, paused }));
  }
  return out;
}

function stagesSeen(frames: PropTransitionOutput[]): PropTransitionStage[] {
  const seen: PropTransitionStage[] = [];
  for (const f of frames) {
    if (seen[seen.length - 1] !== f.stage) seen.push(f.stage);
  }
  return seen;
}

describe("propTransitions", () => {
  it("snaps cleanly to initial activity on first step without startup delay", () => {
    const ctrl = createPropTransitionController();
    const first = ctrl.step({ dt: 0.016, desiredActivity: "laptop", paused: false });
    expect(first.phase).toBe("steady");
    expect(first.stage).toBe("steady");
    expect(first.activePropActivity).toBe("laptop");
    expect(first.laptopSlideFrom).toBe("active");
    expect(first.laptopSlideTo).toBe("active");
    expect(first.laptopSlideT).toBe(1);
    expect(first.laptopLidOpen).toBe(1);
    expect(first.bookInHand).toBe(false);
    expect(first.pencilInHand).toBe(false);
    expect(first.consoleInHand).toBe(false);
  });

  it("sequences laptop -> reading strictly: close lid, slide park, reach book, lift & open", () => {
    const ctrl = createPropTransitionController();
    ctrl.step({ dt: 0.016, desiredActivity: "laptop", paused: false });

    const frames = runSteps(ctrl, "reading", 3.2);
    const seen = stagesSeen(frames);
    expect(seen).toContain("laptop_close_lid");
    expect(seen).toContain("laptop_slide_park");
    expect(seen).toContain("laptop_release");
    expect(seen).toContain("book_reach_desk");
    expect(seen).toContain("book_lift_open");
    expect(seen[seen.length - 1]).toBe("steady");

    const closeIdx = seen.indexOf("laptop_close_lid");
    const slideIdx = seen.indexOf("laptop_slide_park");
    const bookReachIdx = seen.indexOf("book_reach_desk");
    const bookLiftIdx = seen.indexOf("book_lift_open");
    expect(closeIdx).toBeLessThan(slideIdx);
    expect(slideIdx).toBeLessThan(bookReachIdx);
    expect(bookReachIdx).toBeLessThan(bookLiftIdx);

    // During lid close, laptop stays open-to-closed at active spot and book stays untouched
    const duringClose = frames.filter((f) => f.stage === "laptop_close_lid");
    expect(duringClose[0].laptopSlideT).toBe(0);
    expect(duringClose[duringClose.length - 1].laptopLidOpen).toBeLessThan(0.15);
    expect(duringClose.every((f) => !f.bookInHand)).toBe(true);

    // During book_reach_desk, book stays on desk until lift starts
    const duringBookReach = frames.filter((f) => f.stage === "book_reach_desk");
    expect(duringBookReach.every((f) => !f.bookInHand && f.bookCarryT === 0 && f.bookOpenT === 0)).toBe(
      true,
    );

    // Final steady reading state
    const last = frames[frames.length - 1];
    expect(last.activePropActivity).toBe("reading");
    expect(last.laptopParkSlot).toBe("center");
    expect(last.laptopLidOpen).toBe(0);
    expect(last.bookInHand).toBe(true);
    expect(last.bookCarryT).toBe(1);
    expect(last.bookOpenT).toBe(1);
  });

  it("nudges center-parked laptop aside on idle -> drawing and remembers side slot", () => {
    const ctrl = createPropTransitionController();
    ctrl.step({ dt: 0.016, desiredActivity: "idle", paused: false });

    const frames = runSteps(ctrl, "drawing", 2.4);
    const seen = stagesSeen(frames);
    expect(seen).toContain("laptop_nudge_side");
    expect(seen).toContain("sketch_reach_park");
    expect(seen).toContain("sketch_slide_active");
    expect(seen).toContain("pencil_pick");
    expect(seen[seen.length - 1]).toBe("steady");

    const last = frames[frames.length - 1];
    expect(last.laptopParkSlot).toBe("side");
    expect(last.sketchSlideT).toBe(1);
    expect(last.pencilInHand).toBe(true);

    // Stow drawing back to idle: puts pencil down, slides sketchbook back, keeps laptop side
    const stowFrames = runSteps(ctrl, "idle", 1.8);
    const stowSeen = stagesSeen(stowFrames);
    expect(stowSeen.indexOf("pencil_put_down")).toBeLessThan(
      stowSeen.indexOf("sketch_slide_park"),
    );
    const endIdle = stowFrames[stowFrames.length - 1];
    expect(endIdle.activePropActivity).toBe("idle");
    expect(endIdle.laptopParkSlot).toBe("side");
    expect(endIdle.pencilInHand).toBe(false);
    expect(endIdle.sketchSlideT).toBe(0);
  });

  it("transitions reading -> gaming cleanly without simultaneous hand props", () => {
    const ctrl = createPropTransitionController();
    ctrl.step({ dt: 0.016, desiredActivity: "reading", paused: false });

    const frames = runSteps(ctrl, "gaming", 3.0);
    for (const f of frames) {
      const heldCount =
        (f.bookInHand ? 1 : 0) + (f.consoleInHand ? 1 : 0) + (f.pencilInHand ? 1 : 0);
      expect(heldCount).toBeLessThanOrEqual(1);
    }
    const last = frames[frames.length - 1];
    expect(last.phase).toBe("steady");
    expect(last.activePropActivity).toBe("gaming");
    expect(last.consoleInHand).toBe(true);
    expect(last.consoleCarryT).toBe(1);
    expect(last.bookInHand).toBe(false);
  });

  it("reverses cleanly when retargeted mid-transition and freezes when paused", () => {
    const ctrl = createPropTransitionController();
    ctrl.step({ dt: 0.016, desiredActivity: "laptop", paused: false });

    // Start closing lid
    const closing = runSteps(ctrl, "reading", 0.4);
    const midLid = closing[closing.length - 1].laptopLidOpen;
    expect(midLid).toBeGreaterThan(0.1);
    expect(midLid).toBeLessThan(0.95);

    // Pause holds exact lid progress
    const paused = runSteps(ctrl, "reading", 0.5, true);
    expect(paused[paused.length - 1].laptopLidOpen).toBeCloseTo(midLid, 6);

    // Retarget back to laptop reverses smoothly into fetching
    const reversed = runSteps(ctrl, "laptop", 1.5, false);
    const last = reversed[reversed.length - 1];
    expect(reversed[reversed.length - 1].phase).toBe("steady");
    expect(last.activePropActivity).toBe("laptop");
    expect(last.laptopSlideFrom).toBe("active");
    expect(last.laptopSlideTo).toBe("active");
    expect(last.laptopLidOpen).toBe(1);
  });

  it("holds laptop in active center slot after drawing -> laptop transition settles", () => {
    const ctrl = createPropTransitionController();
    const start = ctrl.step({ dt: 0.016, desiredActivity: "drawing", paused: false });
    expect(start.laptopParkSlot).toBe("side");
    expect(start.laptopSlideFrom).toBe("side");
    expect(start.laptopSlideTo).toBe("side");

    const frames = runSteps(ctrl, "laptop", 3.2);
    const seen = stagesSeen(frames);
    expect(seen).toContain("laptop_reach_park");
    expect(seen).toContain("laptop_slide_active");
    expect(seen).toContain("laptop_open_lid");
    expect(seen[seen.length - 1]).toBe("steady");

    const slideFrame = frames.find((f) => f.stage === "laptop_slide_active")!;
    expect(slideFrame.laptopSlideFrom).toBe("side");
    expect(slideFrame.laptopSlideTo).toBe("active");

    const last = frames[frames.length - 1];
    expect(last.phase).toBe("steady");
    expect(last.activePropActivity).toBe("laptop");
    expect(last.laptopSlideFrom).toBe("active");
    expect(last.laptopSlideTo).toBe("active");
    expect(last.laptopSlideT).toBe(1);
    expect(last.laptopLidOpen).toBe(1);
    expect(last.sketchSlideT).toBe(0);
  });
});
