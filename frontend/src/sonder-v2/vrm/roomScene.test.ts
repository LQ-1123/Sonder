import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";

import {
  buildPanoramaEnvironment,
  clampCameraInsideRoom,
  ROOM_BOUNDS,
} from "./roomScene";

function makeFakeRenderer() {
  return {
    getRenderTarget: vi.fn(() => null),
    setRenderTarget: vi.fn(),
    getContext: vi.fn(() => ({})),
    capabilities: { isWebGL2: true },
  } as unknown as THREE.WebGLRenderer;
}

describe("ROOM_BOUNDS", () => {
  it("matches spec dimensions for the enclosed 3D study room", () => {
    expect(ROOM_BOUNDS).toEqual({
      minX: -3.2,
      maxX: 3.2,
      minZ: -1.9,
      maxZ: 5.0,
      height: 2.95,
      maxCameraDist: 3.6,
    });
  });
});

describe("clampCameraInsideRoom", () => {
  const WALL_MARGIN = 0.22;
  const FLOOR_MARGIN = 0.25;
  const CEILING_MARGIN = 0.22;

  it("leaves interior positions unchanged", () => {
    const interior = { x: 0.45, y: 1.32, z: 2.15 };
    expect(clampCameraInsideRoom(interior)).toEqual(interior);

    const nearFloor = { x: -1.1, y: FLOOR_MARGIN + 0.01, z: 0.0 };
    expect(clampCameraInsideRoom(nearFloor)).toEqual(nearFloor);

    const customFoot = { x: 0.2, y: 0.5 + 1.2, z: 1.4 };
    expect(clampCameraInsideRoom(customFoot, 0.5)).toEqual(customFoot);
  });

  it("clamps positions outside each wall, floor, and ceiling safely inside margins", () => {
    expect(clampCameraInsideRoom({ x: -10, y: 1.2, z: 1.5 }).x).toBeCloseTo(
      ROOM_BOUNDS.minX + WALL_MARGIN,
      6,
    );
    expect(clampCameraInsideRoom({ x: 10, y: 1.2, z: 1.5 }).x).toBeCloseTo(
      ROOM_BOUNDS.maxX - WALL_MARGIN,
      6,
    );
    expect(clampCameraInsideRoom({ x: 0, y: 1.2, z: -5 }).z).toBeCloseTo(
      ROOM_BOUNDS.minZ + WALL_MARGIN,
      6,
    );
    expect(clampCameraInsideRoom({ x: 0, y: 1.2, z: 9 }).z).toBeCloseTo(
      ROOM_BOUNDS.maxZ - WALL_MARGIN,
      6,
    );
    expect(clampCameraInsideRoom({ x: 0, y: -2, z: 1.5 }).y).toBeCloseTo(
      FLOOR_MARGIN,
      6,
    );
    expect(clampCameraInsideRoom({ x: 0, y: 10, z: 1.5 }).y).toBeCloseTo(
      ROOM_BOUNDS.height - CEILING_MARGIN,
      6,
    );
  });

  it("respects custom footY for floor and ceiling bounds and enforces margin >= 0.22m", () => {
    const footY = -0.35;
    const clampedLow = clampCameraInsideRoom({ x: -5, y: -2, z: -4 }, footY);
    expect(clampedLow.x).toBeGreaterThanOrEqual(ROOM_BOUNDS.minX + 0.22);
    expect(clampedLow.z).toBeGreaterThanOrEqual(ROOM_BOUNDS.minZ + 0.22);
    expect(clampedLow.y).toBeCloseTo(footY + FLOOR_MARGIN, 6);

    const clampedHigh = clampCameraInsideRoom({ x: 5, y: 6, z: 8 }, footY);
    expect(clampedHigh.x).toBeLessThanOrEqual(ROOM_BOUNDS.maxX - 0.22);
    expect(clampedHigh.z).toBeLessThanOrEqual(ROOM_BOUNDS.maxZ - 0.22);
    expect(clampedHigh.y).toBeCloseTo(footY + ROOM_BOUNDS.height - CEILING_MARGIN, 6);
  });
});

describe("buildPanoramaEnvironment (enclosed 3D study room)", () => {
  it("removes the 18m panorama sphere, builds rug & recessed window wall, and keeps precipitation strictly outside", () => {
    const scene = new THREE.Scene();
    const footY = -0.1;
    const handle = buildPanoramaEnvironment(
      THREE,
      makeFakeRenderer(),
      scene,
      footY,
      "day",
      footY + 1.08,
    );

    try {
      // No large 18m panorama sphere mesh anywhere in the room group
      const largeBackSideSpheres: THREE.Mesh[] = [];
      handle.group.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (mesh.isMesh && mesh.geometry instanceof THREE.SphereGeometry) {
          const radius = mesh.geometry.parameters.radius;
          if (radius >= 15) largeBackSideSpheres.push(mesh);
        }
      });
      expect(largeBackSideSpheres).toHaveLength(0);

      // Woven area rug sits cleanly at footY + 0.003 with top at footY + 0.006
      const rug = handle.group.getObjectByName("sv2-room-rug");
      expect(rug).toBeTruthy();
      const rugBox = new THREE.Box3().setFromObject(rug!);
      const rugSize = new THREE.Vector3();
      const rugCenter = new THREE.Vector3();
      rugBox.getSize(rugSize);
      rugBox.getCenter(rugCenter);
      expect(rugSize.x).toBeCloseTo(2.2, 2);
      expect(rugSize.z).toBeCloseTo(1.8, 2);
      expect(rugBox.max.y).toBeCloseTo(footY + 0.006, 4);
      expect(rugCenter.x).toBeCloseTo(0, 3);
      expect(rugCenter.z).toBeCloseTo(0.3, 3);

      // Back wall built from 4 segments framing the 2.20m x 1.55m window opening at z = -1.90
      const backWallGroup = handle.group.getObjectByName("sv2-room-back-wall");
      expect(backWallGroup).toBeTruthy();
      const wallSegments = backWallGroup!.children.filter(
        (c): c is THREE.Mesh => (c as THREE.Mesh).isMesh,
      );
      expect(wallSegments).toHaveLength(4);

      // Verify exact window opening bounds (no wall segment enters x in (-1.10, 1.10), y in (footY+0.72, footY+2.27))
      const winLeft = -1.1;
      const winRight = 1.1;
      const winBottom = footY + 0.72;
      const winTop = winBottom + 1.55;
      for (const seg of wallSegments) {
        const box = new THREE.Box3().setFromObject(seg);
        const overlapsX = box.max.x > winLeft + 1e-3 && box.min.x < winRight - 1e-3;
        const overlapsY = box.max.y > winBottom + 1e-3 && box.min.y < winTop - 1e-3;
        expect(overlapsX && overlapsY).toBe(false);
      }

      // Precipitation particles stay strictly outside window: z in [-2.25, -3.2]
      const precip = handle.group.getObjectByName("sv2-exterior-precip") as THREE.Points | undefined;
      expect(precip).toBeTruthy();
      for (const weather of ["rain", "storm", "snow"] as const) {
        handle.update("night", false, false, 1.25, false, weather);
        expect(precip!.visible).toBe(true);
        const pos = precip!.geometry.getAttribute("position") as THREE.BufferAttribute;
        for (let i = 0; i < pos.count; i += 1) {
          const z = pos.getZ(i);
          expect(z).toBeLessThanOrEqual(-2.25);
          expect(z).toBeGreaterThanOrEqual(-3.2);
        }
      }

      // Clear weather hides precipitation
      handle.update("day", false, false, 2.0, false, "clear");
      expect(precip!.visible).toBe(false);
    } finally {
      handle.dispose();
    }
  });
});
