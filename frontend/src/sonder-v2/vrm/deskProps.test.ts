import * as THREE from "three";
import { describe, expect, it } from "vitest";

import {
  buildHandActivityProps,
  checkPropZonesClear,
  PROP_RESTING_ZONES,
  resolvePropVisibilityState,
  type PropRestingZone,
} from "./activityProps";
import {
  buildSeatedDeskSet,
  DESK_CUP_REST_YAW,
  DESK_METRICS,
  type DeskAnchors,
} from "./deskProps";
import type { DeskActivityId, MicroActionId } from "./types";

const SAMPLE_ANCHORS: DeskAnchors = {
  footY: 0,
  seatTopY: 0.44,
  backrestZ: -0.18,
  deskTopY: 0.72,
  deskNearZ: 0.24,
};

describe("DESK_METRICS", () => {
  it("matches the expanded study desk and felt mat spec dimensions", () => {
    expect(DESK_METRICS).toEqual({
      width: 1.32,
      depth: 0.58,
      matWidth: 0.74,
      matDepth: 0.34,
      matCenterZOffset: 0.19,
    });
  });
});

describe("PROP_RESTING_ZONES & checkPropZonesClear", () => {
  it("keeps all 9 resting prop zones strictly non-overlapping and preserves exact spec coordinates", () => {
    expect(checkPropZonesClear(PROP_RESTING_ZONES)).toEqual([]);

    expect(PROP_RESTING_ZONES.phone.x).toBe(-0.23);
    expect(PROP_RESTING_ZONES.phone.zOffset).toBe(0.27);
    expect(PROP_RESTING_ZONES.sketchbook.x).toBe(-0.46);
    expect(PROP_RESTING_ZONES.sketchbook.zOffset).toBe(0.26);
    expect(PROP_RESTING_ZONES.penCup.x).toBe(-0.56);
    expect(PROP_RESTING_ZONES.penCup.zOffset).toBe(0.44);
    expect(PROP_RESTING_ZONES.laptopParked.x).toBe(-0.02);
    expect(PROP_RESTING_ZONES.laptopParked.zOffset).toBe(0.43);
    expect(PROP_RESTING_ZONES.console.x).toBe(0.46);
    expect(PROP_RESTING_ZONES.console.zOffset).toBe(0.145);
    expect(PROP_RESTING_ZONES.console.halfD).toBeGreaterThanOrEqual(0.084);
    expect(PROP_RESTING_ZONES.readingBook.x).toBe(0.36);
    expect(PROP_RESTING_ZONES.readingBook.zOffset).toBe(0.37);
    expect(PROP_RESTING_ZONES.bookStack.x).toBe(0.5);
    expect(PROP_RESTING_ZONES.bookStack.zOffset).toBe(0.43);
    expect(PROP_RESTING_ZONES.teapot.x).toBe(0.48);
    expect(PROP_RESTING_ZONES.teapot.zOffset).toBe(0.31);
    expect(PROP_RESTING_ZONES.teacup.x).toBe(0.34);
    expect(PROP_RESTING_ZONES.teacup.zOffset).toBe(0.23);

    const halfDeskW = DESK_METRICS.width * 0.5;
    for (const zone of Object.values(PROP_RESTING_ZONES)) {
      expect(zone.x - zone.halfW).toBeGreaterThanOrEqual(-halfDeskW);
      expect(zone.x + zone.halfW).toBeLessThanOrEqual(halfDeskW);
      expect(zone.zOffset - zone.halfD).toBeGreaterThanOrEqual(0);
      expect(zone.zOffset + zone.halfD).toBeLessThanOrEqual(DESK_METRICS.depth);
    }
  });

  it("reports overlapping pairs when synthetic zones collide", () => {
    const colliding: Record<string, PropRestingZone> = {
      a: { x: 0, zOffset: 0.2, halfW: 0.08, halfD: 0.05 },
      b: { x: 0.1, zOffset: 0.22, halfW: 0.05, halfD: 0.05 },
      c: { x: -0.4, zOffset: 0.4, halfW: 0.05, halfD: 0.05 },
    };
    expect(checkPropZonesClear(colliding)).toEqual([["a", "b"]]);
  });
});

describe("resolvePropVisibilityState", () => {
  const activities: DeskActivityId[] = ["laptop", "drawing", "gaming", "reading", "sleep", "idle"];
  const microActions: MicroActionId[] = ["none", "tea", "relaxing"];
  const teaStages = [0, 0.5, 1.2, 2.0];
  const phoneStates = [false, true];

  it("guarantees strict mutual exclusion across all 5 movable props in every state combination", () => {
    for (const activeActivity of activities) {
      for (const activeMicroAction of microActions) {
        for (const teaStage of teaStages) {
          for (const holdingPhone of phoneStates) {
            const v = resolvePropVisibilityState({
              activeActivity,
              activeMicroAction,
              teaStage,
              holdingPhone,
            });
            expect(v.deskPhoneVisible && v.handPhoneVisible).toBe(false);
            expect(v.deskPhoneVisible || v.handPhoneVisible).toBe(true);
            expect(v.deskPencilVisible && v.handPencilVisible).toBe(false);
            expect(v.deskPencilVisible || v.handPencilVisible).toBe(true);
            expect(v.deskConsoleVisible && v.handConsoleVisible).toBe(false);
            expect(v.deskConsoleVisible || v.handConsoleVisible).toBe(true);
            expect(v.deskBookVisible && v.handBookVisible).toBe(false);
            expect(v.deskBookVisible || v.handBookVisible).toBe(true);
            expect(v.deskCupVisible && v.handCupVisible).toBe(false);
            expect(v.deskCupVisible || v.handCupVisible).toBe(true);
          }
        }
      }
    }
  });

  it("routes each prop between desk and hand accurately", () => {
    const drawing = resolvePropVisibilityState({
      activeActivity: "drawing",
      activeMicroAction: "none",
      teaStage: 0,
      holdingPhone: false,
    });
    expect(drawing.handPencilVisible).toBe(true);
    expect(drawing.deskPencilVisible).toBe(false);
    expect(drawing.deskConsoleVisible).toBe(true);
    expect(drawing.deskBookVisible).toBe(true);
    expect(drawing.deskCupVisible).toBe(true);

    const gaming = resolvePropVisibilityState({
      activeActivity: "gaming",
      activeMicroAction: "none",
      teaStage: 0,
      holdingPhone: false,
    });
    expect(gaming.handConsoleVisible).toBe(true);
    expect(gaming.deskConsoleVisible).toBe(false);

    const reading = resolvePropVisibilityState({
      activeActivity: "reading",
      activeMicroAction: "none",
      teaStage: 0,
      holdingPhone: false,
    });
    expect(reading.handBookVisible).toBe(true);
    expect(reading.deskBookVisible).toBe(false);

    const teaStage0 = resolvePropVisibilityState({
      activeActivity: "reading",
      activeMicroAction: "tea",
      teaStage: 0,
      holdingPhone: false,
    });
    expect(teaStage0.deskCupVisible).toBe(true);
    expect(teaStage0.handCupVisible).toBe(false);
    expect(teaStage0.deskBookVisible).toBe(true);

    const teaStage05 = resolvePropVisibilityState({
      activeActivity: "drawing",
      activeMicroAction: "tea",
      teaStage: 0.5,
      holdingPhone: false,
    });
    expect(teaStage05.deskCupVisible).toBe(true);
    expect(teaStage05.handCupVisible).toBe(false);

    const teaStage096 = resolvePropVisibilityState({
      activeActivity: "gaming",
      activeMicroAction: "tea",
      teaStage: 0.96,
      holdingPhone: false,
    });
    expect(teaStage096.deskCupVisible).toBe(false);
    expect(teaStage096.handCupVisible).toBe(true);

    const teaStage12 = resolvePropVisibilityState({
      activeActivity: "gaming",
      activeMicroAction: "tea",
      teaStage: 1.2,
      holdingPhone: false,
    });
    expect(teaStage12.deskCupVisible).toBe(false);
    expect(teaStage12.handCupVisible).toBe(true);
    expect(teaStage12.deskConsoleVisible).toBe(true);

    const teaStage20 = resolvePropVisibilityState({
      activeActivity: "laptop",
      activeMicroAction: "tea",
      teaStage: 2.0,
      holdingPhone: false,
    });
    expect(teaStage20.deskCupVisible).toBe(false);
    expect(teaStage20.handCupVisible).toBe(true);

    const phoneOverride = resolvePropVisibilityState({
      activeActivity: "reading",
      activeMicroAction: "tea",
      teaStage: 2.0,
      holdingPhone: true,
    });
    expect(phoneOverride.handPhoneVisible).toBe(true);
    expect(phoneOverride.deskPhoneVisible).toBe(false);
    expect(phoneOverride.handBookVisible).toBe(false);
    expect(phoneOverride.handCupVisible).toBe(false);
    expect(phoneOverride.deskBookVisible).toBe(true);
    expect(phoneOverride.deskCupVisible).toBe(true);
  });
});

describe("buildSeatedDeskSet & buildHandActivityProps", () => {
  it("expands desk geometry, grounds all 8 legs with contact AO above the rug, and preserves resting phone anchor", () => {
    const desk = buildSeatedDeskSet(THREE, SAMPLE_ANCHORS);
    try {
      const tabletop = desk.group.getObjectByName("sv2-desk-tabletop");
      expect(tabletop).toBeTruthy();
      const topSize = new THREE.Vector3();
      new THREE.Box3().setFromObject(tabletop!).getSize(topSize);
      expect(topSize.x).toBeCloseTo(1.32, 3);
      expect(topSize.z).toBeCloseTo(0.58, 3);

      const mat = desk.group.getObjectByName("sv2-desk-mat");
      expect(mat).toBeTruthy();
      const matBox = new THREE.Box3().setFromObject(mat!);
      const matSize = new THREE.Vector3();
      const matCenter = new THREE.Vector3();
      matBox.getSize(matSize);
      matBox.getCenter(matCenter);
      expect(matSize.x).toBeCloseTo(0.74, 3);
      expect(matSize.z).toBeCloseTo(0.34, 3);
      expect(matCenter.z).toBeCloseTo(SAMPLE_ANCHORS.deskNearZ + 0.19, 3);

      const phone = desk.group.getObjectByName("sv2-desk-resting-phone");
      expect(phone).toBeTruthy();
      expect(phone!.position.x).toBeCloseTo(-0.23, 5);
      expect(phone!.position.z).toBeCloseTo(SAMPLE_ANCHORS.deskNearZ + 0.27, 5);

      const teacup = desk.group.getObjectByName("sv2-desk-teacup");
      expect(teacup).toBeTruthy();
      expect(teacup!.position.x).toBeCloseTo(0.34, 5);
      expect(teacup!.position.z).toBeCloseTo(SAMPLE_ANCHORS.deskNearZ + 0.23, 5);
      expect(teacup!.rotation.y).toBeCloseTo(DESK_CUP_REST_YAW, 5);

      // Exactly 8 per-leg contact AO discs (4 desk + 4 chair), all above rug top (0.006)
      const aoDiscs: THREE.Object3D[] = [];
      desk.group.traverse((obj) => {
        if (obj.name.startsWith("sv2-leg-contact-ao-")) aoDiscs.push(obj);
      });
      expect(aoDiscs).toHaveLength(8);
      for (const disc of aoDiscs) {
        expect(disc.position.y).toBeCloseTo(SAMPLE_ANCHORS.footY + 0.0072, 4);
      }

      // Backwards-compatible 5-arg update keeps phone mutually exclusive
      desk.update("day", false, 1.0, false, -1);
      expect(phone!.visible).toBe(true);
      desk.update("day", false, 1.1, true, -1);
      expect(phone!.visible).toBe(false);

      // Activity-state update drives laptop lid angle, sketchbook slide, and prop visibility
      const laptop = desk.group.getObjectByName("sv2-desk-laptop");
      const lid = desk.group.getObjectByName("sv2-desk-laptop-lid");
      const sketchbook = desk.group.getObjectByName("sv2-desk-sketchbook");
      const deskConsole = desk.group.getObjectByName("sv2-desk-console");
      const deskConsoleCradle = desk.group.getObjectByName("sv2-desk-console-cradle");
      const deskTeapot = desk.group.getObjectByName("sv2-desk-teapot");
      const deskBook = desk.group.getObjectByName("sv2-desk-reading-book");
      const deskPencil = desk.group.getObjectByName("sv2-desk-pencil");
      expect(
        laptop &&
          lid &&
          sketchbook &&
          deskConsole &&
          deskConsoleCradle &&
          deskTeapot &&
          deskBook &&
          deskPencil,
      ).toBeTruthy();

      // Verify true 3D console + cradle footprints fit inside PROP_RESTING_ZONES.console,
      // clear the teapot (including its spout), and rest on top of the cradle without clipping
      desk.group.updateMatrixWorld(true);
      const consoleBox = new THREE.Box3().setFromObject(deskConsole!);
      const cradleBox = new THREE.Box3().setFromObject(deskConsoleCradle!);
      const teapotBox = new THREE.Box3().setFromObject(deskTeapot!);
      const zone = PROP_RESTING_ZONES.console;
      const zoneMinX = zone.x - zone.halfW;
      const zoneMaxX = zone.x + zone.halfW;
      const zoneMinZ = SAMPLE_ANCHORS.deskNearZ + zone.zOffset - zone.halfD;
      const zoneMaxZ = SAMPLE_ANCHORS.deskNearZ + zone.zOffset + zone.halfD;
      expect(consoleBox.min.x).toBeGreaterThanOrEqual(zoneMinX);
      expect(consoleBox.max.x).toBeLessThanOrEqual(zoneMaxX);
      expect(consoleBox.min.z).toBeGreaterThanOrEqual(zoneMinZ);
      expect(consoleBox.max.z).toBeLessThanOrEqual(zoneMaxZ);
      expect(cradleBox.min.x).toBeGreaterThanOrEqual(zoneMinX);
      expect(cradleBox.max.x).toBeLessThanOrEqual(zoneMaxX);
      expect(cradleBox.min.z).toBeGreaterThanOrEqual(zoneMinZ);
      expect(cradleBox.max.z).toBeLessThanOrEqual(zoneMaxZ);
      expect(consoleBox.intersectsBox(teapotBox)).toBe(false);
      expect(consoleBox.min.y).toBeGreaterThanOrEqual(cradleBox.max.y - 0.0005);

      // Parked laptop and resting reading book clear the felt mat top (deskTopY + 0.0035)
      expect(laptop!.position.y).toBeCloseTo(SAMPLE_ANCHORS.deskTopY + 0.0035, 4);
      expect(deskBook!.position.y).toBeCloseTo(SAMPLE_ANCHORS.deskTopY + 0.0035, 4);

      for (let i = 0; i < 60; i += 1) {
        desk.update("day", false, 2 + i * 0.1, false, -1, {
          activity: "laptop",
          microAction: "none",
          teaStage: 0,
          pageTurnPhase: 0,
          holdingPhone: false,
        });
      }
      expect(laptop!.position.x).toBeCloseTo(-0.02, 2);
      expect(laptop!.position.z).toBeCloseTo(SAMPLE_ANCHORS.deskNearZ + 0.21, 2);
      expect(sketchbook!.position.x).toBeCloseTo(-0.46, 2);
      desk.group.updateMatrixWorld(true);
      const laptopActiveBox = new THREE.Box3().setFromObject(laptop!);
      const phoneActiveBox = new THREE.Box3().setFromObject(phone!);
      expect(laptopActiveBox.intersectsBox(phoneActiveBox)).toBe(false);

      for (let i = 0; i < 60; i += 1) {
        desk.update("day", false, 10 + i * 0.1, false, -1, {
          activity: "drawing",
          microAction: "none",
          teaStage: 0,
          pageTurnPhase: 0,
          holdingPhone: false,
        });
      }
      expect(laptop!.position.x).toBeCloseTo(-0.34, 2);
      expect(laptop!.position.z).toBeCloseTo(SAMPLE_ANCHORS.deskNearZ + 0.455, 2);
      expect(laptop!.position.y).toBeCloseTo(SAMPLE_ANCHORS.deskTopY, 4);
      desk.group.updateMatrixWorld(true);
      const laptopDrawingBox = new THREE.Box3().setFromObject(laptop!);
      const phoneRestingBox = new THREE.Box3().setFromObject(phone!);
      expect(laptopDrawingBox.intersectsBox(phoneRestingBox)).toBe(false);
      expect(sketchbook!.position.x).toBeCloseTo(-0.03, 2);
      expect(sketchbook!.position.z).toBeCloseTo(SAMPLE_ANCHORS.deskNearZ + 0.2, 2);
      expect(deskPencil!.visible).toBe(false);

      desk.update("day", false, 20, false, -1, {
        activity: "gaming",
        microAction: "none",
        teaStage: 0,
        pageTurnPhase: 0,
        holdingPhone: false,
      });
      expect(deskConsole!.visible).toBe(false);
      expect(deskBook!.visible).toBe(true);

      desk.update("day", false, 21, false, -1, {
        activity: "reading",
        microAction: "tea",
        teaStage: 1.5,
        pageTurnPhase: 0.4,
        holdingPhone: false,
      });
      expect(teacup!.visible).toBe(false);
      expect(deskBook!.visible).toBe(true);
    } finally {
      desk.dispose();
    }
  });

  it("places off-rug leg contact AO discs at footY + 0.002", () => {
    const farAnchors: DeskAnchors = {
      footY: 0,
      seatTopY: 0.44,
      backrestZ: -1.1,
      deskTopY: 0.72,
      deskNearZ: 1.2,
    };
    const desk = buildSeatedDeskSet(THREE, farAnchors);
    try {
      const aoDiscs: THREE.Object3D[] = [];
      desk.group.traverse((obj) => {
        if (obj.name.startsWith("sv2-leg-contact-ao-")) aoDiscs.push(obj);
      });
      expect(aoDiscs).toHaveLength(8);
      for (const disc of aoDiscs) {
        expect(disc.position.y).toBeCloseTo(farAnchors.footY + 0.002, 4);
      }
    } finally {
      desk.dispose();
    }
  });

  it("builds all 4 hand activity props and animates the book turning leaf", () => {
    const hand = buildHandActivityProps(THREE);
    try {
      expect(hand.handPencil).toBeTruthy();
      expect(hand.handConsole).toBeTruthy();
      expect(hand.handBook).toBeTruthy();
      expect(hand.handCup).toBeTruthy();
      expect(hand.turningLeaf).toBeTruthy();

      hand.update({ elapsedSec: 0.5, daylight: "day", pageTurnPhase: 0 });
      const rotStart = hand.turningLeaf.rotation.z;
      expect(rotStart).toBeCloseTo(0.14, 4);
      expect(hand.turningLeaf.visible).toBe(false);
      hand.update({ elapsedSec: 1.0, daylight: "night", pageTurnPhase: 0.5 });
      expect(hand.turningLeaf.rotation.z).toBeCloseTo(Math.PI * 0.5, 4);
      expect(hand.turningLeaf.visible).toBe(true);
      hand.update({ elapsedSec: 2.0, daylight: "day", pageTurnPhase: 1 });
      expect(hand.turningLeaf.rotation.z).toBeCloseTo(Math.PI - 0.14, 4);
      expect(hand.turningLeaf.visible).toBe(false);

      // Verify closed bookOpen=0 folds wings cleanly and hides turningLeaf
      hand.update({ elapsedSec: 2.5, daylight: "day", pageTurnPhase: 0.5, bookOpen: 0 });
      expect(hand.turningLeaf.visible).toBe(false);
      const bookChildren = hand.handBook.children;
      expect(bookChildren[0].rotation.z).toBeCloseTo(-1.5, 4);
      expect(bookChildren[1].rotation.z).toBeCloseTo(1.5, 4);
    } finally {
      hand.dispose();
    }
  });

  it("applies explicitPoses and propCarry overrides strictly in buildSeatedDeskSet", () => {
    const desk = buildSeatedDeskSet(THREE, SAMPLE_ANCHORS);
    try {
      const laptop = desk.group.getObjectByName("sv2-desk-laptop")!;
      const lid = desk.group.getObjectByName("sv2-desk-laptop-lid")!;
      const sketchbook = desk.group.getObjectByName("sv2-desk-sketchbook")!;
      const deskBook = desk.group.getObjectByName("sv2-desk-reading-book")!;

      desk.update("day", false, 1.0, false, -1, {
        activity: "idle",
        microAction: "none",
        teaStage: 0,
        pageTurnPhase: 0,
        holdingPhone: false,
        propCarry: { bookInHand: true },
        explicitPoses: {
          laptopX: -0.18,
          laptopY: SAMPLE_ANCHORS.deskTopY + 0.002,
          laptopZ: SAMPLE_ANCHORS.deskNearZ + 0.33,
          laptopLidOpen: 0.5,
          sketchX: -0.24,
          sketchY: SAMPLE_ANCHORS.deskTopY + 0.001,
          sketchZ: SAMPLE_ANCHORS.deskNearZ + 0.23,
          sketchYaw: 0.02,
        },
      });

      expect(laptop.position.x).toBeCloseTo(-0.18, 5);
      expect(laptop.position.z).toBeCloseTo(SAMPLE_ANCHORS.deskNearZ + 0.33, 5);
      expect(lid.rotation.x).toBeCloseTo(((12 + 108) * 0.5 * Math.PI) / 180, 4);
      expect(sketchbook.position.x).toBeCloseTo(-0.24, 5);
      expect(sketchbook.rotation.y).toBeCloseTo(0.02, 5);
      expect(deskBook.visible).toBe(false);
    } finally {
      desk.dispose();
    }
  });
});
