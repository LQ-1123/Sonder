import type * as THREE_TYPE from "three";
import type { DaylightPhase, WeatherCondition } from "./types";

export const ROOM_BOUNDS = {
  minX: -3.2,
  maxX: 3.2,
  minZ: -1.9,
  maxZ: 5.0,
  height: 2.95,
  maxCameraDist: 3.6,
} as const;

const CAMERA_WALL_MARGIN = 0.22;
const CAMERA_FLOOR_MARGIN = 0.25;
const CAMERA_CEILING_MARGIN = 0.22;

/**
 * Clamp a camera position strictly inside the enclosed 3D study room shell
 * with safe clearance from walls, floor, and ceiling.
 */
export function clampCameraInsideRoom(
  pos: { x: number; y: number; z: number },
  footY = 0,
): { x: number; y: number; z: number } {
  const minX = ROOM_BOUNDS.minX + CAMERA_WALL_MARGIN;
  const maxX = ROOM_BOUNDS.maxX - CAMERA_WALL_MARGIN;
  const minZ = ROOM_BOUNDS.minZ + CAMERA_WALL_MARGIN;
  const maxZ = ROOM_BOUNDS.maxZ - CAMERA_WALL_MARGIN;
  const minY = footY + CAMERA_FLOOR_MARGIN;
  const maxY = footY + ROOM_BOUNDS.height - CAMERA_CEILING_MARGIN;

  return {
    x: Math.min(maxX, Math.max(minX, pos.x)),
    y: Math.min(maxY, Math.max(minY, pos.y)),
    z: Math.min(maxZ, Math.max(minZ, pos.z)),
  };
}

export interface PanoramicRoomHandle {
  group: THREE_TYPE.Group;
  update: (
    daylight: DaylightPhase,
    isSleeping: boolean,
    isWoken: boolean,
    elapsedSec: number,
    holdingPhone?: boolean,
    weather?: WeatherCondition,
  ) => void;
  dispose: () => void;
}

const PANORAMA_URLS: Record<DaylightPhase, string> = {
  dawn: "/env/room_dawn.jpg",
  day: "/env/room_day.jpg",
  dusk: "/env/room_dusk.jpg",
  night: "/env/room_night.jpg",
};

interface SkyPalette {
  top: number;
  mid: number;
  horizon: number;
  sunColor: number;
  sunStrength: number;
  starOpacity: number;
  skylineNear: number;
  skylineFar: number;
  windowLightOpacity: number;
  cloudTint: number;
  cloudOpacity: number;
}

const SKY_PALETTES: Record<DaylightPhase, SkyPalette> = {
  dawn: {
    top: 0x566c93,
    mid: 0xb99aa6,
    horizon: 0xf1bfa0,
    sunColor: 0xffd5a8,
    sunStrength: 0.55,
    starOpacity: 0.08,
    skylineNear: 0x4b4658,
    skylineFar: 0x6c6579,
    windowLightOpacity: 0.38,
    cloudTint: 0xf0d2c0,
    cloudOpacity: 0.38,
  },
  day: {
    top: 0x6fa1cf,
    mid: 0xaecbe4,
    horizon: 0xe6ecf0,
    sunColor: 0xfff8e6,
    sunStrength: 0.42,
    starOpacity: 0.0,
    skylineNear: 0x7c8e9e,
    skylineFar: 0x9faeba,
    windowLightOpacity: 0.0,
    cloudTint: 0xffffff,
    cloudOpacity: 0.44,
  },
  dusk: {
    top: 0x2e2e52,
    mid: 0x895c68,
    horizon: 0xe79867,
    sunColor: 0xffae73,
    sunStrength: 0.65,
    starOpacity: 0.25,
    skylineNear: 0x2b2938,
    skylineFar: 0x473f52,
    windowLightOpacity: 0.78,
    cloudTint: 0xdc9f84,
    cloudOpacity: 0.34,
  },
  night: {
    top: 0x0c1224,
    mid: 0x18223d,
    horizon: 0x2a3554,
    sunColor: 0xdce6fa,
    sunStrength: 0.14,
    starOpacity: 0.92,
    skylineNear: 0x121624,
    skylineFar: 0x1c2336,
    windowLightOpacity: 0.94,
    cloudTint: 0x2c3754,
    cloudOpacity: 0.24,
  },
};

const EXTERIOR_SKY_VERT = /* glsl */ `
  varying vec2 vUv;
  varying vec3 vWorldPos;
  void main() {
    vUv = uv;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const EXTERIOR_SKY_FRAG = /* glsl */ `
  uniform vec3 uTop;
  uniform vec3 uMid;
  uniform vec3 uHorizon;
  uniform vec3 uSunColor;
  uniform float uSunStrength;
  uniform float uStarOpacity;
  uniform vec3 uCloudTint;
  uniform float uCloudOpacity;
  uniform float uTime;
  uniform float uWeatherDim;
  uniform float uHorizonY;
  varying vec2 vUv;
  varying vec3 vWorldPos;

  float hash21(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
  }

  float noise2(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    float a = hash21(i);
    float b = hash21(i + vec2(1.0, 0.0));
    float c = hash21(i + vec2(0.0, 1.0));
    float d = hash21(i + vec2(1.0, 1.0));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
  }

  float fbm(vec2 p) {
    float v = 0.0;
    float a = 0.5;
    for (int i = 0; i < 4; i++) {
      v += a * noise2(p);
      p = p * 2.02 + vec2(17.1, 31.7);
      a *= 0.5;
    }
    return v;
  }

  void main() {
    float h = clamp((vWorldPos.y - (uHorizonY - 0.55)) / 3.05, 0.0, 1.0);
    vec3 col = mix(uHorizon, uMid, smoothstep(0.0, 0.42, h));
    col = mix(col, uTop, smoothstep(0.38, 0.95, h));

    // Soft low sun / moon glow
    vec2 sunUv = vec2(vUv.x - 0.34, h - 0.22);
    float sunDist = length(sunUv * vec2(1.9, 1.0));
    float sunGlow = exp(-sunDist * 5.2) * uSunStrength * uWeatherDim;
    float sunDisc = smoothstep(0.085, 0.055, sunDist) * uSunStrength * 0.55 * uWeatherDim;
    col += uSunColor * (sunGlow + sunDisc);

    // Subtle procedural stars at dusk/night
    if (uStarOpacity > 0.01 && h > 0.24) {
      vec2 starGrid = floor(vec2(vUv.x * 110.0, h * 48.0));
      float r = hash21(starGrid);
      if (r > 0.987) {
        vec2 cellUv = fract(vec2(vUv.x * 110.0, h * 48.0)) - 0.5;
        float dotGlow = smoothstep(0.32, 0.02, length(cellUv));
        float twinkle = 0.65 + 0.35 * sin(uTime * 1.8 + r * 97.0);
        col += vec3(0.92, 0.95, 1.0) * dotGlow * twinkle * uStarOpacity * smoothstep(0.24, 0.55, h);
      }
    }

    // Soft drifting cloud bands
    if (uCloudOpacity > 0.01) {
      vec2 cUv = vec2(vUv.x * 6.5 + uTime * 0.006, h * 3.8);
      float n = fbm(cUv);
      float mask = smoothstep(0.46, 0.78, n) * smoothstep(0.06, 0.28, h) * smoothstep(0.98, 0.62, h);
      col = mix(col, uCloudTint * uWeatherDim, mask * uCloudOpacity);
    }

    col *= mix(0.62, 1.0, uWeatherDim);
    gl_FragColor = vec4(col, 1.0);
  }
`;

interface TexturePair {
  map: THREE_TYPE.CanvasTexture | null;
  bumpMap: THREE_TYPE.CanvasTexture | null;
}

function makeSeededRand(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0xffffffff;
  };
}

function buildOakFloorTextures(THREE: typeof THREE_TYPE): TexturePair {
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

  const rand = makeSeededRand(4011);
  const plankRows = 8;
  const plankH = size / plankRows;
  const tones = [
    [182, 146, 108],
    [170, 134, 98],
    [190, 156, 118],
    [164, 128, 92],
    [176, 140, 104],
  ];

  bctx.fillStyle = "#888888";
  bctx.fillRect(0, 0, size, size);

  for (let row = 0; row < plankRows; row += 1) {
    const y0 = row * plankH;
    const jointOffset = Math.floor(((row * 173 + 64) % size));
    const splits = [0, jointOffset, size].sort((a, b) => a - b);

    for (let s = 0; s < splits.length - 1; s += 1) {
      const x0 = splits[s];
      const w = splits[s + 1] - x0;
      const base = tones[Math.floor(rand() * tones.length)];
      const shade = 0.94 + rand() * 0.12;
      cctx.fillStyle = `rgb(${Math.round(base[0] * shade)}, ${Math.round(base[1] * shade)}, ${Math.round(base[2] * shade)})`;
      cctx.fillRect(x0, y0, w, plankH);

      // Subtle warm oak grain lines along plank length
      for (let g = 0; g < 18; g += 1) {
        const gy = y0 + rand() * plankH;
        const dark = rand() > 0.45;
        cctx.strokeStyle = dark
          ? `rgba(92, 62, 36, ${0.06 + rand() * 0.09})`
          : `rgba(225, 194, 152, ${0.05 + rand() * 0.07})`;
        cctx.lineWidth = 0.8 + rand() * 1.4;
        cctx.beginPath();
        cctx.moveTo(x0, gy);
        cctx.bezierCurveTo(
          x0 + w * 0.33,
          gy + (rand() - 0.5) * 4.5,
          x0 + w * 0.66,
          gy + (rand() - 0.5) * 4.5,
          x0 + w,
          gy + (rand() - 0.5) * 2.5,
        );
        cctx.stroke();

        bctx.strokeStyle = dark ? "rgba(96,96,96,0.22)" : "rgba(164,164,164,0.16)";
        bctx.lineWidth = 1;
        bctx.beginPath();
        bctx.moveTo(x0, gy);
        bctx.lineTo(x0 + w, gy);
        bctx.stroke();
      }
    }

    // Horizontal plank seam groove
    cctx.fillStyle = "rgba(68, 45, 28, 0.55)";
    cctx.fillRect(0, y0, size, 2);
    bctx.fillStyle = "#363636";
    bctx.fillRect(0, y0, size, 2.5);

    // End joint seam
    if (jointOffset > 4 && jointOffset < size - 4) {
      cctx.fillStyle = "rgba(68, 45, 28, 0.48)";
      cctx.fillRect(jointOffset, y0, 2, plankH);
      bctx.fillStyle = "#3c3c3c";
      bctx.fillRect(jointOffset, y0, 2.2, plankH);
    }
  }

  const map = new THREE.CanvasTexture(colCanvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(3.5, 4.0);
  map.anisotropy = 4;

  const bumpMap = new THREE.CanvasTexture(bumpCanvas);
  bumpMap.wrapS = THREE.RepeatWrapping;
  bumpMap.wrapT = THREE.RepeatWrapping;
  bumpMap.repeat.set(3.5, 4.0);

  return { map, bumpMap };
}

function buildWovenRugTextures(THREE: typeof THREE_TYPE): TexturePair {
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

  // Soft oatmeal linen base
  cctx.fillStyle = "#ddd3c3";
  cctx.fillRect(0, 0, size, size);
  bctx.fillStyle = "#7a7a7a";
  bctx.fillRect(0, 0, size, size);

  const rand = makeSeededRand(7022);
  // Warp & weft woven fiber pattern
  for (let y = 0; y < size; y += 4) {
    const tone = Math.round(212 + (rand() - 0.5) * 16);
    cctx.fillStyle = `rgba(${tone}, ${tone - 10}, ${tone - 26}, 0.36)`;
    cctx.fillRect(0, y, size, 2);
    bctx.fillStyle = y % 8 === 0 ? "rgba(182,182,182,0.45)" : "rgba(88,88,88,0.35)";
    bctx.fillRect(0, y, size, 2);
  }
  for (let x = 0; x < size; x += 6) {
    const dark = x % 12 === 0;
    cctx.fillStyle = dark ? "rgba(148, 134, 114, 0.16)" : "rgba(244, 238, 228, 0.22)";
    cctx.fillRect(x, 0, 2, size);
    bctx.fillStyle = dark ? "rgba(92,92,92,0.32)" : "rgba(176,176,176,0.32)";
    bctx.fillRect(x, 0, 2, size);
  }

  // Restrained geometric double border frame
  cctx.strokeStyle = "rgba(128, 92, 72, 0.44)";
  cctx.lineWidth = 10;
  cctx.strokeRect(24, 24, size - 48, size - 48);

  cctx.strokeStyle = "rgba(92, 102, 108, 0.30)";
  cctx.lineWidth = 3;
  cctx.strokeRect(42, 42, size - 84, size - 84);

  // Subtle woven diamond inner motif along short edges
  cctx.fillStyle = "rgba(128, 92, 72, 0.22)";
  for (let i = 0; i < 9; i += 1) {
    const cx = 86 + i * 42;
    for (const cy of [62, size - 62]) {
      cctx.beginPath();
      cctx.moveTo(cx, cy - 5);
      cctx.lineTo(cx + 6, cy);
      cctx.lineTo(cx, cy + 5);
      cctx.lineTo(cx - 6, cy);
      cctx.closePath();
      cctx.fill();
    }
  }

  const map = new THREE.CanvasTexture(colCanvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 4;

  const bumpMap = new THREE.CanvasTexture(bumpCanvas);
  return { map, bumpMap };
}

function buildPlasterWallTextures(THREE: typeof THREE_TYPE): TexturePair {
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

  cctx.fillStyle = "#eae2d5";
  cctx.fillRect(0, 0, size, size);
  bctx.fillStyle = "#808080";
  bctx.fillRect(0, 0, size, size);

  const rand = makeSeededRand(9033);
  for (let i = 0; i < 420; i += 1) {
    const x = rand() * size;
    const y = rand() * size;
    const r = 4 + rand() * 18;
    const warm = rand() > 0.5;
    cctx.fillStyle = warm ? "rgba(255, 249, 238, 0.08)" : "rgba(182, 168, 150, 0.06)";
    cctx.beginPath();
    cctx.arc(x, y, r, 0, Math.PI * 2);
    cctx.fill();

    const bv = Math.round(112 + rand() * 34);
    bctx.fillStyle = `rgba(${bv},${bv},${bv},0.22)`;
    bctx.beginPath();
    bctx.arc(x, y, r * 0.45, 0, Math.PI * 2);
    bctx.fill();
  }

  const map = new THREE.CanvasTexture(colCanvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(2.5, 1.8);

  const bumpMap = new THREE.CanvasTexture(bumpCanvas);
  bumpMap.wrapS = THREE.RepeatWrapping;
  bumpMap.wrapT = THREE.RepeatWrapping;
  bumpMap.repeat.set(2.5, 1.8);

  return { map, bumpMap };
}

function buildLinenCurtainTexture(THREE: typeof THREE_TYPE): THREE_TYPE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const size = 128;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  ctx.fillStyle = "#f4eee3";
  ctx.fillRect(0, 0, size, size);
  for (let i = 0; i < size; i += 4) {
    ctx.fillStyle = i % 8 === 0 ? "rgba(205, 194, 178, 0.22)" : "rgba(255, 252, 246, 0.25)";
    ctx.fillRect(0, i, size, 1.5);
    ctx.fillRect(i, 0, 1.5, size);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(2, 5);
  return tex;
}

function buildWallArtTexture(
  THREE: typeof THREE_TYPE,
  variant: 0 | 1 | 2,
): THREE_TYPE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const w = 256;
  const h = 320;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  // Off-white archival paper background
  ctx.fillStyle = "#f3eee5";
  ctx.fillRect(0, 0, w, h);

  if (variant === 0) {
    // Muted warm sun + soft rolling hills
    ctx.fillStyle = "#dfcbb2";
    ctx.fillRect(28, 30, w - 56, h - 60);
    ctx.fillStyle = "#c97d5d";
    ctx.beginPath();
    ctx.arc(w * 0.56, h * 0.42, 42, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#6e8274";
    ctx.beginPath();
    ctx.moveTo(28, h - 30);
    ctx.lineTo(28, h * 0.68);
    ctx.quadraticCurveTo(w * 0.48, h * 0.5, w - 28, h * 0.72);
    ctx.lineTo(w - 28, h - 30);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = "#485958";
    ctx.beginPath();
    ctx.moveTo(28, h - 30);
    ctx.lineTo(28, h * 0.78);
    ctx.quadraticCurveTo(w * 0.62, h * 0.68, w - 28, h * 0.64);
    ctx.lineTo(w - 28, h - 30);
    ctx.closePath();
    ctx.fill();
  } else if (variant === 1) {
    // Minimalist architectural arches
    ctx.fillStyle = "#e6dfd4";
    ctx.fillRect(28, 30, w - 56, h - 60);
    ctx.fillStyle = "#5c6d78";
    ctx.beginPath();
    ctx.arc(w * 0.44, h * 0.54, 62, Math.PI, 0);
    ctx.lineTo(w * 0.44 + 62, h - 42);
    ctx.lineTo(w * 0.44 - 62, h - 42);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = "#b8795b";
    ctx.beginPath();
    ctx.arc(w * 0.62, h * 0.6, 40, Math.PI, 0);
    ctx.lineTo(w * 0.62 + 40, h - 42);
    ctx.lineTo(w * 0.62 - 40, h - 42);
    ctx.closePath();
    ctx.fill();
  } else {
    // Botanical sprig silhouette
    ctx.fillStyle = "#eae5dc";
    ctx.fillRect(28, 30, w - 56, h - 60);
    ctx.strokeStyle = "#4f5e52";
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(w * 0.5, h - 54);
    ctx.quadraticCurveTo(w * 0.46, h * 0.5, w * 0.54, 68);
    ctx.stroke();
    ctx.fillStyle = "#6c806c";
    const leaves = [
      [0.48, 0.72, -0.55],
      [0.52, 0.62, 0.55],
      [0.47, 0.5, -0.45],
      [0.53, 0.4, 0.5],
      [0.5, 0.28, -0.3],
    ];
    for (const [lx, ly, rot] of leaves) {
      ctx.save();
      ctx.translate(w * lx, h * ly);
      ctx.rotate(rot);
      ctx.beginPath();
      ctx.ellipse(rot > 0 ? 18 : -18, 0, 22, 9, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function buildContactAoTexture(THREE: typeof THREE_TYPE): THREE_TYPE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const size = 128;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const half = size * 0.5;
  const grad = ctx.createRadialGradient(half, half, 4, half, half, half);
  grad.addColorStop(0.0, "rgba(26, 18, 14, 0.40)");
  grad.addColorStop(0.36, "rgba(28, 20, 15, 0.22)");
  grad.addColorStop(0.7, "rgba(28, 20, 15, 0.06)");
  grad.addColorStop(1.0, "rgba(28, 20, 15, 0.0)");

  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);

  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

function buildPrecipTexture(
  THREE: typeof THREE_TYPE,
  kind: "rain" | "snow",
): THREE_TYPE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const size = 64;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const half = size * 0.5;
  if (kind === "snow") {
    const grad = ctx.createRadialGradient(half, half, 1, half, half, half * 0.85);
    grad.addColorStop(0, "rgba(255,255,255,0.95)");
    grad.addColorStop(0.45, "rgba(235,244,255,0.55)");
    grad.addColorStop(1, "rgba(235,244,255,0.0)");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
  } else {
    const grad = ctx.createLinearGradient(half, 4, half, size - 4);
    grad.addColorStop(0, "rgba(210,228,248,0.0)");
    grad.addColorStop(0.3, "rgba(210,228,248,0.85)");
    grad.addColorStop(0.75, "rgba(220,236,252,0.7)");
    grad.addColorStop(1, "rgba(210,228,248,0.0)");
    ctx.fillStyle = grad;
    ctx.fillRect(half - 3, 4, 6, size - 8);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

function buildBeveledRugGeometry(
  THREE: typeof THREE_TYPE,
  width: number,
  depth: number,
  totalHeight: number,
  cornerRadius: number,
  bevel: number,
): THREE_TYPE.BufferGeometry {
  const coreH = Math.max(0.001, totalHeight - bevel * 2);
  const hw = Math.max(0.01, width - bevel * 2) * 0.5;
  const hh = Math.max(0.01, depth - bevel * 2) * 0.5;
  const r = Math.min(Math.max(0.002, cornerRadius - bevel), hw * 0.9, hh * 0.9);

  const shape = new THREE.Shape();
  shape.moveTo(-hw + r, -hh);
  shape.lineTo(hw - r, -hh);
  shape.quadraticCurveTo(hw, -hh, hw, -hh + r);
  shape.lineTo(hw, hh - r);
  shape.quadraticCurveTo(hw, hh, hw - r, hh);
  shape.lineTo(-hw + r, hh);
  shape.quadraticCurveTo(-hw, hh, -hw, hh - r);
  shape.lineTo(-hw, -hh + r);
  shape.quadraticCurveTo(-hw, -hh, -hw + r, -hh);

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: coreH,
    bevelEnabled: bevel > 0,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelSegments: 2,
    curveSegments: 8,
  });
  geo.rotateX(-Math.PI / 2);
  geo.center();

  // Normalize planar UVs across rug footprint so woven border maps cleanly edge-to-edge
  const posAttr = geo.getAttribute("position") as THREE_TYPE.BufferAttribute;
  const uvAttr = geo.getAttribute("uv") as THREE_TYPE.BufferAttribute;
  for (let i = 0; i < posAttr.count; i += 1) {
    const u = Math.min(1, Math.max(0, posAttr.getX(i) / width + 0.5));
    const v = Math.min(1, Math.max(0, posAttr.getZ(i) / depth + 0.5));
    uvAttr.setXY(i, u, v);
  }
  uvAttr.needsUpdate = true;
  geo.computeVertexNormals();
  return geo;
}

function buildPottedPlant(
  THREE: typeof THREE_TYPE,
  potRadius: number,
  potHeight: number,
  leafCount: number,
  leafScale: number,
  potColor: number,
): THREE_TYPE.Group {
  const plant = new THREE.Group();
  const potMat = new THREE.MeshStandardMaterial({
    color: potColor,
    roughness: 0.78,
    metalness: 0.02,
  });
  const potGeo = new THREE.CylinderGeometry(potRadius, potRadius * 0.76, potHeight, 20);
  const pot = new THREE.Mesh(potGeo, potMat);
  pot.position.y = potHeight * 0.5;
  pot.castShadow = true;
  pot.receiveShadow = true;
  plant.add(pot);

  const rim = new THREE.Mesh(
    new THREE.TorusGeometry(potRadius * 0.98, potRadius * 0.08, 8, 20),
    potMat,
  );
  rim.rotation.x = Math.PI / 2;
  rim.position.y = potHeight;
  plant.add(rim);

  const soilMat = new THREE.MeshStandardMaterial({ color: 0x3b2f26, roughness: 0.96 });
  const soil = new THREE.Mesh(new THREE.CircleGeometry(potRadius * 0.9, 16), soilMat);
  soil.rotation.x = -Math.PI / 2;
  soil.position.y = potHeight - 0.008;
  plant.add(soil);

  const stemMat = new THREE.MeshStandardMaterial({ color: 0x4b5c3e, roughness: 0.88 });
  const leafPalette = [0x4c6b4d, 0x5d7d57, 0x3f5b44];
  const leafMats = leafPalette.map(
    (c) =>
      new THREE.MeshStandardMaterial({
        color: c,
        roughness: 0.72,
        metalness: 0.02,
        side: THREE.DoubleSide,
      }),
  );

  for (let i = 0; i < leafCount; i += 1) {
    const angle = (i / leafCount) * Math.PI * 2 + (i % 2) * 0.25;
    const h = leafScale * (0.65 + (i % 3) * 0.22);
    const tilt = 0.28 + (i % 3) * 0.16;

    const stemPivot = new THREE.Group();
    stemPivot.position.y = potHeight - 0.01;
    stemPivot.rotation.y = angle;

    const stem = new THREE.Mesh(
      new THREE.CylinderGeometry(0.004 * leafScale * 2.5, 0.006 * leafScale * 2.5, h, 6),
      stemMat,
    );
    stem.position.set(Math.sin(tilt) * h * 0.45, Math.cos(tilt) * h * 0.45, 0);
    stem.rotation.z = -tilt;
    stem.castShadow = true;
    stemPivot.add(stem);

    const bladeGeo = new THREE.SphereGeometry(0.055 * leafScale * 2.4, 8, 6);
    bladeGeo.scale(1.25, 0.16, 0.68);
    const blade = new THREE.Mesh(bladeGeo, leafMats[i % leafMats.length]);
    blade.position.set(Math.sin(tilt) * h * 0.92, Math.cos(tilt) * h * 0.92, 0);
    blade.rotation.z = -tilt * 1.15;
    blade.castShadow = true;
    stemPivot.add(blade);

    plant.add(stemPivot);
  }
  return plant;
}

/**
 * Build an enclosed real 3D study room shell (oak plank floor, woven beveled rug,
 * matte warm plaster walls with baseboards, 4-segment recessed window back wall,
 * swaying translucent linen curtains, exterior sky/skyline/night-lights/precipitation,
 * restrained left/right decor, and subtle dust motes) while keeping async
 * `room_*.jpg` loading strictly for `PMREMGenerator` -> `scene.environment` reflections.
 */
export function buildPanoramaEnvironment(
  THREE: typeof THREE_TYPE,
  renderer: THREE_TYPE.WebGLRenderer,
  scene: THREE_TYPE.Scene,
  footY = 0,
  initialPhase: DaylightPhase = "day",
  horizonY = footY + 1.08,
): PanoramicRoomHandle {
  const group = new THREE.Group();
  group.name = "sv2-study-room-environment";

  let disposed = false;
  const texturesToDispose: THREE_TYPE.Texture[] = [];
  const trackTex = <T extends THREE_TYPE.Texture | null>(tex: T): T => {
    if (tex) texturesToDispose.push(tex);
    return tex;
  };

  const roomW = ROOM_BOUNDS.maxX - ROOM_BOUNDS.minX; // 6.4m
  const roomD = ROOM_BOUNDS.maxZ - ROOM_BOUNDS.minZ; // 6.9m
  const roomH = ROOM_BOUNDS.height; // 2.95m
  const roomCenterZ = (ROOM_BOUNDS.minZ + ROOM_BOUNDS.maxZ) * 0.5; // 1.55m
  const backZ = ROOM_BOUNDS.minZ; // -1.90m
  const frontZ = ROOM_BOUNDS.maxZ; // 5.00m
  const wallDepth = 0.22;

  // Shared materials
  const oakTex = buildOakFloorTextures(THREE);
  trackTex(oakTex.map);
  trackTex(oakTex.bumpMap);
  const floorMat = new THREE.MeshStandardMaterial({
    color: oakTex.map ? 0xffffff : 0xa9825c,
    ...(oakTex.map ? { map: oakTex.map } : {}),
    ...(oakTex.bumpMap ? { bumpMap: oakTex.bumpMap, bumpScale: 0.008 } : {}),
    roughness: 0.78,
    metalness: 0.02,
  });

  const rugTex = buildWovenRugTextures(THREE);
  trackTex(rugTex.map);
  trackTex(rugTex.bumpMap);
  const rugMat = new THREE.MeshStandardMaterial({
    color: rugTex.map ? 0xffffff : 0xdad0be,
    ...(rugTex.map ? { map: rugTex.map } : {}),
    ...(rugTex.bumpMap ? { bumpMap: rugTex.bumpMap, bumpScale: 0.009 } : {}),
    roughness: 0.96,
    metalness: 0.0,
  });

  const plasterTex = buildPlasterWallTextures(THREE);
  trackTex(plasterTex.map);
  trackTex(plasterTex.bumpMap);
  const wallMat = new THREE.MeshStandardMaterial({
    color: plasterTex.map ? 0xffffff : 0xe9e1d5,
    ...(plasterTex.map ? { map: plasterTex.map } : {}),
    ...(plasterTex.bumpMap ? { bumpMap: plasterTex.bumpMap, bumpScale: 0.004 } : {}),
    roughness: 0.93,
    metalness: 0.0,
  });

  const ceilingMat = new THREE.MeshStandardMaterial({
    color: 0xf1ebe0,
    roughness: 0.96,
    metalness: 0.0,
  });

  const walnutMat = new THREE.MeshStandardMaterial({
    color: 0x5d3f2c,
    roughness: 0.62,
    metalness: 0.04,
  });

  const baseboardMat = new THREE.MeshStandardMaterial({
    color: 0x73523a,
    roughness: 0.68,
    metalness: 0.03,
  });

  const brassMat = new THREE.MeshStandardMaterial({
    color: 0xc29e63,
    roughness: 0.34,
    metalness: 0.82,
  });

  // 1. Warm Oak Plank Floor (top flush at footY, receives PCF soft shadows)
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(roomW + 0.08, roomD + 0.08), floorMat);
  floor.name = "sv2-room-floor";
  floor.rotation.x = -Math.PI / 2;
  floor.position.set(0, footY, roomCenterZ);
  floor.receiveShadow = true;
  group.add(floor);

  // 2. Woven Beveled Area Rug (2.20m x 1.80m x 0.006m centered at (0, footY + 0.003, 0.30))
  const rugGeo = buildBeveledRugGeometry(THREE, 2.2, 1.8, 0.006, 0.055, 0.0018);
  const rug = new THREE.Mesh(rugGeo, rugMat);
  rug.name = "sv2-room-rug";
  rug.position.set(0, footY + 0.003, 0.3);
  rug.receiveShadow = true;
  rug.castShadow = false;
  rug.renderOrder = 0;
  group.add(rug);

  // 3. Shadow Receiver Floor & Soft Character Shoe Contact AO Disc (layered cleanly: 0.0068 / 0.0069 < Task 5's 0.0072)
  const shadowFloorMat = new THREE.ShadowMaterial({
    color: 0x241a14,
    opacity: 0.16,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  const shadowFloor = new THREE.Mesh(new THREE.PlaneGeometry(roomW - 0.12, roomD - 0.12), shadowFloorMat);
  shadowFloor.name = "sv2-room-shadow-floor";
  shadowFloor.rotation.x = -Math.PI / 2;
  shadowFloor.position.set(0, footY + 0.0068, roomCenterZ);
  shadowFloor.receiveShadow = true;
  shadowFloor.renderOrder = 1;
  group.add(shadowFloor);

  const aoTex = trackTex(buildContactAoTexture(THREE));
  const aoMat = new THREE.MeshBasicMaterial({
    ...(aoTex ? { map: aoTex } : {}),
    color: 0xffffff,
    transparent: true,
    opacity: 0.42,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  const aoDisc = new THREE.Mesh(new THREE.CircleGeometry(0.58, 36), aoMat);
  aoDisc.name = "sv2-room-shoe-ao";
  aoDisc.rotation.x = -Math.PI / 2;
  aoDisc.position.set(0, footY + 0.0069, 0.16);
  aoDisc.renderOrder = 2;
  group.add(aoDisc);

  // 4. Enclosed Plaster Walls & Ceiling
  const leftWall = new THREE.Mesh(new THREE.PlaneGeometry(roomD + 0.08, roomH + 0.04), wallMat);
  leftWall.name = "sv2-room-wall-left";
  leftWall.rotation.y = Math.PI / 2;
  leftWall.position.set(ROOM_BOUNDS.minX, footY + roomH * 0.5, roomCenterZ);
  leftWall.receiveShadow = true;
  group.add(leftWall);

  const rightWall = new THREE.Mesh(new THREE.PlaneGeometry(roomD + 0.08, roomH + 0.04), wallMat);
  rightWall.name = "sv2-room-wall-right";
  rightWall.rotation.y = -Math.PI / 2;
  rightWall.position.set(ROOM_BOUNDS.maxX, footY + roomH * 0.5, roomCenterZ);
  rightWall.receiveShadow = true;
  group.add(rightWall);

  const frontWall = new THREE.Mesh(new THREE.PlaneGeometry(roomW + 0.08, roomH + 0.04), wallMat);
  frontWall.name = "sv2-room-wall-front";
  frontWall.rotation.y = Math.PI;
  frontWall.position.set(0, footY + roomH * 0.5, frontZ);
  frontWall.receiveShadow = true;
  group.add(frontWall);

  const ceiling = new THREE.Mesh(new THREE.PlaneGeometry(roomW + 0.12, roomD + 0.12), ceilingMat);
  ceiling.name = "sv2-room-ceiling";
  ceiling.rotation.x = Math.PI / 2;
  ceiling.position.set(0, footY + roomH, roomCenterZ);
  group.add(ceiling);

  // Baseboards & crown molding
  const baseH = 0.11;
  const baseD = 0.022;
  const baseBack = new THREE.Mesh(new THREE.BoxGeometry(roomW, baseH, baseD), baseboardMat);
  baseBack.position.set(0, footY + baseH * 0.5, backZ + baseD * 0.5);
  baseBack.receiveShadow = true;
  const baseFront = new THREE.Mesh(new THREE.BoxGeometry(roomW, baseH, baseD), baseboardMat);
  baseFront.position.set(0, footY + baseH * 0.5, frontZ - baseD * 0.5);
  const baseLeft = new THREE.Mesh(new THREE.BoxGeometry(baseD, baseH, roomD), baseboardMat);
  baseLeft.position.set(ROOM_BOUNDS.minX + baseD * 0.5, footY + baseH * 0.5, roomCenterZ);
  baseLeft.receiveShadow = true;
  const baseRight = new THREE.Mesh(new THREE.BoxGeometry(baseD, baseH, roomD), baseboardMat);
  baseRight.position.set(ROOM_BOUNDS.maxX - baseD * 0.5, footY + baseH * 0.5, roomCenterZ);
  baseRight.receiveShadow = true;
  group.add(baseBack, baseFront, baseLeft, baseRight);

  const crownH = 0.05;
  const crownD = 0.04;
  const crownBack = new THREE.Mesh(new THREE.BoxGeometry(roomW, crownH, crownD), ceilingMat);
  crownBack.position.set(0, footY + roomH - crownH * 0.5, backZ + crownD * 0.5);
  const crownLeft = new THREE.Mesh(new THREE.BoxGeometry(crownD, crownH, roomD), ceilingMat);
  crownLeft.position.set(ROOM_BOUNDS.minX + crownD * 0.5, footY + roomH - crownH * 0.5, roomCenterZ);
  const crownRight = new THREE.Mesh(new THREE.BoxGeometry(crownD, crownH, roomD), ceilingMat);
  crownRight.position.set(ROOM_BOUNDS.maxX - crownD * 0.5, footY + roomH - crownH * 0.5, roomCenterZ);
  const crownFront = new THREE.Mesh(new THREE.BoxGeometry(roomW, crownH, crownD), ceilingMat);
  crownFront.position.set(0, footY + roomH - crownH * 0.5, frontZ - crownD * 0.5);
  group.add(crownBack, crownLeft, crownRight, crownFront);

  // 5. Four-segment Recessed Back Wall at z = -1.90 framing 2.20m x 1.55m window (sill at footY + 0.72)
  const winW = 2.2;
  const winH = 1.55;
  const winBottom = footY + 0.72;
  const winTop = winBottom + winH; // footY + 2.27
  const winHalfW = winW * 0.5; // 1.10
  const sideSegW = ROOM_BOUNDS.maxX - winHalfW; // 2.10
  const topSegH = footY + roomH - winTop; // 0.68
  const backWallCenterZ = backZ - wallDepth * 0.5;

  const backWallGroup = new THREE.Group();
  backWallGroup.name = "sv2-room-back-wall";

  const backLeft = new THREE.Mesh(new THREE.BoxGeometry(sideSegW, roomH, wallDepth), wallMat);
  backLeft.position.set(-(winHalfW + sideSegW * 0.5), footY + roomH * 0.5, backWallCenterZ);
  backLeft.receiveShadow = true;

  const backRight = new THREE.Mesh(new THREE.BoxGeometry(sideSegW, roomH, wallDepth), wallMat);
  backRight.position.set(winHalfW + sideSegW * 0.5, footY + roomH * 0.5, backWallCenterZ);
  backRight.receiveShadow = true;

  const backBottom = new THREE.Mesh(new THREE.BoxGeometry(winW, 0.72, wallDepth), wallMat);
  backBottom.position.set(0, footY + 0.36, backWallCenterZ);
  backBottom.receiveShadow = true;

  const backTop = new THREE.Mesh(new THREE.BoxGeometry(winW, topSegH, wallDepth), wallMat);
  backTop.position.set(0, winTop + topSegH * 0.5, backWallCenterZ);
  backTop.receiveShadow = true;

  backWallGroup.add(backLeft, backRight, backBottom, backTop);
  group.add(backWallGroup);

  // 6. Walnut Window Casing, Cross Mullions, Glass, Sill Plant & Swaying Linen Curtains
  const windowGroup = new THREE.Group();
  windowGroup.name = "sv2-room-window";

  const casingThick = 0.055;
  const casingDepth = wallDepth + 0.02;
  const casingLeft = new THREE.Mesh(new THREE.BoxGeometry(casingThick, winH + casingThick * 2, casingDepth), walnutMat);
  casingLeft.position.set(-winHalfW - casingThick * 0.5, (winBottom + winTop) * 0.5, backWallCenterZ + 0.006);
  const casingRight = new THREE.Mesh(new THREE.BoxGeometry(casingThick, winH + casingThick * 2, casingDepth), walnutMat);
  casingRight.position.set(winHalfW + casingThick * 0.5, (winBottom + winTop) * 0.5, backWallCenterZ + 0.006);
  const casingTop = new THREE.Mesh(new THREE.BoxGeometry(winW + casingThick * 2, casingThick, casingDepth), walnutMat);
  casingTop.position.set(0, winTop + casingThick * 0.5, backWallCenterZ + 0.006);
  const casingBottom = new THREE.Mesh(new THREE.BoxGeometry(winW + 0.22, 0.036, wallDepth + 0.08), walnutMat);
  casingBottom.position.set(0, winBottom + 0.004, backWallCenterZ + 0.032);
  casingBottom.receiveShadow = true;
  casingBottom.castShadow = true;
  windowGroup.add(casingLeft, casingRight, casingTop, casingBottom);

  // Inner sash frame + cross mullions
  const sashZ = backZ - wallDepth + 0.055;
  const mullionV = new THREE.Mesh(new THREE.BoxGeometry(0.036, winH, 0.042), walnutMat);
  mullionV.position.set(0, (winBottom + winTop) * 0.5, sashZ);
  mullionV.castShadow = true;
  const mullionH = new THREE.Mesh(new THREE.BoxGeometry(winW, 0.032, 0.042), walnutMat);
  mullionH.position.set(0, winBottom + 0.94, sashZ);
  mullionH.castShadow = true;
  windowGroup.add(mullionV, mullionH);

  // Subtle reflective window glass
  const glassMat = new THREE.MeshStandardMaterial({
    color: 0xdce8f4,
    transparent: true,
    opacity: 0.08,
    roughness: 0.08,
    metalness: 0.12,
    depthWrite: false,
  });
  const glassPane = new THREE.Mesh(new THREE.PlaneGeometry(winW, winH), glassMat);
  glassPane.position.set(0, (winBottom + winTop) * 0.5, sashZ - 0.018);
  windowGroup.add(glassPane);

  // Small window sill potted plant & ceramic bud vase
  const sillPlant = buildPottedPlant(THREE, 0.068, 0.095, 7, 0.16, 0xc4b7a6);
  sillPlant.position.set(-0.78, winBottom + 0.022, backZ - 0.055);
  windowGroup.add(sillPlant);

  const budVaseMat = new THREE.MeshStandardMaterial({
    color: 0xd9cfc2,
    roughness: 0.42,
    metalness: 0.05,
  });
  const budVasePts = [
    new THREE.Vector2(0.026, 0),
    new THREE.Vector2(0.04, 0.038),
    new THREE.Vector2(0.036, 0.085),
    new THREE.Vector2(0.018, 0.125),
    new THREE.Vector2(0.022, 0.145),
  ];
  const budVase = new THREE.Mesh(new THREE.LatheGeometry(budVasePts, 16), budVaseMat);
  budVase.position.set(0.76, winBottom + 0.022, backZ - 0.06);
  budVase.castShadow = true;
  windowGroup.add(budVase);

  // Curtain rod + translucent linen curtains
  const rodY = winTop + 0.12;
  const rodZ = backZ + 0.085;
  const rod = new THREE.Mesh(new THREE.CylinderGeometry(0.013, 0.013, 3.04, 12), brassMat);
  rod.rotation.z = Math.PI / 2;
  rod.position.set(0, rodY, rodZ);
  windowGroup.add(rod);

  for (const side of [-1, 1]) {
    const finial = new THREE.Mesh(new THREE.SphereGeometry(0.026, 10, 10), brassMat);
    finial.position.set(side * 1.54, rodY, rodZ);
    const bracket = new THREE.Mesh(new THREE.BoxGeometry(0.022, 0.026, 0.095), brassMat);
    bracket.position.set(side * 1.24, rodY - 0.01, backZ + 0.045);
    windowGroup.add(finial, bracket);
  }

  const curtainTex = trackTex(buildLinenCurtainTexture(THREE));
  const curtainMat = new THREE.MeshStandardMaterial({
    color: curtainTex ? 0xffffff : 0xf4eee3,
    ...(curtainTex ? { map: curtainTex } : {}),
    transparent: true,
    opacity: 0.72,
    roughness: 0.94,
    metalness: 0.0,
    side: THREE.DoubleSide,
  });

  interface CurtainState {
    geo: THREE_TYPE.PlaneGeometry;
    basePositions: Float32Array;
    side: -1 | 1;
    height: number;
  }
  const curtains: CurtainState[] = [];
  const curtainH = rodY - (footY + 0.05);
  for (const side of [-1, 1] as const) {
    const cGeo = new THREE.PlaneGeometry(0.62, curtainH, 12, 16);
    const pos = cGeo.getAttribute("position") as THREE_TYPE.BufferAttribute;
    for (let i = 0; i < pos.count; i += 1) {
      const px = pos.getX(i);
      const py = pos.getY(i);
      const normY = 0.5 - py / curtainH; // 0 top, 1 bottom
      const pleatZ = Math.sin((px / 0.62 + 0.5) * Math.PI * 5.0) * (0.028 + normY * 0.014);
      pos.setZ(i, pleatZ);
    }
    pos.needsUpdate = true;
    cGeo.computeVertexNormals();
    const basePositions = new Float32Array(pos.array as Float32Array);

    const curtainMesh = new THREE.Mesh(cGeo, curtainMat);
    curtainMesh.position.set(side * 1.23, rodY - curtainH * 0.5, rodZ + 0.02);
    curtainMesh.receiveShadow = true;
    curtainMesh.renderOrder = 3;
    windowGroup.add(curtainMesh);
    curtains.push({ geo: cGeo, basePositions, side, height: curtainH });
  }
  group.add(windowGroup);

  // 7. Exterior Sky Backdrop, Low-Saturation Skyline Silhouettes, Night Window Lights (all z < -2.2)
  const initSky = SKY_PALETTES[initialPhase];
  const skyUniforms = {
    uTop: { value: new THREE.Color(initSky.top) },
    uMid: { value: new THREE.Color(initSky.mid) },
    uHorizon: { value: new THREE.Color(initSky.horizon) },
    uSunColor: { value: new THREE.Color(initSky.sunColor) },
    uSunStrength: { value: initSky.sunStrength },
    uStarOpacity: { value: initSky.starOpacity },
    uCloudTint: { value: new THREE.Color(initSky.cloudTint) },
    uCloudOpacity: { value: initSky.cloudOpacity },
    uTime: { value: 0 },
    uWeatherDim: { value: 1.0 },
    uHorizonY: { value: horizonY },
  };
  const skyMat = new THREE.ShaderMaterial({
    vertexShader: EXTERIOR_SKY_VERT,
    fragmentShader: EXTERIOR_SKY_FRAG,
    uniforms: skyUniforms,
    side: THREE.DoubleSide,
    depthWrite: false,
    toneMapped: false,
  });
  // Curved backdrop cylinder centered at (0, ..., -0.4), radius 4.9 -> center z = -5.3, edges at z = -2.76 < -2.2
  const skyArc = new THREE.Mesh(
    new THREE.CylinderGeometry(4.9, 4.9, 6.0, 40, 1, true, Math.PI * 0.66, Math.PI * 0.68),
    skyMat,
  );
  skyArc.name = "sv2-exterior-sky";
  skyArc.position.set(0, footY + 1.55, -0.4);
  skyArc.renderOrder = -10;
  group.add(skyArc);

  const skylineGroup = new THREE.Group();
  skylineGroup.name = "sv2-exterior-skyline";
  const farSkylineMat = new THREE.MeshBasicMaterial({ color: initSky.skylineFar });
  const nearSkylineMat = new THREE.MeshBasicMaterial({ color: initSky.skylineNear });
  const nightWinMat = new THREE.MeshBasicMaterial({
    color: 0xffd794,
    transparent: true,
    opacity: initSky.windowLightOpacity,
  });

  const farBuildings = [
    [-2.8, 1.85, 0.72],
    [-2.05, 2.25, 0.65],
    [-1.35, 1.65, 0.58],
    [-0.72, 2.4, 0.62],
    [-0.08, 1.92, 0.56],
    [0.52, 2.55, 0.64],
    [1.18, 1.78, 0.56],
    [1.82, 2.15, 0.68],
    [2.58, 1.9, 0.72],
  ];
  const nearBuildings = [
    [-2.55, 1.38, 0.68],
    [-1.8, 1.68, 0.64],
    [-1.08, 1.48, 0.62],
    [-0.4, 1.76, 0.58],
    [0.26, 1.32, 0.62],
    [0.92, 1.62, 0.64],
    [1.62, 1.42, 0.6],
    [2.32, 1.66, 0.68],
  ];

  const windowLightPositions: Array<{ x: number; y: number; z: number; sx: number; sy: number }> = [];
  const winRand = makeSeededRand(1142);

  for (const [bx, bh, bw] of farBuildings) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(bw, bh, 0.16), farSkylineMat);
    mesh.position.set(bx, footY + bh * 0.5 - 0.18, -4.62);
    skylineGroup.add(mesh);
    const cols = 3;
    const rows = Math.max(2, Math.floor((bh - 0.5) / 0.24));
    for (let r = 0; r < rows; r += 1) {
      for (let c = 0; c < cols; c += 1) {
        if (winRand() < 0.62) continue;
        windowLightPositions.push({
          x: bx + (c - 1) * (bw * 0.25),
          y: footY + 0.52 + r * 0.22,
          z: -4.53,
          sx: 0.045,
          sy: 0.06,
        });
      }
    }
  }
  for (const [bx, bh, bw] of nearBuildings) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(bw, bh, 0.18), nearSkylineMat);
    mesh.position.set(bx, footY + bh * 0.5 - 0.15, -4.18);
    skylineGroup.add(mesh);
    const cols = 3;
    const rows = Math.max(2, Math.floor((bh - 0.42) / 0.22));
    for (let r = 0; r < rows; r += 1) {
      for (let c = 0; c < cols; c += 1) {
        if (winRand() < 0.52) continue;
        windowLightPositions.push({
          x: bx + (c - 1) * (bw * 0.24),
          y: footY + 0.46 + r * 0.2,
          z: -4.08,
          sx: 0.05,
          sy: 0.066,
        });
      }
    }
  }

  if (windowLightPositions.length > 0) {
    const wGeo = new THREE.PlaneGeometry(1, 1);
    const winLights = new THREE.InstancedMesh(wGeo, nightWinMat, windowLightPositions.length);
    const dummy = new THREE.Object3D();
    windowLightPositions.forEach((wl, idx) => {
      dummy.position.set(wl.x, wl.y, wl.z);
      dummy.scale.set(wl.sx, wl.sy, 1);
      dummy.updateMatrix();
      winLights.setMatrixAt(idx, dummy.matrix);
    });
    winLights.instanceMatrix.needsUpdate = true;
    skylineGroup.add(winLights);
  }
  group.add(skylineGroup);

  // 8. Exterior Precipitation Particles — STRICTLY outside the window: z in [-3.2, -2.25]
  const precipCount = 140;
  const precipPositions = new Float32Array(precipCount * 3);
  const precipSpeeds = new Float32Array(precipCount);
  const precipRand = makeSeededRand(5581);
  for (let i = 0; i < precipCount; i += 1) {
    precipPositions[i * 3] = -2.1 + precipRand() * 4.2;
    precipPositions[i * 3 + 1] = footY + 0.4 + precipRand() * 2.85;
    precipPositions[i * 3 + 2] = -2.25 - precipRand() * 0.95; // [-3.20, -2.25]
    precipSpeeds[i] = 0.03 + precipRand() * 0.025;
  }
  const precipGeo = new THREE.BufferGeometry();
  precipGeo.setAttribute("position", new THREE.BufferAttribute(precipPositions, 3));
  const rainTex = trackTex(buildPrecipTexture(THREE, "rain"));
  const snowTex = trackTex(buildPrecipTexture(THREE, "snow"));
  const precipMat = new THREE.PointsMaterial({
    color: 0xd4e4f7,
    ...(rainTex ? { map: rainTex } : {}),
    size: 0.055,
    transparent: true,
    opacity: 0.0,
    depthWrite: false,
  });
  const precipPoints = new THREE.Points(precipGeo, precipMat);
  precipPoints.name = "sv2-exterior-precip";
  precipPoints.visible = false;
  group.add(precipPoints);

  // 9. Restrained Interior Decor
  // 9a. Left-back walnut bookshelf with matte colorful book blocks
  const shelfGroup = new THREE.Group();
  shelfGroup.name = "sv2-room-bookshelf";
  shelfGroup.position.set(-2.12, footY, backZ + 0.19);
  const shelfW = 0.94;
  const shelfD = 0.3;
  const shelfH = 1.92;
  const shelfBoardT = 0.026;

  const leftSide = new THREE.Mesh(new THREE.BoxGeometry(shelfBoardT, shelfH, shelfD), walnutMat);
  leftSide.position.set(-shelfW * 0.5 + shelfBoardT * 0.5, shelfH * 0.5, 0);
  leftSide.castShadow = true;
  leftSide.receiveShadow = true;
  const rightSide = new THREE.Mesh(new THREE.BoxGeometry(shelfBoardT, shelfH, shelfD), walnutMat);
  rightSide.position.set(shelfW * 0.5 - shelfBoardT * 0.5, shelfH * 0.5, 0);
  rightSide.castShadow = true;
  rightSide.receiveShadow = true;
  const backPanel = new THREE.Mesh(
    new THREE.BoxGeometry(shelfW - shelfBoardT * 2, shelfH - shelfBoardT, 0.014),
    new THREE.MeshStandardMaterial({ color: 0x4b3324, roughness: 0.85 }),
  );
  backPanel.position.set(0, shelfH * 0.5, -shelfD * 0.5 + 0.008);
  shelfGroup.add(leftSide, rightSide, backPanel);

  const bookColors = [0x6f8072, 0xb26d54, 0x5c6d7e, 0xd8cbb6, 0xb89658, 0x7c4f4f, 0x4c5856, 0xc7a387];
  const bookMats = bookColors.map(
    (c) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.88, metalness: 0.0 }),
  );
  const bookRand = makeSeededRand(8821);
  const shelfLevels = [0.06, 0.42, 0.78, 1.14, 1.5, 1.88];
  shelfLevels.forEach((sy, levelIdx) => {
    const board = new THREE.Mesh(new THREE.BoxGeometry(shelfW, shelfBoardT, shelfD), walnutMat);
    board.position.set(0, sy, 0);
    board.castShadow = true;
    board.receiveShadow = true;
    shelfGroup.add(board);

    if (levelIdx >= shelfLevels.length - 1) return;
    let cursorX = -shelfW * 0.5 + shelfBoardT + 0.04;
    const endX = shelfW * 0.5 - shelfBoardT - 0.04;
    while (cursorX < endX - 0.08) {
      if (bookRand() < 0.22) {
        cursorX += 0.09;
        continue;
      }
      const bw = 0.028 + bookRand() * 0.028;
      const bh = 0.19 + bookRand() * 0.095;
      const bd = 0.17 + bookRand() * 0.045;
      const bMat = bookMats[Math.floor(bookRand() * bookMats.length)];
      const book = new THREE.Mesh(new THREE.BoxGeometry(bw, bh, bd), bMat);
      book.position.set(cursorX + bw * 0.5, sy + shelfBoardT * 0.5 + bh * 0.5, -0.02);
      book.castShadow = true;
      book.receiveShadow = true;
      shelfGroup.add(book);
      cursorX += bw + 0.006;
    }
  });
  group.add(shelfGroup);

  // 9b. Potted Floor Plant (left side clear of bookshelf and desk)
  const floorPlant = buildPottedPlant(THREE, 0.17, 0.28, 11, 0.46, 0xc9b9a6);
  floorPlant.name = "sv2-room-floor-plant";
  floorPlant.position.set(-2.46, footY, -1.04);
  group.add(floorPlant);

  // 9c. Right-side Low Credenza
  const credenza = new THREE.Group();
  credenza.name = "sv2-room-credenza";
  credenza.position.set(2.24, footY, backZ + 0.22);
  const cW = 1.18;
  const cD = 0.38;
  const cBodyH = 0.44;
  const cLegH = 0.22;
  const cBody = new THREE.Mesh(new THREE.BoxGeometry(cW, cBodyH, cD), walnutMat);
  cBody.position.set(0, cLegH + cBodyH * 0.5, 0);
  cBody.castShadow = true;
  cBody.receiveShadow = true;
  credenza.add(cBody);
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.022, cLegH, 10), walnutMat);
      leg.position.set(sx * (cW * 0.43), cLegH * 0.5, sz * (cD * 0.36));
      leg.castShadow = true;
      credenza.add(leg);
    }
  }
  for (const dx of [-0.29, 0.29]) {
    const pull = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.014, 0.016), brassMat);
    pull.position.set(dx, cLegH + cBodyH * 0.62, cD * 0.5 + 0.009);
    credenza.add(pull);
  }
  // Minimal vase & stacked books on top of credenza
  const credTopY = cLegH + cBodyH;
  const cVase = new THREE.Mesh(
    new THREE.LatheGeometry(
      [
        new THREE.Vector2(0.055, 0),
        new THREE.Vector2(0.075, 0.08),
        new THREE.Vector2(0.068, 0.16),
        new THREE.Vector2(0.036, 0.23),
        new THREE.Vector2(0.042, 0.26),
      ],
      18,
    ),
    budVaseMat,
  );
  cVase.position.set(0.24, credTopY, -0.02);
  cVase.castShadow = true;
  credenza.add(cVase);

  const stackBook1 = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.028, 0.18), bookMats[2]);
  stackBook1.position.set(-0.22, credTopY + 0.014, 0.02);
  stackBook1.rotation.y = 0.08;
  const stackBook2 = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.022, 0.15), bookMats[3]);
  stackBook2.position.set(-0.22, credTopY + 0.039, 0.02);
  stackBook2.rotation.y = -0.06;
  credenza.add(stackBook1, stackBook2);
  group.add(credenza);

  // 9d. Right-side Warm Floor Lamp (PointLight + emissive linen shade turning on at dusk/night/sleeping)
  const lampGroup = new THREE.Group();
  lampGroup.name = "sv2-room-floor-lamp";
  lampGroup.position.set(1.86, footY, -1.12);

  const lampBase = new THREE.Mesh(new THREE.CylinderGeometry(0.145, 0.155, 0.026, 22), brassMat);
  lampBase.position.y = 0.013;
  lampBase.receiveShadow = true;
  lampBase.castShadow = true;
  const lampPole = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.015, 1.44, 12), brassMat);
  lampPole.position.y = 0.73;
  lampPole.castShadow = true;

  const shadeMat = new THREE.MeshStandardMaterial({
    color: 0xf4ead8,
    emissive: new THREE.Color(0xffbd72),
    emissiveIntensity: initialPhase === "night" ? 0.95 : initialPhase === "dusk" ? 0.72 : 0.08,
    roughness: 0.9,
    metalness: 0.0,
    side: THREE.DoubleSide,
  });
  const lampShade = new THREE.Mesh(
    new THREE.CylinderGeometry(0.145, 0.2, 0.28, 24, 1, true),
    shadeMat,
  );
  lampShade.position.y = 1.5;
  lampShade.castShadow = false;

  const lampLight = new THREE.PointLight(
    0xffc985,
    initialPhase === "night" ? 1.85 : initialPhase === "dusk" ? 1.4 : initialPhase === "dawn" ? 0.55 : 0.0,
    5.5,
    1.6,
  );
  lampLight.position.set(0, 1.48, 0.02);
  lampGroup.add(lampBase, lampPole, lampShade, lampLight);
  group.add(lampGroup);

  // 9e. Framed Wall Art (left wall, right wall, and small print above credenza)
  const buildFramedArt = (variant: 0 | 1 | 2, w: number, h: number, name: string) => {
    const fGroup = new THREE.Group();
    fGroup.name = name;
    const frameDepth = 0.028;
    const border = 0.032;
    const outer = new THREE.Mesh(new THREE.BoxGeometry(w + border * 2, h + border * 2, frameDepth), walnutMat);
    outer.castShadow = true;
    const artTex = trackTex(buildWallArtTexture(THREE, variant));
    const artMat = new THREE.MeshStandardMaterial({
      color: artTex ? 0xffffff : 0xeee6d8,
      ...(artTex ? { map: artTex } : {}),
      roughness: 0.88,
      metalness: 0.0,
    });
    const artPlane = new THREE.Mesh(new THREE.PlaneGeometry(w, h), artMat);
    artPlane.position.z = frameDepth * 0.5 + 0.002;
    fGroup.add(outer, artPlane);
    return fGroup;
  };

  const leftArt = buildFramedArt(0, 0.68, 0.86, "sv2-room-wall-art-left");
  leftArt.position.set(ROOM_BOUNDS.minX + 0.018, footY + 1.54, 0.25);
  leftArt.rotation.y = Math.PI / 2;
  group.add(leftArt);

  const rightArt = buildFramedArt(1, 0.64, 0.82, "sv2-room-wall-art-right");
  rightArt.position.set(ROOM_BOUNDS.maxX - 0.018, footY + 1.52, 0.22);
  rightArt.rotation.y = -Math.PI / 2;
  group.add(rightArt);

  const backRightArt = buildFramedArt(2, 0.52, 0.66, "sv2-room-wall-art-back-right");
  backRightArt.position.set(2.24, footY + 1.48, backZ + 0.018);
  group.add(backRightArt);

  // 10. Subtle 3D Floating Dust Motes inside the study room
  const moteCount = 34;
  const motePositions = new Float32Array(moteCount * 3);
  const moteSeeds = new Float32Array(moteCount);
  const moteRand = makeSeededRand(3319);
  for (let i = 0; i < moteCount; i += 1) {
    motePositions[i * 3] = (moteRand() - 0.5) * 3.0;
    motePositions[i * 3 + 1] = footY + 0.35 + moteRand() * 1.9;
    motePositions[i * 3 + 2] = -1.45 + moteRand() * 2.25;
    moteSeeds[i] = moteRand() * Math.PI * 2;
  }
  const moteGeo = new THREE.BufferGeometry();
  moteGeo.setAttribute("position", new THREE.BufferAttribute(motePositions, 3));
  const moteMat = new THREE.PointsMaterial({
    color: 0xfff3db,
    size: 0.014,
    transparent: true,
    opacity: 0.28,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const motes = new THREE.Points(moteGeo, moteMat);
  motes.name = "sv2-room-dust-motes";
  group.add(motes);

  // 11. Hidden Async PMREM IBL Reflection Cache (NO visible panorama sphere!)
  const loader = new THREE.TextureLoader();
  let pmrem: THREE_TYPE.PMREMGenerator | null = null;
  if (typeof document !== "undefined") {
    try {
      pmrem = new THREE.PMREMGenerator(renderer);
      pmrem.compileEquirectangularShader();
    } catch {
      pmrem = null;
    }
  }

  const loadedTextures = new Map<DaylightPhase, THREE_TYPE.Texture>();
  const loadingPhases = new Set<DaylightPhase>();
  const envTargets = new Map<DaylightPhase, THREE_TYPE.WebGLRenderTarget>();
  let currentPhase: DaylightPhase = initialPhase;

  const applyEnvReflection = (phase: DaylightPhase, tex: THREE_TYPE.Texture) => {
    if (disposed || !pmrem) return;
    let rt = envTargets.get(phase);
    if (!rt) {
      try {
        rt = pmrem.fromEquirectangular(tex);
        envTargets.set(phase, rt);
      } catch {
        return;
      }
    }
    scene.environment = rt.texture;
  };

  const ensurePhaseLoaded = (phase: DaylightPhase) => {
    if (typeof document === "undefined" || typeof Image === "undefined") return;
    const existing = loadedTextures.get(phase);
    if (existing) {
      applyEnvReflection(phase, existing);
      return;
    }
    if (loadingPhases.has(phase)) return;
    loadingPhases.add(phase);

    loader.load(
      PANORAMA_URLS[phase],
      (tex) => {
        loadingPhases.delete(phase);
        if (disposed) {
          tex.dispose();
          return;
        }
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.mapping = THREE.EquirectangularReflectionMapping;
        tex.wrapS = THREE.RepeatWrapping;
        tex.wrapT = THREE.ClampToEdgeWrapping;
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.generateMipmaps = true;
        tex.needsUpdate = true;

        loadedTextures.set(phase, tex);
        if (phase === currentPhase) {
          applyEnvReflection(phase, tex);
        }
      },
      undefined,
      () => {
        loadingPhases.delete(phase);
      },
    );
  };

  ensurePhaseLoaded(initialPhase);

  const tmpColorA = new THREE.Color();
  const tmpColorB = new THREE.Color();
  const tmpColorC = new THREE.Color();
  const tmpSun = new THREE.Color();
  const tmpSkyNear = new THREE.Color();
  const tmpSkyFar = new THREE.Color();
  const tmpCloud = new THREE.Color();
  let lastPrecipKind: "rain" | "snow" = "rain";

  const update = (
    daylight: DaylightPhase,
    isSleeping: boolean,
    isWoken: boolean,
    elapsedSec: number,
    _holdingPhone = false,
    weather: WeatherCondition = "clear",
  ) => {
    if (daylight !== currentPhase) {
      currentPhase = daylight;
      ensurePhaseLoaded(daylight);
    }

    const pal = SKY_PALETTES[daylight];
    const weatherDim =
      weather === "storm"
        ? 0.68
        : weather === "rain"
          ? 0.8
          : weather === "fog"
            ? 0.88
            : weather === "cloudy"
              ? 0.9
              : weather === "snow"
                ? 0.98
                : 1.0;

    // Exterior sky & skyline smooth transitions
    tmpColorA.setHex(pal.top);
    tmpColorB.setHex(pal.mid);
    tmpColorC.setHex(pal.horizon);
    tmpCloud.setHex(pal.cloudTint);
    skyUniforms.uTop.value.lerp(tmpColorA, 0.06);
    skyUniforms.uMid.value.lerp(tmpColorB, 0.06);
    skyUniforms.uHorizon.value.lerp(tmpColorC, 0.06);
    tmpSun.setHex(pal.sunColor);
    skyUniforms.uSunColor.value.lerp(tmpSun, 0.06);
    skyUniforms.uCloudTint.value.lerp(tmpCloud, 0.06);

    const targetCloudOp =
      weather === "storm"
        ? 0.82
        : weather === "rain" || weather === "cloudy" || weather === "fog"
          ? 0.72
          : weather === "snow"
            ? 0.6
            : pal.cloudOpacity;
    const clearFactor = weather === "clear" ? 1.0 : weather === "snow" ? 0.5 : 0.12;
    skyUniforms.uSunStrength.value += (pal.sunStrength * clearFactor - skyUniforms.uSunStrength.value) * 0.06;
    skyUniforms.uStarOpacity.value += (pal.starOpacity * clearFactor - skyUniforms.uStarOpacity.value) * 0.06;
    skyUniforms.uCloudOpacity.value += (targetCloudOp - skyUniforms.uCloudOpacity.value) * 0.05;
    skyUniforms.uWeatherDim.value += (weatherDim - skyUniforms.uWeatherDim.value) * 0.06;
    skyUniforms.uTime.value = elapsedSec;

    tmpSkyNear.setHex(pal.skylineNear);
    tmpSkyFar.setHex(pal.skylineFar);
    nearSkylineMat.color.lerp(tmpSkyNear, 0.06);
    farSkylineMat.color.lerp(tmpSkyFar, 0.06);
    nightWinMat.opacity += (pal.windowLightOpacity - nightWinMat.opacity) * 0.06;

    // Gentle swaying sheer linen curtains
    const breeze = weather === "storm" ? 0.022 : weather === "rain" ? 0.014 : 0.008;
    for (const c of curtains) {
      const posAttr = c.geo.getAttribute("position") as THREE_TYPE.BufferAttribute;
      const base = c.basePositions;
      for (let i = 0; i < posAttr.count; i += 1) {
        const bx = base[i * 3];
        const by = base[i * 3 + 1];
        const bz = base[i * 3 + 2];
        const normY = 0.5 - by / c.height; // pinned at rod (0), sways at hem (1)
        const sway =
          Math.sin(elapsedSec * 0.85 + normY * 2.4 + c.side * 0.9) * breeze * normY * normY;
        posAttr.setXYZ(i, bx + sway * 0.45 * c.side, by, bz + sway);
      }
      posAttr.needsUpdate = true;
    }

    // Exterior precipitation strictly outside (z in [-3.2, -2.25])
    const showPrecip = weather === "rain" || weather === "storm" || weather === "snow";
    precipPoints.visible = showPrecip;
    if (showPrecip) {
      const isSnow = weather === "snow";
      const targetKind = isSnow ? "snow" : "rain";
      if (targetKind !== lastPrecipKind) {
        lastPrecipKind = targetKind;
        const nextTex = isSnow ? snowTex : rainTex;
        if (nextTex) {
          precipMat.map = nextTex;
          precipMat.needsUpdate = true;
        }
      }
      const pAttr = precipGeo.getAttribute("position") as THREE_TYPE.BufferAttribute;
      const speedScale = isSnow ? 0.22 : weather === "storm" ? 1.5 : 1.0;
      for (let i = 0; i < precipCount; i += 1) {
        let ny = pAttr.getY(i) - precipSpeeds[i] * speedScale;
        if (ny < footY + 0.35) ny = footY + 3.25;
        let nx = isSnow
          ? pAttr.getX(i) + Math.sin(elapsedSec * 1.1 + i) * 0.0025
          : pAttr.getX(i) - 0.003 * speedScale;
        if (nx < -2.1) nx = 2.1;
        else if (nx > 2.1) nx = -2.1;
        const nz = Math.min(-2.25, Math.max(-3.2, pAttr.getZ(i)));
        pAttr.setXYZ(i, nx, ny, nz);
      }
      pAttr.needsUpdate = true;
      precipMat.color.setHex(isSnow ? 0xf2f7ff : 0xc8dcf2);
      precipMat.size = isSnow ? 0.042 : 0.075;
      precipMat.opacity = weather === "storm" ? 0.62 : isSnow ? 0.7 : 0.45;
    }

    // Warm floor lamp modulation (turns on automatically at dusk/night, dims when sleeping)
    const stormBoost = weather === "storm" || weather === "rain" ? 0.35 : 0.0;
    const targetLampIntensity = isSleeping
      ? 0.58
      : isWoken
        ? 2.0
        : daylight === "night"
          ? 1.85 + stormBoost * 0.4
          : daylight === "dusk"
            ? 1.4 + stormBoost
            : daylight === "dawn"
              ? 0.55 + stormBoost * 0.6
              : stormBoost;
    lampLight.intensity += (targetLampIntensity - lampLight.intensity) * 0.06;
    const targetEmissive = isSleeping
      ? 0.32
      : daylight === "night"
        ? 0.95
        : daylight === "dusk"
          ? 0.72
          : daylight === "dawn"
            ? 0.35
            : stormBoost > 0
              ? 0.32
              : 0.08;
    shadeMat.emissiveIntensity += (targetEmissive - shadeMat.emissiveIntensity) * 0.06;

    // Subtle ground shadow & shoe contact AO intensity
    const targetShadowOp = isSleeping
      ? 0.1
      : daylight === "night"
        ? 0.12
        : daylight === "dusk"
          ? 0.15
          : daylight === "dawn"
            ? 0.14
            : 0.17;
    shadowFloorMat.opacity += (targetShadowOp - shadowFloorMat.opacity) * 0.06;
    aoMat.opacity += ((isSleeping ? 0.3 : 0.42) - aoMat.opacity) * 0.06;

    // Gentle floating dust motes
    const posAttr = moteGeo.getAttribute("position") as THREE_TYPE.BufferAttribute;
    for (let i = 0; i < moteCount; i += 1) {
      const seed = moteSeeds[i];
      const y = posAttr.getY(i) + Math.sin(elapsedSec * 0.45 + seed) * 0.0004;
      const x = posAttr.getX(i) + Math.cos(elapsedSec * 0.32 + seed) * 0.0003;
      posAttr.setXY(i, x, y);
    }
    posAttr.needsUpdate = true;
    moteMat.opacity = isSleeping ? 0.1 : daylight === "night" ? 0.18 : 0.28;
  };

  const dispose = () => {
    disposed = true;
    if (scene.environment) {
      scene.environment = null;
    }
    for (const rt of envTargets.values()) {
      rt.dispose();
    }
    envTargets.clear();
    for (const tex of loadedTextures.values()) {
      tex.dispose();
    }
    loadedTextures.clear();
    if (pmrem) pmrem.dispose();

    for (const tex of texturesToDispose) {
      tex.dispose();
    }
    texturesToDispose.length = 0;

    const disposedGeos = new Set<THREE_TYPE.BufferGeometry>();
    const disposedMats = new Set<THREE_TYPE.Material>();
    group.traverse((obj) => {
      const mesh = obj as THREE_TYPE.Mesh;
      if (mesh.geometry && !disposedGeos.has(mesh.geometry)) {
        disposedGeos.add(mesh.geometry);
        mesh.geometry.dispose();
      }
      const mat = mesh.material;
      if (Array.isArray(mat)) {
        mat.forEach((m) => {
          if (m && !disposedMats.has(m)) {
            disposedMats.add(m);
            m.dispose();
          }
        });
      } else if (mat && !disposedMats.has(mat)) {
        disposedMats.add(mat);
        mat.dispose();
      }
    });
  };

  return { group, update, dispose };
}
