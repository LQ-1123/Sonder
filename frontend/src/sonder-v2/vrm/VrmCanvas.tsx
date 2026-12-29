"use client";

import React, { useEffect, useRef, useState } from "react";
import type * as THREE_TYPE from "three";
import type { VRM } from "@pixiv/three-vrm";

import { buildAccessoryGroup, disposeObject3D, type HeadMetrics } from "./accessories";
import { vrmSpeechBus } from "./audioLipSync";
import { setVrmPortrait } from "./portraitStore";
import { buildPanoramicRoom, type PanoramicRoomHandle } from "./roomScene";
import { loadCustomVrmBlob } from "./storage";
import {
  resolvePresetUrl,
  type DaylightPhase,
  type VrmAppearanceConfig,
  type VrmMoodState,
  type VrmStageMode,
} from "./types";

interface VrmCanvasProps {
  appearance: VrmAppearanceConfig;
  storageKey: string;
  mood: VrmMoodState;
  daylight: DaylightPhase;
  stageMode: VrmStageMode;
  paused?: boolean;
  friendName: string;
  onPoke?: () => void;
  onOrbitChange?: (isOffCenter: boolean) => void;
  resetOrbitSignal?: number;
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
  lights: {
    hemi: THREE_TYPE.HemisphereLight;
    key: THREE_TYPE.DirectionalLight;
    rim: THREE_TYPE.DirectionalLight;
  },
  daylight: DaylightPhase,
  isSleeping: boolean,
  isWoken: boolean,
): void {
  if (daylight === "dawn") {
    lights.hemi.color.setHex(0xffe7d6);
    lights.hemi.groundColor.setHex(0x7a6a78);
    lights.hemi.intensity = 1.05;
    lights.key.color.setHex(0xffd7b5);
    lights.key.intensity = 1.45;
    lights.rim.color.setHex(0xc9d7f2);
    lights.rim.intensity = 0.6;
  } else if (daylight === "dusk") {
    lights.hemi.color.setHex(0xffd8b8);
    lights.hemi.groundColor.setHex(0x4a3d52);
    lights.hemi.intensity = 0.92;
    lights.key.color.setHex(0xffb882);
    lights.key.intensity = 1.45;
    lights.rim.color.setHex(0x9a8ab8);
    lights.rim.intensity = 0.72;
  } else if (daylight === "night") {
    lights.hemi.color.setHex(0x7c8db8);
    lights.hemi.groundColor.setHex(0x211c28);
    lights.hemi.intensity = isWoken ? 0.78 : isSleeping ? 0.48 : 0.68;
    lights.key.color.setHex(0xffd3a3);
    lights.key.intensity = isWoken ? 1.25 : isSleeping ? 0.65 : 1.08;
    lights.rim.color.setHex(0x6e85c2);
    lights.rim.intensity = isSleeping ? 0.35 : 0.65;
  } else {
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
  stageMode,
  paused = false,
  friendName,
  onPoke,
  onOrbitChange,
  resetOrbitSignal = 0,
}: VrmCanvasProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [errorDetail, setErrorDetail] = useState("");

  // Live reactive refs read inside rAF without rebuilding renderer/model
  const moodRef = useRef<VrmMoodState>(mood);
  const daylightRef = useRef<DaylightPhase>(daylight);
  const stageModeRef = useRef<VrmStageMode>(stageMode);
  const pausedRef = useRef<boolean>(paused);
  const appearanceRef = useRef<VrmAppearanceConfig>(appearance);
  const storageKeyRef = useRef<string>(storageKey);
  const pointerRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const pokeImpulseRef = useRef<number>(0);

  // Interactive camera orbit & zoom targets
  const orbitTargetRef = useRef<{ yaw: number; pitch: number; zoom: number }>({
    yaw: 0,
    pitch: 0,
    zoom: 0,
  });
  const dragRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    movedPx: number;
  }>({ active: false, startX: 0, startY: 0, lastX: 0, lastY: 0, movedPx: 0 });
  const offCenterNotifiedRef = useRef<boolean>(false);

  moodRef.current = mood;
  daylightRef.current = daylight;
  stageModeRef.current = stageMode;
  pausedRef.current = paused;
  appearanceRef.current = appearance;
  storageKeyRef.current = storageKey;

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
    requestPortraitCapture: () => void;
  } | null>(null);

  // Reset orbit smoothly when user clicks "重置视角" or enters call mode
  useEffect(() => {
    orbitTargetRef.current = { yaw: 0, pitch: 0, zoom: 0 };
    if (offCenterNotifiedRef.current) {
      offCenterNotifiedRef.current = false;
      onOrbitChange?.(false);
    }
  }, [resetOrbitSignal, stageMode, onOrbitChange]);

  // Apply hair/outfit tint & 3D accessory immediately on already-loaded VRM + recapture 3D headshot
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
    rig.requestPortraitCapture();
  }, [appearance.hairTint, appearance.outfitTint, appearance.accessory]);

  // Sync daylight & sleeping/woken lighting
  useEffect(() => {
    const rig = liveRigRef.current;
    if (!rig) return;
    configureLightingForDaylight(
      rig.lights,
      daylight,
      mood === "sleeping",
      mood === "woken",
    );
  }, [daylight, mood]);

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
    let roomHandle: PanoramicRoomHandle | null = null;
    let handPhoneRef: THREE_TYPE.Group | null = null;
    let vrmUtilsRef: { deepDispose: (obj: THREE_TYPE.Object3D) => void } | null = null;
    let objectUrlToRevoke: string | null = null;

    setStatus("loading");
    setErrorDetail("");

    const boot = async () => {
      try {
        const [THREE, gltfMod, threeVrm] = await Promise.all([
          import("three"),
          import("three/examples/jsm/loaders/GLTFLoader.js"),
          import("@pixiv/three-vrm"),
        ]);
        if (disposed || !container) return;

        vrmUtilsRef = threeVrm.VRMUtils;

        let viewW = Math.max(200, container.clientWidth || window.innerWidth || 960);
        let viewH = Math.max(200, container.clientHeight || window.innerHeight || 680);

        renderer = new THREE.WebGLRenderer({
          alpha: false,
          antialias: true,
          powerPreference: "high-performance",
        });
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
        renderer.setSize(viewW, viewH);
        renderer.outputColorSpace = THREE.SRGBColorSpace;
        renderer.toneMapping = THREE.ACESFilmicToneMapping;
        renderer.toneMappingExposure = 1.06;
        renderer.domElement.className = "sv2-vrm-webgl";
        renderer.domElement.setAttribute("aria-hidden", "true");

        container.innerHTML = "";
        container.appendChild(renderer.domElement);

        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(34, viewW / viewH, 0.1, 42);

        // 3-point atmospheric lighting
        const hemi = new THREE.HemisphereLight(0xf9f6f0, 0x9c8f80, 1.1);
        scene.add(hemi);

        const key = new THREE.DirectionalLight(0xfff5e8, 1.45);
        key.position.set(1.2, 1.9, 2.3);
        scene.add(key);

        const rim = new THREE.DirectionalLight(0xd6e6f5, 0.58);
        rim.position.set(-1.4, 1.6, -1.6);
        scene.add(rim);

        const lights = { hemi, key, rim };
        configureLightingForDaylight(
          lights,
          daylightRef.current,
          moodRef.current === "sleeping",
          moodRef.current === "woken",
        );

        // Resolve source URL (preset or IndexedDB custom .vrm)
        let loadUrl = resolvePresetUrl(appearanceRef.current.presetId);
        if (appearanceRef.current.presetId === "custom") {
          const customBuf = await loadCustomVrmBlob(storageKeyRef.current);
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

        // Normalized bones for procedural animation + RAW bones for 3D accessories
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
        const leftHandBone = humanoid?.getNormalizedBoneNode("leftHand") ?? null;
        const rightHandBone = humanoid?.getNormalizedBoneNode("rightHand") ?? null;
        const rawLeftHand = humanoid?.getRawBoneNode("leftHand") ?? leftHandBone;
        const rawRightHand = humanoid?.getRawBoneNode("rightHand") ?? rightHandBone;
        const rawLeftEye = humanoid?.getRawBoneNode("leftEye") ?? null;
        const rawRightEye = humanoid?.getRawBoneNode("rightEye") ?? null;

        // Auto-detect downward arm drop sign using vrm.humanoid.update() so raw bones reflect normalized edits!
        const rawLeftLower = humanoid?.getRawBoneNode("leftLowerArm") ?? leftLowerArm;
        const rawRightLower = humanoid?.getRawBoneNode("rightLowerArm") ?? rightLowerArm;
        const rawLeftUpper = humanoid?.getRawBoneNode("leftUpperArm") ?? leftUpperArm;
        const rawRightUpper = humanoid?.getRawBoneNode("rightUpperArm") ?? rightUpperArm;

        let leftArmDropSign = -1;
        let rightArmDropSign = 1;
        if (leftUpperArm && rawLeftLower) {
          leftUpperArm.rotation.set(0, 0, -1.15);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          const testNeg = new THREE.Vector3();
          rawLeftLower.getWorldPosition(testNeg);

          leftUpperArm.rotation.set(0, 0, 1.15);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          const testPos = new THREE.Vector3();
          rawLeftLower.getWorldPosition(testPos);

          leftArmDropSign = testNeg.y < testPos.y ? -1 : 1;
          leftUpperArm.rotation.set(0, 0, leftArmDropSign * 1.18);
        }
        if (rightUpperArm && rawRightLower) {
          rightUpperArm.rotation.set(0, 0, -1.15);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          const testNeg = new THREE.Vector3();
          rawRightLower.getWorldPosition(testNeg);

          rightUpperArm.rotation.set(0, 0, 1.15);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          const testPos = new THREE.Vector3();
          rawRightLower.getWorldPosition(testPos);

          rightArmDropSign = testNeg.y < testPos.y ? -1 : 1;
          rightUpperArm.rotation.set(0, 0, rightArmDropSign * 1.18);
        }
        humanoid?.update();
        vrm.scene.updateMatrixWorld(true);

        // Auto-detect head pitch sign that tilts head/eyes DOWNWARD (never accidentally look up when texting/sleeping!)
        let headDownSign = -1;
        if (headBone && rawLeftEye) {
          headBone.rotation.set(0.32, 0, 0);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          const eyePosX = new THREE.Vector3();
          rawLeftEye.getWorldPosition(eyePosX);

          headBone.rotation.set(-0.32, 0, 0);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          const eyeNegX = new THREE.Vector3();
          rawLeftEye.getWorldPosition(eyeNegX);

          headDownSign = eyePosX.y < eyeNegX.y ? 1 : -1;
          headBone.rotation.set(0, 0, 0);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
        }

        // Compute head/chest world anchor for geometric texting-arm calibration
        const headWorld = new THREE.Vector3(0, 1.48, 0);
        if (rawHeadBone) rawHeadBone.getWorldPosition(headWorld);
        const chestWorld = new THREE.Vector3(0, headWorld.y - 0.24, 0);
        const rawChestBone =
          humanoid?.getRawBoneNode("upperChest") ??
          humanoid?.getRawBoneNode("chest") ??
          chestBone;
        if (rawChestBone) rawChestBone.getWorldPosition(chestWorld);

        // Calibrate exact Euler angles for natural two-handed texting pose
        // (elbows stay low & slightly forward, hands meet cleanly in front of chest!)
        interface ArmPoseAngles {
          uX: number;
          uY: number;
          uZ: number;
          lX: number;
          lY: number;
          lZ: number;
        }
        const calibrateTextingArm = (
          upper: THREE_TYPE.Object3D | null,
          lower: THREE_TYPE.Object3D | null,
          rawUpper: THREE_TYPE.Object3D | null,
          rawLower: THREE_TYPE.Object3D | null,
          rawHand: THREE_TYPE.Object3D | null,
          dropSign: number,
          targetHandPos: THREE_TYPE.Vector3,
        ): ArmPoseAngles => {
          const fallback: ArmPoseAngles = {
            uX: 0.35,
            uY: 0,
            uZ: dropSign * 1.05,
            lX: 0,
            lY: -dropSign * 1.25,
            lZ: dropSign * 0.25,
          };
          if (!upper || !lower || !rawUpper || !rawLower || !rawHand) return fallback;

          let best = fallback;
          let bestScore = Number.POSITIVE_INFINITY;
          const handW = new THREE.Vector3();
          const elbowW = new THREE.Vector3();
          const shoulderW = new THREE.Vector3();
          rawUpper.getWorldPosition(shoulderW);

          const uZCands = [dropSign * 0.85, dropSign * 1.05, dropSign * 1.22];
          const uXCands = [-0.45, -0.2, 0.2, 0.45];
          const uYCands = [-0.45, 0, 0.45];
          const lYCands = [-1.45, -1.05, 1.05, 1.45];
          const lXCands = [-0.85, -0.35, 0, 0.35, 0.85];

          for (const uZ of uZCands) {
            for (const uX of uXCands) {
              for (const uY of uYCands) {
                for (const lY of lYCands) {
                  for (const lX of lXCands) {
                    const lZ = dropSign * 0.14;
                    upper.rotation.set(uX, uY, uZ);
                    lower.rotation.set(lX, lY, lZ);
                    humanoid?.update();
                    vrm.scene.updateMatrixWorld(true);
                    rawHand.getWorldPosition(handW);
                    rawLower.getWorldPosition(elbowW);

                    // Enforce anatomical constraints:
                    // 1) Elbow MUST hang well below shoulder (never raised out to the side!)
                    // 2) Elbow stays near/in-front-of torso (never behind back!)
                    // 3) Hand MUST be cleanly in front of chest (+Z)
                    let penalty = 0;
                    if (elbowW.y > shoulderW.y - 0.11) penalty += 3.0;
                    if (elbowW.z < shoulderW.z - 0.08) penalty += 2.5;
                    if (handW.z < chestWorld.z + 0.19) penalty += 4.0;
                    if (handW.y > headWorld.y - 0.14) penalty += 2.0;

                    const score = handW.distanceTo(targetHandPos) + penalty;
                    if (score < bestScore) {
                      bestScore = score;
                      best = { uX, uY, uZ, lX, lY, lZ };
                    }
                  }
                }
              }
            }
          }

          // Restore neutral relaxed rest pose after calibration
          upper.rotation.set(0.06, 0, dropSign * 1.18);
          lower.rotation.set(0, dropSign * 0.14, dropSign * 0.08);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          return best;
        };

        // In world space (+Z is forward toward camera, character's right is -X, character's left is +X)
        const textingRightTarget = new THREE.Vector3(-0.042, chestWorld.y - 0.055, chestWorld.z + 0.27);
        const textingLeftTarget = new THREE.Vector3(0.042, chestWorld.y - 0.055, chestWorld.z + 0.27);
        const rightTextPose = calibrateTextingArm(
          rightUpperArm,
          rightLowerArm,
          rawRightUpper,
          rawRightLower,
          rawRightHand,
          rightArmDropSign,
          textingRightTarget,
        );
        const leftTextPose = calibrateTextingArm(
          leftUpperArm,
          leftLowerArm,
          rawLeftUpper,
          rawLeftLower,
          rawLeftHand,
          leftArmDropSign,
          textingLeftTarget,
        );

        // Build 3D Hand-Held Smartphone Prop (titanium body, rear twin-lens bump, glowing front screen + chin light!)
        const handPhoneGroup = new THREE.Group();
        handPhoneGroup.name = "sv2-hand-phone";
        const phoneBodyMat = new THREE.MeshStandardMaterial({
          color: 0xd8d1c5,
          metalness: 0.56,
          roughness: 0.3,
        });
        const phoneTrimMat = new THREE.MeshStandardMaterial({
          color: 0x3b3834,
          metalness: 0.6,
          roughness: 0.26,
        });
        const phoneScreenMat = new THREE.MeshBasicMaterial({
          color: 0xf4f7ff,
        });
        const phoneBody = new THREE.Mesh(
          new THREE.BoxGeometry(0.074, 0.148, 0.009),
          phoneBodyMat,
        );
        // Front glowing screen faces +Z (toward headWorld via lookAt!)
        const phoneScreen = new THREE.Mesh(
          new THREE.PlaneGeometry(0.066, 0.138),
          phoneScreenMat,
        );
        phoneScreen.position.z = 0.0049;
        // Back camera island faces -Z (clearly visible to viewer while penpal texts!)
        const camIsland = new THREE.Mesh(
          new THREE.BoxGeometry(0.028, 0.036, 0.004),
          phoneTrimMat,
        );
        camIsland.position.set(0.016, 0.046, -0.0055);
        const lensGeo = new THREE.CylinderGeometry(0.0055, 0.0055, 0.003, 14);
        const lensMat = new THREE.MeshStandardMaterial({
          color: 0x111318,
          metalness: 0.85,
          roughness: 0.15,
        });
        const lens1 = new THREE.Mesh(lensGeo, lensMat);
        lens1.rotation.x = Math.PI / 2;
        lens1.position.set(0.016, 0.054, -0.0078);
        const lens2 = new THREE.Mesh(lensGeo, lensMat);
        lens2.rotation.x = Math.PI / 2;
        lens2.position.set(0.016, 0.038, -0.0078);

        const phoneGlowLight = new THREE.PointLight(0xdcebff, 0, 1.35, 1.8);
        phoneGlowLight.position.set(0, 0.01, 0.06);

        handPhoneGroup.add(phoneBody, phoneScreen, camIsland, lens1, lens2, phoneGlowLight);
        handPhoneGroup.visible = false;
        handPhoneRef = handPhoneGroup;
        scene.add(handPhoneGroup);

        // Build 3D Panoramic Study Room anchored cleanly to this character's head height!
        roomHandle = buildPanoramicRoom(THREE, headWorld.y);
        scene.add(roomHandle.group);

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

        // LookAt target
        const lookAtTarget = new THREE.Object3D();
        lookAtTarget.position.set(0, headWorld.y, 1.8);
        scene.add(lookAtTarget);
        if (vrm.lookAt) {
          vrm.lookAt.target = lookAtTarget;
        }

        // Snapshot tintable materials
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

        // Dedicated portrait snapshot camera (captures clean 3D headshot without ever flickering main view)
        let pendingPortraitFrames = 2;
        const snapshotCam = new THREE.PerspectiveCamera(22, viewW / viewH, 0.1, 16);
        const captureHeadshot = () => {
          if (!renderer || disposed) return;
          try {
            snapshotCam.aspect = viewW / viewH;
            snapshotCam.updateProjectionMatrix();
            snapshotCam.position.set(0, headWorld.y + 0.03, 0.94);
            snapshotCam.lookAt(0, headWorld.y + 0.025, 0);
            renderer.render(scene, snapshotCam);

            const srcCanvas = renderer.domElement;
            const sw = srcCanvas.width;
            const sh = srcCanvas.height;
            if (sw >= 32 && sh >= 32) {
              const crop = Math.min(sw, sh);
              const sx = Math.floor((sw - crop) * 0.5);
              const sy = Math.floor((sh - crop) * 0.5);
              const out = document.createElement("canvas");
              out.width = 256;
              out.height = 256;
              const ctx = out.getContext("2d");
              if (ctx) {
                ctx.drawImage(srcCanvas, sx, sy, crop, crop, 0, 0, 256, 256);
                let dataUrl = out.toDataURL("image/webp", 0.86);
                if (!dataUrl.startsWith("data:image/webp")) {
                  dataUrl = out.toDataURL("image/png");
                }
                setVrmPortrait(storageKeyRef.current, dataUrl);
              }
            }
          } catch {
            /* ignore canvas export errors in restricted environments */
          }
        };

        liveRigRef.current = {
          THREE,
          vrm,
          snapshots,
          headBone: rawHeadBone,
          headMetrics,
          accessoryGroup,
          lights,
          requestPortraitCapture: () => {
            pendingPortraitFrames = 2;
          },
        };

        resizeObs = new ResizeObserver((entries) => {
          if (!renderer || disposed) return;
          const rect = entries[0]?.contentRect;
          if (!rect || rect.width < 10 || rect.height < 10) return;
          viewW = rect.width;
          viewH = rect.height;
          camera.aspect = viewW / viewH;
          camera.updateProjectionMatrix();
          renderer.setSize(viewW, viewH);
        });
        resizeObs.observe(container);

        const setExpr = (name: string, val: number) => {
          const em = vrm.expressionManager;
          if (!em) return;
          try {
            em.setValue(name, Math.max(0, Math.min(1, val)));
          } catch {
            /* ignore unsupported preset */
          }
        };

        // Compute full-body vertical span (feet to top of hair crown) so camera frames head-to-shoes cleanly!
        const rawLeftFoot = humanoid?.getRawBoneNode("leftFoot") ?? null;
        const rawRightFoot = humanoid?.getRawBoneNode("rightFoot") ?? null;
        let footY = 0;
        if (rawLeftFoot && rawRightFoot) {
          const lf = new THREE.Vector3();
          const rf = new THREE.Vector3();
          rawLeftFoot.getWorldPosition(lf);
          rawRightFoot.getWorldPosition(rf);
          footY = Math.max(0, Math.min(lf.y, rf.y) - 0.07);
        }
        const crownY = headWorld.y + 0.18;
        const bodyHeight = Math.max(1.45, crownY - footY);
        const bodyMidY = footY + bodyHeight * 0.5;

        // Smooth camera choreography: FULL STANDING BODY centered in open left area (zero overlap with right phone!)
        const computeDesiredCamera = () => {
          const mode = stageModeRef.current;
          const isSideBySide = viewW >= 660;
          const aspect = Math.max(0.45, viewW / Math.max(200, viewH));

          if (mode === "call") {
            return {
              offsetX: 0,
              targetY: headWorld.y - 0.02,
              dist: 1.32,
              fov: 26,
            };
          }
          if (mode === "studio") {
            return {
              offsetX: 0,
              targetY: headWorld.y - 0.28,
              dist: 2.05,
              fov: 30,
            };
          }

          const fullFov = 34;
          const halfTan = Math.tan(THREE.MathUtils.degToRad(fullFov * 0.5));
          const fullBodyDist = Math.max(
            2.65,
            Math.min(3.55, bodyHeight / 0.78 / (2 * halfTan)),
          );

          if (mode === "panorama") {
            return {
              offsetX: 0,
              targetY: bodyMidY,
              dist: Math.max(2.75, fullBodyDist * 0.96),
              fov: 35,
            };
          }

          // "desk" mode on >= 660px (covers BOTH ~800px IDE side-pane AND 1280px+ desktop!)
          if (isSideBySide) {
            const phoneReservePx =
              viewW >= 1024
                ? Math.min(424, Math.max(378, viewW * 0.31)) + 30
                : Math.min(372, Math.max(312, viewW * 0.42)) + 20;
            const visibleW = 2 * fullBodyDist * halfTan * aspect;
            const openCenterFrac = (viewW - phoneReservePx) / (2 * viewW);
            const offsetX = Math.max(0.18, (0.5 - openCenterFrac) * visibleW);
            return {
              offsetX,
              targetY: bodyMidY - 0.02,
              dist: fullBodyDist,
              fov: fullFov,
            };
          }

          // Narrow mobile (< 660px): frame penpal cleanly above lower 44% phone card
          return {
            offsetX: 0,
            targetY: bodyMidY - 0.3,
            dist: Math.max(2.55, fullBodyDist * 0.88),
            fov: 35,
          };
        };

        const initCam = computeDesiredCamera();
        const curCam = {
          offsetX: initCam.offsetX,
          targetY: initCam.targetY,
          dist: initCam.dist,
          fov: initCam.fov,
          yaw: 0,
          pitch: 0,
        };

        let lastTime = performance.now();
        let elapsed = 0;
        let phoneBlend = 0;
        let nextBlinkAt = 2.4 + Math.random() * 2.4;
        let blinkProgress = 0;
        let isBlinking = false;
        const tmpRHand = new THREE.Vector3();
        const tmpLHand = new THREE.Vector3();
        const tmpPhonePos = new THREE.Vector3();
        const tmpEyeLook = new THREE.Vector3();
        const curExpr = {
          aa: 0,
          ih: 0,
          oh: 0,
          ee: 0,
          ou: 0,
          happy: 0,
          angry: 0,
          sad: 0,
          relaxed: 0,
        };
        const damp = (cur: number, target: number, lambda: number, dt: number) =>
          cur + (target - cur) * (1 - Math.exp(-lambda * dt));
        const lerpNum = (a: number, b: number, t: number) => a + (b - a) * t;

        const renderFrame = (dt: number) => {
          elapsed += dt;
          const curMood = moodRef.current;
          const sleeping = curMood === "sleeping";
          const thinking = curMood === "thinking";
          const texting = curMood === "texting" || thinking;
          const woken = curMood === "woken";
          const poked = curMood === "poked" || pokeImpulseRef.current > 0.05;
          if (pokeImpulseRef.current > 0) {
            pokeImpulseRef.current = Math.max(0, pokeImpulseRef.current - dt);
          }

          const speech = vrmSpeechBus.sampleSpeech(elapsed);
          const speaking = curMood === "speaking" || speech.level > 0.04;

          // Smoothly lift/lower smartphone while texting or replying at night
          const wantPhone = (texting || woken) && stageModeRef.current !== "call";
          phoneBlend = damp(phoneBlend, wantPhone ? 1 : 0, 5.2, dt);

          // Update 3D panoramic room sky, desk lamp, steam, desk phone, and dust motes
          roomHandle?.update(daylightRef.current, sleeping, woken, elapsed, phoneBlend > 0.28);

          // 1. Relaxed arms <-> calibrated two-handed texting posture + subtle typing micro-taps
          const breathSpeed = sleeping ? 1.15 : 1.85;
          const breath = Math.sin(elapsed * breathSpeed);
          const tapL = phoneBlend * Math.sin(elapsed * 11.4) * 0.028;
          const tapR = phoneBlend * Math.sin(elapsed * 13.1 + 1.4) * 0.032;

          if (leftUpperArm) {
            leftUpperArm.rotation.x = lerpNum(0.06, leftTextPose.uX, phoneBlend);
            leftUpperArm.rotation.y = lerpNum(0, leftTextPose.uY, phoneBlend);
            leftUpperArm.rotation.z = lerpNum(
              leftArmDropSign * (1.2 + breath * 0.015),
              leftTextPose.uZ,
              phoneBlend,
            );
          }
          if (rightUpperArm) {
            rightUpperArm.rotation.x = lerpNum(0.06, rightTextPose.uX, phoneBlend);
            rightUpperArm.rotation.y = lerpNum(0, rightTextPose.uY, phoneBlend);
            rightUpperArm.rotation.z = lerpNum(
              rightArmDropSign * (1.2 + breath * 0.015),
              rightTextPose.uZ,
              phoneBlend,
            );
          }
          if (leftLowerArm) {
            leftLowerArm.rotation.x = lerpNum(0, leftTextPose.lX + tapL, phoneBlend);
            leftLowerArm.rotation.y = lerpNum(
              leftArmDropSign * 0.14,
              leftTextPose.lY,
              phoneBlend,
            );
            leftLowerArm.rotation.z = lerpNum(
              leftArmDropSign * 0.08,
              leftTextPose.lZ + tapL * 0.5,
              phoneBlend,
            );
          }
          if (rightLowerArm) {
            rightLowerArm.rotation.x = lerpNum(0, rightTextPose.lX + tapR, phoneBlend);
            rightLowerArm.rotation.y = lerpNum(
              rightArmDropSign * 0.14,
              rightTextPose.lY,
              phoneBlend,
            );
            rightLowerArm.rotation.z = lerpNum(
              rightArmDropSign * 0.08,
              rightTextPose.lZ + tapR * 0.5,
              phoneBlend,
            );
          }
          if (leftShoulder) {
            leftShoulder.rotation.z = leftArmDropSign * (0.04 + breath * 0.012);
          }
          if (rightShoulder) {
            rightShoulder.rotation.z = rightArmDropSign * (0.04 + breath * 0.012);
          }

          // 2. Torso sway & breathing
          const sway = Math.sin(elapsed * 0.72) * (sleeping ? 0.008 : texting ? 0.012 : 0.022);
          if (spineBone) {
            spineBone.rotation.x = damp(
              spineBone.rotation.x,
              (sleeping ? 0.05 : texting ? 0.035 : 0) + breath * 0.016,
              4,
              dt,
            );
            spineBone.rotation.z = damp(spineBone.rotation.z, sway, 3, dt);
          }
          if (chestBone) {
            chestBone.rotation.x = damp(chestBone.rotation.x, breath * 0.018, 4, dt);
          }

          // 3. Head, neck & eye gaze (uses calibrated headDownSign so head ALWAYS tilts DOWN toward phone/sleep!)
          const ptr = pointerRef.current;
          let targetHeadYaw = sleeping
            ? 0.06
            : phoneBlend > 0.35
              ? Math.sin(elapsed * 1.1) * 0.032
              : ptr.x * 0.15 + Math.sin(elapsed * 0.45) * 0.03;
          let targetHeadPitch = sleeping
            ? headDownSign * 0.24
            : lerpNum(
                headDownSign * (ptr.y * 0.08) + Math.sin(elapsed * 0.65) * 0.016,
                headDownSign * (0.28 + Math.sin(elapsed * 2.2) * 0.014),
                phoneBlend,
              );
          let targetHeadRoll = sleeping
            ? 0.08
            : lerpNum(Math.sin(elapsed * 0.52) * 0.025, 0.03, phoneBlend);

          if (thinking && phoneBlend < 0.3) {
            targetHeadRoll += 0.09;
            targetHeadPitch -= headDownSign * 0.05;
          }
          if (woken) {
            targetHeadPitch = lerpNum(-headDownSign * 0.05, headDownSign * 0.16, phoneBlend);
            targetHeadRoll = -0.06;
          }
          if (poked && phoneBlend < 0.3) {
            targetHeadYaw = 0;
            targetHeadRoll = sleeping ? 0.12 : 0.09;
            targetHeadPitch = sleeping ? headDownSign * 0.1 : -headDownSign * 0.04;
          }
          if (speaking) {
            targetHeadPitch += Math.sin(elapsed * 5.2) * (0.025 + speech.level * 0.04);
            targetHeadYaw += Math.sin(elapsed * 2.1) * 0.035;
          } else if (speech.userMicLevel > 0.08 && !sleeping) {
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
          const tHappy =
            poked && !sleeping
              ? 0.68
              : texting
                ? 0.15
                : speaking
                  ? 0.16
                  : !sleeping && !woken
                    ? 0.09
                    : 0;
          const tAngry = woken ? 0.46 : 0;
          const tSad = woken ? 0.24 : 0;
          const tRelaxed = sleeping ? 0.32 : texting ? 0.14 : 0;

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

          // Update 3D hand-held smartphone position & glowing screen light after vrm.update()!
          handPhoneGroup.visible = phoneBlend > 0.22;
          if (handPhoneGroup.visible) {
            if (rawRightHand && rawLeftHand) {
              rawRightHand.getWorldPosition(tmpRHand);
              rawLeftHand.getWorldPosition(tmpLHand);
              tmpPhonePos.copy(tmpRHand).lerp(tmpLHand, 0.5);
            } else {
              tmpPhonePos.set(0, chestWorld.y - 0.02, chestWorld.z + 0.29);
            }
            // Hold smartphone cleanly nestled between both hands, screen angled toward character's eyes
            tmpPhonePos.y += 0.038;
            tmpPhonePos.z = Math.max(tmpPhonePos.z + 0.012, chestWorld.z + 0.22);
            handPhoneGroup.position.copy(tmpPhonePos);

            tmpEyeLook.set(0, headWorld.y + 0.01, 0.06);
            handPhoneGroup.lookAt(tmpEyeLook);

            const baseGlow =
              daylightRef.current === "night" || daylightRef.current === "dusk" ? 1.15 : 0.52;
            const pulse = 0.92 + 0.08 * Math.sin(elapsed * 9.0);
            phoneGlowLight.intensity = baseGlow * phoneBlend * pulse;

            // Aim character's eyes directly down at the smartphone screen!
            lookAtTarget.position.x = damp(lookAtTarget.position.x, tmpPhonePos.x, 8, dt);
            lookAtTarget.position.y = damp(lookAtTarget.position.y, tmpPhonePos.y, 8, dt);
            lookAtTarget.position.z = damp(lookAtTarget.position.z, tmpPhonePos.z, 8, dt);
          } else {
            phoneGlowLight.intensity = 0;
            lookAtTarget.position.x = damp(lookAtTarget.position.x, sleeping ? 0 : ptr.x * 0.45, 6, dt);
            lookAtTarget.position.y = damp(
              lookAtTarget.position.y,
              sleeping ? headWorld.y - 0.35 : headWorld.y - ptr.y * 0.28,
              6,
              dt,
            );
            lookAtTarget.position.z = damp(lookAtTarget.position.z, 1.8, 6, dt);
          }

          // 6. Smooth panoramic camera choreography + drag orbit + gentle parallax
          const desired = computeDesiredCamera();
          const orbit = orbitTargetRef.current;
          const targetDist = Math.max(1.12, Math.min(4.4, desired.dist + orbit.zoom));

          curCam.offsetX = damp(curCam.offsetX, desired.offsetX, 4.5, dt);
          curCam.targetY = damp(curCam.targetY, desired.targetY, 4.5, dt);
          curCam.dist = damp(curCam.dist, targetDist, 5.5, dt);
          curCam.fov = damp(curCam.fov, desired.fov, 4.5, dt);
          curCam.yaw = damp(curCam.yaw, orbit.yaw + ptr.x * 0.032, 6, dt);
          curCam.pitch = damp(curCam.pitch, orbit.pitch - ptr.y * 0.022, 6, dt);

          if (Math.abs(camera.fov - curCam.fov) > 0.05) {
            camera.fov = curCam.fov;
            camera.updateProjectionMatrix();
          }

          const pivotX = curCam.offsetX;
          const pivotY = curCam.targetY;
          const cosP = Math.cos(curCam.pitch);
          const camX = pivotX + Math.sin(curCam.yaw) * cosP * curCam.dist;
          const camY = pivotY + 0.03 + Math.sin(curCam.pitch) * curCam.dist;
          const camZ = Math.cos(curCam.yaw) * cosP * curCam.dist;

          camera.position.set(camX, camY, camZ);
          camera.lookAt(pivotX, pivotY, 0);

          // Capture crisp 3D headshot when requested, then immediately render main camera (zero flicker)
          if (pendingPortraitFrames > 0) {
            pendingPortraitFrames -= 1;
            if (pendingPortraitFrames === 0) {
              captureHeadshot();
            }
          }

          renderer?.render(scene, camera);
        };

        // Prime two frames so pose, room lighting, and initial 3D headshot are ready immediately
        renderFrame(0.016);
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
        const msg = err instanceof Error ? err.message : "3D 全景空间初始化失败";
        setErrorDetail(msg);
        setStatus("error");
      }
    };

    void boot();

    return () => {
      disposed = true;
      liveRigRef.current = null;
      if (rafId) window.cancelAnimationFrame(rafId);
      if (resizeObs) resizeObs.disconnect();
      if (objectUrlToRevoke) URL.revokeObjectURL(objectUrlToRevoke);
      if (roomHandle) {
        try {
          roomHandle.dispose();
        } catch {
          /* ignore */
        }
      }
      if (handPhoneRef) {
        try {
          disposeObject3D(handPhoneRef);
        } catch {
          /* ignore */
        }
      }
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
  }, [modelKey]);

  const notifyOrbitIfNeeded = () => {
    const o = orbitTargetRef.current;
    const isOff =
      Math.abs(o.yaw) > 0.04 || Math.abs(o.pitch) > 0.04 || Math.abs(o.zoom) > 0.06;
    if (isOff !== offCenterNotifiedRef.current) {
      offCenterNotifiedRef.current = isOff;
      onOrbitChange?.(isOff);
    }
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    dragRef.current = {
      active: true,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      movedPx: 0,
    };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      const nx = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      const ny = ((e.clientY - rect.top) / rect.height) * 2 - 1;
      pointerRef.current = {
        x: Math.max(-1, Math.min(1, nx)),
        y: Math.max(-1, Math.min(1, ny)),
      };
    }

    if (dragRef.current.active) {
      const dx = e.clientX - dragRef.current.lastX;
      const dy = e.clientY - dragRef.current.lastY;
      dragRef.current.lastX = e.clientX;
      dragRef.current.lastY = e.clientY;
      dragRef.current.movedPx += Math.hypot(dx, dy);

      orbitTargetRef.current.yaw = Math.max(
        -0.52,
        Math.min(0.52, orbitTargetRef.current.yaw - dx * 0.0042),
      );
      orbitTargetRef.current.pitch = Math.max(
        -0.18,
        Math.min(0.2, orbitTargetRef.current.pitch + dy * 0.0032),
      );
      notifyOrbitIfNeeded();
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const wasTap = dragRef.current.active && dragRef.current.movedPx <= 6;
    dragRef.current.active = false;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    if (wasTap) {
      pokeImpulseRef.current = 1.8;
      onPoke?.();
    }
  };

  const handlePointerLeave = () => {
    pointerRef.current = { x: 0, y: 0 };
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    orbitTargetRef.current.zoom = Math.max(
      -0.25,
      Math.min(0.45, orbitTargetRef.current.zoom + e.deltaY * 0.00055),
    );
    notifyOrbitIfNeeded();
  };

  return (
    <div
      className={`sv2-vrm-stage is-${stageMode} ${status === "ready" ? "is-ready" : ""}`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={() => {
        dragRef.current.active = false;
      }}
      onPointerLeave={handlePointerLeave}
      onWheel={handleWheel}
      role="application"
      tabIndex={0}
      aria-label={`${friendName} 的 3D 全景空间（可拖动环视、滚轮缩放、轻点互动）`}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          pokeImpulseRef.current = 1.8;
          onPoke?.();
        }
      }}
    >
      <div className="sv2-vrm-canvas-host" ref={hostRef} />

      {status === "loading" ? (
        <div className="sv2-vrm-loading" aria-live="polite">
          <div className="sv2-vrm-spinner" aria-hidden />
          <span>正在点亮 {friendName} 的 3D 全景空间…</span>
        </div>
      ) : null}

      {status === "error" ? (
        <div className="sv2-vrm-loading" role="alert">
          <span>{errorDetail || "当前浏览器未能启用 WebGL 3D 场景"}</span>
        </div>
      ) : null}
    </div>
  );
}
