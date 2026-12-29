import type * as THREE_TYPE from "three";

export interface RealisticPhoneHandle {
  group: THREE_TYPE.Group;
  glowLight: THREE_TYPE.PointLight;
  setTypingPulse: (intensity: number, elapsedSec: number) => void;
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

function buildOledScreenTexture(THREE: typeof THREE_TYPE): THREE_TYPE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 512;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  // Warm paper OLED background matching Sonder light-skeuomorphic UI
  const bgGrad = ctx.createLinearGradient(0, 0, 0, 512);
  bgGrad.addColorStop(0, "#fbf8f2");
  bgGrad.addColorStop(1, "#f2ece2");
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, 256, 512);

  // Subtle top bar & Dynamic Island pill
  ctx.fillStyle = "#16171a";
  ctx.beginPath();
  ctx.roundRect(86, 14, 84, 18, 9);
  ctx.fill();

  // Header bar
  ctx.fillStyle = "rgba(44, 38, 34, 0.08)";
  ctx.fillRect(0, 44, 256, 1);
  ctx.fillStyle = "#2f2a26";
  ctx.font = "600 13px sans-serif";
  ctx.fillText("Sonder", 22, 36);

  // Incoming cream chat bubbles (left)
  const drawBubble = (x: number, y: number, w: number, h: number, fill: string, lineColor: string) => {
    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, 14);
    ctx.fill();
    ctx.fillStyle = lineColor;
    ctx.beginPath();
    ctx.roundRect(x + 12, y + 13, w * 0.68, 6, 3);
    ctx.fill();
    if (h > 36) {
      ctx.beginPath();
      ctx.roundRect(x + 12, y + 25, w * 0.48, 6, 3);
      ctx.fill();
    }
  };

  drawBubble(18, 72, 168, 48, "#ffffff", "rgba(56,48,42,0.22)");
  drawBubble(92, 134, 146, 36, "#e6d8c7", "rgba(56,48,42,0.28)");
  drawBubble(18, 184, 178, 56, "#ffffff", "rgba(56,48,42,0.22)");
  drawBubble(76, 254, 162, 46, "#d98261", "rgba(255,255,255,0.52)");
  drawBubble(18, 314, 154, 42, "#ffffff", "rgba(56,48,42,0.22)");

  // Active typing indicator bubble (3 terracotta dots)
  ctx.fillStyle = "#ffffff";
  ctx.beginPath();
  ctx.roundRect(18, 370, 68, 28, 14);
  ctx.fill();
  ctx.fillStyle = "#c96f4d";
  for (let i = 0; i < 3; i += 1) {
    ctx.beginPath();
    ctx.arc(36 + i * 16, 384, 3.5, 0, Math.PI * 2);
    ctx.fill();
  }

  // Bottom composer bar & soft on-screen keyboard block
  ctx.fillStyle = "#ede6db";
  ctx.beginPath();
  ctx.roundRect(16, 412, 224, 30, 15);
  ctx.fill();

  ctx.fillStyle = "#e2dad0";
  ctx.fillRect(0, 452, 256, 60);
  ctx.fillStyle = "#f9f6f1";
  for (let row = 0; row < 2; row += 1) {
    for (let col = 0; col < 8; col += 1) {
      ctx.beginPath();
      ctx.roundRect(12 + col * 29, 460 + row * 22, 24, 16, 4);
      ctx.fill();
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Build a beveled rounded-corner 3D smartphone prop with brushed titanium frame,
 * frosted glass back, triple-lens camera island, glowing OLED chat screen, and soft face light.
 * Local axes: +Z faces front screen (aimed at character's eyes via lookAt), -Z faces rear camera island.
 */
export function buildRealisticPhone(THREE: typeof THREE_TYPE): RealisticPhoneHandle {
  const group = new THREE.Group();
  group.name = "sv2-hand-phone";

  const phoneW = 0.072;
  const phoneH = 0.148;
  const bodyDepth = 0.006;
  const bevel = 0.0011;
  const cornerR = 0.011;

  // 1. Brushed Natural Titanium Chassis (rounded ExtrudeGeometry with smooth bevels)
  const chassisShape = makeRoundedRectShape(THREE, phoneW - bevel * 2, phoneH - bevel * 2, cornerR);
  const chassisGeo = new THREE.ExtrudeGeometry(chassisShape, {
    depth: bodyDepth,
    bevelEnabled: true,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelSegments: 4,
    curveSegments: 16,
  });
  chassisGeo.translate(0, 0, -bodyDepth * 0.5);
  chassisGeo.computeVertexNormals();

  const titaniumMat = new THREE.MeshStandardMaterial({
    color: 0xd5cec1,
    metalness: 0.76,
    roughness: 0.28,
  });
  const chassisMesh = new THREE.Mesh(chassisGeo, titaniumMat);
  chassisMesh.castShadow = true;
  chassisMesh.receiveShadow = true;
  group.add(chassisMesh);

  // 2. Matte Frosted Warm-Stone Back Glass (-Z)
  const backGlassShape = makeRoundedRectShape(THREE, phoneW - 0.005, phoneH - 0.005, cornerR - 0.0018);
  const backGlassGeo = new THREE.ShapeGeometry(backGlassShape, 16);
  const backGlassMat = new THREE.MeshStandardMaterial({
    color: 0xeae5db,
    metalness: 0.12,
    roughness: 0.44,
  });
  const backGlassMesh = new THREE.Mesh(backGlassGeo, backGlassMat);
  backGlassMesh.rotation.y = Math.PI;
  backGlassMesh.position.z = -(bodyDepth * 0.5 + bevel + 0.00025);
  group.add(backGlassMesh);

  // 3. Rounded-Square Camera Island + Triple Sapphire Lenses + LED Flash (-Z, upper right in local X)
  const islandShape = makeRoundedRectShape(THREE, 0.028, 0.030, 0.0065);
  const islandGeo = new THREE.ExtrudeGeometry(islandShape, {
    depth: 0.0018,
    bevelEnabled: true,
    bevelThickness: 0.00045,
    bevelSize: 0.00045,
    bevelSegments: 2,
    curveSegments: 12,
  });
  const islandMat = new THREE.MeshStandardMaterial({
    color: 0xd0c8ba,
    metalness: 0.48,
    roughness: 0.26,
  });
  const islandMesh = new THREE.Mesh(islandGeo, islandMat);
  islandMesh.rotation.y = Math.PI;
  islandMesh.position.set(0.0155, 0.0475, -(bodyDepth * 0.5 + bevel));
  group.add(islandMesh);

  const ringMat = new THREE.MeshStandardMaterial({
    color: 0xb9b0a2,
    metalness: 0.85,
    roughness: 0.22,
  });
  const lensGlassMat = new THREE.MeshStandardMaterial({
    color: 0x0e1118,
    metalness: 0.92,
    roughness: 0.08,
  });
  const coatingMat = new THREE.MeshBasicMaterial({ color: 0x263f66 });

  const ringGeo = new THREE.CylinderGeometry(0.0053, 0.0053, 0.0016, 18);
  const glassGeo = new THREE.CylinderGeometry(0.0041, 0.0041, 0.0018, 16);
  const pupilGeo = new THREE.CircleGeometry(0.0018, 12);

  const lensPositions: Array<[number, number]> = [
    [0.0215, 0.054],
    [0.0215, 0.041],
    [0.0095, 0.0475],
  ];
  const lensZ = -(bodyDepth * 0.5 + bevel + 0.0024);
  for (const [lx, ly] of lensPositions) {
    const ring = new THREE.Mesh(ringGeo, ringMat);
    ring.rotation.x = Math.PI / 2;
    ring.position.set(lx, ly, lensZ);
    const glass = new THREE.Mesh(glassGeo, lensGlassMat);
    glass.rotation.x = Math.PI / 2;
    glass.position.set(lx, ly, lensZ - 0.00025);
    const pupil = new THREE.Mesh(pupilGeo, coatingMat);
    pupil.rotation.y = Math.PI;
    pupil.position.set(lx, ly, lensZ - 0.00125);
    group.add(ring, glass, pupil);
  }

  // LED flash & LiDAR sensor dots
  const flashMat = new THREE.MeshStandardMaterial({
    color: 0xfff5d6,
    emissive: new THREE.Color(0xffe7a8),
    emissiveIntensity: 0.12,
    roughness: 0.3,
  });
  const flash = new THREE.Mesh(new THREE.CircleGeometry(0.0022, 12), flashMat);
  flash.rotation.y = Math.PI;
  flash.position.set(0.0095, 0.0558, lensZ + 0.0002);
  const lidar = new THREE.Mesh(new THREE.CircleGeometry(0.0018, 12), lensGlassMat);
  lidar.rotation.y = Math.PI;
  lidar.position.set(0.0095, 0.0392, lensZ + 0.0002);
  group.add(flash, lidar);

  // 4. Anodized Side Hardware Buttons (±X rails)
  const btnMat = new THREE.MeshStandardMaterial({
    color: 0xbeb5a7,
    metalness: 0.82,
    roughness: 0.24,
  });
  const powerBtn = new THREE.Mesh(new THREE.BoxGeometry(0.0014, 0.018, 0.0026), btnMat);
  powerBtn.position.set(phoneW * 0.5 + 0.0005, 0.022, 0);
  const volUp = new THREE.Mesh(new THREE.BoxGeometry(0.0014, 0.012, 0.0026), btnMat);
  volUp.position.set(-(phoneW * 0.5 + 0.0005), 0.032, 0);
  const volDn = new THREE.Mesh(new THREE.BoxGeometry(0.0014, 0.012, 0.0026), btnMat);
  volDn.position.set(-(phoneW * 0.5 + 0.0005), 0.015, 0);
  group.add(powerBtn, volUp, volDn);

  // 5. Front Black OLED Inner Bezel & Glowing Sonder Chat Screen (+Z)
  const bezelShape = makeRoundedRectShape(THREE, phoneW - 0.0042, phoneH - 0.0042, cornerR - 0.0015);
  const bezelGeo = new THREE.ShapeGeometry(bezelShape, 16);
  const bezelMat = new THREE.MeshStandardMaterial({
    color: 0x101216,
    metalness: 0.25,
    roughness: 0.14,
  });
  const bezelMesh = new THREE.Mesh(bezelGeo, bezelMat);
  bezelMesh.position.z = bodyDepth * 0.5 + bevel + 0.0002;
  group.add(bezelMesh);

  const screenTex = buildOledScreenTexture(THREE);
  const screenMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    map: screenTex ?? undefined,
  });
  const screenMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(phoneW - 0.009, phoneH - 0.010),
    screenMat,
  );
  screenMesh.position.z = bodyDepth * 0.5 + bevel + 0.0005;
  group.add(screenMesh);

  // 6. Soft Screen Bounce Light illuminating the penpal's chin & eyes
  const glowLight = new THREE.PointLight(0xdcebff, 0, 1.45, 1.8);
  glowLight.position.set(0, 0.01, 0.068);
  group.add(glowLight);

  const setTypingPulse = (intensity: number, elapsedSec: number) => {
    const pulse = 0.92 + 0.08 * Math.sin(elapsedSec * 9.0);
    glowLight.intensity = intensity * pulse;
  };

  const dispose = () => {
    if (screenTex) screenTex.dispose();
    group.traverse((obj) => {
      const mesh = obj as THREE_TYPE.Mesh;
      if (mesh.geometry) mesh.geometry.dispose();
      const mat = mesh.material;
      if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
      else if (mat) mat.dispose();
    });
  };

  return { group, glowLight, setTypingPulse, dispose };
}
