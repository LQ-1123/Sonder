import type * as THREE_TYPE from "three";
import {
  buildDeskActivityProps,
  PROP_RESTING_ZONES,
  resolvePropVisibilityState,
  type DeskPropExplicitPoses,
  type PropCarryOverrides,
} from "./activityProps";
import type { DaylightPhase, DeskActivityId, MicroActionId } from "./types";

export const DESK_CUP_REST_YAW = 0.18;

export const DESK_METRICS = {
  width: 1.32,
  depth: 0.58,
  matWidth: 0.74,
  matDepth: 0.34,
  matCenterZOffset: 0.19,
} as const;

export interface DeskAnchors {
  /** Floor Y coordinate where shoes, chair legs, and desk legs rest flush. */
  footY: number;
  /** Top surface Y of the chair's seat cushion (aligned beneath seated hips). */
  seatTopY: number;
  /** Z coordinate behind seated hips/spine where the chair backrest sits cleanly without clipping. */
  backrestZ: number;
  /** Top surface Y of the walnut study desk (guaranteed >= 9.5cm above knees). */
  deskTopY: number;
  /** Z coordinate of the desk edge closest to the character (guaranteed ahead of chest/hoodie). */
  deskNearZ: number;
}

export interface DeskActivityUpdateState {
  activity: DeskActivityId;
  microAction: MicroActionId;
  teaStage: number;
  pageTurnPhase: number;
  holdingPhone: boolean;
  propCarry?: PropCarryOverrides;
  explicitPoses?: DeskPropExplicitPoses;
}

export interface SeatedDeskHandle {
  group: THREE_TYPE.Group;
  update: (
    daylight: DaylightPhase,
    isSleeping: boolean,
    elapsedSec: number,
    holdingPhone: boolean,
    ringAgeSec?: number,
    activityState?: DeskActivityUpdateState,
  ) => void;
  dispose: () => void;
}

function makeRoundedRectShape(
  THREE: typeof THREE_TYPE,
  width: number,
  height: number,
  radius: number,
): THREE_TYPE.Shape {
  const s = new THREE.Shape();
  const hw = width * 0.5;
  const hh = height * 0.5;
  const r = Math.min(radius, hw * 0.9, hh * 0.9);
  s.moveTo(-hw + r, -hh);
  s.lineTo(hw - r, -hh);
  s.quadraticCurveTo(hw, -hh, hw, -hh + r);
  s.lineTo(hw, hh - r);
  s.quadraticCurveTo(hw, hh, hw - r, hh);
  s.lineTo(-hw + r, hh);
  s.quadraticCurveTo(-hw, hh, -hw, hh - r);
  s.lineTo(-hw, -hh + r);
  s.quadraticCurveTo(-hw, -hh, -hw + r, -hh);
  return s;
}

function buildHorizontalSlabGeometry(
  THREE: typeof THREE_TYPE,
  width: number,
  depth: number,
  totalHeight: number,
  cornerRadius: number,
  bevel: number,
): THREE_TYPE.BufferGeometry {
  const coreH = Math.max(0.001, totalHeight - bevel * 2);
  const shape = makeRoundedRectShape(
    THREE,
    Math.max(0.01, width - bevel * 2),
    Math.max(0.01, depth - bevel * 2),
    Math.max(0.002, cornerRadius - bevel),
  );
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: coreH,
    bevelEnabled: bevel > 0,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelSegments: 4,
    curveSegments: 16,
  });
  // Map extruded +Z -> +Y and place exact top surface at y = 0
  geo.rotateX(-Math.PI / 2);
  geo.translate(0, -(coreH + bevel), 0);
  geo.computeVertexNormals();
  return geo;
}

interface TexturePair {
  map: THREE_TYPE.CanvasTexture | null;
  bumpMap: THREE_TYPE.CanvasTexture | null;
}

function createWalnutWoodTextures(THREE: typeof THREE_TYPE): TexturePair {
  if (typeof document === "undefined") return { map: null, bumpMap: null };
  const size = 512;
  const colCanvas = document.createElement("canvas");
  colCanvas.width = size;
  colCanvas.height = size;
  const cctx = colCanvas.getContext("2d");

  const bumpCanvas = document.createElement("canvas");
  bumpCanvas.width = size;
  bumpCanvas.height = size;
  const bctx = bumpCanvas.getContext("2d");
  if (!cctx || !bctx) return { map: null, bumpMap: null };

  // Rich warm oiled-walnut base gradient
  const baseGrad = cctx.createLinearGradient(0, 0, size, 0);
  baseGrad.addColorStop(0, "#765138");
  baseGrad.addColorStop(0.35, "#835b3f");
  baseGrad.addColorStop(0.7, "#6e4b33");
  baseGrad.addColorStop(1, "#7c563b");
  cctx.fillStyle = baseGrad;
  cctx.fillRect(0, 0, size, size);

  bctx.fillStyle = "#808080";
  bctx.fillRect(0, 0, size, size);

  // Flowing organic wood grain fibers (horizontal along desk width)
  for (let i = 0; i < 240; i += 1) {
    const yBase = (i / 240) * size;
    const waveAmp = 2.5 + ((i * 19) % 7);
    const phase = (i * 0.43) % (Math.PI * 2);
    const freq = 0.008 + ((i * 13) % 5) * 0.0018;
    const isDark = i % 3 === 0;
    const alpha = isDark ? 0.14 + (i % 4) * 0.03 : 0.08 + (i % 3) * 0.025;

    cctx.strokeStyle = isDark
      ? `rgba(48, 29, 17, ${alpha.toFixed(3)})`
      : `rgba(176, 132, 92, ${alpha.toFixed(3)})`;
    cctx.lineWidth = isDark ? 1.4 : 1.0;

    bctx.strokeStyle = isDark ? "rgba(96, 96, 96, 0.25)" : "rgba(155, 155, 155, 0.22)";
    bctx.lineWidth = 1.2;

    cctx.beginPath();
    bctx.beginPath();
    for (let x = 0; x <= size; x += 16) {
      const y = yBase + Math.sin(x * freq + phase) * waveAmp;
      if (x === 0) {
        cctx.moveTo(x, y);
        bctx.moveTo(x, y);
      } else {
        cctx.lineTo(x, y);
        bctx.lineTo(x, y);
      }
    }
    cctx.stroke();
    bctx.stroke();
  }

  // Subtle darker cathedral rings
  for (let k = 0; k < 5; k += 1) {
    const cx = 80 + k * 95;
    const cy = ((k * 137) % 380) + 65;
    cctx.strokeStyle = "rgba(52, 31, 18, 0.12)";
    cctx.lineWidth = 1.6;
    for (let r = 1; r <= 4; r += 1) {
      cctx.beginPath();
      cctx.ellipse(cx, cy, r * 36, r * 9, 0.04, 0, Math.PI * 2);
      cctx.stroke();
    }
  }

  const map = new THREE.CanvasTexture(colCanvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(1.25, 1.25);

  const bumpMap = new THREE.CanvasTexture(bumpCanvas);
  bumpMap.wrapS = THREE.RepeatWrapping;
  bumpMap.wrapT = THREE.RepeatWrapping;
  bumpMap.repeat.set(1.25, 1.25);

  return { map, bumpMap };
}

function createWovenFabricTextures(
  THREE: typeof THREE_TYPE,
  baseHex: string,
  threadLight: string,
  threadDark: string,
  repeat = 4,
): TexturePair {
  if (typeof document === "undefined") return { map: null, bumpMap: null };
  const size = 256;
  const colCanvas = document.createElement("canvas");
  colCanvas.width = size;
  colCanvas.height = size;
  const cctx = colCanvas.getContext("2d");

  const bumpCanvas = document.createElement("canvas");
  bumpCanvas.width = size;
  bumpCanvas.height = size;
  const bctx = bumpCanvas.getContext("2d");
  if (!cctx || !bctx) return { map: null, bumpMap: null };

  cctx.fillStyle = baseHex;
  cctx.fillRect(0, 0, size, size);
  bctx.fillStyle = "#808080";
  bctx.fillRect(0, 0, size, size);

  const step = 4;
  for (let y = 0; y < size; y += step) {
    for (let x = 0; x < size; x += step) {
      const parity = ((x + y) / step) % 2 === 0;
      const hash = ((x * 37 + y * 17) % 19) / 19;
      cctx.fillStyle = parity ? threadLight : threadDark;
      cctx.globalAlpha = 0.14 + hash * 0.12;
      cctx.fillRect(x, y, step - 1, step - 1);

      const bVal = Math.round(parity ? 148 + hash * 28 : 102 + hash * 24);
      bctx.fillStyle = `rgb(${bVal},${bVal},${bVal})`;
      bctx.fillRect(x, y, step - 1, step - 1);
    }
  }
  cctx.globalAlpha = 1;

  const map = new THREE.CanvasTexture(colCanvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(repeat, repeat);

  const bumpMap = new THREE.CanvasTexture(bumpCanvas);
  bumpMap.wrapS = THREE.RepeatWrapping;
  bumpMap.wrapT = THREE.RepeatWrapping;
  bumpMap.repeat.set(repeat, repeat);

  return { map, bumpMap };
}

function createStonewareTexture(THREE: typeof THREE_TYPE): THREE_TYPE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const size = 256;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const grad = ctx.createLinearGradient(0, 0, 0, size);
  grad.addColorStop(0, "#f4eee4");
  grad.addColorStop(0.76, "#e8dfd2");
  grad.addColorStop(0.79, "#c9b399");
  grad.addColorStop(1, "#bfa589");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);

  // Subtle kiln-fired mineral speckles
  for (let i = 0; i < 420; i += 1) {
    const x = (i * 73) % size;
    const y = (i * 139) % size;
    const r = 0.6 + (i % 3) * 0.45;
    ctx.fillStyle = i % 2 === 0 ? "rgba(92, 72, 54, 0.22)" : "rgba(138, 108, 82, 0.16)";
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function createLegContactAoTexture(THREE: typeof THREE_TYPE): THREE_TYPE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const size = 128;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const half = size * 0.5;
  const grad = ctx.createRadialGradient(half, half, 2, half, half, half);
  grad.addColorStop(0.0, "rgba(22, 16, 12, 0.52)");
  grad.addColorStop(0.32, "rgba(26, 18, 13, 0.28)");
  grad.addColorStop(0.68, "rgba(28, 20, 14, 0.08)");
  grad.addColorStop(1.0, "rgba(28, 20, 14, 0.0)");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);

  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

/**
 * Helper to create a splayed tapered leg spanning cleanly from topPos down to footPos,
 * complete with a brushed-brass foot ferrule resting flush on footY and an optional
 * soft radial contact AO disc seated above the rug (or floor if outside the rug footprint).
 */
function addSplayedLeg(
  THREE: typeof THREE_TYPE,
  parent: THREE_TYPE.Group,
  topPos: THREE_TYPE.Vector3,
  footPos: THREE_TYPE.Vector3,
  topRadius: number,
  botRadius: number,
  woodMat: THREE_TYPE.Material,
  brassMat: THREE_TYPE.Material,
  aoOptions?: {
    name: string;
    texture: THREE_TYPE.CanvasTexture | null;
    radius: number;
  },
): void {
  const delta = new THREE.Vector3().subVectors(topPos, footPos);
  const fullLen = Math.max(0.05, delta.length());
  const dir = delta.clone().normalize();

  const ferruleLen = Math.min(0.055, fullLen * 0.12);
  const woodLen = Math.max(0.02, fullLen - ferruleLen);

  const up = new THREE.Vector3(0, 1, 0);
  const quat = new THREE.Quaternion().setFromUnitVectors(up, dir);

  const midRadius = botRadius + (topRadius - botRadius) * (ferruleLen / fullLen);

  const woodMesh = new THREE.Mesh(
    new THREE.CylinderGeometry(topRadius, midRadius, woodLen, 16),
    woodMat,
  );
  woodMesh.position.copy(footPos).addScaledVector(dir, ferruleLen + woodLen * 0.5);
  woodMesh.quaternion.copy(quat);
  woodMesh.castShadow = true;
  woodMesh.receiveShadow = true;
  parent.add(woodMesh);

  const ferruleMesh = new THREE.Mesh(
    new THREE.CylinderGeometry(midRadius * 1.02, botRadius, ferruleLen, 16),
    brassMat,
  );
  ferruleMesh.position.copy(footPos).addScaledVector(dir, ferruleLen * 0.5);
  ferruleMesh.quaternion.copy(quat);
  ferruleMesh.castShadow = true;
  ferruleMesh.receiveShadow = true;
  parent.add(ferruleMesh);

  if (aoOptions) {
    // Rug in roomScene.ts spans 2.20m x 1.80m centered at (0, footY + 0.003, 0.30) -> top at footY + 0.006.
    const onRug =
      Math.abs(footPos.x) <= 1.1 && footPos.z >= -0.6 && footPos.z <= 1.2;
    const aoY = footPos.y + (onRug ? 0.0072 : 0.002);
    const aoMat = new THREE.MeshBasicMaterial({
      color: aoOptions.texture ? 0xffffff : 0x1a120d,
      ...(aoOptions.texture ? { map: aoOptions.texture } : {}),
      transparent: true,
      opacity: aoOptions.texture ? 0.92 : 0.36,
      depthWrite: false,
    });
    const aoDisc = new THREE.Mesh(
      new THREE.CircleGeometry(aoOptions.radius, 24),
      aoMat,
    );
    aoDisc.name = aoOptions.name;
    aoDisc.rotation.x = -Math.PI / 2;
    aoDisc.position.set(footPos.x, aoY, footPos.z);
    aoDisc.renderOrder = 2;
    parent.add(aoDisc);
  }
}

/**
 * Build a high-craft mid-century walnut study desk, curved Nordic boucle chair,
 * felt desk mat, hand-thrown stoneware mug with steam, open notebook with brass pen,
 * and a resting titanium smartphone that hides when the penpal picks it up.
 */
export function buildSeatedDeskSet(
  THREE: typeof THREE_TYPE,
  anchors: DeskAnchors,
): SeatedDeskHandle {
  const group = new THREE.Group();
  group.name = "sv2-seated-desk-set";

  const ownedTextures: THREE_TYPE.Texture[] = [];
  const trackTex = <T extends THREE_TYPE.Texture | null>(t: T): T => {
    if (t) ownedTextures.push(t);
    return t;
  };

  // Procedural PBR textures
  const walnutTex = createWalnutWoodTextures(THREE);
  trackTex(walnutTex.map);
  trackTex(walnutTex.bumpMap);

  const boucleTex = createWovenFabricTextures(THREE, "#ebe3d5", "#f8f4ec", "#cfc2ae", 5);
  trackTex(boucleTex.map);
  trackTex(boucleTex.bumpMap);

  const feltTex = createWovenFabricTextures(THREE, "#4d4741", "#615a52", "#3a3530", 6);
  trackTex(feltTex.map);
  trackTex(feltTex.bumpMap);

  const mugTex = trackTex(createStonewareTexture(THREE));
  const legAoTex = trackTex(createLegContactAoTexture(THREE));

  // Shared high-craft materials
  const walnutMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    ...(walnutTex.map ? { map: walnutTex.map } : {}),
    ...(walnutTex.bumpMap ? { bumpMap: walnutTex.bumpMap } : {}),
    bumpScale: 0.0028,
    roughness: 0.48,
    metalness: 0.04,
  });
  const darkWalnutMat = new THREE.MeshStandardMaterial({
    color: 0xd8c3b0,
    ...(walnutTex.map ? { map: walnutTex.map } : {}),
    ...(walnutTex.bumpMap ? { bumpMap: walnutTex.bumpMap } : {}),
    bumpScale: 0.0024,
    roughness: 0.56,
    metalness: 0.05,
  });
  const brassMat = new THREE.MeshStandardMaterial({
    color: 0xd2ad6b,
    metalness: 0.84,
    roughness: 0.24,
  });
  const boucleMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    ...(boucleTex.map ? { map: boucleTex.map } : {}),
    ...(boucleTex.bumpMap ? { bumpMap: boucleTex.bumpMap } : {}),
    bumpScale: 0.0042,
    roughness: 0.92,
    metalness: 0.0,
  });
  const feltMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    ...(feltTex.map ? { map: feltTex.map } : {}),
    ...(feltTex.bumpMap ? { bumpMap: feltTex.bumpMap } : {}),
    bumpScale: 0.0022,
    roughness: 0.94,
    metalness: 0.0,
  });

  // =========================================================================
  // 1. SCULPTED WALNUT STUDY DESK (top surface at anchors.deskTopY)
  // =========================================================================
  const deskW = DESK_METRICS.width;
  const deskD = DESK_METRICS.depth;
  const deskThick = 0.032;
  const deskCenterZ = anchors.deskNearZ + deskD * 0.5;
  const deskBottomY = anchors.deskTopY - deskThick;

  const tabletopGeo = buildHorizontalSlabGeometry(THREE, deskW, deskD, deskThick, 0.03, 0.006);
  const tabletop = new THREE.Mesh(tabletopGeo, walnutMat);
  tabletop.name = "sv2-desk-tabletop";
  tabletop.position.set(0, anchors.deskTopY, deskCenterZ);
  tabletop.castShadow = true;
  tabletop.receiveShadow = true;
  group.add(tabletop);

  // Recessed walnut writing-desk drawer fascia with twin minimalist brushed-brass pulls
  const railH = 0.058;
  const railGeo = buildHorizontalSlabGeometry(THREE, deskW - 0.12, deskD - 0.12, railH, 0.016, 0.003);
  const rail = new THREE.Mesh(railGeo, darkWalnutMat);
  rail.position.set(0, deskBottomY + 0.002, deskCenterZ);
  rail.castShadow = true;
  rail.receiveShadow = true;
  group.add(rail);

  // Slim twin brushed-brass drawer pulls along the front desk apron (facing camera +Z)
  const pullFrontZ = deskCenterZ + (deskD - 0.12) * 0.5 + 0.005;
  for (const px of [-0.26, 0.26]) {
    const pullBar = new THREE.Mesh(
      new THREE.CylinderGeometry(0.0032, 0.0032, 0.092, 12),
      brassMat,
    );
    pullBar.rotation.z = Math.PI / 2;
    pullBar.position.set(px, deskBottomY - railH * 0.48, pullFrontZ);
    pullBar.castShadow = true;
    group.add(pullBar);
  }

  // 4 splayed tapered walnut legs with brushed-brass ferrules resting flush at footY
  const legInsetX = deskW * 0.5 - 0.075;
  const legInsetZ = deskD * 0.5 - 0.065;
  const legSplayX = 0.042;
  const legSplayZ = 0.032;
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const topPos = new THREE.Vector3(
        sx * legInsetX,
        deskBottomY - 0.006,
        deskCenterZ + sz * legInsetZ,
      );
      const footPos = new THREE.Vector3(
        sx * (legInsetX + legSplayX),
        anchors.footY,
        deskCenterZ + sz * (legInsetZ + legSplayZ),
      );
      addSplayedLeg(THREE, group, topPos, footPos, 0.021, 0.013, darkWalnutMat, brassMat, {
        name: `sv2-leg-contact-ao-desk-${sx > 0 ? "l" : "r"}-${sz > 0 ? "f" : "b"}`,
        texture: legAoTex,
        radius: 0.075,
      });
    }
  }

  // Ultra-thin rounded charcoal-taupe felt desk mat framing forearm resting zone
  const matThick = 0.0035;
  const matGeo = buildHorizontalSlabGeometry(
    THREE,
    DESK_METRICS.matWidth,
    DESK_METRICS.matDepth,
    matThick,
    0.022,
    0.001,
  );
  const deskMat = new THREE.Mesh(matGeo, feltMat);
  deskMat.name = "sv2-desk-mat";
  deskMat.position.set(0, anchors.deskTopY + matThick, anchors.deskNearZ + DESK_METRICS.matCenterZOffset);
  deskMat.receiveShadow = true;
  group.add(deskMat);

  // =========================================================================
  // 2. CURVED MID-CENTURY NORDIC STUDY CHAIR (seat top at anchors.seatTopY)
  // =========================================================================
  const seatW = 0.46;
  const seatD = 0.38;
  const seatThick = 0.052;
  const seatCenterZ = anchors.backrestZ + 0.152;
  const seatBottomY = anchors.seatTopY - seatThick;

  // Plush rounded oatmeal boucle seat cushion
  const cushionGeo = buildHorizontalSlabGeometry(THREE, seatW, seatD, seatThick, 0.055, 0.014);
  const seatCushion = new THREE.Mesh(cushionGeo, boucleMat);
  seatCushion.position.set(0, anchors.seatTopY, seatCenterZ);
  seatCushion.castShadow = true;
  seatCushion.receiveShadow = true;
  group.add(seatCushion);

  // Walnut wooden seat pan beneath cushion
  const panGeo = buildHorizontalSlabGeometry(THREE, seatW - 0.03, seatD - 0.03, 0.024, 0.04, 0.004);
  const seatPan = new THREE.Mesh(panGeo, darkWalnutMat);
  seatPan.position.set(0, seatBottomY + 0.004, seatCenterZ);
  seatPan.castShadow = true;
  seatPan.receiveShadow = true;
  group.add(seatPan);

  // 4 splayed tapered chair legs with brass tips resting flush at footY
  const cLegX = seatW * 0.5 - 0.065;
  const cLegZ = seatD * 0.5 - 0.065;
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const topPos = new THREE.Vector3(
        sx * cLegX,
        seatBottomY - 0.012,
        seatCenterZ + sz * cLegZ,
      );
      const footPos = new THREE.Vector3(
        sx * (cLegX + 0.048),
        anchors.footY,
        seatCenterZ + sz * (cLegZ + 0.045),
      );
      addSplayedLeg(THREE, group, topPos, footPos, 0.018, 0.012, darkWalnutMat, brassMat, {
        name: `sv2-leg-contact-ao-chair-${sx > 0 ? "l" : "r"}-${sz > 0 ? "f" : "b"}`,
        texture: legAoTex,
        radius: 0.068,
      });
    }
  }

  // Two sculpted angled wooden backrest spindles rising cleanly behind anchors.backrestZ
  const backHeight = 0.42;
  const backTopY = anchors.seatTopY + backHeight;
  const backPostZ = anchors.backrestZ - 0.038;
  for (const sx of [-1, 1]) {
    const postBot = new THREE.Vector3(sx * 0.165, seatBottomY, seatCenterZ - seatD * 0.42);
    const postTop = new THREE.Vector3(sx * 0.185, backTopY - 0.04, backPostZ - 0.025);
    addSplayedLeg(THREE, group, postTop, postBot, 0.014, 0.016, darkWalnutMat, darkWalnutMat);
  }

  // Curved bentwood walnut backrest shell (open cylindrical arc behind character's back!)
  const backRadius = 0.34;
  const backArcAngle = 1.24;
  const backrestShellGeo = new THREE.CylinderGeometry(
    backRadius,
    backRadius,
    0.20,
    28,
    1,
    true,
    Math.PI - backArcAngle * 0.5,
    backArcAngle,
  );
  const backShellMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    ...(walnutTex.map ? { map: walnutTex.map } : {}),
    ...(walnutTex.bumpMap ? { bumpMap: walnutTex.bumpMap } : {}),
    bumpScale: 0.0024,
    roughness: 0.5,
    metalness: 0.04,
    side: THREE.DoubleSide,
  });
  const backrestShell = new THREE.Mesh(backrestShellGeo, backShellMat);
  // Position arc center in front so arc apex sits cleanly behind anchors.backrestZ - 0.03
  backrestShell.position.set(0, anchors.seatTopY + 0.31, anchors.backrestZ - 0.032 + backRadius);
  backrestShell.castShadow = true;
  backrestShell.receiveShadow = true;
  group.add(backrestShell);

  // Plush rounded oatmeal boucle lumbar pad tucked inside the curved wooden backrest
  const padGeo = new THREE.ExtrudeGeometry(makeRoundedRectShape(THREE, 0.32, 0.165, 0.048), {
    depth: 0.018,
    bevelEnabled: true,
    bevelThickness: 0.01,
    bevelSize: 0.01,
    bevelSegments: 4,
    curveSegments: 14,
  });
  padGeo.translate(0, 0, -0.009);
  padGeo.computeVertexNormals();
  const lumbarPad = new THREE.Mesh(padGeo, boucleMat);
  lumbarPad.position.set(0, anchors.seatTopY + 0.31, anchors.backrestZ - 0.014);
  lumbarPad.castShadow = true;
  lumbarPad.receiveShadow = true;
  group.add(lumbarPad);

  // =========================================================================
  // 3. TACTILE DESK PROPS (placed cleanly outside forearm/hand resting zones!)
  // =========================================================================

  // 3a. Hand-thrown Speckled Stoneware Teacup + Cork Coaster + Steam (left side, x = +0.34, z = deskNearZ + 0.23)
  const cupAnchorGroup = new THREE.Group();
  cupAnchorGroup.position.set(
    PROP_RESTING_ZONES.teacup.x,
    anchors.deskTopY,
    anchors.deskNearZ + PROP_RESTING_ZONES.teacup.zOffset,
  );
  cupAnchorGroup.rotation.y = -0.55;

  const corkMat = new THREE.MeshStandardMaterial({
    color: 0xb99166,
    roughness: 0.92,
    metalness: 0.0,
  });
  const coaster = new THREE.Mesh(new THREE.CylinderGeometry(0.044, 0.045, 0.005, 24), corkMat);
  coaster.name = "sv2-desk-coaster";
  coaster.position.y = 0.0025;
  coaster.castShadow = true;
  coaster.receiveShadow = true;
  cupAnchorGroup.add(coaster);

  const mugGroup = new THREE.Group();
  mugGroup.name = "sv2-desk-teacup";
  mugGroup.position.set(
    PROP_RESTING_ZONES.teacup.x,
    anchors.deskTopY,
    anchors.deskNearZ + PROP_RESTING_ZONES.teacup.zOffset,
  );
  mugGroup.rotation.y = DESK_CUP_REST_YAW;

  // LatheGeometry organic stoneware mug silhouette
  const mugPts = [
    new THREE.Vector2(0.001, 0.005),
    new THREE.Vector2(0.032, 0.005),
    new THREE.Vector2(0.036, 0.018),
    new THREE.Vector2(0.038, 0.052),
    new THREE.Vector2(0.036, 0.088),
    new THREE.Vector2(0.0345, 0.095),
    new THREE.Vector2(0.0315, 0.095),
    new THREE.Vector2(0.031, 0.022),
    new THREE.Vector2(0.001, 0.020),
  ];
  const mugMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    ...(mugTex ? { map: mugTex } : {}),
    roughness: 0.34,
    metalness: 0.04,
  });
  const mugBody = new THREE.Mesh(new THREE.LatheGeometry(mugPts, 28), mugMat);
  mugBody.castShadow = true;
  mugBody.receiveShadow = true;
  mugGroup.add(mugBody);

  // Curved TubeGeometry ceramic handle
  const handleCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0.034, 0.078, 0),
    new THREE.Vector3(0.054, 0.074, 0),
    new THREE.Vector3(0.057, 0.048, 0),
    new THREE.Vector3(0.05, 0.028, 0),
    new THREE.Vector3(0.033, 0.026, 0),
  ]);
  const mugHandle = new THREE.Mesh(
    new THREE.TubeGeometry(handleCurve, 20, 0.005, 10, false),
    mugMat,
  );
  mugHandle.castShadow = true;
  mugHandle.receiveShadow = true;
  mugGroup.add(mugHandle);

  const coffeeMat = new THREE.MeshStandardMaterial({
    color: 0x3b2212,
    roughness: 0.16,
    metalness: 0.08,
  });
  const coffeeDisc = new THREE.Mesh(new THREE.CircleGeometry(0.0315, 22), coffeeMat);
  coffeeDisc.rotation.x = -Math.PI / 2;
  coffeeDisc.position.y = 0.086;
  mugGroup.add(coffeeDisc);

  // Gentle translucent steam wisps rising above the teacup
  const steamMat = new THREE.MeshBasicMaterial({
    color: 0xfff8ee,
    transparent: true,
    opacity: 0.14,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const steamWisps: THREE_TYPE.Mesh[] = [];
  for (let i = 0; i < 3; i += 1) {
    const wisp = new THREE.Mesh(new THREE.PlaneGeometry(0.02, 0.058), steamMat);
    wisp.position.set((i - 1) * 0.013, 0.12 + i * 0.022, 0);
    mugGroup.add(wisp);
    steamWisps.push(wisp);
  }
  group.add(cupAnchorGroup);
  group.add(mugGroup);

  // 3b. Mount 5 non-overlapping activity prop sets (laptop, pen cup, sketchbook, console, books, teapot)
  const activityProps = buildDeskActivityProps(THREE, anchors);
  group.add(activityProps.group);

  // 3c. Resting Beveled Brushed-Titanium Desk Smartphone (clearly visible right of notebook, hides on pickup!)
  const deskPhoneBaseX = -0.23;
  const deskPhoneBaseY = anchors.deskTopY + matThick;
  const deskPhoneBaseZ = anchors.deskNearZ + 0.27;
  const deskPhoneBaseYaw = 0.22;

  const deskPhoneGroup = new THREE.Group();
  deskPhoneGroup.name = "sv2-desk-resting-phone";
  deskPhoneGroup.position.set(deskPhoneBaseX, deskPhoneBaseY, deskPhoneBaseZ);
  deskPhoneGroup.rotation.y = deskPhoneBaseYaw;

  const dpChassisGeo = buildHorizontalSlabGeometry(THREE, 0.072, 0.148, 0.008, 0.011, 0.0012);
  const dpTitaniumMat = new THREE.MeshStandardMaterial({
    color: 0xd5cec1,
    metalness: 0.76,
    roughness: 0.28,
  });
  const dpChassis = new THREE.Mesh(dpChassisGeo, dpTitaniumMat);
  dpChassis.position.y = 0.0082;
  dpChassis.castShadow = true;
  dpChassis.receiveShadow = true;
  deskPhoneGroup.add(dpChassis);

  const dpScreenMat = new THREE.MeshStandardMaterial({
    color: 0x171a22,
    emissive: new THREE.Color(0x9bc4f0),
    emissiveIntensity: 0.06,
    roughness: 0.14,
    metalness: 0.22,
  });
  const dpScreen = new THREE.Mesh(
    new THREE.ShapeGeometry(makeRoundedRectShape(THREE, 0.066, 0.14, 0.009), 14),
    dpScreenMat,
  );
  dpScreen.rotation.x = -Math.PI / 2;
  dpScreen.position.y = 0.0086;
  deskPhoneGroup.add(dpScreen);

  // Incoming message notification banner + accent dot on resting OLED screen
  const dpNotifBarMat = new THREE.MeshBasicMaterial({
    color: 0xf4f9ff,
    transparent: true,
    opacity: 0,
    depthWrite: false,
  });
  const dpNotifBar = new THREE.Mesh(
    new THREE.ShapeGeometry(makeRoundedRectShape(THREE, 0.054, 0.02, 0.004), 10),
    dpNotifBarMat,
  );
  dpNotifBar.rotation.x = -Math.PI / 2;
  dpNotifBar.position.set(0, 0.0089, -0.032);
  deskPhoneGroup.add(dpNotifBar);

  const dpNotifAccentMat = new THREE.MeshBasicMaterial({
    color: 0xe68452,
    transparent: true,
    opacity: 0,
    depthWrite: false,
  });
  const dpNotifAccent = new THREE.Mesh(new THREE.CircleGeometry(0.0038, 12), dpNotifAccentMat);
  dpNotifAccent.rotation.x = -Math.PI / 2;
  dpNotifAccent.position.set(-0.017, 0.0091, -0.032);
  deskPhoneGroup.add(dpNotifAccent);

  // Subtle expanding desk ripple ring around ringing phone
  const dpRingRippleMat = new THREE.MeshBasicMaterial({
    color: 0xb9dcff,
    transparent: true,
    opacity: 0,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const dpRingRipple = new THREE.Mesh(new THREE.RingGeometry(0.044, 0.05, 28), dpRingRippleMat);
  dpRingRipple.rotation.x = -Math.PI / 2;
  dpRingRipple.position.set(0, 0.0018, 0);
  dpRingRipple.visible = false;
  deskPhoneGroup.add(dpRingRipple);

  // Soft local light cast onto felt desk mat when screen wakes up
  const dpGlowLight = new THREE.PointLight(0xbcdbff, 0, 0.42, 2);
  dpGlowLight.position.set(0, 0.055, 0);
  deskPhoneGroup.add(dpGlowLight);

  group.add(deskPhoneGroup);

  // =========================================================================
  // 4. UPDATE & DISPOSE
  // =========================================================================
  const update = (
    daylight: DaylightPhase,
    isSleeping: boolean,
    elapsedSec: number,
    holdingPhone: boolean,
    ringAgeSec = -1,
    activityState?: DeskActivityUpdateState,
  ) => {
    const effectiveActivity: DeskActivityId = activityState?.activity ?? "idle";
    const effectiveMicro: MicroActionId = activityState?.microAction ?? "none";
    const effectiveTeaStage = activityState?.teaStage ?? 0;
    const effectiveHoldingPhone = activityState?.holdingPhone ?? holdingPhone;

    const visibility = resolvePropVisibilityState({
      activeActivity: effectiveActivity,
      activeMicroAction: effectiveMicro,
      teaStage: effectiveTeaStage,
      holdingPhone: effectiveHoldingPhone,
      propCarry: activityState?.propCarry,
    });

    deskPhoneGroup.visible = visibility.deskPhoneVisible;
    mugGroup.visible = visibility.deskCupVisible;

    activityProps.update({
      activity: effectiveActivity,
      microAction: effectiveMicro,
      visibility,
      daylight,
      isSleeping,
      elapsedSec,
      explicitPoses: activityState?.explicitPoses,
    });

    const baseEmissive = isSleeping
      ? 0.015
      : daylight === "night" || daylight === "dusk"
        ? 0.09
        : 0.04;

    const ringActive = visibility.deskPhoneVisible && ringAgeSec >= 0 && ringAgeSec < 1.35;
    let ringGlow = 0;
    if (ringActive) {
      if (ringAgeSec < 0.08) {
        ringGlow = ringAgeSec / 0.08;
      } else if (ringAgeSec < 0.85) {
        ringGlow = 0.9 + 0.1 * Math.sin(ringAgeSec * 14);
      } else {
        ringGlow = Math.max(0, 1 - (ringAgeSec - 0.85) / 0.5);
      }
    }

    const nightLike = daylight === "night" || daylight === "dusk";
    dpScreenMat.emissiveIntensity = baseEmissive + (ringActive ? ringGlow * (nightLike ? 1.35 : 1.15) : 0);
    dpGlowLight.intensity = ringActive ? ringGlow * (nightLike ? 0.85 : 0.48) : 0;
    dpNotifBarMat.opacity = ringActive ? ringGlow * 0.92 : 0;
    dpNotifAccentMat.opacity = ringActive ? ringGlow * 0.95 : 0;

    if (visibility.deskPhoneVisible && ringAgeSec >= 0 && ringAgeSec < 0.72) {
      const t = ringAgeSec / 0.72;
      const easeOut = 1 - Math.pow(1 - t, 2);
      dpRingRipple.visible = true;
      dpRingRipple.scale.set(0.85 + easeOut * 0.64, 1.45 + easeOut * 0.94, 1);
      dpRingRippleMat.opacity = (1 - t) * (1 - t) * 0.55;
    } else {
      dpRingRipple.visible = false;
      dpRingRippleMat.opacity = 0;
    }

    // Two brief vibration buzz windows on the desk, exact rest pose outside them
    const inBuzz =
      visibility.deskPhoneVisible &&
      ((ringAgeSec >= 0.02 && ringAgeSec <= 0.16) || (ringAgeSec >= 0.21 && ringAgeSec <= 0.36));
    if (inBuzz) {
      deskPhoneGroup.position.set(
        deskPhoneBaseX + Math.sin(elapsedSec * 78) * 0.0018,
        deskPhoneBaseY,
        deskPhoneBaseZ + Math.cos(elapsedSec * 64) * 0.0014,
      );
      deskPhoneGroup.rotation.y = deskPhoneBaseYaw + Math.sin(elapsedSec * 92) * 0.022;
    } else {
      deskPhoneGroup.position.set(deskPhoneBaseX, deskPhoneBaseY, deskPhoneBaseZ);
      deskPhoneGroup.rotation.y = deskPhoneBaseYaw;
    }

    const targetSteamOp = isSleeping || !visibility.deskCupVisible ? 0 : daylight === "night" ? 0.11 : 0.15;
    steamMat.opacity += (targetSteamOp - steamMat.opacity) * 0.06;
    for (let i = 0; i < steamWisps.length; i += 1) {
      const wisp = steamWisps[i];
      const cycle = (elapsedSec * 0.36 + i * 0.33) % 1;
      wisp.position.y = 0.10 + cycle * 0.095;
      wisp.position.x = (i - 1) * 0.012 + Math.sin(elapsedSec * 1.2 + i * 1.7) * 0.007;
      wisp.scale.setScalar(0.75 + cycle * 0.45);
    }
  };

  const dispose = () => {
    activityProps.dispose();
    group.remove(activityProps.group);
    for (const tex of ownedTextures) {
      tex.dispose();
    }
    group.traverse((obj) => {
      const mesh = obj as THREE_TYPE.Mesh;
      if (mesh.geometry) mesh.geometry.dispose();
      const mat = mesh.material;
      if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
      else if (mat) mat.dispose();
    });
  };

  return { group, update, dispose };
}
