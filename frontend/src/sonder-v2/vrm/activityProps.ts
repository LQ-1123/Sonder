import type * as THREE_TYPE from "three";
import type { DeskAnchors } from "./deskProps";
import type { DaylightPhase, DeskActivityId, MicroActionId } from "./types";

export interface PropRestingZone {
  x: number;
  zOffset: number;
  halfW: number;
  halfD: number;
}

/**
 * Non-overlapping resting footprints on the 1.32m x 0.58m study desk.
 * Coordinates are relative to world X = 0 and anchors.deskNearZ.
 * Note: -X is character's right hand (viewer's left); +X is character's left hand (viewer's right).
 */
export const PROP_RESTING_ZONES = {
  phone: { x: -0.23, zOffset: 0.27, halfW: 0.051, halfD: 0.08 },
  sketchbook: { x: -0.46, zOffset: 0.26, halfW: 0.115, halfD: 0.082 },
  penCup: { x: -0.56, zOffset: 0.44, halfW: 0.045, halfD: 0.045 },
  laptopParked: { x: -0.02, zOffset: 0.43, halfW: 0.138, halfD: 0.095 },
  console: { x: 0.46, zOffset: 0.145, halfW: 0.039, halfD: 0.085 },
  readingBook: { x: 0.36, zOffset: 0.37, halfW: 0.065, halfD: 0.085 },
  bookStack: { x: 0.5, zOffset: 0.43, halfW: 0.068, halfD: 0.062 },
  teapot: { x: 0.48, zOffset: 0.31, halfW: 0.048, halfD: 0.048 },
  teacup: { x: 0.34, zOffset: 0.23, halfW: 0.046, halfD: 0.046 },
} as const satisfies Record<string, PropRestingZone>;

/**
 * Return any pairs of resting prop zones whose axis-aligned footprints overlap.
 */
export function checkPropZonesClear(
  zones: Record<string, PropRestingZone>,
): Array<[string, string]> {
  const entries = Object.entries(zones);
  const overlaps: Array<[string, string]> = [];
  for (let i = 0; i < entries.length; i += 1) {
    const [nameA, a] = entries[i];
    for (let j = i + 1; j < entries.length; j += 1) {
      const [nameB, b] = entries[j];
      const overlapX = Math.abs(a.x - b.x) < a.halfW + b.halfW;
      const overlapZ = Math.abs(a.zOffset - b.zOffset) < a.halfD + b.halfD;
      if (overlapX && overlapZ) {
        overlaps.push([nameA, nameB]);
      }
    }
  }
  return overlaps;
}

/**
 * Single source of truth for movable prop rest/active coordinates and lid articulation.
 * Shared across `activityProps.ts`, `propTransitions.ts`, and `VrmCanvas.tsx`.
 */
export const DESK_PROP_LAYOUT = {
  matThick: 0.0035,
  laptopActive: { x: -0.02, zOffset: 0.21, yOffset: 0.0035 },
  laptopParkedCenter: { x: -0.02, zOffset: 0.43, yOffset: 0.0035 },
  laptopParkedSide: { x: -0.34, zOffset: 0.455, yOffset: 0 },
  laptopBaseH: 0.009,
  laptopD: 0.19,
  lidDepth: 0.186,
  lidClosedRad: (12 * Math.PI) / 180,
  lidOpenRad: (108 * Math.PI) / 180,
  sketchParked: { x: -0.46, zOffset: 0.26, yOffset: 0, yaw: 0.08 },
  sketchActive: { x: -0.03, zOffset: 0.2, yOffset: 0.0035, yaw: -0.03 },
  consoleRest: {
    x: 0.46,
    zOffset: 0.145,
    yOffset: 0.05,
    rotX: -0.56,
    rotY: -Math.PI / 2,
    rotZ: 0,
  },
  bookRest: {
    x: 0.36,
    zOffset: 0.37,
    yOffset: 0.0035,
    yaw: -0.08,
    spineLocalX: -0.061,
    centerY: 0.011,
  },
} as const;

export interface PropCarryOverrides {
  pencilInHand?: boolean;
  consoleInHand?: boolean;
  bookInHand?: boolean;
}

export interface DeskPropExplicitPoses {
  laptopX: number;
  laptopY: number;
  laptopZ: number;
  /** 0 = closed (12°), 1 = open (108°). */
  laptopLidOpen: number;
  sketchX: number;
  sketchY: number;
  sketchZ: number;
  sketchYaw: number;
}

export interface PropVisibilityInput {
  activeActivity: DeskActivityId;
  activeMicroAction: MicroActionId;
  teaStage: number;
  holdingPhone: boolean;
  propCarry?: PropCarryOverrides;
}

export interface PropVisibilityState {
  deskPhoneVisible: boolean;
  handPhoneVisible: boolean;
  deskPencilVisible: boolean;
  handPencilVisible: boolean;
  deskConsoleVisible: boolean;
  handConsoleVisible: boolean;
  deskBookVisible: boolean;
  handBookVisible: boolean;
  deskCupVisible: boolean;
  handCupVisible: boolean;
}

/**
 * Resolve strict mutually exclusive visibility for all 5 movable props
 * (`phone`, `pencil`, `console`, `book`, `cup`) so desk and hand copies
 * are never shown simultaneously.
 */
export function resolvePropVisibilityState(
  input: PropVisibilityInput,
): PropVisibilityState {
  const { activeActivity, activeMicroAction, teaStage, holdingPhone, propCarry } = input;
  const isMainActivityActive = !holdingPhone && activeMicroAction === "none";

  const handPhoneVisible = holdingPhone;
  const handPencilVisible = propCarry
    ? isMainActivityActive && Boolean(propCarry.pencilInHand)
    : isMainActivityActive && activeActivity === "drawing";
  const handConsoleVisible = propCarry
    ? isMainActivityActive && Boolean(propCarry.consoleInHand)
    : isMainActivityActive && activeActivity === "gaming";
  const handBookVisible = propCarry
    ? isMainActivityActive && Boolean(propCarry.bookInHand)
    : isMainActivityActive && activeActivity === "reading";
  const handCupVisible =
    !holdingPhone && activeMicroAction === "tea" && teaStage >= 0.96;

  return {
    deskPhoneVisible: !handPhoneVisible,
    handPhoneVisible,
    deskPencilVisible: !handPencilVisible,
    handPencilVisible,
    deskConsoleVisible: !handConsoleVisible,
    handConsoleVisible,
    deskBookVisible: !handBookVisible,
    handBookVisible,
    deskCupVisible: !handCupVisible,
    handCupVisible,
  };
}

export interface DeskActivityUpdateInput {
  activity: DeskActivityId;
  microAction: MicroActionId;
  visibility: PropVisibilityState;
  daylight: DaylightPhase;
  isSleeping: boolean;
  elapsedSec: number;
  explicitPoses?: DeskPropExplicitPoses;
}

export interface DeskActivityPropsHandle {
  group: THREE_TYPE.Group;
  update: (input: DeskActivityUpdateInput) => void;
  dispose: () => void;
}

export interface HandActivityUpdateInput {
  elapsedSec: number;
  daylight: DaylightPhase;
  pageTurnPhase: number;
  /** 0 = closed hardcover matching deskBook, 1 = open reading spread. Defaults to 1. */
  bookOpen?: number;
}

export interface HandActivityPropsHandle {
  handPencil: THREE_TYPE.Group;
  handConsole: THREE_TYPE.Group;
  handBook: THREE_TYPE.Group;
  handCup: THREE_TYPE.Group;
  turningLeaf: THREE_TYPE.Object3D;
  update: (input: HandActivityUpdateInput) => void;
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
    bevelSegments: 3,
    curveSegments: 12,
  });
  geo.rotateX(-Math.PI / 2);
  geo.translate(0, -(coreH + bevel), 0);
  geo.computeVertexNormals();
  return geo;
}

function createLaptopScreenTexture(
  THREE: typeof THREE_TYPE,
): THREE_TYPE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const w = 512;
  const h = 320;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  // Split view: dark code editor left + warm calm browser notes right
  ctx.fillStyle = "#1b2230";
  ctx.fillRect(0, 0, w * 0.58, h);
  ctx.fillStyle = "#f2ede4";
  ctx.fillRect(w * 0.58, 0, w * 0.42, h);

  // Subtle macOS-style title strip
  ctx.fillStyle = "#141a26";
  ctx.fillRect(0, 0, w * 0.58, 22);
  ctx.fillStyle = "#e3dbd0";
  ctx.fillRect(w * 0.58, 0, w * 0.42, 22);
  for (const [cx, col] of [
    [14, "#e06c64"],
    [28, "#e3b868"],
    [42, "#6ec280"],
  ] as const) {
    ctx.fillStyle = col;
    ctx.beginPath();
    ctx.arc(cx, 11, 3.8, 0, Math.PI * 2);
    ctx.fill();
  }

  // Stylized syntax-highlighted code lines
  const palette = ["#7aa2f7", "#9ece6a", "#e0af68", "#bb9af7", "#a9b1d6"];
  for (let row = 0; row < 12; row += 1) {
    const y = 38 + row * 21;
    const indent = (row % 3) * 18;
    const x0 = 18 + indent;
    const segs = 2 + (row % 3);
    let cursor = x0;
    for (let s = 0; s < segs; s += 1) {
      const segW = 24 + ((row * 31 + s * 47) % 58);
      if (cursor + segW > w * 0.55) break;
      ctx.fillStyle = palette[(row + s) % palette.length];
      ctx.fillRect(cursor, y, segW, 6);
      cursor += segW + 8;
    }
  }

  // Browser preview pane content cards
  ctx.fillStyle = "#d9c2a8";
  ctx.fillRect(w * 0.62, 38, w * 0.34, 72);
  ctx.fillStyle = "#b8795b";
  ctx.beginPath();
  ctx.arc(w * 0.72, 68, 16, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = "rgba(62, 54, 48, 0.24)";
  for (let r = 0; r < 6; r += 1) {
    const lineW = w * (r % 2 === 0 ? 0.32 : 0.24);
    ctx.fillRect(w * 0.62, 130 + r * 22, lineW, 7);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function createSketchbookPageTexture(
  THREE: typeof THREE_TYPE,
): THREE_TYPE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const w = 512;
  const h = 384;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  ctx.fillStyle = "#f8f3e9";
  ctx.fillRect(0, 0, w, h);

  // Spine crease shadow
  const spineGrad = ctx.createLinearGradient(w * 0.44, 0, w * 0.56, 0);
  spineGrad.addColorStop(0, "rgba(76, 60, 44, 0)");
  spineGrad.addColorStop(0.5, "rgba(76, 60, 44, 0.24)");
  spineGrad.addColorStop(1, "rgba(76, 60, 44, 0)");
  ctx.fillStyle = spineGrad;
  ctx.fillRect(w * 0.44, 0, w * 0.12, h);

  // Graphite pencil botanical sketch on left page
  ctx.strokeStyle = "rgba(64, 60, 56, 0.62)";
  ctx.lineWidth = 2.2;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(w * 0.22, h * 0.8);
  ctx.quadraticCurveTo(w * 0.2, h * 0.52, w * 0.27, h * 0.22);
  ctx.stroke();

  const leaves: Array<[number, number, number]> = [
    [0.21, 0.68, -0.7],
    [0.24, 0.58, 0.62],
    [0.22, 0.48, -0.58],
    [0.25, 0.38, 0.55],
    [0.26, 0.28, -0.35],
  ];
  for (const [lx, ly, rot] of leaves) {
    ctx.save();
    ctx.translate(w * lx, h * ly);
    ctx.rotate(rot);
    ctx.beginPath();
    ctx.ellipse(rot > 0 ? 22 : -22, 0, 26, 11, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  // Soft pencil contour study + cross-hatch shading on right page
  ctx.strokeStyle = "rgba(72, 66, 60, 0.55)";
  ctx.lineWidth = 1.9;
  ctx.beginPath();
  ctx.arc(w * 0.72, h * 0.46, 52, 0.1, Math.PI * 1.92);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(w * 0.58, h * 0.72);
  ctx.quadraticCurveTo(w * 0.74, h * 0.62, w * 0.88, h * 0.72);
  ctx.stroke();

  ctx.strokeStyle = "rgba(88, 80, 72, 0.28)";
  ctx.lineWidth = 1.2;
  for (let i = 0; i < 8; i += 1) {
    const ox = w * 0.66 + i * 9;
    ctx.beginPath();
    ctx.moveTo(ox, h * 0.48);
    ctx.lineTo(ox - 16, h * 0.6);
    ctx.stroke();
  }

  // Subtle terracotta swatch dab
  ctx.fillStyle = "rgba(196, 108, 76, 0.45)";
  ctx.beginPath();
  ctx.arc(w * 0.82, h * 0.26, 14, 0, Math.PI * 2);
  ctx.fill();

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function createConsoleScreenTexture(
  THREE: typeof THREE_TYPE,
): THREE_TYPE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const w = 256;
  const h = 160;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  // Soft pixel-art dusk adventure scene
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, "#35557a");
  grad.addColorStop(0.55, "#6b8fb0");
  grad.addColorStop(1, "#e8b48c");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  ctx.fillStyle = "#fff1cf";
  ctx.fillRect(184, 24, 20, 20);
  ctx.fillStyle = "#f4f6f9";
  ctx.fillRect(36, 30, 44, 12);
  ctx.fillRect(120, 46, 36, 10);

  // Pixel terrain & platform blocks
  ctx.fillStyle = "#3f6a52";
  ctx.fillRect(0, 118, w, 42);
  ctx.fillStyle = "#629470";
  ctx.fillRect(0, 118, w, 8);
  ctx.fillRect(92, 92, 54, 10);
  ctx.fillStyle = "#d96d54";
  ctx.fillRect(112, 76, 12, 16);

  // Minimal heart HUD
  ctx.fillStyle = "#f07268";
  ctx.fillRect(14, 12, 8, 8);
  ctx.fillRect(26, 12, 8, 8);
  ctx.fillRect(38, 12, 8, 8);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function createBookPageTexture(
  THREE: typeof THREE_TYPE,
): THREE_TYPE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const w = 256;
  const h = 320;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  ctx.fillStyle = "#f9f4ea";
  ctx.fillRect(0, 0, w, h);

  ctx.fillStyle = "rgba(62, 52, 42, 0.56)";
  ctx.fillRect(34, 34, 96, 8);

  ctx.fillStyle = "rgba(66, 58, 50, 0.32)";
  for (let row = 0; row < 14; row += 1) {
    const y = 62 + row * 16;
    const wLine = row === 6 || row === 13 ? 112 : 178 - (row % 3) * 14;
    ctx.fillRect(34, y, wLine, 4);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function createStonewareGlazeTexture(
  THREE: typeof THREE_TYPE,
  baseTop = "#f4eee4",
  baseMid = "#e8dfd2",
  band = "#c9b399",
): THREE_TYPE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const size = 256;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const grad = ctx.createLinearGradient(0, 0, 0, size);
  grad.addColorStop(0, baseTop);
  grad.addColorStop(0.76, baseMid);
  grad.addColorStop(0.79, band);
  grad.addColorStop(1, "#bfa589");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);

  for (let i = 0; i < 360; i += 1) {
    const x = (i * 73) % size;
    const y = (i * 139) % size;
    const r = 0.6 + (i % 3) * 0.45;
    ctx.fillStyle =
      i % 2 === 0 ? "rgba(92, 72, 54, 0.2)" : "rgba(138, 108, 82, 0.15)";
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function buildWoodenPencilMesh(
  THREE: typeof THREE_TYPE,
  length = 0.145,
): THREE_TYPE.Group {
  const pencil = new THREE.Group();
  const bodyLen = length * 0.78;
  const tipLen = length * 0.14;
  const ferruleLen = length * 0.08;

  const body = new THREE.Mesh(
    new THREE.CylinderGeometry(0.0038, 0.0038, bodyLen, 6),
    new THREE.MeshStandardMaterial({ color: 0xc98a4b, roughness: 0.62 }),
  );
  body.rotation.z = Math.PI / 2;
  body.castShadow = true;
  pencil.add(body);

  const woodCone = new THREE.Mesh(
    new THREE.ConeGeometry(0.0038, tipLen, 10),
    new THREE.MeshStandardMaterial({ color: 0xe6cda6, roughness: 0.85 }),
  );
  woodCone.rotation.z = -Math.PI / 2;
  woodCone.position.x = bodyLen * 0.5 + tipLen * 0.5;
  woodCone.castShadow = true;
  pencil.add(woodCone);

  const lead = new THREE.Mesh(
    new THREE.ConeGeometry(0.0014, tipLen * 0.36, 8),
    new THREE.MeshStandardMaterial({ color: 0x333438, roughness: 0.45 }),
  );
  lead.rotation.z = -Math.PI / 2;
  lead.position.x = bodyLen * 0.5 + tipLen * 0.86;
  pencil.add(lead);

  const ferrule = new THREE.Mesh(
    new THREE.CylinderGeometry(0.0039, 0.0039, ferruleLen, 12),
    new THREE.MeshStandardMaterial({
      color: 0xcfb072,
      metalness: 0.82,
      roughness: 0.28,
    }),
  );
  ferrule.rotation.z = Math.PI / 2;
  ferrule.position.x = -(bodyLen * 0.5 + ferruleLen * 0.5);
  pencil.add(ferrule);

  const eraser = new THREE.Mesh(
    new THREE.CylinderGeometry(0.0036, 0.0036, ferruleLen * 0.8, 12),
    new THREE.MeshStandardMaterial({ color: 0xd99b96, roughness: 0.92 }),
  );
  eraser.rotation.z = Math.PI / 2;
  eraser.position.x = -(bodyLen * 0.5 + ferruleLen * 1.25);
  pencil.add(eraser);

  return pencil;
}

function buildHandheldConsoleMesh(
  THREE: typeof THREE_TYPE,
  screenTex: THREE_TYPE.CanvasTexture | null,
): { group: THREE_TYPE.Group; screenMat: THREE_TYPE.MeshStandardMaterial } {
  const consoleGroup = new THREE.Group();
  const bodyW = 0.165;
  const bodyH = 0.074;
  const bodyD = 0.016;

  // Matte retro chassis standing in XY plane (+Z faces viewer/player)
  const chassisShape = makeRoundedRectShape(THREE, bodyW, bodyH, 0.012);
  const chassisGeo = new THREE.ExtrudeGeometry(chassisShape, {
    depth: bodyD - 0.004,
    bevelEnabled: true,
    bevelThickness: 0.002,
    bevelSize: 0.002,
    bevelSegments: 3,
    curveSegments: 10,
  });
  chassisGeo.center();
  const chassisMat = new THREE.MeshStandardMaterial({
    color: 0x3b404c,
    roughness: 0.58,
    metalness: 0.12,
  });
  const chassis = new THREE.Mesh(chassisGeo, chassisMat);
  chassis.castShadow = true;
  chassis.receiveShadow = true;
  consoleGroup.add(chassis);

  // Dark bezel around glowing screen
  const bezel = new THREE.Mesh(
    new THREE.ShapeGeometry(makeRoundedRectShape(THREE, 0.094, 0.06, 0.005), 8),
    new THREE.MeshStandardMaterial({ color: 0x161920, roughness: 0.35 }),
  );
  bezel.position.z = bodyD * 0.5 + 0.0005;
  consoleGroup.add(bezel);

  const screenMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    ...(screenTex ? { map: screenTex, emissiveMap: screenTex } : {}),
    emissive: new THREE.Color(0x9ac6f0),
    emissiveIntensity: 0.45,
    roughness: 0.18,
    metalness: 0.1,
  });
  const screen = new THREE.Mesh(new THREE.PlaneGeometry(0.084, 0.052), screenMat);
  screen.position.z = bodyD * 0.5 + 0.0009;
  consoleGroup.add(screen);

  // Left D-pad
  const padMat = new THREE.MeshStandardMaterial({ color: 0x20242c, roughness: 0.7 });
  const dpadH = new THREE.Mesh(new THREE.BoxGeometry(0.02, 0.006, 0.004), padMat);
  dpadH.position.set(-0.062, 0.012, bodyD * 0.5 + 0.002);
  const dpadV = new THREE.Mesh(new THREE.BoxGeometry(0.006, 0.02, 0.004), padMat);
  dpadV.position.set(-0.062, 0.012, bodyD * 0.5 + 0.002);
  consoleGroup.add(dpadH, dpadV);

  // Dual thumbsticks
  const stickMat = new THREE.MeshStandardMaterial({ color: 0x1d2028, roughness: 0.85 });
  for (const [sx, sy] of [
    [-0.062, -0.015],
    [0.062, -0.015],
  ] as const) {
    const stick = new THREE.Mesh(
      new THREE.CylinderGeometry(0.0082, 0.0065, 0.007, 14),
      stickMat,
    );
    stick.rotation.x = Math.PI / 2;
    stick.position.set(sx, sy, bodyD * 0.5 + 0.003);
    consoleGroup.add(stick);
  }

  // Right ABXY buttons
  const abxy: Array<[number, number, number]> = [
    [0.062, 0.021, 0xd8b15f],
    [0.071, 0.012, 0xc96862],
    [0.062, 0.003, 0x6ba682],
    [0.053, 0.012, 0x6a90c4],
  ];
  for (const [bx, by, color] of abxy) {
    const btn = new THREE.Mesh(
      new THREE.CylinderGeometry(0.0038, 0.0038, 0.004, 10),
      new THREE.MeshStandardMaterial({ color, roughness: 0.45 }),
    );
    btn.rotation.x = Math.PI / 2;
    btn.position.set(bx, by, bodyD * 0.5 + 0.002);
    consoleGroup.add(btn);
  }

  // Top shoulder triggers
  for (const sx of [-0.052, 0.052]) {
    const bumper = new THREE.Mesh(new THREE.BoxGeometry(0.036, 0.005, 0.01), padMat);
    bumper.position.set(sx, bodyH * 0.5 + 0.001, 0);
    consoleGroup.add(bumper);
  }

  return { group: consoleGroup, screenMat };
}

function disposeObjectTree(group: THREE_TYPE.Group, textures: THREE_TYPE.Texture[]): void {
  for (const tex of textures) tex.dispose();
  group.traverse((obj) => {
    const mesh = obj as THREE_TYPE.Mesh;
    if (mesh.geometry) mesh.geometry.dispose();
    const mat = mesh.material;
    if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
    else if (mat) mat.dispose();
  });
}

function dampVal(current: number, target: number, lambda: number, dt: number): number {
  return current + (target - current) * (1 - Math.exp(-lambda * Math.max(0.001, dt)));
}

/**
 * Build the 5 additional resting desk prop sets (laptop, pen cup, sketchbook + pencil,
 * handheld console + cradle, reading book + book stack, stoneware teapot) positioned
 * strictly inside `PROP_RESTING_ZONES`.
 */
export function buildDeskActivityProps(
  THREE: typeof THREE_TYPE,
  anchors: DeskAnchors,
): DeskActivityPropsHandle {
  const group = new THREE.Group();
  group.name = "sv2-desk-activity-props";

  const ownedTextures: THREE_TYPE.Texture[] = [];
  const trackTex = <T extends THREE_TYPE.Texture | null>(t: T): T => {
    if (t) ownedTextures.push(t);
    return t;
  };

  const laptopScreenTex = trackTex(createLaptopScreenTexture(THREE));
  const sketchTex = trackTex(createSketchbookPageTexture(THREE));
  const consoleScreenTex = trackTex(createConsoleScreenTexture(THREE));
  const teapotGlazeTex = trackTex(
    createStonewareGlazeTexture(THREE, "#dfd8cb", "#cfc4b2", "#9e8670"),
  );

  const matThick = 0.0035;
  const deskY = anchors.deskTopY;
  const nearZ = anchors.deskNearZ;

  // -------------------------------------------------------------------------
  // 1. Articulated Thin Silver Laptop (parked z+0.43 ↔ active z+0.21)
  // -------------------------------------------------------------------------
  const laptopW = 0.276;
  const laptopD = 0.19;
  const laptopBaseH = 0.009;
  const laptopParkedX = PROP_RESTING_ZONES.laptopParked.x;
  const laptopDrawingParkedX = -0.34;
  const laptopParkedZ = nearZ + PROP_RESTING_ZONES.laptopParked.zOffset;
  const laptopDrawingParkedZ = nearZ + 0.455;
  const laptopActiveZ = nearZ + 0.21;

  const laptopGroup = new THREE.Group();
  laptopGroup.name = "sv2-desk-laptop";
  laptopGroup.position.set(laptopParkedX, deskY + matThick, laptopParkedZ);

  const silverMat = new THREE.MeshStandardMaterial({
    color: 0xd4d7dc,
    metalness: 0.72,
    roughness: 0.28,
  });
  const laptopBaseGeo = buildHorizontalSlabGeometry(
    THREE,
    laptopW,
    laptopD,
    laptopBaseH,
    0.012,
    0.0014,
  );
  const laptopBase = new THREE.Mesh(laptopBaseGeo, silverMat);
  laptopBase.position.y = laptopBaseH;
  laptopBase.castShadow = true;
  laptopBase.receiveShadow = true;
  laptopGroup.add(laptopBase);

  // Keyboard well & trackpad facing up (+Y)
  const keyMat = new THREE.MeshStandardMaterial({ color: 0x262930, roughness: 0.78 });
  const keyWell = new THREE.Mesh(new THREE.BoxGeometry(0.228, 0.0015, 0.092), keyMat);
  keyWell.position.set(0, laptopBaseH + 0.0004, 0.02);
  laptopGroup.add(keyWell);

  const trackpadMat = new THREE.MeshStandardMaterial({
    color: 0xc2c6cc,
    metalness: 0.45,
    roughness: 0.36,
  });
  const trackpad = new THREE.Mesh(new THREE.BoxGeometry(0.082, 0.0012, 0.052), trackpadMat);
  trackpad.position.set(0, laptopBaseH + 0.0003, -0.058);
  laptopGroup.add(trackpad);

  // Hinged lid along far (+Z) edge so opening swings up and faces the character (-Z)
  const lidGroup = new THREE.Group();
  lidGroup.name = "sv2-desk-laptop-lid";
  lidGroup.position.set(0, laptopBaseH, laptopD * 0.5 - 0.004);

  const lidThick = 0.0055;
  const lidDepth = laptopD - 0.004;
  const lidShellGeo = buildHorizontalSlabGeometry(
    THREE,
    laptopW,
    lidDepth,
    lidThick,
    0.012,
    0.001,
  );
  const lidShell = new THREE.Mesh(lidShellGeo, silverMat);
  lidShell.position.set(0, lidThick, -lidDepth * 0.5);
  lidShell.castShadow = true;
  lidShell.receiveShadow = true;
  lidGroup.add(lidShell);

  const bezelMat = new THREE.MeshStandardMaterial({ color: 0x15181f, roughness: 0.28 });
  const laptopBezel = new THREE.Mesh(
    new THREE.PlaneGeometry(laptopW - 0.014, lidDepth - 0.014),
    bezelMat,
  );
  laptopBezel.rotation.x = Math.PI / 2;
  laptopBezel.position.set(0, -0.0003, -lidDepth * 0.5);
  lidGroup.add(laptopBezel);

  const laptopScreenMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    ...(laptopScreenTex ? { map: laptopScreenTex, emissiveMap: laptopScreenTex } : {}),
    emissive: new THREE.Color(0xc2dcff),
    emissiveIntensity: 0.04,
    roughness: 0.16,
    metalness: 0.08,
  });
  const laptopScreen = new THREE.Mesh(
    new THREE.PlaneGeometry(laptopW - 0.028, lidDepth - 0.03),
    laptopScreenMat,
  );
  // Orient screen normal toward -Z (character) with texture top at the far edge (-Z) and left at +X
  laptopScreen.rotation.order = "XYZ";
  laptopScreen.rotation.set(Math.PI / 2, 0, Math.PI);
  laptopScreen.position.set(0, -0.0006, -lidDepth * 0.5 - 0.002);
  lidGroup.add(laptopScreen);

  const lidClosedRad = (12 * Math.PI) / 180;
  const lidOpenRad = (108 * Math.PI) / 180;
  lidGroup.rotation.x = lidClosedRad;
  laptopGroup.add(lidGroup);

  const laptopGlowLight = new THREE.PointLight(0xd0e4ff, 0, 0.58, 2);
  laptopGlowLight.position.set(0, 0.12, -0.08);
  laptopGroup.add(laptopGlowLight);

  group.add(laptopGroup);

  // -------------------------------------------------------------------------
  // 2. Ceramic Pen Cup (-0.56, +0.44) with pencils & brushes
  // -------------------------------------------------------------------------
  const penCupGroup = new THREE.Group();
  penCupGroup.name = "sv2-desk-pen-cup";
  penCupGroup.position.set(
    PROP_RESTING_ZONES.penCup.x,
    deskY,
    nearZ + PROP_RESTING_ZONES.penCup.zOffset,
  );

  const cupPts = [
    new THREE.Vector2(0.001, 0),
    new THREE.Vector2(0.029, 0),
    new THREE.Vector2(0.033, 0.04),
    new THREE.Vector2(0.031, 0.09),
    new THREE.Vector2(0.027, 0.09),
    new THREE.Vector2(0.026, 0.008),
    new THREE.Vector2(0.001, 0.008),
  ];
  const penCupMat = new THREE.MeshStandardMaterial({
    color: 0xe6dfd3,
    roughness: 0.72,
    metalness: 0.02,
  });
  const penCupMesh = new THREE.Mesh(new THREE.LatheGeometry(cupPts, 24), penCupMat);
  penCupMesh.castShadow = true;
  penCupMesh.receiveShadow = true;
  penCupGroup.add(penCupMesh);

  const toolConfigs: Array<[number, number, number, number, number]> = [
    [-0.01, 0.008, 0.18, 0.08, 0x5c6e58],
    [0.012, -0.006, -0.16, 0.12, 0xc78952],
    [0.002, 0.011, 0.06, -0.19, 0x45505e],
    [-0.009, -0.01, -0.11, -0.14, 0x8f5b4a],
  ];
  for (const [tx, tz, rx, rz, color] of toolConfigs) {
    const stick = new THREE.Mesh(
      new THREE.CylinderGeometry(0.0036, 0.0032, 0.145, 8),
      new THREE.MeshStandardMaterial({ color, roughness: 0.65 }),
    );
    stick.position.set(tx, 0.085, tz);
    stick.rotation.set(rx, 0, rz);
    stick.castShadow = true;
    penCupGroup.add(stick);
  }
  group.add(penCupGroup);

  // -------------------------------------------------------------------------
  // 3. Open Sketchbook (-0.46, +0.26 parked ↔ -0.03, +0.20 active) + Pencil
  // -------------------------------------------------------------------------
  const sketchParkedX = PROP_RESTING_ZONES.sketchbook.x;
  const sketchParkedZ = nearZ + PROP_RESTING_ZONES.sketchbook.zOffset;
  const sketchActiveX = -0.03;
  const sketchActiveZ = nearZ + 0.2;

  const sketchbookGroup = new THREE.Group();
  sketchbookGroup.name = "sv2-desk-sketchbook";
  sketchbookGroup.position.set(sketchParkedX, deskY, sketchParkedZ);
  sketchbookGroup.rotation.y = 0.08;

  const sketchCoverMat = new THREE.MeshStandardMaterial({
    color: 0x5d6458,
    roughness: 0.88,
    metalness: 0.02,
  });
  const sketchCover = new THREE.Mesh(
    buildHorizontalSlabGeometry(THREE, 0.22, 0.16, 0.005, 0.005, 0.001),
    sketchCoverMat,
  );
  sketchCover.position.y = 0.005;
  sketchCover.castShadow = true;
  sketchCover.receiveShadow = true;
  sketchbookGroup.add(sketchCover);

  const sketchPages = new THREE.Mesh(
    buildHorizontalSlabGeometry(THREE, 0.21, 0.15, 0.007, 0.003, 0.0008),
    new THREE.MeshStandardMaterial({ color: 0xf4eee2, roughness: 0.92 }),
  );
  sketchPages.position.y = 0.011;
  sketchPages.castShadow = true;
  sketchPages.receiveShadow = true;
  sketchbookGroup.add(sketchPages);

  const sketchTop = new THREE.Mesh(
    new THREE.PlaneGeometry(0.206, 0.146),
    new THREE.MeshStandardMaterial({
      color: 0xffffff,
      ...(sketchTex ? { map: sketchTex } : {}),
      roughness: 0.92,
    }),
  );
  sketchTop.rotation.x = -Math.PI / 2;
  sketchTop.position.y = 0.0116;
  sketchTop.receiveShadow = true;
  sketchbookGroup.add(sketchTop);

  const deskPencil = buildWoodenPencilMesh(THREE, 0.145);
  deskPencil.name = "sv2-desk-pencil";
  deskPencil.position.set(0.045, 0.0155, 0.01);
  deskPencil.rotation.y = 0.42;
  sketchbookGroup.add(deskPencil);

  group.add(sketchbookGroup);

  // -------------------------------------------------------------------------
  // 4. Retro Dual-Stick Handheld Console (+0.46, +0.145) in Walnut Cradle
  // -------------------------------------------------------------------------
  const consoleBaseX = PROP_RESTING_ZONES.console.x;
  const consoleBaseZ = nearZ + PROP_RESTING_ZONES.console.zOffset;

  const cradleMat = new THREE.MeshStandardMaterial({ color: 0x6b4b34, roughness: 0.56 });
  const cradle = new THREE.Mesh(
    buildHorizontalSlabGeometry(THREE, 0.068, 0.072, 0.012, 0.008, 0.0015),
    cradleMat,
  );
  cradle.name = "sv2-desk-console-cradle";
  cradle.position.set(consoleBaseX, deskY + 0.012, consoleBaseZ);
  cradle.castShadow = true;
  cradle.receiveShadow = true;
  group.add(cradle);

  const deskConsoleBuilt = buildHandheldConsoleMesh(THREE, consoleScreenTex);
  const deskConsole = deskConsoleBuilt.group;
  deskConsole.name = "sv2-desk-console";
  // Oriented vertically along Z and tilted back on its walnut cradle so screen faces inward/upward
  // Center height clears the 0.012m cradle slab cleanly for the rotated 0.078m beveled chassis
  deskConsole.position.set(consoleBaseX, deskY + 0.05, consoleBaseZ);
  deskConsole.rotation.order = "YXZ";
  deskConsole.rotation.set(-0.56, -Math.PI / 2, 0);
  deskConsoleBuilt.screenMat.emissiveIntensity = 0.18;
  group.add(deskConsole);

  // -------------------------------------------------------------------------
  // 5. Hardcover Reading Book (+0.36, +0.37) + Decorative 2-Book Stack (+0.50, +0.43)
  // -------------------------------------------------------------------------
  const deskBook = new THREE.Group();
  deskBook.name = "sv2-desk-reading-book";
  deskBook.position.set(
    PROP_RESTING_ZONES.readingBook.x,
    deskY + matThick,
    nearZ + PROP_RESTING_ZONES.readingBook.zOffset,
  );
  deskBook.rotation.y = -0.08;

  const readCoverMat = new THREE.MeshStandardMaterial({ color: 0x3f5468, roughness: 0.84 });
  const readPageMat = new THREE.MeshStandardMaterial({ color: 0xf4ede0, roughness: 0.92 });
  const readPages = new THREE.Mesh(
    buildHorizontalSlabGeometry(THREE, 0.118, 0.158, 0.016, 0.003, 0.0008),
    readPageMat,
  );
  readPages.position.y = 0.019;
  readPages.castShadow = true;
  readPages.receiveShadow = true;
  deskBook.add(readPages);

  const readCoverBot = new THREE.Mesh(
    buildHorizontalSlabGeometry(THREE, 0.124, 0.164, 0.0035, 0.004, 0.0008),
    readCoverMat,
  );
  readCoverBot.position.y = 0.0035;
  readCoverBot.castShadow = true;
  deskBook.add(readCoverBot);

  const readCoverTop = new THREE.Mesh(
    buildHorizontalSlabGeometry(THREE, 0.124, 0.164, 0.0035, 0.004, 0.0008),
    readCoverMat,
  );
  readCoverTop.position.y = 0.0225;
  readCoverTop.castShadow = true;
  readCoverTop.receiveShadow = true;
  deskBook.add(readCoverTop);

  const spine = new THREE.Mesh(new THREE.BoxGeometry(0.005, 0.022, 0.164), readCoverMat);
  spine.position.set(-0.061, 0.011, 0);
  deskBook.add(spine);
  group.add(deskBook);

  // Decorative 2-book stack
  const bookStack = new THREE.Group();
  bookStack.name = "sv2-desk-book-stack";
  bookStack.position.set(
    PROP_RESTING_ZONES.bookStack.x,
    deskY,
    nearZ + PROP_RESTING_ZONES.bookStack.zOffset,
  );

  const botBook = new THREE.Mesh(
    buildHorizontalSlabGeometry(THREE, 0.132, 0.118, 0.024, 0.004, 0.001),
    new THREE.MeshStandardMaterial({ color: 0x6f7e6c, roughness: 0.85 }),
  );
  botBook.position.y = 0.024;
  botBook.castShadow = true;
  botBook.receiveShadow = true;
  bookStack.add(botBook);

  const topBook = new THREE.Mesh(
    buildHorizontalSlabGeometry(THREE, 0.116, 0.104, 0.02, 0.004, 0.001),
    new THREE.MeshStandardMaterial({ color: 0xa66b52, roughness: 0.84 }),
  );
  topBook.position.y = 0.044;
  topBook.rotation.y = 0.14;
  topBook.castShadow = true;
  topBook.receiveShadow = true;
  bookStack.add(topBook);
  group.add(bookStack);

  // -------------------------------------------------------------------------
  // 6. Stoneware Teapot (+0.48, +0.31) paired with teacup (+0.34, +0.23)
  // -------------------------------------------------------------------------
  const teapot = new THREE.Group();
  teapot.name = "sv2-desk-teapot";
  teapot.position.set(
    PROP_RESTING_ZONES.teapot.x,
    deskY,
    nearZ + PROP_RESTING_ZONES.teapot.zOffset,
  );
  teapot.rotation.y = -2.35;

  const teapotMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    ...(teapotGlazeTex ? { map: teapotGlazeTex } : {}),
    roughness: 0.42,
    metalness: 0.04,
  });
  const potPts = [
    new THREE.Vector2(0.001, 0),
    new THREE.Vector2(0.028, 0),
    new THREE.Vector2(0.036, 0.024),
    new THREE.Vector2(0.034, 0.056),
    new THREE.Vector2(0.022, 0.072),
    new THREE.Vector2(0.001, 0.072),
  ];
  const potBody = new THREE.Mesh(new THREE.LatheGeometry(potPts, 24), teapotMat);
  potBody.castShadow = true;
  potBody.receiveShadow = true;
  teapot.add(potBody);

  const knob = new THREE.Mesh(
    new THREE.SphereGeometry(0.0075, 12, 10),
    new THREE.MeshStandardMaterial({ color: 0x5c3e2a, roughness: 0.52 }),
  );
  knob.position.y = 0.08;
  knob.castShadow = true;
  teapot.add(knob);

  const spout = new THREE.Mesh(
    new THREE.CylinderGeometry(0.0055, 0.0095, 0.036, 12),
    teapotMat,
  );
  spout.position.set(-0.032, 0.042, 0);
  spout.rotation.z = 0.88;
  spout.castShadow = true;
  teapot.add(spout);

  const potHandleCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0.029, 0.058, 0),
    new THREE.Vector3(0.047, 0.052, 0),
    new THREE.Vector3(0.046, 0.028, 0),
    new THREE.Vector3(0.031, 0.02, 0),
  ]);
  const potHandle = new THREE.Mesh(
    new THREE.TubeGeometry(potHandleCurve, 14, 0.0042, 8, false),
    teapotMat,
  );
  potHandle.castShadow = true;
  teapot.add(potHandle);

  group.add(teapot);

  // -------------------------------------------------------------------------
  // Update & Dispose
  // -------------------------------------------------------------------------
  let lastElapsed = -1;

  const update = (input: DeskActivityUpdateInput) => {
    const dt =
      lastElapsed < 0 ? 0.05 : Math.min(0.2, Math.max(0.001, input.elapsedSec - lastElapsed));
    lastElapsed = input.elapsedSec;

    const { activity, microAction, visibility, daylight, isSleeping, explicitPoses } = input;
    const laptopActive = activity === "laptop" && !isSleeping && visibility.deskPhoneVisible;
    const drawingActive =
      activity === "drawing" && !isSleeping && visibility.deskPhoneVisible && microAction === "none";
    const nightLike = daylight === "night" || daylight === "dusk";

    if (explicitPoses) {
      const lidOpen = Math.min(1, Math.max(0, explicitPoses.laptopLidOpen));
      lidGroup.rotation.x = lidClosedRad + (lidOpenRad - lidClosedRad) * lidOpen;
      laptopGroup.position.set(
        explicitPoses.laptopX,
        explicitPoses.laptopY,
        explicitPoses.laptopZ,
      );

      const screenScale = Math.min(1, Math.max(0, (lidOpen - 0.12) / 0.72));
      const baseScreen = nightLike ? 1.15 : 0.72;
      const baseLight = nightLike ? 0.55 : 0.24;
      laptopScreenMat.emissiveIntensity = isSleeping
        ? 0.02
        : 0.02 + (baseScreen - 0.02) * screenScale;
      laptopGlowLight.intensity = isSleeping ? 0 : baseLight * screenScale;

      sketchbookGroup.position.set(
        explicitPoses.sketchX,
        explicitPoses.sketchY,
        explicitPoses.sketchZ,
      );
      sketchbookGroup.rotation.y = explicitPoses.sketchYaw;
    } else {
      // Articulated laptop lid (12° closed ↔ 108° open) & slide
      // Slide closed laptop sideways during drawing so it does not occlude the sketchbook from +Z camera
      const targetLid = laptopActive ? lidOpenRad : lidClosedRad;
      const targetLaptopX = drawingActive ? laptopDrawingParkedX : laptopParkedX;
      const targetLaptopZ = laptopActive
        ? laptopActiveZ
        : drawingActive
          ? laptopDrawingParkedZ
          : laptopParkedZ;
      const targetLaptopY = drawingActive ? deskY : deskY + matThick;
      lidGroup.rotation.x = dampVal(lidGroup.rotation.x, targetLid, 5.5, dt);
      laptopGroup.position.x = dampVal(laptopGroup.position.x, targetLaptopX, 5.0, dt);
      laptopGroup.position.z = dampVal(laptopGroup.position.z, targetLaptopZ, 5.0, dt);
      laptopGroup.position.y = dampVal(laptopGroup.position.y, targetLaptopY, 6.0, dt);

      const targetScreenEmissive = laptopActive ? (nightLike ? 1.15 : 0.72) : 0.02;
      const targetLightIntensity = laptopActive ? (nightLike ? 0.55 : 0.24) : 0;
      laptopScreenMat.emissiveIntensity = dampVal(
        laptopScreenMat.emissiveIntensity,
        targetScreenEmissive,
        6.0,
        dt,
      );
      laptopGlowLight.intensity = dampVal(
        laptopGlowLight.intensity,
        targetLightIntensity,
        6.0,
        dt,
      );

      // Sketchbook slide (parked ↔ active center work zone)
      const targetSketchX = drawingActive ? sketchActiveX : sketchParkedX;
      const targetSketchZ = drawingActive ? sketchActiveZ : sketchParkedZ;
      const targetSketchY = drawingActive ? deskY + matThick : deskY;
      const targetSketchYaw = drawingActive ? -0.03 : 0.08;
      sketchbookGroup.position.x = dampVal(sketchbookGroup.position.x, targetSketchX, 5.2, dt);
      sketchbookGroup.position.z = dampVal(sketchbookGroup.position.z, targetSketchZ, 5.2, dt);
      sketchbookGroup.position.y = dampVal(sketchbookGroup.position.y, targetSketchY, 6.0, dt);
      sketchbookGroup.rotation.y = dampVal(sketchbookGroup.rotation.y, targetSketchYaw, 5.2, dt);
    }

    // Strict mutually exclusive visibility synced from resolvePropVisibilityState
    deskPencil.visible = visibility.deskPencilVisible;
    deskConsole.visible = visibility.deskConsoleVisible;
    deskBook.visible = visibility.deskBookVisible;
    deskConsoleBuilt.screenMat.emissiveIntensity = isSleeping ? 0.02 : nightLike ? 0.34 : 0.16;
  };

  const dispose = () => {
    disposeObjectTree(group, ownedTextures);
  };

  return { group, update, dispose };
}

/**
 * Build the 4 attachable hand props (`handPencil`, `handConsole`, `handBook`, `handCup`)
 * driven alongside the desk resting counterparts using `resolvePropVisibilityState`.
 */
export function buildHandActivityProps(
  THREE: typeof THREE_TYPE,
): HandActivityPropsHandle {
  const ownedTextures: THREE_TYPE.Texture[] = [];
  const trackTex = <T extends THREE_TYPE.Texture | null>(t: T): T => {
    if (t) ownedTextures.push(t);
    return t;
  };

  const consoleScreenTex = trackTex(createConsoleScreenTexture(THREE));
  const bookPageTex = trackTex(createBookPageTexture(THREE));
  const cupGlazeTex = trackTex(createStonewareGlazeTexture(THREE));

  // 1. Hand Pencil
  const handPencil = buildWoodenPencilMesh(THREE, 0.145);
  handPencil.name = "sv2-hand-pencil";

  // 2. Hand Console (with dynamic glow light)
  const handConsoleBuilt = buildHandheldConsoleMesh(THREE, consoleScreenTex);
  const handConsole = handConsoleBuilt.group;
  handConsole.name = "sv2-hand-console";
  const consoleGlowLight = new THREE.PointLight(0xaad2ff, 0.28, 0.42, 2);
  consoleGlowLight.position.set(0, 0.02, 0.06);
  handConsole.add(consoleGlowLight);

  // 3. Open Hand Book with hinged covers and animated turningLeaf
  const handBook = new THREE.Group();
  handBook.name = "sv2-hand-book";
  const coverMat = new THREE.MeshStandardMaterial({ color: 0x3f5468, roughness: 0.84 });
  const pageEdgeMat = new THREE.MeshStandardMaterial({ color: 0xf4eee2, roughness: 0.92 });
  const pageFaceMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    ...(bookPageTex ? { map: bookPageTex } : {}),
    roughness: 0.92,
    side: THREE.DoubleSide,
  });

  const leftWing = new THREE.Group();
  leftWing.rotation.z = -0.14;
  const leftCover = new THREE.Mesh(new THREE.BoxGeometry(0.128, 0.004, 0.168), coverMat);
  leftCover.position.set(-0.066, -0.004, 0);
  const leftBlock = new THREE.Mesh(new THREE.BoxGeometry(0.118, 0.011, 0.158), pageEdgeMat);
  leftBlock.position.set(-0.062, 0.003, 0);
  const leftPage = new THREE.Mesh(new THREE.PlaneGeometry(0.114, 0.154), pageFaceMat);
  leftPage.rotation.x = -Math.PI / 2;
  leftPage.position.set(-0.062, 0.0088, 0);
  leftWing.add(leftCover, leftBlock, leftPage);
  handBook.add(leftWing);

  const rightWing = new THREE.Group();
  rightWing.rotation.z = 0.14;
  const rightCover = new THREE.Mesh(new THREE.BoxGeometry(0.128, 0.004, 0.168), coverMat);
  rightCover.position.set(0.066, -0.004, 0);
  const rightBlock = new THREE.Mesh(new THREE.BoxGeometry(0.118, 0.011, 0.158), pageEdgeMat);
  rightBlock.position.set(0.062, 0.003, 0);
  const rightPage = new THREE.Mesh(new THREE.PlaneGeometry(0.114, 0.154), pageFaceMat);
  rightPage.rotation.x = -Math.PI / 2;
  rightPage.position.set(0.062, 0.0088, 0);
  rightWing.add(rightCover, rightBlock, rightPage);
  handBook.add(rightWing);

  const spineMesh = new THREE.Mesh(new THREE.BoxGeometry(0.014, 0.008, 0.168), coverMat);
  spineMesh.position.y = -0.003;
  handBook.add(spineMesh);

  // Hinged turning leaf pivoting around spine (+Z axis); hidden at rest so no spare page sticks out
  const turningLeaf = new THREE.Group();
  turningLeaf.name = "sv2-hand-book-turning-leaf";
  turningLeaf.position.set(0, 0.0095, 0);
  turningLeaf.rotation.z = 0.14;
  turningLeaf.visible = false;
  const leafPlane = new THREE.Mesh(new THREE.PlaneGeometry(0.112, 0.152), pageFaceMat);
  leafPlane.rotation.x = -Math.PI / 2;
  leafPlane.position.set(0.056, 0, 0);
  turningLeaf.add(leafPlane);
  handBook.add(turningLeaf);

  // 4. Hand Stoneware Cup (matches desk teacup silhouette)
  const handCup = new THREE.Group();
  handCup.name = "sv2-hand-cup";
  const cupPts = [
    new THREE.Vector2(0.001, 0.0),
    new THREE.Vector2(0.032, 0.0),
    new THREE.Vector2(0.036, 0.014),
    new THREE.Vector2(0.038, 0.046),
    new THREE.Vector2(0.036, 0.082),
    new THREE.Vector2(0.0345, 0.09),
    new THREE.Vector2(0.0315, 0.09),
    new THREE.Vector2(0.031, 0.016),
    new THREE.Vector2(0.001, 0.014),
  ];
  const cupMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    ...(cupGlazeTex ? { map: cupGlazeTex } : {}),
    roughness: 0.34,
    metalness: 0.04,
  });
  const cupBody = new THREE.Mesh(new THREE.LatheGeometry(cupPts, 24), cupMat);
  cupBody.castShadow = true;
  cupBody.receiveShadow = true;
  handCup.add(cupBody);

  const cupHandleCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0.034, 0.072, 0),
    new THREE.Vector3(0.054, 0.068, 0),
    new THREE.Vector3(0.057, 0.043, 0),
    new THREE.Vector3(0.05, 0.024, 0),
    new THREE.Vector3(0.033, 0.022, 0),
  ]);
  const cupHandle = new THREE.Mesh(
    new THREE.TubeGeometry(cupHandleCurve, 18, 0.005, 10, false),
    cupMat,
  );
  cupHandle.castShadow = true;
  handCup.add(cupHandle);

  const teaDisc = new THREE.Mesh(
    new THREE.CircleGeometry(0.0315, 20),
    new THREE.MeshStandardMaterial({ color: 0x3b2212, roughness: 0.16, metalness: 0.08 }),
  );
  teaDisc.rotation.x = -Math.PI / 2;
  teaDisc.position.y = 0.08;
  handCup.add(teaDisc);

  const update = (input: HandActivityUpdateInput) => {
    const nightLike = input.daylight === "night" || input.daylight === "dusk";
    const pulse = 0.92 + 0.08 * Math.sin(input.elapsedSec * 4.2);
    handConsoleBuilt.screenMat.emissiveIntensity = (nightLike ? 0.85 : 0.48) * pulse;
    consoleGlowLight.intensity = (nightLike ? 0.42 : 0.18) * pulse;

    // Articulate hardcover wings smoothly between closed (0 → ±1.50 rad) and open (1 → ±0.14 rad)
    const bookOpen = Math.min(1, Math.max(0, input.bookOpen ?? 1));
    const wingAngle = 1.5 + (0.14 - 1.5) * bookOpen;
    leftWing.rotation.z = -wingAngle;
    rightWing.rotation.z = wingAngle;

    const clamped = Math.min(1, Math.max(0, input.pageTurnPhase));
    const eased = clamped * clamped * (3 - 2 * clamped);
    turningLeaf.rotation.z = 0.14 + eased * (Math.PI - 0.28);
    turningLeaf.visible =
      bookOpen > 0.92 && input.pageTurnPhase > 0.02 && input.pageTurnPhase < 0.98;
  };

  const dispose = () => {
    disposeObjectTree(handPencil, ownedTextures);
    disposeObjectTree(handConsole, []);
    disposeObjectTree(handBook, []);
    disposeObjectTree(handCup, []);
  };

  return {
    handPencil,
    handConsole,
    handBook,
    handCup,
    turningLeaf,
    update,
    dispose,
  };
}
