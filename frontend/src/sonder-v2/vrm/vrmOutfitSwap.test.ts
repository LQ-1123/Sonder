import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import type { VRM } from "@pixiv/three-vrm";

import {
  applyBaseAndOutfitVisibility,
  isVrmClothPrimitive,
  isVrmHeadPrimitive,
  isVrmShoePrimitive,
  syncOutfitVrmPose,
} from "./vrmOutfitSwap";

function makeBoxMesh(name: string, matName: string, minY: number, maxY: number): THREE.Mesh {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute(
    "position",
    new THREE.Float32BufferAttribute([0, minY, 0, 0.05, minY, 0, 0, maxY, 0], 3),
  );
  geo.computeBoundingBox();
  const mat = new THREE.MeshBasicMaterial();
  mat.name = matName;
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = name;
  return mesh;
}

function makeMockVrm(opts: {
  meshes: Array<{ name: string; matName: string; minY?: number; maxY?: number }>;
  headPos?: [number, number, number];
  headQuat?: [number, number, number, number];
  indexQuat?: [number, number, number, number];
}): {
  vrm: VRM;
  scene: THREE.Group;
  rawHead: THREE.Object3D;
  headNorm: THREE.Object3D;
  indexNorm: THREE.Object3D;
  updateSpring: ReturnType<typeof vi.fn>;
  resetSpring: ReturnType<typeof vi.fn>;
} {
  const scene = new THREE.Group();
  for (const m of opts.meshes) {
    scene.add(makeBoxMesh(m.name, m.matName, m.minY ?? 0.5, m.maxY ?? 1.2));
  }

  const rawHead = new THREE.Object3D();
  rawHead.position.set(...(opts.headPos ?? [0, 1.42, 0]));
  scene.add(rawHead);

  const headNorm = new THREE.Object3D();
  if (opts.headQuat) headNorm.quaternion.set(...opts.headQuat);
  scene.add(headNorm);

  const indexNorm = new THREE.Object3D();
  if (opts.indexQuat) indexNorm.quaternion.set(...opts.indexQuat);
  scene.add(indexNorm);

  const updateSpring = vi.fn();
  const resetSpring = vi.fn();
  const vrm = {
    scene,
    humanoid: {
      getNormalizedBoneNode: (name: string) =>
        name === "head" ? headNorm : name === "leftIndexProximal" ? indexNorm : null,
      getRawBoneNode: (name: string) => (name === "head" ? rawHead : null),
      update: vi.fn(),
    },
    springBoneManager: {
      update: updateSpring,
      reset: resetSpring,
    },
  } as unknown as VRM;

  return { vrm, scene, rawHead, headNorm, indexNorm, updateSpring, resetSpring };
}

describe("vrmOutfitSwap (Head-Only Base + Full-Body Outfit)", () => {
  it("classifies cloth, shoe, and head-only vs body-skin primitives accurately", () => {
    expect(isVrmClothPrimitive("Body.baked", "F00_001_01_Tops_01_CLOTH")).toBe(true);
    expect(isVrmClothPrimitive("Body.baked", "F00_001_01_Bottoms_01_CLOTH")).toBe(true);
    expect(isVrmClothPrimitive("Body.baked", "F00_001_01_AccessoryNeck_01_CLOTH")).toBe(true);
    expect(isVrmClothPrimitive("Body.baked", "F00_001_01_Shoes_01_CLOTH")).toBe(true);
    expect(isVrmShoePrimitive("Body.baked", "F00_001_01_Shoes_01_CLOTH")).toBe(true);

    const headSkin = makeBoxMesh("headBack", "F00_001_01_Body_00_SKIN", 1.423, 1.625);
    const torsoSkin = makeBoxMesh("torso", "F00_001_01_Body_00_SKIN", 0.124, 1.439);
    const face = makeBoxMesh("face", "F00_000_00_Face_00_SKIN", 1.383, 1.616);
    const hairBack = makeBoxMesh("hairBack", "F00_000_HairBack_00_HAIR", 1.384, 1.628);
    const tops = makeBoxMesh("tops", "F00_001_01_Tops_01_CLOTH", 0.915, 1.396);

    expect(isVrmHeadPrimitive(headSkin, "F00_001_01_Body_00_SKIN", 1.4165)).toBe(true);
    expect(isVrmHeadPrimitive(torsoSkin, "F00_001_01_Body_00_SKIN", 1.4165)).toBe(false);
    expect(isVrmHeadPrimitive(face, "F00_000_00_Face_00_SKIN", 1.4165)).toBe(true);
    expect(isVrmHeadPrimitive(hairBack, "F00_000_HairBack_00_HAIR", 1.4165)).toBe(true);
    expect(isVrmHeadPrimitive(tops, "F00_001_01_Tops_01_CLOTH", 1.4165)).toBe(false);
  });

  it("keeps ONLY head on baseVrm and ONLY native body+clothes on outfitVrm, restoring cleanly", () => {
    const base = makeMockVrm({
      headPos: [0, 1.42, 0],
      meshes: [
        { name: "face", matName: "F00_000_00_Face_00_SKIN", minY: 1.38, maxY: 1.62 },
        { name: "hair", matName: "F00_000_Hair_00_HAIR_01", minY: 1.32, maxY: 1.65 },
        { name: "hairBack", matName: "F00_000_HairBack_00_HAIR", minY: 1.38, maxY: 1.62 },
        { name: "headSkin", matName: "F00_002_02_Body_00_SKIN", minY: 1.43, maxY: 1.63 },
        { name: "torsoSkin", matName: "F00_002_02_Body_00_SKIN", minY: 0.12, maxY: 1.44 },
        { name: "tops", matName: "F00_002_01_Tops_01_CLOTH", minY: 0.68, maxY: 1.4 },
        { name: "shoes", matName: "F00_002_01_Shoes_01_CLOTH", minY: 0, maxY: 0.18 },
      ],
    });
    const outfit = makeMockVrm({
      headPos: [0, 1.42, 0],
      meshes: [
        { name: "face", matName: "F00_000_00_Face_00_SKIN", minY: 1.38, maxY: 1.62 },
        { name: "hair", matName: "F00_000_Hair_00_HAIR_01", minY: 1.32, maxY: 1.65 },
        { name: "hairBack", matName: "F00_000_HairBack_00_HAIR", minY: 1.38, maxY: 1.62 },
        { name: "headSkin", matName: "F00_001_01_Body_00_SKIN", minY: 1.43, maxY: 1.63 },
        { name: "torsoSkin", matName: "F00_001_01_Body_00_SKIN", minY: 0.12, maxY: 1.44 },
        { name: "tops", matName: "F00_001_01_Tops_01_CLOTH", minY: 0.9, maxY: 1.39 },
        { name: "shoes", matName: "F00_001_01_Shoes_01_CLOTH", minY: 0, maxY: 0.09 },
      ],
    });

    const handle = applyBaseAndOutfitVisibility(THREE, base.vrm, outfit.vrm);
    const vis = (grp: THREE.Group, n: string) => grp.getObjectByName(n)!.visible;

    expect(vis(base.scene, "face")).toBe(true);
    expect(vis(base.scene, "hair")).toBe(true);
    expect(vis(base.scene, "hairBack")).toBe(true);
    expect(vis(base.scene, "headSkin")).toBe(true);
    expect(vis(base.scene, "torsoSkin")).toBe(false);
    expect(vis(base.scene, "tops")).toBe(false);
    expect(vis(base.scene, "shoes")).toBe(false);

    expect(vis(outfit.scene, "face")).toBe(false);
    expect(vis(outfit.scene, "hair")).toBe(false);
    expect(vis(outfit.scene, "hairBack")).toBe(false);
    expect(vis(outfit.scene, "headSkin")).toBe(false);
    expect(vis(outfit.scene, "torsoSkin")).toBe(true);
    expect(vis(outfit.scene, "tops")).toBe(true);
    expect(vis(outfit.scene, "shoes")).toBe(true);

    handle.restoreBaseVisibility();
    expect(vis(base.scene, "torsoSkin")).toBe(true);
    expect(vis(base.scene, "tops")).toBe(true);
    expect(vis(base.scene, "shoes")).toBe(true);
  });

  it("syncs body & finger bone quaternions and locks rawHead world position accurately", () => {
    const qHead = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.18, -0.32, 0.08));
    const qFinger = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.45, 0, 0));
    const base = makeMockVrm({
      meshes: [],
      headPos: [0.02, 1.15, 0.04],
      headQuat: [qHead.x, qHead.y, qHead.z, qHead.w],
      indexQuat: [qFinger.x, qFinger.y, qFinger.z, qFinger.w],
    });
    const outfit = makeMockVrm({
      meshes: [],
      headPos: [0, 1.5, 0],
    });
    const scratch = {
      baseAnchor: new THREE.Vector3(),
      outfitAnchor: new THREE.Vector3(),
    };

    syncOutfitVrmPose(base.vrm, outfit.vrm, 0.016, scratch, true);
    expect(outfit.headNorm.quaternion.angleTo(qHead)).toBeLessThan(1e-5);
    expect(outfit.indexNorm.quaternion.angleTo(qFinger)).toBeLessThan(1e-5);

    const bp = new THREE.Vector3();
    const op = new THREE.Vector3();
    base.rawHead.getWorldPosition(bp);
    outfit.rawHead.getWorldPosition(op);
    expect(bp.distanceTo(op)).toBeLessThan(1e-4);
    expect(outfit.resetSpring).toHaveBeenCalledTimes(1);

    syncOutfitVrmPose(base.vrm, outfit.vrm, 0.016, scratch, false);
    expect(outfit.updateSpring).toHaveBeenCalledWith(0.016);
  });
});
