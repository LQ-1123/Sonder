import type * as THREE_TYPE from "three";
import type { VRM, VRMHumanBoneName } from "@pixiv/three-vrm";

export const SYNC_HUMANOID_BONES: VRMHumanBoneName[] = [
  "hips",
  "spine",
  "chest",
  "upperChest",
  "neck",
  "head",
  "leftShoulder",
  "rightShoulder",
  "leftUpperArm",
  "rightUpperArm",
  "leftLowerArm",
  "rightLowerArm",
  "leftHand",
  "rightHand",
  "leftUpperLeg",
  "rightUpperLeg",
  "leftLowerLeg",
  "rightLowerLeg",
  "leftFoot",
  "rightFoot",
  "leftToes",
  "rightToes",
  // 30 finger bones so swapped outfit hands curl identically around desk & phone
  "leftThumbMetacarpal",
  "leftThumbProximal",
  "leftThumbDistal",
  "leftIndexProximal",
  "leftIndexIntermediate",
  "leftIndexDistal",
  "leftMiddleProximal",
  "leftMiddleIntermediate",
  "leftMiddleDistal",
  "leftRingProximal",
  "leftRingIntermediate",
  "leftRingDistal",
  "leftLittleProximal",
  "leftLittleIntermediate",
  "leftLittleDistal",
  "rightThumbMetacarpal",
  "rightThumbProximal",
  "rightThumbDistal",
  "rightIndexProximal",
  "rightIndexIntermediate",
  "rightIndexDistal",
  "rightMiddleProximal",
  "rightMiddleIntermediate",
  "rightMiddleDistal",
  "rightRingProximal",
  "rightRingIntermediate",
  "rightRingDistal",
  "rightLittleProximal",
  "rightLittleIntermediate",
  "rightLittleDistal",
];

const NON_CLOTH_KEYWORDS = [
  "face",
  "skin",
  "body_00",
  "hairback",
  "hair",
  "eye",
  "iris",
  "brow",
  "lash",
  "mouth",
  "tongue",
  "teeth",
];

const HEAD_ONLY_KEYWORDS = [
  "face",
  "eye",
  "iris",
  "brow",
  "lash",
  "mouth",
  "tongue",
  "teeth",
  "hairback",
  "hair",
];

const CLOTH_KEYWORDS = [
  "cloth",
  "tops",
  "bottoms",
  "shoes",
  "boots",
  "socks",
  "dress",
  "onepiece",
  "shirt",
  "coat",
  "jacket",
  "hoodie",
  "sweater",
  "blazer",
  "uniform",
  "skirt",
  "pants",
  "accessoryneck",
  "tie",
  "ribbon",
  "scarf",
];

const SHOE_KEYWORDS = ["shoes", "boots", "footwear"];

export function isVrmClothPrimitive(meshName: string, matName: string): boolean {
  const m = matName.toLowerCase();
  const combined = `${meshName} ${matName}`.toLowerCase();
  const excludeTarget = m || combined;
  if (NON_CLOTH_KEYWORDS.some((kw) => excludeTarget.includes(kw))) {
    return false;
  }
  return CLOTH_KEYWORDS.some((kw) => combined.includes(kw));
}

export function isVrmShoePrimitive(meshName: string, matName: string): boolean {
  const combined = `${meshName} ${matName}`.toLowerCase();
  return SHOE_KEYWORDS.some((kw) => combined.includes(kw));
}

export function getVrmHeadLocalY(
  THREE: typeof THREE_TYPE,
  vrm: VRM,
): number {
  vrm.scene.updateMatrixWorld(true);
  const rawHead = vrm.humanoid?.getRawBoneNode("head") ?? null;
  if (!rawHead) return 1.4;
  const wp = new THREE.Vector3();
  rawHead.getWorldPosition(wp);
  const sy = Math.max(0.01, Math.abs(vrm.scene.scale.y || 1));
  return (wp.y - vrm.scene.position.y) / sy;
}

/**
 * Classifies whether a primitive belongs to the head donor (`Face`, `Hair`, `HairBack`,
 * and VRoid's `Body_00_SKIN prim[3]` back-of-head & ears submesh whose bbox sits >= headY - 2.5cm).
 */
export function isVrmHeadPrimitive(
  mesh: THREE_TYPE.Mesh,
  matName: string,
  headLocalY: number,
): boolean {
  const m = matName.toLowerCase();
  const target = m || (mesh.name || "").toLowerCase();
  if (HEAD_ONLY_KEYWORDS.some((kw) => target.includes(kw))) {
    return true;
  }
  if (isVrmClothPrimitive(mesh.name || "", matName)) {
    return false;
  }
  if (target.includes("body_00") || target.includes("skin")) {
    const geo = mesh.geometry;
    if (geo) {
      if (!geo.boundingBox) geo.computeBoundingBox();
      if (geo.boundingBox && geo.boundingBox.min.y >= headLocalY - 0.025) {
        return true;
      }
    }
    return false;
  }
  return false;
}

function getMeshMaterials(mesh: THREE_TYPE.Mesh): THREE_TYPE.Material[] {
  if (!mesh.material) return [];
  return Array.isArray(mesh.material) ? mesh.material : [mesh.material];
}

/**
 * Head-Only Base + Full-Body Outfit visibility split:
 * - `baseVrm`: keeps ONLY `Face`, `Hair`, `HairBack`, and head-back/ears skin (`prim[3]`).
 *   Hides neck/torso/arms/hands/legs/feet (`prim[0..2]`) and ALL `CLOTH`.
 * - `outfitVrm`: hides its head (`Face`, `Hair`, `HairBack`, `prim[3]`) and shows
 *   its COMPLETE native body skin (`prim[0..2]`) + ALL `CLOTH` (zero bust/outfit clipping!).
 */
export function applyBaseAndOutfitVisibility(
  THREE: typeof THREE_TYPE,
  baseVrm: VRM,
  outfitVrm: VRM,
): { restoreBaseVisibility: () => void } {
  const savedMeshVis: Array<{ obj: THREE_TYPE.Object3D; vis: boolean }> = [];
  const savedMatVis: Array<{ mat: THREE_TYPE.Material; vis: boolean }> = [];
  const seenSavedMeshes = new Set<THREE_TYPE.Object3D>();
  const seenSavedMats = new Set<THREE_TYPE.Material>();

  const recordMesh = (obj: THREE_TYPE.Object3D) => {
    if (!seenSavedMeshes.has(obj)) {
      seenSavedMeshes.add(obj);
      savedMeshVis.push({ obj, vis: obj.visible });
    }
  };
  const recordMat = (mat: THREE_TYPE.Material) => {
    if (!seenSavedMats.has(mat)) {
      seenSavedMats.add(mat);
      savedMatVis.push({ mat, vis: mat.visible });
    }
  };

  const baseHeadY = getVrmHeadLocalY(THREE, baseVrm);
  const outfitHeadY = getVrmHeadLocalY(THREE, outfitVrm);

  baseVrm.scene.traverse((obj) => {
    const mesh = obj as THREE_TYPE.Mesh;
    if (!mesh.isMesh) return;
    const mats = getMeshMaterials(mesh);
    if (mats.length === 0) return;

    if (mats.length === 1) {
      const mName = mats[0].name || "";
      if (!isVrmHeadPrimitive(mesh, mName, baseHeadY)) {
        recordMesh(mesh);
        mesh.visible = false;
      }
    } else {
      for (const mat of mats) {
        const mName = mat.name || "";
        if (!isVrmHeadPrimitive(mesh, mName, baseHeadY)) {
          recordMat(mat);
          mat.visible = false;
        }
      }
    }
  });

  outfitVrm.scene.traverse((obj) => {
    const mesh = obj as THREE_TYPE.Mesh;
    if (!mesh.isMesh) return;
    mesh.frustumCulled = false;
    const mats = getMeshMaterials(mesh);
    if (mats.length === 0) {
      mesh.visible = false;
      return;
    }

    if (mats.length === 1) {
      const mName = mats[0].name || "";
      const show = !isVrmHeadPrimitive(mesh, mName, outfitHeadY);
      mesh.visible = show;
      if (show) {
        const isOutline =
          mName.toLowerCase().includes("outline") || mats[0].side === THREE.BackSide;
        if (!isOutline) {
          mesh.castShadow = true;
          mesh.receiveShadow = true;
        }
      }
    } else {
      let anyVisible = false;
      for (const mat of mats) {
        const mName = mat.name || "";
        const show = !isVrmHeadPrimitive(mesh, mName, outfitHeadY);
        mat.visible = show;
        if (show) anyVisible = true;
      }
      mesh.visible = anyVisible;
      if (anyVisible) {
        mesh.castShadow = true;
        mesh.receiveShadow = true;
      }
    }
  });

  return {
    restoreBaseVisibility: () => {
      for (const s of savedMeshVis) {
        s.obj.visible = s.vis;
      }
      for (const s of savedMatVis) {
        s.mat.visible = s.vis;
      }
    },
  };
}

function getImageDims(img: unknown): { w: number; h: number } | null {
  if (!img || typeof img !== "object") return null;
  const o = img as { width?: number; height?: number; naturalWidth?: number; naturalHeight?: number };
  const w = o.naturalWidth || o.width || 0;
  const h = o.naturalHeight || o.height || 0;
  return w > 0 && h > 0 ? { w, h } : null;
}

function readTexCanvas(tex: THREE_TYPE.Texture, maxSize: number): {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  imgData: ImageData;
} | null {
  if (typeof document === "undefined") return null;
  const src = tex.image as CanvasImageSource | undefined;
  const dims = getImageDims(src);
  if (!src || !dims) return null;
  const scale = Math.min(1, maxSize / Math.max(dims.w, dims.h));
  const w = Math.max(1, Math.round(dims.w * scale));
  const h = Math.max(1, Math.round(dims.h * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(src, 0, 0, w, h);
  return { canvas, ctx, imgData: ctx.getImageData(0, 0, w, h) };
}

function sampleSkinPixelsRgb(tex: THREE_TYPE.Texture): [number, number, number] | null {
  const sample = readTexCanvas(tex, 128);
  if (!sample) return null;
  const d = sample.imgData.data;
  let sr = 0;
  let sg = 0;
  let sb = 0;
  let count = 0;
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i];
    const g = d[i + 1];
    const b = d[i + 2];
    const a = d[i + 3];
    const lum = (r + g + b) / 3;
    // Strict skin filter ignores cyan bodysuits, brown socks, and white lace stockings
    if (
      a > 200 &&
      r >= g &&
      g >= b &&
      r > 125 &&
      r - b < 110 &&
      lum > 105 &&
      lum < 252
    ) {
      sr += r;
      sg += g;
      sb += b;
      count += 1;
    }
  }
  if (count < 20) return null;
  return [sr / count, sg / count, sb / count];
}

type MToonLikeMat = THREE_TYPE.Material & {
  map?: THREE_TYPE.Texture | null;
  shadeColorFactor?: THREE_TYPE.Color;
  needsUpdate?: boolean;
};

/**
 * Automatically aligns `outfitVrm`'s `Body_00_SKIN` lit skin pixels & MToon `shadeColorFactor`
 * to match `baseVrm`'s `Face_00_SKIN`, preserving alpha masks and non-skin painted clothing.
 */
export function syncOutfitSkinToneToBaseFace(
  THREE: typeof THREE_TYPE,
  baseVrm: VRM,
  outfitVrm: VRM,
): { dispose: () => void } {
  let baseFaceMat: MToonLikeMat | null = null;
  baseVrm.scene.traverse((obj) => {
    if (baseFaceMat) return;
    const mesh = obj as THREE_TYPE.Mesh;
    if (!mesh.isMesh) return;
    for (const mat of getMeshMaterials(mesh)) {
      if ((mat.name || "").toLowerCase().includes("face_00_skin")) {
        baseFaceMat = mat as MToonLikeMat;
        return;
      }
    }
  });

  const outfitSkinMats: MToonLikeMat[] = [];
  const seen = new Set<THREE_TYPE.Material>();
  outfitVrm.scene.traverse((obj) => {
    const mesh = obj as THREE_TYPE.Mesh;
    if (!mesh.isMesh || !mesh.visible) return;
    for (const mat of getMeshMaterials(mesh)) {
      if (seen.has(mat)) continue;
      if ((mat.name || "").toLowerCase().includes("body_00_skin")) {
        seen.add(mat);
        outfitSkinMats.push(mat as MToonLikeMat);
      }
    }
  });

  const disposers: Array<() => void> = [];
  if (!baseFaceMat || outfitSkinMats.length === 0) {
    return { dispose: () => {} };
  }

  const faceMat = baseFaceMat as MToonLikeMat;
  const baseFaceRgb = faceMat.map ? sampleSkinPixelsRgb(faceMat.map) : null;

  for (const oMat of outfitSkinMats) {
    // Sync MToon shadeColorFactor smoothly so shadow side of neck also matches
    if (faceMat.shadeColorFactor && oMat.shadeColorFactor) {
      const origShade = (oMat.userData.__origShadeColor as THREE_TYPE.Color | undefined)
        ?? oMat.shadeColorFactor.clone();
      oMat.userData.__origShadeColor = origShade;
      oMat.shadeColorFactor.copy(origShade).lerp(faceMat.shadeColorFactor, 0.75);
      oMat.needsUpdate = true;
    }

    if (!baseFaceRgb || !oMat.map) continue;
    const origMap = (oMat.userData.__origBodySkinMap as THREE_TYPE.Texture | undefined) ?? oMat.map;
    oMat.userData.__origBodySkinMap = origMap;

    const outfitRgb = sampleSkinPixelsRgb(origMap);
    if (!outfitRgb) continue;

    const rr = Math.max(0.78, Math.min(1.28, baseFaceRgb[0] / Math.max(1, outfitRgb[0])));
    const rg = Math.max(0.78, Math.min(1.28, baseFaceRgb[1] / Math.max(1, outfitRgb[1])));
    const rb = Math.max(0.78, Math.min(1.28, baseFaceRgb[2] / Math.max(1, outfitRgb[2])));
    if (Math.max(Math.abs(rr - 1), Math.abs(rg - 1), Math.abs(rb - 1)) <= 0.015) {
      continue;
    }

    const full = readTexCanvas(origMap, 512);
    if (!full) continue;
    const px = full.imgData.data;
    for (let i = 0; i < px.length; i += 4) {
      const r = px[i];
      const g = px[i + 1];
      const b = px[i + 2];
      const a = px[i + 3];
      if (a <= 20) continue;
      // Smooth skin-likelihood mask keeps painted cyan bodysuits & socks 100% untouched
      if (r >= g - 6 && g >= b - 6 && r > 115 && r - b < 115) {
        const edgeFade = Math.min(1, Math.max(0, (r - 115) / 28));
        const w = edgeFade;
        px[i] = Math.min(255, Math.max(0, Math.round(r * (1 + (rr - 1) * w))));
        px[i + 1] = Math.min(255, Math.max(0, Math.round(g * (1 + (rg - 1) * w))));
        px[i + 2] = Math.min(255, Math.max(0, Math.round(b * (1 + (rb - 1) * w))));
      }
    }
    full.ctx.putImageData(full.imgData, 0, 0);

    const nextTex = new THREE.CanvasTexture(full.canvas);
    nextTex.colorSpace = THREE.SRGBColorSpace;
    nextTex.flipY = origMap.flipY;
    nextTex.wrapS = origMap.wrapS;
    nextTex.wrapT = origMap.wrapT;
    nextTex.needsUpdate = true;

    oMat.map = nextTex;
    oMat.needsUpdate = true;

    disposers.push(() => {
      nextTex.dispose();
      oMat.map = origMap;
      if (oMat.userData.__origShadeColor && oMat.shadeColorFactor) {
        oMat.shadeColorFactor.copy(oMat.userData.__origShadeColor as THREE_TYPE.Color);
      }
      oMat.needsUpdate = true;
    });
  }

  return {
    dispose: () => {
      for (const fn of disposers) fn();
    },
  };
}

export function calibrateOutfitScale(
  THREE: typeof THREE_TYPE,
  baseVrm: VRM,
  outfitVrm: VRM,
): { scale: number } {
  baseVrm.scene.updateMatrixWorld(true);
  outfitVrm.scene.updateMatrixWorld(true);

  const bHips = baseVrm.humanoid?.getRawBoneNode("hips") ?? null;
  const bNeck = baseVrm.humanoid?.getRawBoneNode("neck") ?? null;
  const oHips = outfitVrm.humanoid?.getRawBoneNode("hips") ?? null;
  const oNeck = outfitVrm.humanoid?.getRawBoneNode("neck") ?? null;

  let scale = 1.0;
  if (bHips && bNeck && oHips && oNeck) {
    const bpH = new THREE.Vector3();
    const bpN = new THREE.Vector3();
    const opH = new THREE.Vector3();
    const opN = new THREE.Vector3();
    bHips.getWorldPosition(bpH);
    bNeck.getWorldPosition(bpN);
    oHips.getWorldPosition(opH);
    oNeck.getWorldPosition(opN);

    const bLen = bpH.distanceTo(bpN);
    const oLen = opH.distanceTo(opN);
    if (bLen > 0.05 && oLen > 0.05) {
      scale = Math.max(0.9, Math.min(1.1, bLen / oLen));
    }
  }

  outfitVrm.scene.scale.setScalar(scale);
  outfitVrm.scene.updateMatrixWorld(true);
  return { scale };
}

/**
 * Syncs all 52 Humanoid bones (22 body + 30 finger bones) and anchors `outfitVrm`
 * strictly onto `baseVrm`'s `rawHead` bone so the neck-to-head seam has 0.00 mm drift!
 */
export function syncOutfitVrmPose(
  baseVrm: VRM,
  outfitVrm: VRM,
  dt: number,
  scratch: { baseAnchor: THREE_TYPE.Vector3; outfitAnchor: THREE_TYPE.Vector3 },
  isFirstFrame = false,
): void {
  const bHum = baseVrm.humanoid;
  const oHum = outfitVrm.humanoid;
  if (bHum && oHum) {
    for (const boneName of SYNC_HUMANOID_BONES) {
      const bNode = bHum.getNormalizedBoneNode(boneName);
      const oNode = oHum.getNormalizedBoneNode(boneName);
      if (bNode && oNode) {
        oNode.quaternion.copy(bNode.quaternion);
      }
    }
    oHum.update();
  }

  outfitVrm.scene.updateMatrixWorld(true);

  const bAnchorNode =
    bHum?.getRawBoneNode("head") ??
    bHum?.getRawBoneNode("neck") ??
    bHum?.getRawBoneNode("upperChest") ??
    bHum?.getRawBoneNode("hips") ??
    null;
  const oAnchorNode =
    oHum?.getRawBoneNode("head") ??
    oHum?.getRawBoneNode("neck") ??
    oHum?.getRawBoneNode("upperChest") ??
    oHum?.getRawBoneNode("hips") ??
    null;

  if (bAnchorNode && oAnchorNode) {
    bAnchorNode.getWorldPosition(scratch.baseAnchor);
    oAnchorNode.getWorldPosition(scratch.outfitAnchor);
    outfitVrm.scene.position.add(scratch.baseAnchor.sub(scratch.outfitAnchor));
    outfitVrm.scene.updateMatrixWorld(true);
  }

  if (isFirstFrame) {
    outfitVrm.springBoneManager?.reset();
  } else {
    outfitVrm.springBoneManager?.update(dt);
  }
}
