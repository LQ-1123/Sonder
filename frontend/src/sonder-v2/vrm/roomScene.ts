import type * as THREE_TYPE from "three";
import type { DaylightPhase, WeatherCondition } from "./types";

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

const FALLBACK_GRADIENTS: Record<DaylightPhase, { top: number; mid: number; bottom: number }> = {
  dawn: { top: 0x5c6d8e, mid: 0xdca994, bottom: 0x6f5547 },
  day: { top: 0x89b3d6, mid: 0xebe3d5, bottom: 0x7c624e },
  dusk: { top: 0x3b3557, mid: 0xd88c66, bottom: 0x4f3932 },
  night: { top: 0x10162b, mid: 0x26293d, bottom: 0x201815 },
};

const PANO_VERTEX_SHADER = /* glsl */ `
  varying vec2 vUv;
  varying vec3 vLocalDir;
  void main() {
    vUv = uv;
    vLocalDir = normalize(position);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const PANO_FRAGMENT_SHADER = /* glsl */ `
  uniform sampler2D uTexA;
  uniform sampler2D uTexB;
  uniform float uHasA;
  uniform float uHasB;
  uniform float uMix;
  uniform float uBrightness;
  uniform vec3 uFallbackTop;
  uniform vec3 uFallbackMid;
  uniform vec3 uFallbackBottom;
  varying vec2 vUv;
  varying vec3 vLocalDir;

  vec3 sampleFallback() {
    float h = clamp(vLocalDir.y * 0.5 + 0.5, 0.0, 1.0);
    vec3 col = mix(uFallbackBottom, uFallbackMid, smoothstep(0.18, 0.52, h));
    col = mix(col, uFallbackTop, smoothstep(0.52, 0.92, h));
    return col;
  }

  void main() {
    // Flip horizontal UV on BackSide sphere so panorama reads naturally without mirroring
    vec2 uv = vec2(1.0 - vUv.x, vUv.y);
    vec3 fb = sampleFallback();
    vec3 colA = uHasA > 0.5 ? texture2D(uTexA, uv).rgb : fb;
    vec3 colB = uHasB > 0.5 ? texture2D(uTexB, uv).rgb : colA;
    vec3 col = mix(colA, colB, clamp(uMix, 0.0, 1.0));
    gl_FragColor = vec4(col * uBrightness, 1.0);
  }
`;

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
  grad.addColorStop(0.0, "rgba(26, 18, 14, 0.42)");
  grad.addColorStop(0.32, "rgba(28, 20, 15, 0.28)");
  grad.addColorStop(0.68, "rgba(28, 20, 15, 0.09)");
  grad.addColorStop(1.0, "rgba(28, 20, 15, 0.0)");

  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);

  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

/**
 * Build a 360-degree studio-painted equirectangular apartment panorama environment
 * with PMREM IBL reflections, real soft floor shadow receiver, shoe contact AO,
 * and subtle floating dust motes.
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
  group.name = "sv2-panorama-environment";

  let disposed = false;

  // 1. 360-degree Equirectangular Panorama Sphere with smooth crossfade shader
  const dummyTex = new THREE.DataTexture(new Uint8Array([220, 210, 198, 255]), 1, 1);
  dummyTex.needsUpdate = true;

  const initFb = FALLBACK_GRADIENTS[initialPhase];
  const panoUniforms = {
    uTexA: { value: dummyTex as THREE_TYPE.Texture },
    uTexB: { value: dummyTex as THREE_TYPE.Texture },
    uHasA: { value: 0.0 },
    uHasB: { value: 0.0 },
    uMix: { value: 0.0 },
    uBrightness: { value: 1.0 },
    uFallbackTop: { value: new THREE.Color(initFb.top) },
    uFallbackMid: { value: new THREE.Color(initFb.mid) },
    uFallbackBottom: { value: new THREE.Color(initFb.bottom) },
  };

  const panoMat = new THREE.ShaderMaterial({
    vertexShader: PANO_VERTEX_SHADER,
    fragmentShader: PANO_FRAGMENT_SHADER,
    uniforms: panoUniforms,
    side: THREE.BackSide,
    depthWrite: false,
    toneMapped: false,
  });

  // Align panorama horizon with seated eye level so window sill & floorboards sit naturally
  const panoSphere = new THREE.Mesh(new THREE.SphereGeometry(18, 48, 32), panoMat);
  panoSphere.position.set(0, horizonY, 0);
  // Rotate so horizontal center of equirectangular artwork (u = 0.5) faces -Z behind the character
  panoSphere.rotation.y = Math.PI * 0.5;
  panoSphere.renderOrder = -20;
  group.add(panoSphere);

  // 2. Real Ground Shadow Receiver Plane (captures PCFSoftShadowMap from key directional light!)
  const shadowFloorMat = new THREE.ShadowMaterial({
    color: 0x241a14,
    opacity: 0.34,
  });
  const shadowFloor = new THREE.Mesh(new THREE.PlaneGeometry(8, 8), shadowFloorMat);
  shadowFloor.rotation.x = -Math.PI / 2;
  shadowFloor.position.set(0, footY + 0.001, 0);
  shadowFloor.receiveShadow = true;
  group.add(shadowFloor);

  // 3. Soft Painted Radial Contact AO Disc grounding the seated desk, chair & shoes on the floor
  const aoTex = buildContactAoTexture(THREE);
  const aoMat = new THREE.MeshBasicMaterial({
    map: aoTex ?? undefined,
    color: 0xffffff,
    transparent: true,
    opacity: 0.66,
    depthWrite: false,
  });
  const aoDisc = new THREE.Mesh(new THREE.CircleGeometry(0.76, 40), aoMat);
  aoDisc.rotation.x = -Math.PI / 2;
  aoDisc.position.set(0, footY + 0.0025, 0.16);
  group.add(aoDisc);

  // 4. Delicate 3D Floating Dust Motes (adds gentle parallax depth when orbiting)
  const moteCount = 34;
  const motePositions = new Float32Array(moteCount * 3);
  const moteSeeds = new Float32Array(moteCount);
  for (let i = 0; i < moteCount; i += 1) {
    motePositions[i * 3] = (Math.random() - 0.5) * 3.0;
    motePositions[i * 3 + 1] = footY + 0.35 + Math.random() * 1.9;
    motePositions[i * 3 + 2] = -1.4 + Math.random() * 2.2;
    moteSeeds[i] = Math.random() * Math.PI * 2;
  }
  const moteGeo = new THREE.BufferGeometry();
  moteGeo.setAttribute("position", new THREE.BufferAttribute(motePositions, 3));
  const moteMat = new THREE.PointsMaterial({
    color: 0xfff3db,
    size: 0.015,
    transparent: true,
    opacity: 0.34,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const motes = new THREE.Points(moteGeo, moteMat);
  group.add(motes);

  // 4b. Subtle window rain/snow particle layer (only visible for rain/storm/snow)
  const precipCount = 120;
  const precipPositions = new Float32Array(precipCount * 3);
  const precipSpeeds = new Float32Array(precipCount);
  for (let i = 0; i < precipCount; i += 1) {
    precipPositions[i * 3] = (Math.random() - 0.5) * 4.4;
    precipPositions[i * 3 + 1] = footY + 0.6 + Math.random() * 2.8;
    precipPositions[i * 3 + 2] = -2.6 + (Math.random() - 0.5) * 1.6;
    precipSpeeds[i] = 0.028 + Math.random() * 0.024;
  }
  const precipGeo = new THREE.BufferGeometry();
  precipGeo.setAttribute("position", new THREE.BufferAttribute(precipPositions, 3));
  const precipMat = new THREE.PointsMaterial({
    color: 0xd4e4f7,
    size: 0.022,
    transparent: true,
    opacity: 0.0,
    depthWrite: false,
  });
  const precipPoints = new THREE.Points(precipGeo, precipMat);
  precipPoints.visible = false;
  group.add(precipPoints);

  // 5. Texture & PMREM IBL Reflection Cache (per daylight phase)
  const loader = new THREE.TextureLoader();
  let pmrem: THREE_TYPE.PMREMGenerator | null = null;
  try {
    pmrem = new THREE.PMREMGenerator(renderer);
    pmrem.compileEquirectangularShader();
  } catch {
    pmrem = null;
  }

  const loadedTextures = new Map<DaylightPhase, THREE_TYPE.Texture>();
  const loadingPhases = new Set<DaylightPhase>();
  const envTargets = new Map<DaylightPhase, THREE_TYPE.WebGLRenderTarget>();

  let currentPhase: DaylightPhase = initialPhase;
  let activeTexPhase: DaylightPhase | null = null;
  let targetTexPhase: DaylightPhase | null = null;
  let mixProgress = 1.0;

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

  const activateLoadedTexture = (phase: DaylightPhase, tex: THREE_TYPE.Texture) => {
    if (disposed) return;
    if (phase !== currentPhase) return;

    if (activeTexPhase === null) {
      activeTexPhase = phase;
      targetTexPhase = null;
      panoUniforms.uTexA.value = tex;
      panoUniforms.uHasA.value = 1.0;
      panoUniforms.uHasB.value = 0.0;
      panoUniforms.uMix.value = 0.0;
      mixProgress = 1.0;
    } else if (activeTexPhase !== phase) {
      const prevTex = loadedTextures.get(activeTexPhase);
      if (prevTex) {
        panoUniforms.uTexA.value = prevTex;
        panoUniforms.uHasA.value = 1.0;
      }
      panoUniforms.uTexB.value = tex;
      panoUniforms.uHasB.value = 1.0;
      panoUniforms.uMix.value = 0.0;
      targetTexPhase = phase;
      mixProgress = 0.0;
    }

    applyEnvReflection(phase, tex);
  };

  const ensurePhaseLoaded = (phase: DaylightPhase) => {
    const existing = loadedTextures.get(phase);
    if (existing) {
      activateLoadedTexture(phase, existing);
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
        activateLoadedTexture(phase, tex);
      },
      undefined,
      () => {
        loadingPhases.delete(phase);
      },
    );
  };

  // Start loading initial phase immediately
  ensurePhaseLoaded(initialPhase);

  const tmpTop = new THREE.Color();
  const tmpMid = new THREE.Color();
  const tmpBot = new THREE.Color();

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

    // Smooth panorama crossfade
    if (targetTexPhase !== null && mixProgress < 1.0) {
      mixProgress = Math.min(1.0, mixProgress + 0.045);
      panoUniforms.uMix.value = mixProgress;
      if (mixProgress >= 1.0) {
        const nextTex = loadedTextures.get(targetTexPhase);
        if (nextTex) {
          panoUniforms.uTexA.value = nextTex;
          panoUniforms.uHasA.value = 1.0;
          panoUniforms.uHasB.value = 0.0;
          panoUniforms.uMix.value = 0.0;
          activeTexPhase = targetTexPhase;
        }
        targetTexPhase = null;
      }
    }

    // Smooth fallback sky tint (only visible for the first few ms before JPEG loads)
    const fb = FALLBACK_GRADIENTS[daylight];
    tmpTop.setHex(fb.top);
    tmpMid.setHex(fb.mid);
    tmpBot.setHex(fb.bottom);
    panoUniforms.uFallbackTop.value.lerp(tmpTop, 0.06);
    panoUniforms.uFallbackMid.value.lerp(tmpMid, 0.06);
    panoUniforms.uFallbackBottom.value.lerp(tmpBot, 0.06);

    // Subtle brightness modulation for sleeping / woken lamp states & live weather
    const weatherDim =
      weather === "storm"
        ? 0.78
        : weather === "rain"
          ? 0.86
          : weather === "fog" || weather === "cloudy"
            ? 0.93
            : weather === "snow"
              ? 1.02
              : 1.0;
    const targetBrightness = (isSleeping ? 0.68 : isWoken ? 1.06 : 1.0) * weatherDim;
    panoUniforms.uBrightness.value += (targetBrightness - panoUniforms.uBrightness.value) * 0.06;

    // Gentle window precipitation particles (rain / storm / snow)
    const showPrecip = weather === "rain" || weather === "storm" || weather === "snow";
    precipPoints.visible = showPrecip;
    if (showPrecip) {
      const pAttr = precipGeo.getAttribute("position") as THREE_TYPE.BufferAttribute;
      const isSnow = weather === "snow";
      const speedScale = isSnow ? 0.25 : weather === "storm" ? 1.5 : 1.0;
      for (let i = 0; i < precipCount; i += 1) {
        let ny = pAttr.getY(i) - precipSpeeds[i] * speedScale;
        if (ny < footY + 0.4) ny = footY + 3.2;
        const nx = isSnow
          ? pAttr.getX(i) + Math.sin(elapsedSec * 1.1 + i) * 0.0025
          : pAttr.getX(i) - 0.003 * speedScale;
        pAttr.setXY(i, nx < -2.3 ? 2.2 : nx, ny);
      }
      pAttr.needsUpdate = true;
      precipMat.color.setHex(isSnow ? 0xf2f7ff : 0xc8dcf2);
      precipMat.size = isSnow ? 0.032 : 0.02;
      precipMat.opacity = weather === "storm" ? 0.56 : 0.4;
    }

    // Ground shadow & shoe contact AO intensity
    const targetShadowOp = isSleeping
      ? 0.18
      : daylight === "night"
        ? 0.24
        : daylight === "dusk"
          ? 0.29
          : daylight === "dawn"
            ? 0.28
            : 0.34;
    shadowFloorMat.opacity += (targetShadowOp - shadowFloorMat.opacity) * 0.06;
    aoMat.opacity += ((isSleeping ? 0.48 : 0.66) - aoMat.opacity) * 0.06;

    // Gentle floating dust motes
    const posAttr = moteGeo.getAttribute("position") as THREE_TYPE.BufferAttribute;
    for (let i = 0; i < moteCount; i += 1) {
      const seed = moteSeeds[i];
      const y = posAttr.getY(i) + Math.sin(elapsedSec * 0.45 + seed) * 0.00042;
      const x = posAttr.getX(i) + Math.cos(elapsedSec * 0.32 + seed) * 0.00032;
      posAttr.setXY(i, x, y);
    }
    posAttr.needsUpdate = true;
    moteMat.opacity = isSleeping ? 0.12 : daylight === "night" ? 0.22 : 0.34;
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
    dummyTex.dispose();
    if (aoTex) aoTex.dispose();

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
