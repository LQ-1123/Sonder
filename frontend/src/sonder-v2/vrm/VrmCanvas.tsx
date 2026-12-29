"use client";

import React, { useEffect, useRef, useState } from "react";
import type * as THREE_TYPE from "three";
import type { VRM } from "@pixiv/three-vrm";

import { buildAccessoryGroup, disposeObject3D, type HeadMetrics } from "./accessories";
import { vrmSpeechBus } from "./audioLipSync";
import { loadCustomVrmBlob } from "./storage";
import {
  resolvePresetUrl,
  type DaylightPhase,
  type VrmAppearanceConfig,
  type VrmMoodState,
} from "./types";

interface VrmCanvasProps {
  appearance: VrmAppearanceConfig;
  storageKey: string;
  mood: VrmMoodState;
  daylight: DaylightPhase;
  paused?: boolean;
  variant: "window" | "studio" | "call";
  fallbackAvatar: string;
  friendName: string;
  onPoke?: () => void;
  onFallback2D?: (reason: string) => void;
}

interface OriginalMaterialSnapshot {
  material: THREE_TYPE.Material;
  category: "hair" | "outfit";
  baseColor: THREE_TYPE.Color;
  shadeColor?: THREE_TYPE.Color;
}

function classifyMaterial(meshName: string, matName: string): "hair" | "outfit" | null {
  const combined = `${meshName} ${matName}`.toLowerCase();
  if (
    combined.includes("face") ||
    combined.includes("skin") ||
    combined.includes("eye") ||
    combined.includes("iris") ||
    combined.includes("brow") ||
    combined.includes("lash") ||
    combined.includes("mouth") ||
    combined.includes("tongue") ||
    combined.includes("teeth") ||
    combined.includes("body_00") ||
    combined.includes("f00_000_00_body") ||
    combined.includes("n00_000_00_body")
  ) {
    return null;
  }
  if (combined.includes("hair")) return "hair";
  if (
    combined.includes("cloth") ||
    combined.includes("top") ||
    combined.includes("shirt") ||
    combined.includes("coat") ||
    combined.includes("jacket") ||
    combined.includes("hoodie") ||
    combined.includes("sweater") ||
    combined.includes("blazer") ||
    combined.includes("dress") ||
    combined.includes("onepiece") ||
    combined.includes("uniform") ||
    combined.includes("bottom") ||
    combined.includes("pants") ||
    combined.includes("skirt") ||
    combined.includes("tie") ||
    combined.includes("ribbon") ||
    combined.includes("scarf") ||
    combined.includes("accessory")
  ) {
    return "outfit";
  }
  return null;
}

function applyMaterialTints(
  THREE: typeof THREE_TYPE,
  snapshots: OriginalMaterialSnapshot[],
  hairTint: string,
  outfitTint: string,
): void {
  const hairCol = hairTint ? new THREE.Color(hairTint) : null;
  const outfitCol = outfitTint ? new THREE.Color(outfitTint) : null;

  for (const snap of snapshots) {
    const mat = snap.material as THREE_TYPE.Material & {
      color?: THREE_TYPE.Color;
      shadeColorFactor?: THREE_TYPE.Color;
      uniforms?: Record<string, { value?: unknown }>;
    };
    const tint = snap.category === "hair" ? hairCol : outfitCol;
    const blend = snap.category === "hair" ? 0.62 : 0.56;

    if (mat.color) {
      if (tint) {
        mat.color.copy(snap.baseColor).lerp(tint, blend);
      } else {
        mat.color.copy(snap.baseColor);
      }
    }
    if (mat.shadeColorFactor && snap.shadeColor) {
      if (tint) {
        const darkerTint = tint.clone().multiplyScalar(0.68);
        mat.shadeColorFactor.copy(snap.shadeColor).lerp(darkerTint, blend);
      } else {
        mat.shadeColorFactor.copy(snap.shadeColor);
      }
    }
    mat.needsUpdate = true;
  }
}

function configureLightingForDaylight(
  THREE: typeof THREE_TYPE,
  lights: {
    hemi: THREE_TYPE.HemisphereLight;
    key: THREE_TYPE.DirectionalLight;
    rim: THREE_TYPE.DirectionalLight;
  },
  daylight: DaylightPhase,
  isSleeping: boolean,
): void {
  if (daylight === "dawn") {
    lights.hemi.color.setHex(0xffe7d6);
    lights.hemi.groundColor.setHex(0x8c7b88);
    lights.hemi.intensity = 1.05;
    lights.key.color.setHex(0xffd7b5);
    lights.key.intensity = 1.45;
    lights.rim.color.setHex(0xc9d7f2);
    lights.rim.intensity = 0.6;
  } else if (daylight === "dusk") {
    lights.hemi.color.setHex(0xffd8b8);
    lights.hemi.groundColor.setHex(0x52445a);
    lights.hemi.intensity = 0.92;
    lights.key.color.setHex(0xffb882);
    lights.key.intensity = 1.5;
    lights.rim.color.setHex(0x9a8ab8);
    lights.rim.intensity = 0.7;
  } else if (daylight === "night") {
    lights.hemi.color.setHex(0x7c8db8);
    lights.hemi.groundColor.setHex(0x241f2a);
    lights.hemi.intensity = isSleeping ? 0.48 : 0.72;
    lights.key.color.setHex(0xffd3a3);
    lights.key.intensity = isSleeping ? 0.62 : 1.15;
    lights.rim.color.setHex(0x6e85c2);
    lights.rim.intensity = isSleeping ? 0.35 : 0.65;
  } else {
    // day
    lights.hemi.color.setHex(0xf9f6f0);
    lights.hemi.groundColor.setHex(0x9c8f80);
    lights.hemi.intensity = 1.12;
    lights.key.color.setHex(0xfff5e8);
    lights.key.intensity = 1.45;
    lights.rim.color.setHex(0xd6e6f5);
    lights.rim.intensity = 0.55;
  }
}

export function VrmCanvas({
  appearance,
  storageKey,
  mood,
  daylight,
  paused = false,
  variant,
  fallbackAvatar,
  friendName,
  onPoke,
  onFallback2D,
}: VrmCanvasProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "fallback">("loading");
  const [fallbackReason, setFallbackReason] = useState("");

  // Live reactive refs read inside rAF without rebuilding renderer/model
  const moodRef = useRef<VrmMoodState>(mood);
  const daylightRef = useRef<DaylightPhase>(daylight);
  const pausedRef = useRef<boolean>(paused);
  const appearanceRef = useRef<VrmAppearanceConfig>(appearance);
  const pointerRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const pokeImpulseRef = useRef<number>(0);

  moodRef.current = mood;
  daylightRef.current = daylight;
  pausedRef.current = paused;
  appearanceRef.current = appearance;

  // Imperative handles to apply tint / accessory / light changes immediately without reloading VRM
  const liveRigRef = useRef<{
    THREE: typeof THREE_TYPE;
    vrm: VRM;
    snapshots: OriginalMaterialSnapshot[];
    headBone: THREE_TYPE.Object3D | null;
    headMetrics: HeadMetrics;
    accessoryGroup: THREE_TYPE.Group | null;
    lights: {
      hemi: THREE_TYPE.HemisphereLight;
      key: THREE_TYPE.DirectionalLight;
      rim: THREE_TYPE.DirectionalLight;
    };
  } | null>(null);

  // Sync tint & accessory dynamically on already-loaded VRM
  useEffect(() => {
    const rig = liveRigRef.current;
    if (!rig) return;
    applyMaterialTints(
      rig.THREE,
      rig.snapshots,
      appearance.hairTint,
      appearance.outfitTint,
    );

    if (rig.accessoryGroup && rig.headBone) {
      rig.headBone.remove(rig.accessoryGroup);
      disposeObject3D(rig.accessoryGroup);
      rig.accessoryGroup = null;
    }
    if (rig.headBone && appearance.accessory !== "none") {
      const nextAcc = buildAccessoryGroup(rig.THREE, appearance.accessory, rig.headMetrics);
      if (nextAcc) {
        rig.headBone.add(nextAcc);
        rig.accessoryGroup = nextAcc;
      }
    }
  }, [appearance.hairTint, appearance.outfitTint, appearance.accessory]);

  // Sync daylight & sleeping light immediately
  useEffect(() => {
    const rig = liveRigRef.current;
    if (!rig) return;
    configureLightingForDaylight(rig.THREE, rig.lights, daylight, mood === "sleeping");
  }, [daylight, mood]);

  // Main WebGL + VRM lifecycle (re-runs only when model source or variant changes)
  const modelKey =
    appearance.presetId === "custom"
      ? `custom:${storageKey}:${appearance.customFileName || ""}`
      : `preset:${appearance.presetId}`;

  useEffect(() => {
    if (typeof window === "undefined") return;
    const container = hostRef.current;
    if (!container) return;

    let disposed = false;
    let rafId = 0;
    let resizeObs: ResizeObserver | null = null;
    let renderer: THREE_TYPE.WebGLRenderer | null = null;
    let currentVrm: VRM | null = null;
    let vrmUtilsRef: { deepDispose: (obj: THREE_TYPE.Object3D) => void } | null = null;
    let objectUrlToRevoke: string | null = null;

    setStatus("loading");
    setFallbackReason("");

    const boot = async () => {
      try {
        const [THREE, gltfMod, threeVrm] = await Promise.all([
          import("three"),
          import("three/examples/jsm/loaders/GLTFLoader.js"),
          import("@pixiv/three-vrm"),
        ]);
        if (disposed || !container) return;

        vrmUtilsRef = threeVrm.VRMUtils;

        const width = Math.max(160, container.clientWidth || 340);
        const height = Math.max(180, container.clientHeight || 400);

        renderer = new THREE.WebGLRenderer({
          alpha: true,
          antialias: true,
          powerPreference: "low-power",
        });
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
        renderer.setSize(width, height);
        renderer.outputColorSpace = THREE.SRGBColorSpace;
        renderer.toneMapping = THREE.ACESFilmicToneMapping;
        renderer.toneMappingExposure = 1.05;
        renderer.domElement.className = "sv2-vrm-webgl";
        renderer.domElement.setAttribute("aria-hidden", "true");

        container.innerHTML = "";
        container.appendChild(renderer.domElement);

        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(26, width / height, 0.1, 20);

        // 3-point atmospheric lighting
        const hemi = new THREE.HemisphereLight(0xf9f6f0, 0x9c8f80, 1.1);
        scene.add(hemi);

        const key = new THREE.DirectionalLight(0xfff5e8, 1.45);
        key.position.set(1.2, 1.8, 2.2);
        scene.add(key);

        const rim = new THREE.DirectionalLight(0xd6e6f5, 0.55);
        rim.position.set(-1.4, 1.5, -1.6);
        scene.add(rim);

        const lights = { hemi, key, rim };
        configureLightingForDaylight(THREE, lights, daylightRef.current, moodRef.current === "sleeping");

        // Resolve source URL (preset or IndexedDB custom .vrm)
        let loadUrl = resolvePresetUrl(appearanceRef.current.presetId);
        if (appearanceRef.current.presetId === "custom") {
          const customBuf = await loadCustomVrmBlob(storageKey);
          if (disposed) return;
          if (customBuf) {
            objectUrlToRevoke = URL.createObjectURL(
              new Blob([customBuf], { type: "model/gltf-binary" }),
            );
            loadUrl = objectUrlToRevoke;
          }
        }

        const loader = new gltfMod.GLTFLoader();
        loader.register((parser) => new threeVrm.VRMLoaderPlugin(parser));

        const gltf = await loader.loadAsync(loadUrl);
        if (disposed) return;

        const vrm = gltf.userData.vrm as VRM | undefined;
        if (!vrm) {
          throw new Error("未能从模型中读取 VRM 骨骼数据");
        }
        currentVrm = vrm;

        threeVrm.VRMUtils.removeUnnecessaryVertices(gltf.scene);
        threeVrm.VRMUtils.combineSkeletons(gltf.scene);
        threeVrm.VRMUtils.rotateVRM0(vrm);

        vrm.scene.traverse((obj) => {
          obj.frustumCulled = false;
        });

        scene.add(vrm.scene);
        vrm.scene.updateMatrixWorld(true);

        // Compute normalized bones for animation, plus RAW head/eye bones for attaching rendered 3D accessories!
        const humanoid = vrm.humanoid;
        const headBone = humanoid?.getNormalizedBoneNode("head") ?? null;
        const rawHeadBone = humanoid?.getRawBoneNode("head") ?? headBone;
        const neckBone = humanoid?.getNormalizedBoneNode("neck") ?? null;
        const spineBone = humanoid?.getNormalizedBoneNode("spine") ?? null;
        const chestBone =
          humanoid?.getNormalizedBoneNode("upperChest") ??
          humanoid?.getNormalizedBoneNode("chest") ??
          null;
        const leftUpperArm = humanoid?.getNormalizedBoneNode("leftUpperArm") ?? null;
        const rightUpperArm = humanoid?.getNormalizedBoneNode("rightUpperArm") ?? null;
        const leftLowerArm = humanoid?.getNormalizedBoneNode("leftLowerArm") ?? null;
        const rightLowerArm = humanoid?.getNormalizedBoneNode("rightLowerArm") ?? null;
        const leftShoulder = humanoid?.getNormalizedBoneNode("leftShoulder") ?? null;
        const rightShoulder = humanoid?.getNormalizedBoneNode("rightShoulder") ?? null;
        const rawLeftEye = humanoid?.getRawBoneNode("leftEye") ?? null;
        const rawRightEye = humanoid?.getRawBoneNode("rightEye") ?? null;

        // Detect arm direction sign in world space (left arm extends toward +X in VRM 1.0 / rotated VRM 0.0)
        let leftArmDropSign = -1;
        let rightArmDropSign = 1;
        if (leftUpperArm && leftLowerArm) {
          const uW = new THREE.Vector3();
          const lW = new THREE.Vector3();
          leftUpperArm.getWorldPosition(uW);
          leftLowerArm.getWorldPosition(lW);
          // Test which Z rotation lowers the world Y of leftLowerArm
          leftUpperArm.rotation.z = -1.15;
          vrm.scene.updateMatrixWorld(true);
          const testNeg = new THREE.Vector3();
          leftLowerArm.getWorldPosition(testNeg);

          leftUpperArm.rotation.z = 1.15;
          vrm.scene.updateMatrixWorld(true);
          const testPos = new THREE.Vector3();
          leftLowerArm.getWorldPosition(testPos);

          leftArmDropSign = testNeg.y < testPos.y ? -1 : 1;
          leftUpperArm.rotation.z = leftArmDropSign * 1.18;
        }
        if (rightUpperArm && rightLowerArm) {
          rightUpperArm.rotation.z = -1.15;
          vrm.scene.updateMatrixWorld(true);
          const testNeg = new THREE.Vector3();
          rightLowerArm.getWorldPosition(testNeg);

          rightUpperArm.rotation.z = 1.15;
          vrm.scene.updateMatrixWorld(true);
          const testPos = new THREE.Vector3();
          rightLowerArm.getWorldPosition(testPos);

          rightArmDropSign = testNeg.y < testPos.y ? -1 : 1;
          rightUpperArm.rotation.z = rightArmDropSign * 1.18;
        }
        vrm.scene.updateMatrixWorld(true);

        // Compute exact head/eye metrics in rawHeadBone's local space (inside vrm.scene!)
        const headWorld = new THREE.Vector3(0, 1.48, 0);
        if (rawHeadBone) rawHeadBone.getWorldPosition(headWorld);

        let headMetrics: HeadMetrics = {
          eyeY: 0.068,
          eyeZ: 0.082,
          eyeHalfDist: 0.032,
          headRadius: 0.092,
          forwardSign: 1,
        };
        if (rawHeadBone) {
          const forwardWorld = headWorld.clone().add(new THREE.Vector3(0, 0, 0.1));
          const forwardLocal = rawHeadBone.worldToLocal(forwardWorld.clone());
          const forwardSign: 1 | -1 = forwardLocal.z >= 0 ? 1 : -1;

          if (rawLeftEye && rawRightEye) {
            const leW = new THREE.Vector3();
            const reW = new THREE.Vector3();
            rawLeftEye.getWorldPosition(leW);
            rawRightEye.getWorldPosition(reW);
            const leL = rawHeadBone.worldToLocal(leW.clone());
            const reL = rawHeadBone.worldToLocal(reW.clone());
            const eyeY = (leL.y + reL.y) * 0.5;
            const eyeZ = (leL.z + reL.z) * 0.5;
            const eyeHalfDist = Math.max(0.024, Math.abs(leL.x - reL.x) * 0.5);
            headMetrics = {
              eyeY,
              eyeZ,
              eyeHalfDist,
              headRadius: Math.max(0.086, eyeHalfDist * 2.85),
              forwardSign,
            };
          } else {
            headMetrics = {
              eyeY: 0.068,
              eyeZ: forwardSign * 0.082,
              eyeHalfDist: 0.032,
              headRadius: 0.092,
              forwardSign,
            };
          }
        }

        // Dynamic portrait framing with generous headroom under the top overlay controls
        const targetY =
          variant === "call"
            ? headWorld.y - 0.02
            : headWorld.y - 0.055;
        const camDist =
          variant === "call" ? 1.32 : variant === "studio" ? 1.48 : 1.56;
        const camY = targetY + 0.035;
        camera.position.set(0, camY, camDist);
        camera.lookAt(0, targetY, 0);

        // Create lookAt target object in front of character
        const lookAtTarget = new THREE.Object3D();
        lookAtTarget.position.set(0, headWorld.y, 1.8);
        scene.add(lookAtTarget);
        if (vrm.lookAt) {
          vrm.lookAt.target = lookAtTarget;
        }

        // Snapshot tintable materials (hair / outfit) so re-tinting never muddies original colors
        const snapshots: OriginalMaterialSnapshot[] = [];
        const seenMats = new Set<THREE_TYPE.Material>();
        vrm.scene.traverse((obj) => {
          const mesh = obj as THREE_TYPE.Mesh;
          if (!mesh.isMesh || !mesh.material) return;
          const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
          for (const mat of mats) {
            if (!mat || seenMats.has(mat)) continue;
            const cat = classifyMaterial(mesh.name || "", mat.name || "");
            if (!cat) continue;
            const typedMat = mat as THREE_TYPE.Material & {
              color?: THREE_TYPE.Color;
              shadeColorFactor?: THREE_TYPE.Color;
            };
            if (!typedMat.color) continue;
            seenMats.add(mat);
            snapshots.push({
              material: mat,
              category: cat,
              baseColor: typedMat.color.clone(),
              shadeColor: typedMat.shadeColorFactor?.clone(),
            });
          }
        });

        applyMaterialTints(
          THREE,
          snapshots,
          appearanceRef.current.hairTint,
          appearanceRef.current.outfitTint,
        );

        let accessoryGroup: THREE_TYPE.Group | null = null;
        if (rawHeadBone && appearanceRef.current.accessory !== "none") {
          accessoryGroup = buildAccessoryGroup(THREE, appearanceRef.current.accessory, headMetrics);
          if (accessoryGroup) rawHeadBone.add(accessoryGroup);
        }

        liveRigRef.current = {
          THREE,
          vrm,
          snapshots,
          headBone: rawHeadBone,
          headMetrics,
          accessoryGroup,
          lights,
        };

        // Observe container resize
        resizeObs = new ResizeObserver((entries) => {
          if (!renderer || disposed) return;
          const rect = entries[0]?.contentRect;
          if (!rect || rect.width < 10 || rect.height < 10) return;
          camera.aspect = rect.width / rect.height;
          camera.updateProjectionMatrix();
          renderer.setSize(rect.width, rect.height);
        });
        resizeObs.observe(container);

        // Expression helper supporting both VRM 1.0 and VRM 0.0 mapped preset names
        const setExpr = (name: string, val: number) => {
          const em = vrm.expressionManager;
          if (!em) return;
          try {
            em.setValue(name, Math.max(0, Math.min(1, val)));
          } catch {
            /* ignore unsupported preset */
          }
        };

        // Smooth animation state
        let lastTime = performance.now();
        let elapsed = 0;
        let nextBlinkAt = 2.4 + Math.random() * 2.4;
        let blinkProgress = 0;
        let isBlinking = false;
        const curExpr = { aa: 0, ih: 0, oh: 0, ee: 0, ou: 0, happy: 0, angry: 0, sad: 0, relaxed: 0 };
        const damp = (cur: number, target: number, lambda: number, dt: number) =>
          cur + (target - cur) * (1 - Math.exp(-lambda * dt));

        // Frame once immediately so even paused/first-paint looks alive and not T-posed
        const renderFrame = (dt: number) => {
          elapsed += dt;
          const curMood = moodRef.current;
          const sleeping = curMood === "sleeping";
          const thinking = curMood === "thinking";
          const woken = curMood === "woken";
          const poked = curMood === "poked" || pokeImpulseRef.current > 0.05;
          if (pokeImpulseRef.current > 0) {
            pokeImpulseRef.current = Math.max(0, pokeImpulseRef.current - dt);
          }

          const speech = vrmSpeechBus.sampleSpeech(elapsed);
          const speaking = curMood === "speaking" || speech.level > 0.04;

          // 1. Relaxed arms (never T-pose) + subtle shoulder breathing
          const breathSpeed = sleeping ? 1.15 : 1.85;
          const breath = Math.sin(elapsed * breathSpeed);
          if (leftUpperArm) {
            leftUpperArm.rotation.z = leftArmDropSign * (1.2 + breath * 0.015);
            leftUpperArm.rotation.x = 0.06;
          }
          if (rightUpperArm) {
            rightUpperArm.rotation.z = rightArmDropSign * (1.2 + breath * 0.015);
            rightUpperArm.rotation.x = 0.06;
          }
          if (leftLowerArm) {
            leftLowerArm.rotation.y = leftArmDropSign * 0.14;
            leftLowerArm.rotation.z = leftArmDropSign * 0.08;
          }
          if (rightLowerArm) {
            rightLowerArm.rotation.y = rightArmDropSign * 0.14;
            rightLowerArm.rotation.z = rightArmDropSign * 0.08;
          }
          if (leftShoulder) leftShoulder.rotation.z = leftArmDropSign * (0.04 + breath * 0.012);
          if (rightShoulder) rightShoulder.rotation.z = rightArmDropSign * (0.04 + breath * 0.012);

          // 2. Torso breathing & subtle living sway
          const sway = Math.sin(elapsed * 0.72) * (sleeping ? 0.008 : 0.022);
          if (spineBone) {
            spineBone.rotation.x = damp(spineBone.rotation.x, (sleeping ? 0.05 : 0) + breath * 0.016, 4, dt);
            spineBone.rotation.z = damp(spineBone.rotation.z, sway, 3, dt);
          }
          if (chestBone) {
            chestBone.rotation.x = damp(chestBone.rotation.x, breath * 0.018, 4, dt);
          }

          // 3. Head, neck & eye gaze
          const ptr = pointerRef.current;
          let targetHeadYaw = sleeping ? 0.06 : ptr.x * 0.16 + Math.sin(elapsed * 0.45) * 0.03;
          let targetHeadPitch = sleeping ? 0.22 : -ptr.y * 0.09 + Math.sin(elapsed * 0.65) * 0.018;
          let targetHeadRoll = sleeping ? 0.08 : Math.sin(elapsed * 0.52) * 0.025;

          if (thinking) {
            targetHeadRoll += 0.09;
            targetHeadPitch -= 0.05;
          }
          if (woken) {
            targetHeadPitch = -0.05;
            targetHeadRoll = -0.06;
          }
          if (poked) {
            targetHeadYaw = 0;
            targetHeadRoll = sleeping ? 0.12 : 0.09;
            targetHeadPitch = sleeping ? 0.1 : -0.04;
          }
          if (speaking) {
            targetHeadPitch += Math.sin(elapsed * 5.2) * (0.025 + speech.level * 0.04);
            targetHeadYaw += Math.sin(elapsed * 2.1) * 0.035;
          } else if (speech.userMicLevel > 0.08 && !sleeping) {
            // Attentive listening micro-nod during voice call
            targetHeadPitch += Math.sin(elapsed * 4.4) * 0.05 * speech.userMicLevel;
          }

          if (neckBone) {
            neckBone.rotation.y = damp(neckBone.rotation.y, targetHeadYaw * 0.45, 5, dt);
            neckBone.rotation.x = damp(neckBone.rotation.x, targetHeadPitch * 0.45, 5, dt);
            neckBone.rotation.z = damp(neckBone.rotation.z, targetHeadRoll * 0.4, 5, dt);
          }
          if (headBone) {
            headBone.rotation.y = damp(headBone.rotation.y, targetHeadYaw * 0.55, 6, dt);
            headBone.rotation.x = damp(headBone.rotation.x, targetHeadPitch * 0.55, 6, dt);
            headBone.rotation.z = damp(headBone.rotation.z, targetHeadRoll * 0.6, 6, dt);
          }

          // Smooth eye lookAt target
          lookAtTarget.position.x = damp(lookAtTarget.position.x, sleeping ? 0 : ptr.x * 0.45, 6, dt);
          lookAtTarget.position.y = damp(
            lookAtTarget.position.y,
            sleeping ? headWorld.y - 0.35 : headWorld.y - ptr.y * 0.28,
            6,
            dt,
          );

          // 4. Blinking
          let blinkVal = 0;
          if (sleeping) {
            blinkVal = poked ? 0.55 : 1.0;
          } else {
            if (!isBlinking && elapsed >= nextBlinkAt) {
              isBlinking = true;
              blinkProgress = 0;
            }
            if (isBlinking) {
              blinkProgress += dt * 7.5;
              if (blinkProgress >= 1) {
                isBlinking = false;
                nextBlinkAt = elapsed + 2.6 + Math.random() * 3.4;
                blinkVal = 0;
              } else {
                blinkVal = Math.sin(blinkProgress * Math.PI);
              }
            }
          }
          setExpr("blink", blinkVal);

          // 5. Mood & Lip-sync expressions
          const tHappy = poked && !sleeping ? 0.68 : speaking ? 0.16 : !sleeping && !woken ? 0.08 : 0;
          const tAngry = woken ? 0.46 : 0;
          const tSad = woken ? 0.24 : 0;
          const tRelaxed = sleeping ? 0.32 : thinking ? 0.12 : 0;

          curExpr.happy = damp(curExpr.happy, tHappy, 7, dt);
          curExpr.angry = damp(curExpr.angry, tAngry, 7, dt);
          curExpr.sad = damp(curExpr.sad, tSad, 7, dt);
          curExpr.relaxed = damp(curExpr.relaxed, tRelaxed, 5, dt);

          curExpr.aa = damp(curExpr.aa, speaking ? speech.aa : 0, 18, dt);
          curExpr.oh = damp(curExpr.oh, speaking ? speech.oh : 0, 16, dt);
          curExpr.ou = damp(curExpr.ou, speaking ? speech.ou : 0, 16, dt);
          curExpr.ih = damp(curExpr.ih, speaking ? speech.ih : 0, 18, dt);
          curExpr.ee = damp(curExpr.ee, speaking ? speech.ee : 0, 18, dt);

          setExpr("happy", curExpr.happy);
          setExpr("angry", curExpr.angry);
          setExpr("sad", curExpr.sad);
          setExpr("relaxed", curExpr.relaxed);
          setExpr("aa", curExpr.aa);
          setExpr("oh", curExpr.oh);
          setExpr("ou", curExpr.ou);
          setExpr("ih", curExpr.ih);
          setExpr("ee", curExpr.ee);

          vrm.update(dt);
          renderer?.render(scene, camera);
        };

        renderFrame(0.016);
        setStatus("ready");

        const loop = (now: number) => {
          if (disposed) return;
          rafId = window.requestAnimationFrame(loop);
          const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) * 0.001));
          lastTime = now;
          if (pausedRef.current || (typeof document !== "undefined" && document.hidden)) {
            return;
          }
          renderFrame(dt);
        };
        rafId = window.requestAnimationFrame(loop);
      } catch (err) {
        if (disposed) return;
        const msg = err instanceof Error ? err.message : "3D 场景初始化失败";
        setFallbackReason(msg);
        setStatus("fallback");
        onFallback2D?.(msg);
      }
    };

    void boot();

    return () => {
      disposed = true;
      liveRigRef.current = null;
      if (rafId) window.cancelAnimationFrame(rafId);
      if (resizeObs) resizeObs.disconnect();
      if (objectUrlToRevoke) URL.revokeObjectURL(objectUrlToRevoke);
      if (currentVrm && vrmUtilsRef) {
        try {
          vrmUtilsRef.deepDispose(currentVrm.scene);
        } catch {
          /* ignore */
        }
      }
      if (renderer) {
        renderer.dispose();
        renderer.domElement.remove();
      }
    };
  }, [modelKey, storageKey, variant, onFallback2D]);

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const nx = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    const ny = ((e.clientY - rect.top) / rect.height) * 2 - 1;
    pointerRef.current = {
      x: Math.max(-1, Math.min(1, nx)),
      y: Math.max(-1, Math.min(1, ny)),
    };
  };

  const handlePointerLeave = () => {
    pointerRef.current = { x: 0, y: 0 };
  };

  const handleTap = () => {
    pokeImpulseRef.current = 1.8;
    onPoke?.();
  };

  return (
    <div
      className={`sv2-vrm-stage is-${variant} ${status === "ready" ? "is-ready" : ""}`}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      onClick={handleTap}
      role="button"
      tabIndex={0}
      aria-label={`与 ${friendName} 的 3D 形象互动`}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          handleTap();
        }
      }}
    >
      <div className="sv2-vrm-canvas-host" ref={hostRef} />

      {status === "loading" ? (
        <div className="sv2-vrm-loading" aria-live="polite">
          <img
            className="sv2-vrm-fallback-img is-breathing"
            src={fallbackAvatar}
            alt={friendName}
            width={76}
            height={76}
          />
          <span>正在点亮 {friendName} 的窗景…</span>
        </div>
      ) : null}

      {status === "fallback" ? (
        <div className="sv2-vrm-fallback" title={fallbackReason || "已自动切换至 2D 视图"}>
          <img
            className={`sv2-vrm-fallback-img ${mood === "speaking" ? "is-speaking" : "is-breathing"}`}
            src={fallbackAvatar}
            alt={friendName}
            width={92}
            height={92}
          />
          <span className="sv2-vrm-fallback-cap">2D 省电窗景</span>
        </div>
      ) : null}
    </div>
  );
}
