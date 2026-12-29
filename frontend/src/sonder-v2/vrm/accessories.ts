import type * as THREE_TYPE from "three";
import type { VrmAccessoryId } from "./types";

export interface HeadMetrics {
  eyeY: number;
  eyeZ: number;
  eyeHalfDist: number;
  headRadius: number;
  forwardSign: 1 | -1;
}

export function disposeObject3D(root: THREE_TYPE.Object3D): void {
  root.traverse((obj) => {
    const mesh = obj as THREE_TYPE.Mesh;
    if (mesh.geometry) {
      mesh.geometry.dispose();
    }
    const mat = mesh.material;
    if (Array.isArray(mat)) {
      mat.forEach((m) => m.dispose());
    } else if (mat) {
      mat.dispose();
    }
  });
}

/**
 * Build sleek editorial 3D accessories attached to the normalized VRM head bone.
 * Positioned dynamically from eye bone metrics so alignment stays clean across presets.
 */
export function buildAccessoryGroup(
  THREE: typeof THREE_TYPE,
  accessory: VrmAccessoryId,
  metrics: HeadMetrics,
): THREE_TYPE.Group | null {
  if (accessory === "none") return null;

  const group = new THREE.Group();
  group.name = `sv2-accessory-${accessory}`;
  const { eyeY, eyeZ, eyeHalfDist, headRadius, forwardSign } = metrics;

  if (accessory === "round_glasses" || accessory === "square_glasses") {
    const frameMat = new THREE.MeshStandardMaterial({
      color: accessory === "round_glasses" ? 0x3b2d23 : 0x22201e,
      metalness: 0.55,
      roughness: 0.32,
    });
    const lensMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.14,
      metalness: 0.2,
      roughness: 0.08,
      depthWrite: false,
      side: THREE.DoubleSide,
    });

    const lensCenterX = Math.max(eyeHalfDist * 1.22, 0.036);
    const lensY = eyeY - 0.004;
    const lensRadius = Math.max(0.024, lensCenterX * 0.68);
    // VRoid eye bones sit at the eyeball center (~5-6cm behind the nose bridge & bangs);
    // place frames cleanly in front of the nose bridge and eye plane.
    const glassesZ = forwardSign * Math.max(Math.abs(eyeZ) + 0.064, 0.116);

    if (accessory === "round_glasses") {
      const ringGeo = new THREE.TorusGeometry(lensRadius, 0.0022, 14, 36);
      const lensGeo = new THREE.CircleGeometry(lensRadius * 0.96, 24);
      for (const side of [-1, 1]) {
        const rim = new THREE.Mesh(ringGeo, frameMat);
        rim.position.set(side * lensCenterX, lensY, glassesZ);
        group.add(rim);

        const lens = new THREE.Mesh(lensGeo, lensMat);
        lens.position.set(side * lensCenterX, lensY, glassesZ);
        group.add(lens);
      }
    } else {
      const w = lensRadius * 2.12;
      const h = lensRadius * 1.5;
      const barT = 0.0026;
      const topGeo = new THREE.BoxGeometry(w, barT, 0.003);
      const sideGeo = new THREE.BoxGeometry(barT, h, 0.003);
      const lensGeo = new THREE.PlaneGeometry(w - barT, h - barT);

      for (const side of [-1, 1]) {
        const cx = side * lensCenterX;
        const top = new THREE.Mesh(topGeo, frameMat);
        top.position.set(cx, lensY + h * 0.5, glassesZ);
        const bottom = new THREE.Mesh(topGeo, frameMat);
        bottom.position.set(cx, lensY - h * 0.5, glassesZ);
        const outer = new THREE.Mesh(sideGeo, frameMat);
        outer.position.set(cx + side * w * 0.5, lensY, glassesZ);
        const inner = new THREE.Mesh(sideGeo, frameMat);
        inner.position.set(cx - side * w * 0.5, lensY, glassesZ);
        const lens = new THREE.Mesh(lensGeo, lensMat);
        lens.position.set(cx, lensY, glassesZ);
        group.add(top, bottom, outer, inner, lens);
      }
    }

    // Nose bridge
    const bridgeW = Math.max(0.01, (lensCenterX - lensRadius) * 2.15);
    const bridge = new THREE.Mesh(
      new THREE.CylinderGeometry(0.0018, 0.0018, bridgeW, 8),
      frameMat,
    );
    bridge.rotation.z = Math.PI / 2;
    bridge.position.set(0, lensY + lensRadius * 0.14, glassesZ);
    group.add(bridge);

    // Subtle temples extending back toward ears
    const templeLen = Math.max(0.085, headRadius * 0.95);
    const templeGeo = new THREE.BoxGeometry(0.002, 0.0024, templeLen);
    for (const side of [-1, 1]) {
      const temple = new THREE.Mesh(templeGeo, frameMat);
      temple.position.set(
        side * (lensCenterX + lensRadius * 0.98),
        lensY + lensRadius * 0.16,
        glassesZ - forwardSign * templeLen * 0.5,
      );
      group.add(temple);
    }

    return group;
  }

  if (accessory === "headphones") {
    const bandMat = new THREE.MeshStandardMaterial({
      color: 0x2c2927,
      metalness: 0.25,
      roughness: 0.45,
    });
    const accentMat = new THREE.MeshStandardMaterial({
      color: 0xb85233,
      metalness: 0.35,
      roughness: 0.38,
    });
    const cushionMat = new THREE.MeshStandardMaterial({
      color: 0x1e1c1a,
      metalness: 0.05,
      roughness: 0.85,
    });

    const earX = Math.max(0.108, headRadius * 1.18);
    const earY = eyeY + 0.006;
    const earZ = eyeZ - forwardSign * 0.032;

    // Over-head arch
    const archGeo = new THREE.TorusGeometry(earX * 1.02, 0.011, 14, 36, Math.PI);
    const arch = new THREE.Mesh(archGeo, bandMat);
    arch.position.set(0, earY + 0.028, earZ);
    group.add(arch);

    // Ear cups + soft cushions + warm terracotta trim rings
    const cupGeo = new THREE.CylinderGeometry(0.036, 0.033, 0.022, 24);
    const cushionGeo = new THREE.TorusGeometry(0.031, 0.011, 12, 24);
    const trimGeo = new THREE.TorusGeometry(0.024, 0.0024, 10, 24);

    for (const side of [-1, 1]) {
      const cup = new THREE.Mesh(cupGeo, bandMat);
      cup.rotation.z = Math.PI / 2;
      cup.position.set(side * (earX + 0.008), earY, earZ);
      group.add(cup);

      const cushion = new THREE.Mesh(cushionGeo, cushionMat);
      cushion.rotation.y = Math.PI / 2;
      cushion.position.set(side * (earX - 0.003), earY, earZ);
      group.add(cushion);

      const trim = new THREE.Mesh(trimGeo, accentMat);
      trim.rotation.y = Math.PI / 2;
      trim.position.set(side * (earX + 0.019), earY, earZ);
      group.add(trim);
    }

    return group;
  }

  return null;
}
