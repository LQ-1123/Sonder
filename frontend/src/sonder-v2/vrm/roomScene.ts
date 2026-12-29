import type * as THREE_TYPE from "three";
import type { DaylightPhase } from "./types";

export interface PanoramicRoomHandle {
  group: THREE_TYPE.Group;
  update: (
    daylight: DaylightPhase,
    isSleeping: boolean,
    isWoken: boolean,
    elapsedSec: number,
    holdingPhone?: boolean,
  ) => void;
  dispose: () => void;
}

const SKY_VERTEX_SHADER = /* glsl */ `
  varying vec3 vWorldDir;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldDir = normalize(position);
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const SKY_FRAGMENT_SHADER = /* glsl */ `
  uniform vec3 uTopColor;
  uniform vec3 uMidColor;
  uniform vec3 uHorizonColor;
  uniform vec3 uSunDir;
  uniform vec3 uSunColor;
  uniform float uStarIntensity;
  uniform float uTime;
  varying vec3 vWorldDir;

  float hash21(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
  }

  void main() {
    vec3 dir = normalize(vWorldDir);
    float h = clamp(dir.y * 0.5 + 0.5, 0.0, 1.0);

    vec3 col = mix(uHorizonColor, uMidColor, smoothstep(0.38, 0.62, h));
    col = mix(col, uTopColor, smoothstep(0.60, 0.96, h));

    float sunDot = max(dot(dir, normalize(uSunDir)), 0.0);
    float sunGlow = pow(sunDot, 10.0) * 0.45 + pow(sunDot, 64.0) * 0.55;
    col += uSunColor * sunGlow;

    // Subtle crisp night stars above horizon
    if (uStarIntensity > 0.01 && dir.y > 0.04) {
      vec2 uv = dir.xz / (dir.y + 0.35) * 28.0;
      vec2 cell = floor(uv);
      vec2 f = fract(uv) - 0.5;
      float rnd = hash21(cell);
      if (rnd > 0.965) {
        float d = length(f);
        float twinkle = 0.65 + 0.35 * sin(uTime * 1.8 + rnd * 62.0);
        float star = smoothstep(0.16, 0.02, d) * twinkle * smoothstep(0.04, 0.25, dir.y);
        col += vec3(0.95, 0.96, 1.0) * star * uStarIntensity * 0.95;
      }
    }

    gl_FragColor = vec4(col, 1.0);
  }
`;

interface SkyPalette {
  top: number;
  mid: number;
  horizon: number;
  sunColor: number;
  sunDir: [number, number, number];
  stars: number;
  wallTint: number;
  lampIntensity: number;
  lampEmissive: number;
  cityGlow: number;
  sunbeamOpacity: number;
}

const PALETTES: Record<DaylightPhase, SkyPalette> = {
  dawn: {
    top: 0x3b4d70,
    mid: 0x8f7a92,
    horizon: 0xf2bfa0,
    sunColor: 0xffd1a3,
    sunDir: [0.35, 0.24, -0.9],
    stars: 0.12,
    wallTint: 0xe6dcd2,
    lampIntensity: 0.55,
    lampEmissive: 0.35,
    cityGlow: 0.35,
    sunbeamOpacity: 0.08,
  },
  day: {
    top: 0x4d7ca8,
    mid: 0x8db2cf,
    horizon: 0xe6e1d6,
    sunColor: 0xfff6e0,
    sunDir: [0.45, 0.55, -0.7],
    stars: 0.0,
    wallTint: 0xf0eae0,
    lampIntensity: 0.22,
    lampEmissive: 0.14,
    cityGlow: 0.04,
    sunbeamOpacity: 0.09,
  },
  dusk: {
    top: 0x262946,
    mid: 0x7a4e5b,
    horizon: 0xe89c72,
    sunColor: 0xffa66b,
    sunDir: [-0.32, 0.2, -0.92],
    stars: 0.28,
    wallTint: 0xd9c8bc,
    lampIntensity: 1.15,
    lampEmissive: 0.72,
    cityGlow: 0.68,
    sunbeamOpacity: 0.06,
  },
  night: {
    top: 0x0c1021,
    mid: 0x171d36,
    horizon: 0x2c2f48,
    sunColor: 0xbcd0f5,
    sunDir: [-0.28, 0.44, -0.85],
    stars: 1.0,
    wallTint: 0x8f8a88,
    lampIntensity: 1.65,
    lampEmissive: 0.92,
    cityGlow: 0.95,
    sunbeamOpacity: 0.0,
  },
};

/**
 * Build a warm, stylized 3D panoramic penpal study corner around the VRM character.
 * Positioned around headHeight so desk, lamp, window, skyline, and sky dome frame every VRM cleanly.
 */
export function buildPanoramicRoom(
  THREE: typeof THREE_TYPE,
  headHeight = 1.48,
): PanoramicRoomHandle {
  const group = new THREE.Group();
  group.name = "sv2-panoramic-room";

  // Anchor proportions cleanly to full standing character height (head to shoes)
  const floorY = Math.max(0, headHeight - 1.52);
  const deskY = floorY + 0.74;

  // 1. 360-degree Atmospheric Shader Sky Dome
  const skyUniforms = {
    uTopColor: { value: new THREE.Color(PALETTES.day.top) },
    uMidColor: { value: new THREE.Color(PALETTES.day.mid) },
    uHorizonColor: { value: new THREE.Color(PALETTES.day.horizon) },
    uSunDir: { value: new THREE.Vector3(...PALETTES.day.sunDir) },
    uSunColor: { value: new THREE.Color(PALETTES.day.sunColor) },
    uStarIntensity: { value: 0.0 },
    uTime: { value: 0.0 },
  };
  const skyMat = new THREE.ShaderMaterial({
    vertexShader: SKY_VERTEX_SHADER,
    fragmentShader: SKY_FRAGMENT_SHADER,
    uniforms: skyUniforms,
    side: THREE.BackSide,
    depthWrite: false,
  });
  const skyDome = new THREE.Mesh(new THREE.SphereGeometry(14, 32, 20), skyMat);
  skyDome.renderOrder = -10;
  group.add(skyDome);

  // 2. Distant Soft City Skyline Outside the Window (z = -4.6)
  const skylineGroup = new THREE.Group();
  skylineGroup.position.set(0, floorY, -4.6);
  const buildingMat = new THREE.MeshStandardMaterial({
    color: 0x3b4152,
    roughness: 0.95,
    metalness: 0.05,
  });
  const litWinMat = new THREE.MeshBasicMaterial({
    color: 0xffd9a0,
    transparent: true,
    opacity: 0.1,
  });

  const buildings: Array<[number, number, number, number]> = [
    [-2.8, 1.85, 0.72, 0.5],
    [-2.0, 2.35, 0.64, 0.5],
    [-1.25, 1.95, 0.78, 0.5],
    [-0.45, 2.55, 0.68, 0.5],
    [0.35, 2.1, 0.76, 0.5],
    [1.15, 2.68, 0.7, 0.5],
    [1.95, 2.0, 0.8, 0.5],
    [2.85, 2.25, 0.75, 0.5],
  ];
  const winGeo = new THREE.PlaneGeometry(0.065, 0.09);
  buildings.forEach(([bx, bh, bw, bd], bIdx) => {
    const bMesh = new THREE.Mesh(new THREE.BoxGeometry(bw, bh, bd), buildingMat);
    bMesh.position.set(bx, bh * 0.5, 0);
    skylineGroup.add(bMesh);

    // Subtle scattered lit apartment windows
    for (let row = 0; row < 5; row += 1) {
      for (let col = 0; col < 3; col += 1) {
        if ((bIdx * 7 + row * 3 + col * 5) % 4 === 0) {
          const wMesh = new THREE.Mesh(winGeo, litWinMat);
          wMesh.position.set(
            bx - bw * 0.28 + col * (bw * 0.28),
            bh * 0.35 + row * 0.24,
            bd * 0.51,
          );
          if (wMesh.position.y < bh - 0.12) {
            skylineGroup.add(wMesh);
          }
        }
      }
    }
  });
  group.add(skylineGroup);

  // 3. Warm Architectural Room Enclosure (Back Wall with Large Panoramic Window Cutout)
  const wallMat = new THREE.MeshStandardMaterial({
    color: 0xf0eae0,
    roughness: 0.92,
    metalness: 0.02,
  });
  const woodMat = new THREE.MeshStandardMaterial({
    color: 0x7c5b43,
    roughness: 0.72,
    metalness: 0.06,
  });
  const darkWoodMat = new THREE.MeshStandardMaterial({
    color: 0x4b382b,
    roughness: 0.65,
    metalness: 0.08,
  });
  const curtainMat = new THREE.MeshStandardMaterial({
    color: 0xf4efe6,
    roughness: 0.95,
    metalness: 0.0,
    transparent: true,
    opacity: 0.84,
    side: THREE.DoubleSide,
  });

  const wallZ = -1.78;
  const winLeft = -1.25;
  const winRight = 1.95;
  const winBottom = floorY + 0.62;
  const winTop = headHeight + 0.92;

  // Back wall surround pieces leaving [winLeft..winRight, winBottom..winTop] open to the sky!
  const addWallBox = (w: number, h: number, d: number, x: number, y: number, z: number, mat = wallMat) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
    m.position.set(x, y, z);
    group.add(m);
    return m;
  };

  // Left back wall pillar
  addWallBox(2.8, 4.2, 0.14, winLeft - 1.4, floorY + 2.1, wallZ);
  // Right back wall pillar
  addWallBox(3.4, 4.2, 0.14, winRight + 1.7, floorY + 2.1, wallZ);
  // Lower wall beneath window sill
  addWallBox(
    winRight - winLeft + 0.2,
    Math.max(0.4, winBottom - floorY),
    0.14,
    (winLeft + winRight) * 0.5,
    floorY + (winBottom - floorY) * 0.5,
    wallZ,
  );
  // Upper header above window
  addWallBox(winRight - winLeft + 0.2, 1.6, 0.14, (winLeft + winRight) * 0.5, winTop + 0.8, wallZ);
  // Warm side return wall on far left (extended forward to z = +4.8 for full-body camera!)
  addWallBox(0.14, 4.2, 7.6, -2.55, floorY + 2.1, 1.8);
  // Subtle right far return wall so orbiting right never exposes an empty edge
  addWallBox(0.14, 4.2, 7.6, 3.65, floorY + 2.1, 1.8);
  // Timber baseboard along back & left walls
  addWallBox(6.4, 0.11, 0.04, 0.5, floorY + 0.055, wallZ + 0.08, darkWoodMat);
  addWallBox(0.04, 0.11, 7.2, -2.47, floorY + 0.055, 1.7, darkWoodMat);
  // Ceiling & warm hardwood floor extended well past full-body camera
  addWallBox(8.6, 0.12, 8.2, 0.5, winTop + 0.65, 1.8);
  addWallBox(8.6, 0.12, 8.2, 0.5, floorY - 0.06, 1.8, darkWoodMat);

  // Warm woven area rug directly under the standing penpal's feet
  const rugOuterMat = new THREE.MeshStandardMaterial({
    color: 0xb86a4b,
    roughness: 0.96,
    metalness: 0.0,
  });
  const rugInnerMat = new THREE.MeshStandardMaterial({
    color: 0xe9e1d4,
    roughness: 0.95,
    metalness: 0.0,
  });
  const rugOuter = new THREE.Mesh(new THREE.CylinderGeometry(0.96, 0.98, 0.012, 36), rugOuterMat);
  rugOuter.position.set(0, floorY + 0.006, 0.05);
  const rugInner = new THREE.Mesh(new THREE.CylinderGeometry(0.84, 0.85, 0.014, 36), rugInnerMat);
  rugInner.position.set(0, floorY + 0.007, 0.05);
  group.add(rugOuter, rugInner);

  // Window timber frame, sill, and thin mullions
  const winW = winRight - winLeft;
  const winH = winTop - winBottom;
  const winCx = (winLeft + winRight) * 0.5;
  const winCy = (winBottom + winTop) * 0.5;

  addWallBox(winW + 0.18, 0.06, 0.24, winCx, winBottom, wallZ + 0.04, woodMat); // Sill
  addWallBox(winW + 0.12, 0.05, 0.18, winCx, winTop, wallZ + 0.02, darkWoodMat); // Top frame
  addWallBox(0.05, winH, 0.18, winLeft, winCy, wallZ + 0.02, darkWoodMat); // Left jamb
  addWallBox(0.05, winH, 0.18, winRight, winCy, wallZ + 0.02, darkWoodMat); // Right jamb
  addWallBox(0.032, winH, 0.05, winCx - 0.1, winCy, wallZ + 0.01, darkWoodMat); // Vertical mullion
  addWallBox(winW, 0.028, 0.05, winCx, winBottom + winH * 0.56, wallZ + 0.01, darkWoodMat); // Horizontal muntin

  // Soft linen curtains flanking the tall window
  const leftCurtain = new THREE.Mesh(new THREE.PlaneGeometry(0.46, winH + 0.22), curtainMat);
  leftCurtain.position.set(winLeft + 0.14, winCy, wallZ + 0.12);
  leftCurtain.rotation.y = 0.08;
  group.add(leftCurtain);

  const rightCurtain = new THREE.Mesh(new THREE.PlaneGeometry(0.52, winH + 0.22), curtainMat);
  rightCurtain.position.set(winRight - 0.16, winCy, wallZ + 0.12);
  rightCurtain.rotation.y = -0.08;
  group.add(rightCurtain);

  // 4. Floating Shelf with Hardcover Books & Potted Plant (left back wall)
  const shelfY = headHeight + 0.16;
  const shelfX = winLeft - 0.52;
  addWallBox(0.84, 0.035, 0.22, shelfX, shelfY, wallZ + 0.16, woodMat);

  const bookColors = [0xb85233, 0x3e5c4e, 0x4b647a, 0xc9a875, 0x6b5668];
  bookColors.forEach((hex, idx) => {
    const bh = 0.18 + (idx % 3) * 0.035;
    const bw = 0.034;
    const bMat = new THREE.MeshStandardMaterial({ color: hex, roughness: 0.78 });
    const book = new THREE.Mesh(new THREE.BoxGeometry(bw, bh, 0.14), bMat);
    book.position.set(shelfX - 0.28 + idx * 0.04, shelfY + 0.018 + bh * 0.5, wallZ + 0.16);
    if (idx === bookColors.length - 1) {
      book.rotation.z = -0.18;
      book.position.x += 0.025;
    }
    group.add(book);
  });

  // Small terracotta potted plant on shelf
  const potMat = new THREE.MeshStandardMaterial({ color: 0xb86344, roughness: 0.85 });
  const pot = new THREE.Mesh(new THREE.CylinderGeometry(0.068, 0.052, 0.11, 14), potMat);
  pot.position.set(shelfX + 0.22, shelfY + 0.072, wallZ + 0.16);
  group.add(pot);

  const leafMat = new THREE.MeshStandardMaterial({ color: 0x486e54, roughness: 0.82 });
  const leafOffsets: Array<[number, number, number, number]> = [
    [0, 0.07, 0, 0.065],
    [-0.045, 0.055, 0.03, 0.05],
    [0.05, 0.05, 0.02, 0.052],
    [0.01, 0.095, -0.02, 0.048],
    [-0.02, 0.04, 0.055, 0.042],
  ];
  leafOffsets.forEach(([lx, ly, lz, lr]) => {
    const leaf = new THREE.Mesh(new THREE.DodecahedronGeometry(lr, 0), leafMat);
    leaf.position.set(shelfX + 0.22 + lx, shelfY + 0.1 + ly, wallZ + 0.16 + lz);
    group.add(leaf);
  });

  // 5. Cozy Side Wooden Desk (placed left-rear beside window so full standing penpal is 100% unobstructed!)
  const deskGroup = new THREE.Group();
  deskGroup.position.set(-1.18, floorY, -0.78);
  deskGroup.rotation.y = 0.28;
  const deskH = deskY - floorY;

  const deskTop = new THREE.Mesh(new THREE.BoxGeometry(1.18, 0.048, 0.62), woodMat);
  deskTop.position.set(0, deskH, 0);
  deskGroup.add(deskTop);

  // 4 tapered dark-wood desk legs resting cleanly on the floor
  const legGeo = new THREE.CylinderGeometry(0.022, 0.016, deskH - 0.02, 10);
  for (const [lx, lz] of [
    [-0.5, -0.24],
    [0.5, -0.24],
    [-0.5, 0.24],
    [0.5, 0.24],
  ]) {
    const leg = new THREE.Mesh(legGeo, darkWoodMat);
    leg.position.set(lx, (deskH - 0.02) * 0.5, lz);
    deskGroup.add(leg);
  }

  // Ceramic mug on desk
  const mugMat = new THREE.MeshStandardMaterial({ color: 0xf3eee6, roughness: 0.35, metalness: 0.05 });
  const coffeeMat = new THREE.MeshStandardMaterial({ color: 0x3b2417, roughness: 0.22 });
  const mugGroup = new THREE.Group();
  mugGroup.position.set(0.32, deskH + 0.024, 0.1);
  const mugBody = new THREE.Mesh(new THREE.CylinderGeometry(0.042, 0.038, 0.092, 18), mugMat);
  mugBody.position.y = 0.046;
  const coffeeDisc = new THREE.Mesh(new THREE.CircleGeometry(0.036, 16), coffeeMat);
  coffeeDisc.rotation.x = -Math.PI / 2;
  coffeeDisc.position.y = 0.088;
  const mugHandle = new THREE.Mesh(new THREE.TorusGeometry(0.024, 0.006, 8, 16, Math.PI), mugMat);
  mugHandle.rotation.z = -Math.PI / 2;
  mugHandle.position.set(0.042, 0.048, 0);
  mugGroup.add(mugBody, coffeeDisc, mugHandle);

  // Gentle coffee steam wisps
  const steamMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.18,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const steamWisps: THREE_TYPE.Mesh[] = [];
  for (let i = 0; i < 3; i += 1) {
    const wisp = new THREE.Mesh(new THREE.PlaneGeometry(0.022, 0.065), steamMat);
    wisp.position.set((i - 1) * 0.016, 0.12 + i * 0.025, 0);
    mugGroup.add(wisp);
    steamWisps.push(wisp);
  }
  deskGroup.add(mugGroup);

  // Open notebook
  const paperMat = new THREE.MeshStandardMaterial({ color: 0xfaf7f0, roughness: 0.9 });
  const coverMat = new THREE.MeshStandardMaterial({ color: 0x45586b, roughness: 0.75 });
  const notebook = new THREE.Group();
  notebook.position.set(0.04, deskH + 0.028, 0.12);
  notebook.rotation.y = 0.18;
  const cover = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.008, 0.17), coverMat);
  const pages = new THREE.Mesh(new THREE.BoxGeometry(0.228, 0.011, 0.16), paperMat);
  pages.position.y = 0.005;
  notebook.add(cover, pages);
  deskGroup.add(notebook);

  // Sleek 3D Desk Smartphone resting face-up beside the notebook (hidden when penpal picks it up!)
  const deskPhoneGroup = new THREE.Group();
  deskPhoneGroup.position.set(0.26, deskH + 0.028, -0.06);
  deskPhoneGroup.rotation.y = -0.32;
  const deskPhoneBodyMat = new THREE.MeshStandardMaterial({
    color: 0xd4cdc0,
    metalness: 0.52,
    roughness: 0.34,
  });
  const deskPhoneScreenMat = new THREE.MeshStandardMaterial({
    color: 0x1e2028,
    emissive: new THREE.Color(0x9ec5f0),
    emissiveIntensity: 0.08,
    roughness: 0.18,
    metalness: 0.15,
  });
  const deskPhoneBody = new THREE.Mesh(
    new THREE.BoxGeometry(0.074, 0.008, 0.146),
    deskPhoneBodyMat,
  );
  const deskPhoneScreen = new THREE.Mesh(
    new THREE.PlaneGeometry(0.066, 0.136),
    deskPhoneScreenMat,
  );
  deskPhoneScreen.rotation.x = -Math.PI / 2;
  deskPhoneScreen.position.y = 0.0046;
  deskPhoneGroup.add(deskPhoneBody, deskPhoneScreen);
  deskGroup.add(deskPhoneGroup);

  // Warm Brass Desk Lamp on left corner of desk with real dynamic PointLight!
  const brassMat = new THREE.MeshStandardMaterial({
    color: 0xc9a063,
    metalness: 0.68,
    roughness: 0.28,
  });
  const lampShadeMat = new THREE.MeshStandardMaterial({
    color: 0xfff1dc,
    emissive: new THREE.Color(0xffb86b),
    emissiveIntensity: 0.25,
    roughness: 0.72,
    side: THREE.DoubleSide,
  });
  const lampGroup = new THREE.Group();
  lampGroup.position.set(-0.34, deskH + 0.024, -0.1);
  const lampBase = new THREE.Mesh(new THREE.CylinderGeometry(0.072, 0.08, 0.024, 18), brassMat);
  lampBase.position.y = 0.012;
  const lampStem = new THREE.Mesh(new THREE.CylinderGeometry(0.011, 0.013, 0.3, 12), brassMat);
  lampStem.position.y = 0.16;
  const lampShade = new THREE.Mesh(new THREE.CylinderGeometry(0.068, 0.128, 0.145, 20, 1, true), lampShadeMat);
  lampShade.position.y = 0.32;
  lampGroup.add(lampBase, lampStem, lampShade);

  const lampLight = new THREE.PointLight(0xffc98b, 0.35, 5.2, 1.5);
  lampLight.position.set(0, 0.28, 0.08);
  lampGroup.add(lampLight);
  deskGroup.add(lampGroup);

  group.add(deskGroup);

  // 6. Subtle Window Sunbeam & Floating Dust Motes (adds unmistakable 3D depth)
  const sunbeamMat = new THREE.MeshBasicMaterial({
    color: 0xfff1d6,
    transparent: true,
    opacity: 0.08,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });
  const sunbeam = new THREE.Mesh(new THREE.PlaneGeometry(1.5, 2.4), sunbeamMat);
  sunbeam.position.set(0.35, headHeight - 0.1, -0.65);
  sunbeam.rotation.set(0.2, -0.42, -0.24);
  group.add(sunbeam);

  const moteCount = 42;
  const motePositions = new Float32Array(moteCount * 3);
  const moteSeeds = new Float32Array(moteCount);
  for (let i = 0; i < moteCount; i += 1) {
    motePositions[i * 3] = (Math.random() - 0.5) * 2.8;
    motePositions[i * 3 + 1] = deskY + 0.08 + Math.random() * 1.4;
    motePositions[i * 3 + 2] = -1.3 + Math.random() * 2.1;
    moteSeeds[i] = Math.random() * Math.PI * 2;
  }
  const moteGeo = new THREE.BufferGeometry();
  moteGeo.setAttribute("position", new THREE.BufferAttribute(motePositions, 3));
  const moteMat = new THREE.PointsMaterial({
    color: 0xfff2d8,
    size: 0.018,
    transparent: true,
    opacity: 0.45,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const motes = new THREE.Points(moteGeo, moteMat);
  group.add(motes);

  // Smoothly interpolated palette state
  const tmpTop = new THREE.Color();
  const tmpMid = new THREE.Color();
  const tmpHor = new THREE.Color();
  const tmpSun = new THREE.Color();
  const tmpWall = new THREE.Color();
  const tmpDir = new THREE.Vector3();

  const update = (
    daylight: DaylightPhase,
    isSleeping: boolean,
    isWoken: boolean,
    elapsedSec: number,
    holdingPhone = false,
  ) => {
    deskPhoneGroup.visible = !holdingPhone;
    deskPhoneScreenMat.emissiveIntensity = isSleeping ? 0.02 : 0.09;
    const pal = PALETTES[daylight];
    const lerpSpeed = 0.04;

    tmpTop.setHex(pal.top);
    tmpMid.setHex(pal.mid);
    tmpHor.setHex(pal.horizon);
    tmpSun.setHex(pal.sunColor);
    tmpWall.setHex(pal.wallTint);
    tmpDir.set(...pal.sunDir);

    skyUniforms.uTopColor.value.lerp(tmpTop, lerpSpeed);
    skyUniforms.uMidColor.value.lerp(tmpMid, lerpSpeed);
    skyUniforms.uHorizonColor.value.lerp(tmpHor, lerpSpeed);
    skyUniforms.uSunColor.value.lerp(tmpSun, lerpSpeed);
    skyUniforms.uSunDir.value.lerp(tmpDir, lerpSpeed);
    skyUniforms.uStarIntensity.value += (pal.stars - skyUniforms.uStarIntensity.value) * lerpSpeed;
    skyUniforms.uTime.value = elapsedSec;

    wallMat.color.lerp(tmpWall, lerpSpeed);

    // Lamp intensity reacts to sleep/wake state (warm bedside lamp!)
    const targetLampI = isWoken
      ? 2.25
      : isSleeping
        ? 0.85
        : pal.lampIntensity;
    const targetLampE = isWoken
      ? 1.15
      : isSleeping
        ? 0.58
        : pal.lampEmissive;

    lampLight.intensity += (targetLampI - lampLight.intensity) * 0.07;
    lampShadeMat.emissiveIntensity += (targetLampE - lampShadeMat.emissiveIntensity) * 0.07;
    litWinMat.opacity += (pal.cityGlow - litWinMat.opacity) * 0.05;
    sunbeamMat.opacity +=
      ((isSleeping ? 0 : pal.sunbeamOpacity) - sunbeamMat.opacity) * 0.05;

    // Gentle coffee steam wisps while awake
    const steamTargetOpacity = isSleeping ? 0 : 0.16;
    steamMat.opacity += (steamTargetOpacity - steamMat.opacity) * 0.06;
    steamWisps.forEach((wisp, idx) => {
      const cycle = (elapsedSec * 0.45 + idx * 0.33) % 1;
      wisp.position.y = 0.11 + cycle * 0.11;
      wisp.position.x = (idx - 1) * 0.015 + Math.sin(elapsedSec * 1.4 + idx) * 0.008;
      wisp.scale.setScalar(0.8 + cycle * 0.45);
    });

    // Subtle floating sunlight/lamp dust motes
    const posAttr = moteGeo.getAttribute("position") as THREE_TYPE.BufferAttribute;
    for (let i = 0; i < moteCount; i += 1) {
      const base = moteSeeds[i];
      const y = posAttr.getY(i) + Math.sin(elapsedSec * 0.45 + base) * 0.00045;
      const x = posAttr.getX(i) + Math.cos(elapsedSec * 0.32 + base) * 0.00035;
      posAttr.setXY(i, x, y);
    }
    posAttr.needsUpdate = true;
    moteMat.opacity = isSleeping ? 0.18 : daylight === "night" ? 0.28 : 0.44;
  };

  const dispose = () => {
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
