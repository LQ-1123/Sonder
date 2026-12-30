"use client";

import React, { useEffect, useRef, useState } from "react";
import type * as THREE_TYPE from "three";
import type { VRM } from "@pixiv/three-vrm";

import { buildAccessoryGroup, disposeObject3D, type HeadMetrics } from "./accessories";
import { vrmSpeechBus } from "./audioLipSync";
import {
  buildSeatedDeskSet,
  type DeskAnchors,
  type SeatedDeskHandle,
} from "./deskProps";
import { buildRealisticPhone, type RealisticPhoneHandle } from "./phoneMesh";
import { setVrmPortrait } from "./portraitStore";
import { buildPanoramaEnvironment, type PanoramicRoomHandle } from "./roomScene";
import {
  createSeatedChoreographer,
  type SeatedPostureId,
} from "./seatedChoreography";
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
  const pokeCountRef = useRef<number>(0);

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
    let deskHandle: SeatedDeskHandle | null = null;
    let handPhoneHandle: RealisticPhoneHandle | null = null;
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
        renderer.toneMappingExposure = 1.04;
        renderer.shadowMap.enabled = true;
        renderer.shadowMap.type = THREE.PCFSoftShadowMap;
        renderer.domElement.className = "sv2-vrm-webgl";
        renderer.domElement.setAttribute("aria-hidden", "true");

        container.innerHTML = "";
        container.appendChild(renderer.domElement);

        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(34, viewW / viewH, 0.1, 48);

        // 3-point atmospheric lighting + real soft ground shadow casting key light
        const hemi = new THREE.HemisphereLight(0xf9f6f0, 0x9c8f80, 1.1);
        scene.add(hemi);

        const key = new THREE.DirectionalLight(0xfff5e8, 1.45);
        key.position.set(1.3, 2.35, 2.2);
        key.castShadow = true;
        key.shadow.mapSize.set(2048, 2048);
        key.shadow.bias = -0.0004;
        key.shadow.normalBias = 0.015;
        key.shadow.radius = 4;
        key.shadow.camera.near = 0.3;
        key.shadow.camera.far = 7.5;
        key.shadow.camera.left = -1.6;
        key.shadow.camera.right = 1.6;
        key.shadow.camera.top = 2.2;
        key.shadow.camera.bottom = -0.4;
        key.shadow.camera.updateProjectionMatrix();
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
          const mesh = obj as THREE_TYPE.Mesh;
          if (mesh.isMesh && mesh.material) {
            const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
            const isOutline = mats.some(
              (m) =>
                (m.name || "").toLowerCase().includes("outline") ||
                m.side === THREE.BackSide,
            );
            if (!isOutline) {
              mesh.castShadow = true;
              mesh.receiveShadow = true;
            }
          }
        });

        scene.add(vrm.scene);
        vrm.scene.updateMatrixWorld(true);

        // Normalized bones for procedural animation + RAW bones for 3D accessories & live geometry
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

        // Collect all 10 finger chains + key raw fingertip landmarks for zero-clipping phone grip!
        interface FingerChain {
          proximal: THREE_TYPE.Object3D | null;
          intermediate: THREE_TYPE.Object3D | null;
          distal: THREE_TYPE.Object3D | null;
          scale: number;
        }
        interface ThumbChain {
          metacarpal: THREE_TYPE.Object3D | null;
          proximal: THREE_TYPE.Object3D | null;
          distal: THREE_TYPE.Object3D | null;
        }
        interface CurlAxisSpec {
          axis: "x" | "y" | "z";
          sign: 1 | -1;
        }

        const getFingerChain = (
          side: "left" | "right",
          finger: "Index" | "Middle" | "Ring" | "Little",
          scale: number,
        ): FingerChain => ({
          proximal:
            humanoid?.getNormalizedBoneNode(`${side}${finger}Proximal` as never) ?? null,
          intermediate:
            humanoid?.getNormalizedBoneNode(`${side}${finger}Intermediate` as never) ?? null,
          distal:
            humanoid?.getNormalizedBoneNode(`${side}${finger}Distal` as never) ?? null,
          scale,
        });

        const leftFingers: FingerChain[] = [
          getFingerChain("left", "Index", 0.9),
          getFingerChain("left", "Middle", 1.0),
          getFingerChain("left", "Ring", 1.06),
          getFingerChain("left", "Little", 1.12),
        ];
        const rightFingers: FingerChain[] = [
          getFingerChain("right", "Index", 0.9),
          getFingerChain("right", "Middle", 1.0),
          getFingerChain("right", "Ring", 1.06),
          getFingerChain("right", "Little", 1.12),
        ];
        const leftThumb: ThumbChain = {
          metacarpal: humanoid?.getNormalizedBoneNode("leftThumbMetacarpal") ?? null,
          proximal: humanoid?.getNormalizedBoneNode("leftThumbProximal") ?? null,
          distal: humanoid?.getNormalizedBoneNode("leftThumbDistal") ?? null,
        };
        const rightThumb: ThumbChain = {
          metacarpal: humanoid?.getNormalizedBoneNode("rightThumbMetacarpal") ?? null,
          proximal: humanoid?.getNormalizedBoneNode("rightThumbProximal") ?? null,
          distal: humanoid?.getNormalizedBoneNode("rightThumbDistal") ?? null,
        };

        const rawLeftIndexProx = humanoid?.getRawBoneNode("leftIndexProximal") ?? null;
        const rawRightIndexProx = humanoid?.getRawBoneNode("rightIndexProximal") ?? null;
        const rawLeftLittleProx = humanoid?.getRawBoneNode("leftLittleProximal") ?? null;
        const rawRightLittleProx = humanoid?.getRawBoneNode("rightLittleProximal") ?? null;
        const rawLeftMiddleDist =
          humanoid?.getRawBoneNode("leftMiddleDistal") ??
          humanoid?.getRawBoneNode("leftMiddleIntermediate") ??
          null;
        const rawRightMiddleDist =
          humanoid?.getRawBoneNode("rightMiddleDistal") ??
          humanoid?.getRawBoneNode("rightMiddleIntermediate") ??
          null;
        const rawLeftIndexDist =
          humanoid?.getRawBoneNode("leftIndexDistal") ??
          humanoid?.getRawBoneNode("leftIndexIntermediate") ??
          null;
        const rawRightIndexDist =
          humanoid?.getRawBoneNode("rightIndexDistal") ??
          humanoid?.getRawBoneNode("rightIndexIntermediate") ??
          null;
        const rawLeftThumbDist =
          humanoid?.getRawBoneNode("leftThumbDistal") ??
          humanoid?.getRawBoneNode("leftThumbProximal") ??
          null;
        const rawRightThumbDist =
          humanoid?.getRawBoneNode("rightThumbDistal") ??
          humanoid?.getRawBoneNode("rightThumbProximal") ??
          null;

        const setBoneAxis = (
          bone: THREE_TYPE.Object3D | null,
          spec: CurlAxisSpec,
          angle: number,
        ) => {
          if (!bone) return;
          bone.rotation.set(
            spec.axis === "x" ? spec.sign * angle : 0,
            spec.axis === "y" ? spec.sign * angle : 0,
            spec.axis === "z" ? spec.sign * angle : 0,
          );
        };

        // Step A (in T-pose while palms face -Y): probe exact anatomical curl axis/sign for each hand!
        const probeFingerCurlAxis = (
          prox: THREE_TYPE.Object3D | null,
          rawDist: THREE_TYPE.Object3D | null,
          fallbackSign: 1 | -1,
        ): CurlAxisSpec => {
          const fallback: CurlAxisSpec = { axis: "z", sign: fallbackSign };
          if (!prox || !rawDist) return fallback;
          const candidates: CurlAxisSpec[] = [
            { axis: "z", sign: 1 },
            { axis: "z", sign: -1 },
            { axis: "x", sign: 1 },
            { axis: "x", sign: -1 },
          ];
          let best = fallback;
          let lowestY = Number.POSITIVE_INFINITY;
          const pos = new THREE.Vector3();
          for (const c of candidates) {
            setBoneAxis(prox, c, 0.95);
            humanoid?.update();
            vrm.scene.updateMatrixWorld(true);
            rawDist.getWorldPosition(pos);
            if (pos.y < lowestY) {
              lowestY = pos.y;
              best = c;
            }
          }
          prox.rotation.set(0, 0, 0);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          return best;
        };

        const probeThumbCurlAxis = (
          thumbProx: THREE_TYPE.Object3D | null,
          rawThumbDist: THREE_TYPE.Object3D | null,
          rawMidProx: THREE_TYPE.Object3D | null,
          fallback: CurlAxisSpec,
        ): CurlAxisSpec => {
          if (!thumbProx || !rawThumbDist || !rawMidProx) return fallback;
          const midW = new THREE.Vector3();
          rawMidProx.getWorldPosition(midW);
          const candidates: CurlAxisSpec[] = [
            { axis: "z", sign: 1 },
            { axis: "z", sign: -1 },
            { axis: "y", sign: 1 },
            { axis: "y", sign: -1 },
            { axis: "x", sign: 1 },
            { axis: "x", sign: -1 },
          ];
          let best = fallback;
          let bestScore = Number.POSITIVE_INFINITY;
          const pos = new THREE.Vector3();
          for (const c of candidates) {
            setBoneAxis(thumbProx, c, 0.65);
            humanoid?.update();
            vrm.scene.updateMatrixWorld(true);
            rawThumbDist.getWorldPosition(pos);
            // Prefer opposition toward middle knuckle + slight downward flexion toward palm (-Y in T-pose)
            const score = pos.distanceTo(midW) + pos.y * 0.45;
            if (score < bestScore) {
              bestScore = score;
              best = c;
            }
          }
          thumbProx.rotation.set(0, 0, 0);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          return best;
        };

        const leftFingerAxis = probeFingerCurlAxis(leftFingers[0].proximal, rawLeftIndexDist, -1);
        const rightFingerAxis = probeFingerCurlAxis(rightFingers[0].proximal, rawRightIndexDist, 1);
        const leftThumbAxis = probeThumbCurlAxis(
          leftThumb.proximal,
          rawLeftThumbDist,
          rawLeftIndexProx,
          { axis: "y", sign: -1 },
        );
        const rightThumbAxis = probeThumbCurlAxis(
          rightThumb.proximal,
          rawRightThumbDist,
          rawRightIndexProx,
          { axis: "y", sign: 1 },
        );

        const applyHandCurl = (
          fingers: FingerChain[],
          thumb: ThumbChain,
          fAxis: CurlAxisSpec,
          tAxis: CurlAxisSpec,
          curlAmount: number,
          thumbTap = 0,
        ) => {
          for (const f of fingers) {
            const s = curlAmount * f.scale;
            setBoneAxis(f.proximal, fAxis, Math.min(1.05, 0.56 * s));
            setBoneAxis(f.intermediate, fAxis, Math.min(1.25, 0.78 * s));
            setBoneAxis(f.distal, fAxis, Math.min(0.85, 0.46 * s));
          }
          setBoneAxis(thumb.metacarpal, tAxis, 0.16 * curlAmount);
          setBoneAxis(thumb.proximal, tAxis, Math.max(0.02, 0.28 * curlAmount + thumbTap));
          setBoneAxis(thumb.distal, tAxis, Math.max(0.02, 0.22 * curlAmount + thumbTap * 0.7));
        };

        // Compute baseline standing floor Y before seating so seated shoes plant 100% flush on floor!
        const leftUpperLeg = humanoid?.getNormalizedBoneNode("leftUpperLeg") ?? null;
        const rightUpperLeg = humanoid?.getNormalizedBoneNode("rightUpperLeg") ?? null;
        const leftLowerLeg = humanoid?.getNormalizedBoneNode("leftLowerLeg") ?? null;
        const rightLowerLeg = humanoid?.getNormalizedBoneNode("rightLowerLeg") ?? null;
        const leftFootBone = humanoid?.getNormalizedBoneNode("leftFoot") ?? null;
        const rightFootBone = humanoid?.getNormalizedBoneNode("rightFoot") ?? null;

        const rawHips = humanoid?.getRawBoneNode("hips") ?? null;
        const rawLeftLowerLeg = humanoid?.getRawBoneNode("leftLowerLeg") ?? leftLowerLeg;
        const rawRightLowerLeg = humanoid?.getRawBoneNode("rightLowerLeg") ?? rightLowerLeg;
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

        // Dynamic seated lower-body sign probes (invariant across VRM 0.0 and VRM 1.0!)
        const probeThighForwardSign = (
          upperLeg: THREE_TYPE.Object3D | null,
          rawKnee: THREE_TYPE.Object3D | null,
        ): 1 | -1 => {
          if (!upperLeg || !rawKnee) return 1;
          const pPos = new THREE.Vector3();
          const pNeg = new THREE.Vector3();
          upperLeg.rotation.set(1.15, 0, 0);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          rawKnee.getWorldPosition(pPos);

          upperLeg.rotation.set(-1.15, 0, 0);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          rawKnee.getWorldPosition(pNeg);

          upperLeg.rotation.set(0, 0, 0);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          return pPos.z >= pNeg.z ? 1 : -1;
        };

        const probeKneeDownSign = (
          upperLeg: THREE_TYPE.Object3D | null,
          lowerLeg: THREE_TYPE.Object3D | null,
          rawFoot: THREE_TYPE.Object3D | null,
          thighSign: 1 | -1,
        ): 1 | -1 => {
          if (!upperLeg || !lowerLeg || !rawFoot) return -1;
          const fPos = new THREE.Vector3();
          const fNeg = new THREE.Vector3();
          upperLeg.rotation.set(thighSign * 1.38, 0, 0);

          lowerLeg.rotation.set(1.25, 0, 0);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          rawFoot.getWorldPosition(fPos);

          lowerLeg.rotation.set(-1.25, 0, 0);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          rawFoot.getWorldPosition(fNeg);

          // Correct knee flexion bends foot DOWN (-Y) and BACK under knee (-Z)
          const scorePos = fPos.y + fPos.z * 0.45;
          const scoreNeg = fNeg.y + fNeg.z * 0.45;
          lowerLeg.rotation.set(0, 0, 0);
          upperLeg.rotation.set(0, 0, 0);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          return scorePos <= scoreNeg ? 1 : -1;
        };

        const probeThighOutSign = (
          upperLeg: THREE_TYPE.Object3D | null,
          rawKnee: THREE_TYPE.Object3D | null,
          sideSign: -1 | 1,
          thighSign: 1 | -1,
        ): 1 | -1 => {
          if (!upperLeg || !rawKnee) return sideSign;
          const pPos = new THREE.Vector3();
          const pNeg = new THREE.Vector3();
          upperLeg.rotation.set(thighSign * 1.38, 0, 0.22);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          rawKnee.getWorldPosition(pPos);

          upperLeg.rotation.set(thighSign * 1.38, 0, -0.22);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          rawKnee.getWorldPosition(pNeg);

          upperLeg.rotation.set(0, 0, 0);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          return sideSign * pPos.x >= sideSign * pNeg.x ? 1 : -1;
        };

        const leftThighSign = probeThighForwardSign(leftUpperLeg, rawLeftLowerLeg);
        const rightThighSign = probeThighForwardSign(rightUpperLeg, rawRightLowerLeg);
        const leftKneeSign = probeKneeDownSign(
          leftUpperLeg,
          leftLowerLeg,
          rawLeftFoot,
          leftThighSign,
        );
        const rightKneeSign = probeKneeDownSign(
          rightUpperLeg,
          rightLowerLeg,
          rawRightFoot,
          rightThighSign,
        );
        const leftThighOutSign = probeThighOutSign(leftUpperLeg, rawLeftLowerLeg, 1, leftThighSign);
        const rightThighOutSign = probeThighOutSign(
          rightUpperLeg,
          rawRightLowerLeg,
          -1,
          rightThighSign,
        );

        // Apply relaxed, graceful seated lower-body posture (knees neatly together, subtle ankle ease)
        const baseLeftThighX = leftThighSign * 1.4;
        const baseRightThighX = rightThighSign * 1.43;
        const baseLeftThighZ = -leftThighOutSign * 0.032;
        const baseRightThighZ = -rightThighOutSign * 0.028;
        const baseLeftKneeX = leftKneeSign * 1.38;
        const baseRightKneeX = rightKneeSign * 1.44;

        if (leftUpperLeg) leftUpperLeg.rotation.set(baseLeftThighX, 0, baseLeftThighZ);
        if (rightUpperLeg) rightUpperLeg.rotation.set(baseRightThighX, 0, baseRightThighZ);
        if (leftLowerLeg) leftLowerLeg.rotation.set(baseLeftKneeX, 0, 0);
        if (rightLowerLeg) rightLowerLeg.rotation.set(baseRightKneeX, 0, 0);
        if (leftFootBone) leftFootBone.rotation.set(0, 0, 0);
        if (rightFootBone) rightFootBone.rotation.set(0, 0, 0);
        humanoid?.update();
        vrm.scene.updateMatrixWorld(true);

        // Seat character directly down so loafers/shoes rest 100% flush on the wooden floor (footY)!
        if (rawLeftFoot && rawRightFoot) {
          const lf = new THREE.Vector3();
          const rf = new THREE.Vector3();
          rawLeftFoot.getWorldPosition(lf);
          rawRightFoot.getWorldPosition(rf);
          const seatedFootMinY = Math.min(lf.y, rf.y) - 0.068;
          vrm.scene.position.y -= seatedFootMinY - footY;
          vrm.scene.updateMatrixWorld(true);
        }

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

        // Auto-detect head pitch sign (tilts eyes DOWN) & spine forward lean sign (+Z toward desk)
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

        let spineForwardSign = 1;
        if (spineBone && rawHeadBone) {
          const hPos = new THREE.Vector3();
          const hNeg = new THREE.Vector3();
          spineBone.rotation.set(0.24, 0, 0);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          rawHeadBone.getWorldPosition(hPos);

          spineBone.rotation.set(-0.24, 0, 0);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          rawHeadBone.getWorldPosition(hNeg);

          spineForwardSign = hPos.z >= hNeg.z ? 1 : -1;
          spineBone.rotation.set(0, 0, 0);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
        }

        // Measure REAL seated landmarks -> compute guaranteed zero-clipping walnut desk & chair anchors!
        const headWorld = new THREE.Vector3(0, 1.16, 0);
        if (rawHeadBone) rawHeadBone.getWorldPosition(headWorld);
        const chestWorld = new THREE.Vector3(0, headWorld.y - 0.24, 0);
        const rawChestBone =
          humanoid?.getRawBoneNode("upperChest") ??
          humanoid?.getRawBoneNode("chest") ??
          chestBone;
        if (rawChestBone) rawChestBone.getWorldPosition(chestWorld);

        const hipsWorld = new THREE.Vector3(0, headWorld.y - 0.56, 0);
        if (rawHips) rawHips.getWorldPosition(hipsWorld);

        let kneeTopY = hipsWorld.y + 0.02;
        if (rawLeftLowerLeg && rawRightLowerLeg) {
          const lk = new THREE.Vector3();
          const rk = new THREE.Vector3();
          rawLeftLowerLeg.getWorldPosition(lk);
          rawRightLowerLeg.getWorldPosition(rk);
          kneeTopY = Math.max(lk.y, rk.y);
        }

        const deskBottomY = Math.max(kneeTopY + 0.068, hipsWorld.y + 0.162);
        const deskAnchors: DeskAnchors = {
          footY,
          seatTopY: hipsWorld.y - 0.064,
          backrestZ: hipsWorld.z - 0.145,
          deskTopY: deskBottomY + 0.032,
          deskNearZ: Math.max(chestWorld.z + 0.16, hipsWorld.z + 0.185),
        };

        // Mount high-craft walnut study desk, curved Nordic boucle chair & tactile props!
        deskHandle = buildSeatedDeskSet(THREE, deskAnchors);
        scene.add(deskHandle.group);

        // Step B: Calibrate wide non-crossing arms + cradling wrists for seated texting AND all 5 seated idle postures!
        interface ArmPoseAngles {
          uX: number;
          uY: number;
          uZ: number;
          lX: number;
          lY: number;
          lZ: number;
          hX: number;
          hY: number;
          hZ: number;
        }
        const phoneRefCenter = new THREE.Vector3(
          0,
          Math.max(chestWorld.y - 0.02, deskAnchors.deskTopY + 0.165),
          chestWorld.z + 0.305,
        );

        const calibrateTextingArmAndWrist = (
          sideSign: -1 | 1, // -1 = character's right (-X), +1 = character's left (+X)
          upper: THREE_TYPE.Object3D | null,
          lower: THREE_TYPE.Object3D | null,
          hand: THREE_TYPE.Object3D | null,
          rawUpper: THREE_TYPE.Object3D | null,
          rawLower: THREE_TYPE.Object3D | null,
          rawHand: THREE_TYPE.Object3D | null,
          rawIdxProx: THREE_TYPE.Object3D | null,
          rawLitProx: THREE_TYPE.Object3D | null,
          rawMidDist: THREE_TYPE.Object3D | null,
          rawThumbDist: THREE_TYPE.Object3D | null,
          fingers: FingerChain[],
          thumb: ThumbChain,
          fAxis: CurlAxisSpec,
          tAxis: CurlAxisSpec,
          dropSign: number,
        ): ArmPoseAngles => {
          const fallback: ArmPoseAngles = {
            uX: 0.32,
            uY: 0,
            uZ: dropSign * 1.05,
            lX: 0,
            lY: -dropSign * 1.25,
            lZ: dropSign * 0.2,
            hX: 0,
            hY: 0,
            hZ: 0,
          };
          if (!upper || !lower || !rawUpper || !rawLower || !rawHand) return fallback;

          // Wrists sit OUTSIDE & SLIGHTLY BELOW the phone's lower corners so palms cradle the edges
          // without hands EVER crossing each other!
          const targetWristPos = new THREE.Vector3(
            sideSign * 0.088,
            phoneRefCenter.y - 0.056,
            phoneRefCenter.z - 0.022,
          );

          let best = { ...fallback };
          let bestArmScore = Number.POSITIVE_INFINITY;
          const handW = new THREE.Vector3();
          const elbowW = new THREE.Vector3();
          const shoulderW = new THREE.Vector3();
          rawUpper.getWorldPosition(shoulderW);

          const evalArm = (uX: number, uY: number, uZ: number, lX: number, lY: number, lZ: number) => {
            upper.rotation.set(uX, uY, uZ);
            lower.rotation.set(lX, lY, lZ);
            humanoid?.update();
            vrm.scene.updateMatrixWorld(true);
            rawHand.getWorldPosition(handW);
            rawLower.getWorldPosition(elbowW);

            let penalty = 0;
            // Elbow MUST hang below shoulder & stay wide enough to avoid hoodie/torso clipping
            if (elbowW.y > shoulderW.y - 0.12) penalty += 3.5;
            if (sideSign * elbowW.x < 0.15) penalty += 3.5;
            if (elbowW.z < shoulderW.z - 0.06) penalty += 2.5;
            // Wrist MUST stay cleanly in front of chest & STRICTLY on its own side (never crossing!)
            if (handW.z < chestWorld.z + 0.22) penalty += 4.5;
            if (sideSign * handW.x < 0.052) penalty += 5.5;
            if (handW.y > headWorld.y - 0.16) penalty += 2.0;

            return handW.distanceTo(targetWristPos) + penalty;
          };

          // Coarse arm search
          const uZCands = [dropSign * 0.86, dropSign * 1.04, dropSign * 1.2];
          const uXCands = [-0.46, -0.22, 0.04, 0.28, 0.5];
          const uYCands = [-0.42, 0, 0.42];
          const lYCands = [-1.45, -1.05, 1.05, 1.45];
          const lXCands = [-0.8, -0.35, 0, 0.35, 0.8];

          for (const uZ of uZCands) {
            for (const uX of uXCands) {
              for (const uY of uYCands) {
                for (const lY of lYCands) {
                  for (const lX of lXCands) {
                    const lZ = dropSign * 0.12;
                    const score = evalArm(uX, uY, uZ, lX, lY, lZ);
                    if (score < bestArmScore) {
                      bestArmScore = score;
                      best = { ...best, uX, uY, uZ, lX, lY, lZ };
                    }
                  }
                }
              }
            }
          }

          // Fine local arm refinement around coarse winner for millimeter wrist alignment
          const baseArm = { ...best };
          for (const duX of [-0.12, 0, 0.12]) {
            for (const duZ of [-0.1, 0, 0.1]) {
              for (const dlX of [-0.14, 0, 0.14]) {
                for (const dlY of [-0.14, 0, 0.14]) {
                  const uX = baseArm.uX + duX;
                  const uZ = baseArm.uZ + duZ;
                  const lX = baseArm.lX + dlX;
                  const lY = baseArm.lY + dlY;
                  const score = evalArm(uX, baseArm.uY, uZ, lX, lY, baseArm.lZ);
                  if (score < bestArmScore) {
                    bestArmScore = score;
                    best = { ...best, uX, uZ, lX, lY };
                  }
                }
              }
            }
          }

          // Lock calibrated arm + curl all 5 fingers, then calibrate WRIST orientation so:
          // - Index knuckle sits above pinky knuckle (upright natural hold, thumb on top)
          // - Knuckles hug outer phone edge (+-0.044m)
          // - Curled 4 fingertips wrap cleanly onto BACK (+Z) of phone on their own half (ZERO screen poke-through!)
          // - Thumb tip rests lightly on FRONT (-Z) lower side edge!
          if (hand && rawIdxProx && rawLitProx && rawMidDist) {
            upper.rotation.set(best.uX, best.uY, best.uZ);
            lower.rotation.set(best.lX, best.lY, best.lZ);
            applyHandCurl(fingers, thumb, fAxis, tAxis, 1.0, 0);

            const idxW = new THREE.Vector3();
            const litW = new THREE.Vector3();
            const midTipW = new THREE.Vector3();
            const thmTipW = new THREE.Vector3();
            const curWristW = new THREE.Vector3();

            const targetKnuckle = new THREE.Vector3(
              sideSign * 0.045,
              phoneRefCenter.y + 0.008,
              phoneRefCenter.z + 0.004,
            );
            const targetBackTip = new THREE.Vector3(
              sideSign * 0.018,
              phoneRefCenter.y - 0.008,
              phoneRefCenter.z + 0.016,
            );

            let bestWristScore = Number.POSITIVE_INFINITY;
            const evalWrist = (hX: number, hY: number, hZ: number) => {
              hand.rotation.set(hX, hY, hZ);
              humanoid?.update();
              vrm.scene.updateMatrixWorld(true);

              rawHand.getWorldPosition(curWristW);
              rawIdxProx.getWorldPosition(idxW);
              rawLitProx.getWorldPosition(litW);
              rawMidDist.getWorldPosition(midTipW);
              if (rawThumbDist) rawThumbDist.getWorldPosition(thmTipW);

              let pen = 0;
              // Index knuckle MUST be above pinky knuckle (upright grip, thumb on top)
              if (idxW.y < litW.y + 0.022) pen += 3.5;
              // Curled back fingers MUST stay behind the phone plane (+Z) and NOT cross midline!
              if (midTipW.z < phoneRefCenter.z + 0.004) pen += 4.5;
              if (sideSign * midTipW.x < 0.003) pen += 4.5;
              // Thumb MUST stay closer to screen (-Z) than curled back fingers & above wrist
              if (rawThumbDist) {
                if (thmTipW.z > midTipW.z - 0.01) pen += 3.0;
                if (thmTipW.y < curWristW.y + 0.012) pen += 1.8;
              }

              return (
                idxW.distanceTo(targetKnuckle) * 1.1 +
                midTipW.distanceTo(targetBackTip) * 1.4 +
                pen
              );
            };

            const wVals = [-1.25, -0.75, -0.25, 0.25, 0.75, 1.25];
            for (const hX of wVals) {
              for (const hY of wVals) {
                for (const hZ of [-0.9, -0.45, 0, 0.45, 0.9]) {
                  const s = evalWrist(hX, hY, hZ);
                  if (s < bestWristScore) {
                    bestWristScore = s;
                    best.hX = hX;
                    best.hY = hY;
                    best.hZ = hZ;
                  }
                }
              }
            }

            // Fine wrist refinement
            const baseW = { hX: best.hX, hY: best.hY, hZ: best.hZ };
            for (const dx of [-0.22, 0, 0.22]) {
              for (const dy of [-0.22, 0, 0.22]) {
                for (const dz of [-0.2, 0, 0.2]) {
                  const hX = baseW.hX + dx;
                  const hY = baseW.hY + dy;
                  const hZ = baseW.hZ + dz;
                  const s = evalWrist(hX, hY, hZ);
                  if (s < bestWristScore) {
                    bestWristScore = s;
                    best.hX = hX;
                    best.hY = hY;
                    best.hZ = hZ;
                  }
                }
              }
            }
          }

          // Restore clean relaxed idle pose after calibration
          upper.rotation.set(0.06, 0, dropSign * 1.18);
          lower.rotation.set(0, dropSign * 0.14, dropSign * 0.08);
          if (hand) hand.rotation.set(0, 0, 0);
          applyHandCurl(fingers, thumb, fAxis, tAxis, 0.14, 0);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          return best;
        };

        const rightTextPose = calibrateTextingArmAndWrist(
          -1,
          rightUpperArm,
          rightLowerArm,
          rightHandBone,
          rawRightUpper,
          rawRightLower,
          rawRightHand,
          rawRightIndexProx,
          rawRightLittleProx,
          rawRightMiddleDist,
          rawRightThumbDist,
          rightFingers,
          rightThumb,
          rightFingerAxis,
          rightThumbAxis,
          rightArmDropSign,
        );
        const leftTextPose = calibrateTextingArmAndWrist(
          1,
          leftUpperArm,
          leftLowerArm,
          leftHandBone,
          rawLeftUpper,
          rawLeftLower,
          rawLeftHand,
          rawLeftIndexProx,
          rawLeftLittleProx,
          rawLeftMiddleDist,
          rawLeftThumbDist,
          leftFingers,
          leftThumb,
          leftFingerAxis,
          leftThumbAxis,
          leftArmDropSign,
        );

        // Generalized zero-clipping arm + wrist solver for all 5 seated desk postures!
        const calibrateDeskArmPose = (opts: {
          sideSign: -1 | 1;
          upper: THREE_TYPE.Object3D | null;
          lower: THREE_TYPE.Object3D | null;
          hand: THREE_TYPE.Object3D | null;
          rawUpper: THREE_TYPE.Object3D | null;
          rawLower: THREE_TYPE.Object3D | null;
          rawHand: THREE_TYPE.Object3D | null;
          rawIdxProx: THREE_TYPE.Object3D | null;
          rawLitProx: THREE_TYPE.Object3D | null;
          rawMidDist: THREE_TYPE.Object3D | null;
          rawThumbDist: THREE_TYPE.Object3D | null;
          fingers: FingerChain[];
          thumb: ThumbChain;
          fAxis: CurlAxisSpec;
          tAxis: CurlAxisSpec;
          dropSign: number;
          targetHandPos: THREE_TYPE.Vector3;
          targetElbowPos?: THREE_TYPE.Vector3;
          minElbowY: number;
          minHandY: number;
          minHandZ: number;
          headClearance?: number;
          allowRaisedArms?: boolean;
          wristMode: "palm_down" | "chin_cup" | "wave_front" | "stretch_open" | "yawn_cover";
          curlForWrist: number;
        }): ArmPoseAngles => {
          const {
            sideSign,
            upper,
            lower,
            hand,
            rawUpper,
            rawLower,
            rawHand,
            rawIdxProx,
            rawLitProx,
            rawMidDist,
            rawThumbDist,
            fingers,
            thumb,
            fAxis,
            tAxis,
            dropSign,
            targetHandPos,
            targetElbowPos,
            minElbowY,
            minHandY,
            minHandZ,
            headClearance = 0,
            allowRaisedArms = false,
            wristMode,
            curlForWrist,
          } = opts;
          const fallback: ArmPoseAngles = {
            uX: 0.25,
            uY: 0,
            uZ: dropSign * 1.05,
            lX: 0,
            lY: -dropSign * 0.9,
            lZ: dropSign * 0.14,
            hX: 0,
            hY: 0,
            hZ: 0,
          };
          if (!upper || !lower || !rawUpper || !rawLower || !rawHand) return fallback;

          let best = { ...fallback };
          let bestScore = Number.POSITIVE_INFINITY;
          const handW = new THREE.Vector3();
          const elbowW = new THREE.Vector3();
          const shoulderW = new THREE.Vector3();
          rawUpper.getWorldPosition(shoulderW);

          const evalArm = (
            uX: number,
            uY: number,
            uZ: number,
            lX: number,
            lY: number,
            lZ: number,
          ) => {
            upper.rotation.set(uX, uY, uZ);
            lower.rotation.set(lX, lY, lZ);
            humanoid?.update();
            vrm.scene.updateMatrixWorld(true);
            rawHand.getWorldPosition(handW);
            rawLower.getWorldPosition(elbowW);

            let pen = 0;
            // Hard anti-clipping clearance: elbows & hands stay above walnut tabletop and outside hoodie!
            if (elbowW.y < minElbowY) pen += 5.5 + (minElbowY - elbowW.y) * 16;
            if (handW.y < minHandY) pen += 5.5 + (minHandY - handW.y) * 16;
            if (handW.z < minHandZ) pen += 4.5;
            if (sideSign * elbowW.x < 0.145) pen += 4.0;
            if (!allowRaisedArms) {
              if (elbowW.y > shoulderW.y - 0.08) pen += 3.0;
              if (elbowW.z < shoulderW.z - 0.08) pen += 2.5;
            }
            if (headClearance > 0 && handW.distanceTo(headWorld) < headClearance) {
              pen += 6.0;
            }

            let score = handW.distanceTo(targetHandPos) + pen;
            if (targetElbowPos) {
              score += elbowW.distanceTo(targetElbowPos) * 0.55;
            }
            return score;
          };

          const uZCands = allowRaisedArms
            ? [-dropSign * 0.95, -dropSign * 0.65, -dropSign * 0.35, 0, dropSign * 0.25]
            : [dropSign * 0.72, dropSign * 0.96, dropSign * 1.18];
          const uXCands = allowRaisedArms
            ? [-0.95, -0.55, -0.15, 0.25, 0.65]
            : [-0.62, -0.26, 0.12, 0.48];
          const uYCands = [-0.46, 0, 0.46];
          const lYCands = [-1.55, -1.0, 1.0, 1.55];
          const lXCands = [-0.95, -0.32, 0.32, 0.95];

          for (const uZ of uZCands) {
            for (const uX of uXCands) {
              for (const uY of uYCands) {
                for (const lY of lYCands) {
                  for (const lX of lXCands) {
                    const lZ = dropSign * 0.12;
                    const s = evalArm(uX, uY, uZ, lX, lY, lZ);
                    if (s < bestScore) {
                      bestScore = s;
                      best = { ...best, uX, uY, uZ, lX, lY, lZ };
                    }
                  }
                }
              }
            }
          }

          // Fine local arm refinement
          const base = { ...best };
          for (const duX of [-0.14, 0, 0.14]) {
            for (const duZ of [-0.11, 0, 0.11]) {
              for (const dlX of [-0.16, 0, 0.16]) {
                for (const dlY of [-0.16, 0, 0.16]) {
                  const uX = base.uX + duX;
                  const uZ = base.uZ + duZ;
                  const lX = base.lX + dlX;
                  const lY = base.lY + dlY;
                  const s = evalArm(uX, base.uY, uZ, lX, lY, base.lZ);
                  if (s < bestScore) {
                    bestScore = s;
                    best = { ...best, uX, uZ, lX, lY };
                  }
                }
              }
            }
          }

          // Calibrate wrist orientation cleanly for palm_down / chin_cup / wave_front
          if (hand && rawIdxProx && rawLitProx && rawMidDist) {
            upper.rotation.set(best.uX, best.uY, best.uZ);
            lower.rotation.set(best.lX, best.lY, best.lZ);
            applyHandCurl(fingers, thumb, fAxis, tAxis, curlForWrist, 0);

            const curW = new THREE.Vector3();
            const idxW = new THREE.Vector3();
            const litW = new THREE.Vector3();
            const tipW = new THREE.Vector3();
            const thmW = new THREE.Vector3();

            let bestWScore = Number.POSITIVE_INFINITY;
            const evalW = (hX: number, hY: number, hZ: number) => {
              hand.rotation.set(hX, hY, hZ);
              humanoid?.update();
              vrm.scene.updateMatrixWorld(true);
              rawHand.getWorldPosition(curW);
              rawIdxProx.getWorldPosition(idxW);
              rawLitProx.getWorldPosition(litW);
              rawMidDist.getWorldPosition(tipW);
              if (rawThumbDist) rawThumbDist.getWorldPosition(thmW);

              let pen = 0;
              if (wristMode === "palm_down") {
                if (tipW.y < deskAnchors.deskTopY + 0.015) pen += 5.0;
                if (idxW.z < curW.z - 0.01) pen += 2.5;
                if (rawThumbDist && thmW.y > idxW.y + 0.025) pen += 2.0;
                // Keep palm flat & gently resting above desk mat
                return (
                  Math.abs(tipW.y - (deskAnchors.deskTopY + 0.028)) * 3.0 +
                  Math.abs(idxW.y - litW.y) * 2.0 +
                  pen
                );
              }
              if (wristMode === "chin_cup") {
                const targetTip = new THREE.Vector3(
                  headWorld.x - 0.082,
                  headWorld.y - 0.02,
                  headWorld.z + 0.072,
                );
                if (tipW.distanceTo(headWorld) < 0.075) pen += 6.0;
                if (tipW.y < curW.y + 0.02) pen += 2.5;
                return tipW.distanceTo(targetTip) * 2.2 + pen;
              }
              if (wristMode === "yawn_cover") {
                const targetTip = new THREE.Vector3(
                  headWorld.x - 0.04,
                  headWorld.y - 0.032,
                  headWorld.z + 0.105,
                );
                if (tipW.distanceTo(headWorld) < 0.088) pen += 6.0;
                if (tipW.y < curW.y + 0.015) pen += 2.0;
                return tipW.distanceTo(targetTip) * 2.4 + pen;
              }
              if (wristMode === "stretch_open") {
                // Fingers reaching upward & slightly outward, open palm facing forward
                if (tipW.y < curW.y + 0.05) pen += 3.5;
                return (
                  Math.abs(tipW.z - curW.z) * 1.4 -
                  (tipW.y - curW.y) * 2.2 +
                  pen
                );
              }
              // wave_front: fingers point UP (+Y), palm faces camera (+Z)
              if (tipW.y < curW.y + 0.07) pen += 4.0;
              if (rawThumbDist && sideSign * (thmW.x - litW.x) > 0) pen += 2.5;
              return (
                Math.abs(tipW.z - curW.z) * 1.8 +
                Math.abs(idxW.y - litW.y) * 1.2 -
                (tipW.y - curW.y) * 2.5 +
                pen
              );
            };

            const wGrid = [-1.15, -0.58, 0, 0.58, 1.15];
            for (const hX of wGrid) {
              for (const hY of wGrid) {
                for (const hZ of [-0.85, -0.4, 0, 0.4, 0.85]) {
                  const s = evalW(hX, hY, hZ);
                  if (s < bestWScore) {
                    bestWScore = s;
                    best.hX = hX;
                    best.hY = hY;
                    best.hZ = hZ;
                  }
                }
              }
            }
          }

          return best;
        };

        const dY = deskAnchors.deskTopY;
        const dZ = deskAnchors.deskNearZ;

        // Solve all 5 casual seated postures (both hands) once on load with strict anti-clipping!
        const rightDeskRelaxed = calibrateDeskArmPose({
          sideSign: -1,
          upper: rightUpperArm,
          lower: rightLowerArm,
          hand: rightHandBone,
          rawUpper: rawRightUpper,
          rawLower: rawRightLower,
          rawHand: rawRightHand,
          rawIdxProx: rawRightIndexProx,
          rawLitProx: rawRightLittleProx,
          rawMidDist: rawRightMiddleDist,
          rawThumbDist: rawRightThumbDist,
          fingers: rightFingers,
          thumb: rightThumb,
          fAxis: rightFingerAxis,
          tAxis: rightThumbAxis,
          dropSign: rightArmDropSign,
          targetHandPos: new THREE.Vector3(-0.175, dY + 0.036, dZ + 0.145),
          targetElbowPos: new THREE.Vector3(-0.26, dY + 0.048, dZ + 0.01),
          minElbowY: dY + 0.022,
          minHandY: dY + 0.026,
          minHandZ: dZ + 0.05,
          wristMode: "palm_down",
          curlForWrist: 0.32,
        });
        const leftDeskRelaxed = calibrateDeskArmPose({
          sideSign: 1,
          upper: leftUpperArm,
          lower: leftLowerArm,
          hand: leftHandBone,
          rawUpper: rawLeftUpper,
          rawLower: rawLeftLower,
          rawHand: rawLeftHand,
          rawIdxProx: rawLeftIndexProx,
          rawLitProx: rawLeftLittleProx,
          rawMidDist: rawLeftMiddleDist,
          rawThumbDist: rawLeftThumbDist,
          fingers: leftFingers,
          thumb: leftThumb,
          fAxis: leftFingerAxis,
          tAxis: leftThumbAxis,
          dropSign: leftArmDropSign,
          targetHandPos: new THREE.Vector3(0.185, dY + 0.036, dZ + 0.105),
          targetElbowPos: new THREE.Vector3(0.27, dY + 0.052, dZ - 0.01),
          minElbowY: dY + 0.022,
          minHandY: dY + 0.026,
          minHandZ: dZ + 0.04,
          wristMode: "palm_down",
          curlForWrist: 0.3,
        });
        const rightChinRest = calibrateDeskArmPose({
          sideSign: -1,
          upper: rightUpperArm,
          lower: rightLowerArm,
          hand: rightHandBone,
          rawUpper: rawRightUpper,
          rawLower: rawRightLower,
          rawHand: rawRightHand,
          rawIdxProx: rawRightIndexProx,
          rawLitProx: rawRightLittleProx,
          rawMidDist: rawRightMiddleDist,
          rawThumbDist: rawRightThumbDist,
          fingers: rightFingers,
          thumb: rightThumb,
          fAxis: rightFingerAxis,
          tAxis: rightThumbAxis,
          dropSign: rightArmDropSign,
          targetHandPos: new THREE.Vector3(
            headWorld.x - 0.095,
            headWorld.y - 0.052,
            headWorld.z + 0.072,
          ),
          targetElbowPos: new THREE.Vector3(-0.18, dY + 0.042, dZ + 0.11),
          minElbowY: dY + 0.024,
          minHandY: dY + 0.12,
          minHandZ: headWorld.z + 0.03,
          headClearance: 0.082,
          wristMode: "chin_cup",
          curlForWrist: 0.62,
        });
        const rightLeanBack = calibrateDeskArmPose({
          sideSign: -1,
          upper: rightUpperArm,
          lower: rightLowerArm,
          hand: rightHandBone,
          rawUpper: rawRightUpper,
          rawLower: rawRightLower,
          rawHand: rawRightHand,
          rawIdxProx: rawRightIndexProx,
          rawLitProx: rawRightLittleProx,
          rawMidDist: rawRightMiddleDist,
          rawThumbDist: rawRightThumbDist,
          fingers: rightFingers,
          thumb: rightThumb,
          fAxis: rightFingerAxis,
          tAxis: rightThumbAxis,
          dropSign: rightArmDropSign,
          targetHandPos: new THREE.Vector3(-0.235, dY + 0.036, dZ + 0.068),
          minElbowY: dY + 0.02,
          minHandY: dY + 0.026,
          minHandZ: dZ + 0.02,
          wristMode: "palm_down",
          curlForWrist: 0.28,
        });
        const leftLeanBack = calibrateDeskArmPose({
          sideSign: 1,
          upper: leftUpperArm,
          lower: leftLowerArm,
          hand: leftHandBone,
          rawUpper: rawLeftUpper,
          rawLower: rawLeftLower,
          rawHand: rawLeftHand,
          rawIdxProx: rawLeftIndexProx,
          rawLitProx: rawLeftLittleProx,
          rawMidDist: rawLeftMiddleDist,
          rawThumbDist: rawLeftThumbDist,
          fingers: leftFingers,
          thumb: leftThumb,
          fAxis: leftFingerAxis,
          tAxis: leftThumbAxis,
          dropSign: leftArmDropSign,
          targetHandPos: new THREE.Vector3(0.235, dY + 0.036, dZ + 0.065),
          minElbowY: dY + 0.02,
          minHandY: dY + 0.026,
          minHandZ: dZ + 0.02,
          wristMode: "palm_down",
          curlForWrist: 0.28,
        });
        const rightDeskNap = calibrateDeskArmPose({
          sideSign: -1,
          upper: rightUpperArm,
          lower: rightLowerArm,
          hand: rightHandBone,
          rawUpper: rawRightUpper,
          rawLower: rawRightLower,
          rawHand: rawRightHand,
          rawIdxProx: rawRightIndexProx,
          rawLitProx: rawRightLittleProx,
          rawMidDist: rawRightMiddleDist,
          rawThumbDist: rawRightThumbDist,
          fingers: rightFingers,
          thumb: rightThumb,
          fAxis: rightFingerAxis,
          tAxis: rightThumbAxis,
          dropSign: rightArmDropSign,
          targetHandPos: new THREE.Vector3(-0.115, dY + 0.038, dZ + 0.16),
          minElbowY: dY + 0.022,
          minHandY: dY + 0.026,
          minHandZ: dZ + 0.06,
          wristMode: "palm_down",
          curlForWrist: 0.45,
        });
        const leftDeskNap = calibrateDeskArmPose({
          sideSign: 1,
          upper: leftUpperArm,
          lower: leftLowerArm,
          hand: leftHandBone,
          rawUpper: rawLeftUpper,
          rawLower: rawLeftLower,
          rawHand: rawLeftHand,
          rawIdxProx: rawLeftIndexProx,
          rawLitProx: rawLeftLittleProx,
          rawMidDist: rawLeftMiddleDist,
          rawThumbDist: rawLeftThumbDist,
          fingers: leftFingers,
          thumb: leftThumb,
          fAxis: leftFingerAxis,
          tAxis: leftThumbAxis,
          dropSign: leftArmDropSign,
          targetHandPos: new THREE.Vector3(0.115, dY + 0.038, dZ + 0.155),
          minElbowY: dY + 0.022,
          minHandY: dY + 0.026,
          minHandZ: dZ + 0.06,
          wristMode: "palm_down",
          curlForWrist: 0.45,
        });
        const rightWaveHi = calibrateDeskArmPose({
          sideSign: -1,
          upper: rightUpperArm,
          lower: rightLowerArm,
          hand: rightHandBone,
          rawUpper: rawRightUpper,
          rawLower: rawRightLower,
          rawHand: rawRightHand,
          rawIdxProx: rawRightIndexProx,
          rawLitProx: rawRightLittleProx,
          rawMidDist: rawRightMiddleDist,
          rawThumbDist: rawRightThumbDist,
          fingers: rightFingers,
          thumb: rightThumb,
          fAxis: rightFingerAxis,
          tAxis: rightThumbAxis,
          dropSign: rightArmDropSign,
          targetHandPos: new THREE.Vector3(
            headWorld.x - 0.25,
            headWorld.y - 0.06,
            chestWorld.z + 0.21,
          ),
          minElbowY: dY + 0.04,
          minHandY: dY + 0.16,
          minHandZ: chestWorld.z + 0.12,
          headClearance: 0.14,
          wristMode: "wave_front",
          curlForWrist: 0.12,
        });

        const rightWakeStretch = calibrateDeskArmPose({
          sideSign: -1,
          upper: rightUpperArm,
          lower: rightLowerArm,
          hand: rightHandBone,
          rawUpper: rawRightUpper,
          rawLower: rawRightLower,
          rawHand: rawRightHand,
          rawIdxProx: rawRightIndexProx,
          rawLitProx: rawRightLittleProx,
          rawMidDist: rawRightMiddleDist,
          rawThumbDist: rawRightThumbDist,
          fingers: rightFingers,
          thumb: rightThumb,
          fAxis: rightFingerAxis,
          tAxis: rightThumbAxis,
          dropSign: rightArmDropSign,
          targetHandPos: new THREE.Vector3(
            headWorld.x - 0.26,
            headWorld.y + 0.16,
            headWorld.z + 0.04,
          ),
          minElbowY: dY + 0.08,
          minHandY: headWorld.y - 0.02,
          minHandZ: chestWorld.z + 0.02,
          headClearance: 0.16,
          allowRaisedArms: true,
          wristMode: "stretch_open",
          curlForWrist: 0.14,
        });
        const leftWakeStretch = calibrateDeskArmPose({
          sideSign: 1,
          upper: leftUpperArm,
          lower: leftLowerArm,
          hand: leftHandBone,
          rawUpper: rawLeftUpper,
          rawLower: rawLeftLower,
          rawHand: rawLeftHand,
          rawIdxProx: rawLeftIndexProx,
          rawLitProx: rawLeftLittleProx,
          rawMidDist: rawLeftMiddleDist,
          rawThumbDist: rawLeftThumbDist,
          fingers: leftFingers,
          thumb: leftThumb,
          fAxis: leftFingerAxis,
          tAxis: leftThumbAxis,
          dropSign: leftArmDropSign,
          targetHandPos: new THREE.Vector3(
            headWorld.x + 0.26,
            headWorld.y + 0.16,
            headWorld.z + 0.04,
          ),
          minElbowY: dY + 0.08,
          minHandY: headWorld.y - 0.02,
          minHandZ: chestWorld.z + 0.02,
          headClearance: 0.16,
          allowRaisedArms: true,
          wristMode: "stretch_open",
          curlForWrist: 0.14,
        });
        const rightYawnCover = calibrateDeskArmPose({
          sideSign: -1,
          upper: rightUpperArm,
          lower: rightLowerArm,
          hand: rightHandBone,
          rawUpper: rawRightUpper,
          rawLower: rawRightLower,
          rawHand: rawRightHand,
          rawIdxProx: rawRightIndexProx,
          rawLitProx: rawRightLittleProx,
          rawMidDist: rawRightMiddleDist,
          rawThumbDist: rawRightThumbDist,
          fingers: rightFingers,
          thumb: rightThumb,
          fAxis: rightFingerAxis,
          tAxis: rightThumbAxis,
          dropSign: rightArmDropSign,
          targetHandPos: new THREE.Vector3(
            headWorld.x - 0.055,
            headWorld.y - 0.045,
            headWorld.z + 0.105,
          ),
          minElbowY: dY + 0.028,
          minHandY: dY + 0.12,
          minHandZ: headWorld.z + 0.05,
          headClearance: 0.095,
          wristMode: "yawn_cover",
          curlForWrist: 0.42,
        });

        const rightPostures: Record<SeatedPostureId, ArmPoseAngles> = {
          desk_relaxed: rightDeskRelaxed,
          chin_rest: rightChinRest,
          lean_back: rightLeanBack,
          desk_nap: rightDeskNap,
          wave_hi: rightWaveHi,
          wake_stretch: rightWakeStretch,
          yawn_cover: rightYawnCover,
        };
        const leftPostures: Record<SeatedPostureId, ArmPoseAngles> = {
          desk_relaxed: leftDeskRelaxed,
          chin_rest: leftDeskRelaxed,
          lean_back: leftLeanBack,
          desk_nap: leftDeskNap,
          wave_hi: leftDeskRelaxed,
          wake_stretch: leftWakeStretch,
          yawn_cover: leftDeskRelaxed,
        };

        // Restore initial casual desk_relaxed pose after calibration
        if (rightUpperArm) {
          rightUpperArm.rotation.set(rightDeskRelaxed.uX, rightDeskRelaxed.uY, rightDeskRelaxed.uZ);
        }
        if (rightLowerArm) {
          rightLowerArm.rotation.set(rightDeskRelaxed.lX, rightDeskRelaxed.lY, rightDeskRelaxed.lZ);
        }
        if (rightHandBone) {
          rightHandBone.rotation.set(rightDeskRelaxed.hX, rightDeskRelaxed.hY, rightDeskRelaxed.hZ);
        }
        if (leftUpperArm) {
          leftUpperArm.rotation.set(leftDeskRelaxed.uX, leftDeskRelaxed.uY, leftDeskRelaxed.uZ);
        }
        if (leftLowerArm) {
          leftLowerArm.rotation.set(leftDeskRelaxed.lX, leftDeskRelaxed.lY, leftDeskRelaxed.lZ);
        }
        if (leftHandBone) {
          leftHandBone.rotation.set(leftDeskRelaxed.hX, leftDeskRelaxed.hY, leftDeskRelaxed.hZ);
        }
        applyHandCurl(leftFingers, leftThumb, leftFingerAxis, leftThumbAxis, 0.3, 0);
        applyHandCurl(rightFingers, rightThumb, rightFingerAxis, rightThumbAxis, 0.32, 0);
        humanoid?.update();
        vrm.scene.updateMatrixWorld(true);

        // Build beveled rounded-corner 3D smartphone prop (brushed titanium, triple lenses, OLED chat screen)
        handPhoneHandle = buildRealisticPhone(THREE);
        handPhoneHandle.group.visible = false;
        scene.add(handPhoneHandle.group);

        // Build 360-degree art-rendered panorama environment aligned to seated eye-level horizon!
        roomHandle = buildPanoramaEnvironment(
          THREE,
          renderer,
          scene,
          footY,
          daylightRef.current,
          headWorld.y - 0.1,
        );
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

        // Seated vertical span (floor shoes -> hair crown) for relaxed companion desk framing!
        const crownY = headWorld.y + 0.17;
        const bodyHeight = Math.max(1.22, crownY - footY);
        const bodyMidY = footY + bodyHeight * 0.54;

        // Smooth camera choreography: casual seated desk companion centered cleanly in open left area!
        const computeDesiredCamera = () => {
          const mode = stageModeRef.current;
          const isSideBySide = viewW >= 660;
          const aspect = Math.max(0.45, viewW / Math.max(200, viewH));

          if (mode === "call") {
            return {
              offsetX: 0,
              targetY: headWorld.y - 0.02,
              dist: 1.18,
              fov: 26,
              baseYaw: 0,
              basePitch: 0.02,
            };
          }
          if (mode === "studio") {
            return {
              offsetX: 0,
              targetY: headWorld.y - 0.18,
              dist: 1.82,
              fov: 30,
              baseYaw: 0.06,
              basePitch: 0.05,
            };
          }

          const fullFov = 34;
          const halfTan = Math.tan(THREE.MathUtils.degToRad(fullFov * 0.5));
          const seatedDist = Math.max(
            2.18,
            Math.min(2.75, bodyHeight / 0.72 / (2 * halfTan)),
          );

          if (mode === "panorama") {
            return {
              offsetX: 0,
              targetY: bodyMidY,
              dist: Math.max(2.35, seatedDist * 1.02),
              fov: 35,
              baseYaw: 0.1,
              basePitch: 0.08,
            };
          }

          // "desk" mode on >= 660px: subtle elevated 3/4 companion view revealing walnut tabletop & props
          if (isSideBySide) {
            const phoneReservePx =
              viewW >= 1024
                ? Math.min(424, Math.max(378, viewW * 0.31)) + 30
                : Math.min(372, Math.max(312, viewW * 0.42)) + 20;
            const visibleW = 2 * seatedDist * halfTan * aspect;
            const openCenterFrac = (viewW - phoneReservePx) / (2 * viewW);
            const offsetX = Math.max(0.16, (0.5 - openCenterFrac) * visibleW);
            return {
              offsetX,
              targetY: bodyMidY + 0.03,
              dist: seatedDist,
              fov: fullFov,
              baseYaw: 0.12,
              basePitch: 0.125,
            };
          }

          // Narrow mobile (< 660px): frame seated penpal + desk cleanly above lower phone card
          return {
            offsetX: 0,
            targetY: bodyMidY - 0.18,
            dist: Math.max(2.1, seatedDist * 0.92),
            fov: 35,
            baseYaw: 0.08,
            basePitch: 0.07,
          };
        };

        const initCam = computeDesiredCamera();
        const curCam = {
          offsetX: initCam.offsetX,
          targetY: initCam.targetY,
          dist: initCam.dist,
          fov: initCam.fov,
          yaw: initCam.baseYaw,
          pitch: initCam.basePitch,
        };

        const choreographer = createSeatedChoreographer();
        const blendArmPose = (
          map: Record<SeatedPostureId, ArmPoseAngles>,
          w: Record<SeatedPostureId, number>,
        ): ArmPoseAngles => {
          const sum = (key: keyof ArmPoseAngles) =>
            map.desk_relaxed[key] * w.desk_relaxed +
            map.chin_rest[key] * w.chin_rest +
            map.lean_back[key] * w.lean_back +
            map.desk_nap[key] * w.desk_nap +
            map.wave_hi[key] * w.wave_hi +
            map.wake_stretch[key] * w.wake_stretch +
            map.yawn_cover[key] * w.yawn_cover;
          return {
            uX: sum("uX"),
            uY: sum("uY"),
            uZ: sum("uZ"),
            lX: sum("lX"),
            lY: sum("lY"),
            lZ: sum("lZ"),
            hX: sum("hX"),
            hY: sum("hY"),
            hZ: sum("hZ"),
          };
        };

        let lastTime = performance.now();
        let elapsed = 0;
        let phoneBlend = 0;
        let nextBlinkAt = 2.4 + Math.random() * 2.4;
        let blinkProgress = 0;
        let isBlinking = false;
        const tmpRHand = new THREE.Vector3();
        const tmpLHand = new THREE.Vector3();
        const tmpRKnuckle = new THREE.Vector3();
        const tmpLKnuckle = new THREE.Vector3();
        const tmpRTip = new THREE.Vector3();
        const tmpLTip = new THREE.Vector3();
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
          const texting = curMood === "texting";
          const woken = curMood === "woken";
          const drowsy = curMood === "drowsy";
          const poked = curMood === "poked" || pokeImpulseRef.current > 0.05;
          if (pokeImpulseRef.current > 0) {
            pokeImpulseRef.current = Math.max(0, pokeImpulseRef.current - dt);
          }

          const speech = vrmSpeechBus.sampleSpeech(elapsed);
          const speaking = curMood === "speaking" || speech.level > 0.04;

          // Smoothly lift smartphone off walnut desk while texting (woken plays wake_stretch instead!)
          const wantPhone = texting && stageModeRef.current !== "call";
          phoneBlend = damp(phoneBlend, wantPhone ? 1 : 0, 5.2, dt);

          // Step living seated choreographer (relaxed posture cycling, glances, stretches, waves!)
          const ptr = pointerRef.current;
          const choreo = choreographer.step({
            dt,
            elapsed,
            mood: curMood,
            stageMode: stageModeRef.current,
            speechLevel: speech.level,
            userMicLevel: speech.userMicLevel,
            pointerX: ptr.x,
            pointerY: ptr.y,
            pokeCount: pokeCountRef.current,
          });

          // Update 360° room panorama & walnut desk props (resting desk phone hides seamlessly on pickup!)
          const holdingPhone = phoneBlend > 0.22;
          roomHandle?.update(daylightRef.current, sleeping, woken, elapsed, holdingPhone);
          deskHandle?.update(daylightRef.current, sleeping, elapsed, holdingPhone);

          // 0. Keep seated legs subtly alive (ultra-gentle knee/ankle micro-motion, soles grounded!)
          const legBreath = Math.sin(elapsed * 0.55) * 0.012;
          if (leftUpperLeg) {
            leftUpperLeg.rotation.set(baseLeftThighX, 0, baseLeftThighZ + legBreath);
          }
          if (rightUpperLeg) {
            rightUpperLeg.rotation.set(baseRightThighX, 0, baseRightThighZ - legBreath * 0.8);
          }
          if (leftLowerLeg) leftLowerLeg.rotation.set(baseLeftKneeX, 0, 0);
          if (rightLowerLeg) rightLowerLeg.rotation.set(baseRightKneeX, 0, 0);

          // 1. Multi-posture seated arms <-> zero-clipping two-handed phone grip + 10-finger choreography
          const breath = Math.sin(elapsed * (sleeping ? 1.1 : 1.75));
          const leftSeated = blendArmPose(leftPostures, choreo.weights);
          const rightSeated = blendArmPose(rightPostures, choreo.weights);

          // Gentle conversational hand emphasis while speaking (strictly upward above desk!)
          const speakLiftL = speaking ? Math.sin(elapsed * 3.8) * speech.level * 0.08 : 0;
          const speakLiftR = speaking ? Math.sin(elapsed * 4.4 + 1.1) * speech.level * 0.09 : 0;
          // Playful right-hand wrist wave when wave_hi is active
          const waveZ = choreo.weights.wave_hi * choreo.wavePhase * 0.34;

          const thumbTapL = phoneBlend > 0.3 ? Math.sin(elapsed * 9.8) * 0.075 * phoneBlend : 0;
          const thumbTapR =
            phoneBlend > 0.3 ? Math.sin(elapsed * 11.3 + 1.7) * 0.075 * phoneBlend : 0;
          const microWristL = phoneBlend * Math.sin(elapsed * 4.2) * 0.01;
          const microWristR = phoneBlend * Math.sin(elapsed * 4.8 + 1.2) * 0.01;

          if (leftUpperArm) {
            leftUpperArm.rotation.x = lerpNum(leftSeated.uX, leftTextPose.uX, phoneBlend);
            leftUpperArm.rotation.y = lerpNum(leftSeated.uY, leftTextPose.uY, phoneBlend);
            leftUpperArm.rotation.z = lerpNum(
              leftSeated.uZ + leftArmDropSign * (breath * 0.01),
              leftTextPose.uZ,
              phoneBlend,
            );
          }
          if (rightUpperArm) {
            rightUpperArm.rotation.x = lerpNum(rightSeated.uX, rightTextPose.uX, phoneBlend);
            rightUpperArm.rotation.y = lerpNum(rightSeated.uY, rightTextPose.uY, phoneBlend);
            rightUpperArm.rotation.z = lerpNum(
              rightSeated.uZ + rightArmDropSign * (breath * 0.01),
              rightTextPose.uZ,
              phoneBlend,
            );
          }
          if (leftLowerArm) {
            leftLowerArm.rotation.x = lerpNum(
              leftSeated.lX + speakLiftL,
              leftTextPose.lX,
              phoneBlend,
            );
            leftLowerArm.rotation.y = lerpNum(leftSeated.lY, leftTextPose.lY, phoneBlend);
            leftLowerArm.rotation.z = lerpNum(leftSeated.lZ, leftTextPose.lZ, phoneBlend);
          }
          if (rightLowerArm) {
            rightLowerArm.rotation.x = lerpNum(
              rightSeated.lX + speakLiftR,
              rightTextPose.lX,
              phoneBlend,
            );
            rightLowerArm.rotation.y = lerpNum(rightSeated.lY, rightTextPose.lY, phoneBlend);
            rightLowerArm.rotation.z = lerpNum(
              rightSeated.lZ + waveZ * 0.35,
              rightTextPose.lZ,
              phoneBlend,
            );
          }
          if (leftHandBone) {
            leftHandBone.rotation.x = lerpNum(leftSeated.hX, leftTextPose.hX + microWristL, phoneBlend);
            leftHandBone.rotation.y = lerpNum(leftSeated.hY, leftTextPose.hY, phoneBlend);
            leftHandBone.rotation.z = lerpNum(leftSeated.hZ, leftTextPose.hZ, phoneBlend);
          }
          if (rightHandBone) {
            rightHandBone.rotation.x = lerpNum(
              rightSeated.hX,
              rightTextPose.hX + microWristR,
              phoneBlend,
            );
            rightHandBone.rotation.y = lerpNum(rightSeated.hY, rightTextPose.hY, phoneBlend);
            rightHandBone.rotation.z = lerpNum(
              rightSeated.hZ + waveZ,
              rightTextPose.hZ,
              phoneBlend,
            );
          }

          // Natural posture-aware finger curl + subtle idle finger taps on desk mat
          const baseCurlL =
            choreo.weights.desk_relaxed * 0.3 +
            choreo.weights.chin_rest * 0.3 +
            choreo.weights.lean_back * 0.28 +
            choreo.weights.desk_nap * 0.45 +
            choreo.weights.wave_hi * 0.3 +
            choreo.weights.wake_stretch * 0.14 +
            choreo.weights.yawn_cover * 0.3;
          const baseCurlR =
            choreo.weights.desk_relaxed * 0.32 +
            choreo.weights.chin_rest * 0.62 +
            choreo.weights.lean_back * 0.28 +
            choreo.weights.desk_nap * 0.45 +
            choreo.weights.wave_hi * 0.1 +
            choreo.weights.wake_stretch * 0.14 +
            choreo.weights.yawn_cover * 0.42;

          const fingerCurlL = lerpNum(baseCurlL + choreo.fingerTapL, 1.0, phoneBlend);
          const fingerCurlR = lerpNum(baseCurlR + choreo.fingerTapR, 1.0, phoneBlend);

          applyHandCurl(
            leftFingers,
            leftThumb,
            leftFingerAxis,
            leftThumbAxis,
            fingerCurlL,
            thumbTapL,
          );
          applyHandCurl(
            rightFingers,
            rightThumb,
            rightFingerAxis,
            rightThumbAxis,
            fingerCurlR,
            thumbTapR,
          );

          if (leftShoulder) {
            leftShoulder.rotation.z = leftArmDropSign * (0.03 + breath * 0.01);
          }
          if (rightShoulder) {
            rightShoulder.rotation.z = rightArmDropSign * (0.03 + breath * 0.01);
          }

          // 2. Relaxed asymmetric torso posture, breathing & stretch (using probed spineForwardSign!)
          if (spineBone) {
            const targetPitch = lerpNum(choreo.spinePitch, 0.04, phoneBlend);
            const targetYaw = lerpNum(choreo.spineYaw, 0.01, phoneBlend);
            const targetRoll = lerpNum(choreo.spineRoll, 0, phoneBlend);
            spineBone.rotation.x = damp(
              spineBone.rotation.x,
              spineForwardSign * targetPitch,
              4.2,
              dt,
            );
            spineBone.rotation.y = damp(spineBone.rotation.y, targetYaw, 3.8, dt);
            spineBone.rotation.z = damp(spineBone.rotation.z, targetRoll, 3.8, dt);
          }
          if (chestBone) {
            chestBone.rotation.x = damp(
              chestBone.rotation.x,
              spineForwardSign * lerpNum(choreo.chestPitch, 0.015, phoneBlend),
              4.2,
              dt,
            );
          }

          // 3. Head, neck & eye gaze (living environmental glances + downward phone look)
          let targetHeadYaw = lerpNum(
            choreo.headYaw,
            Math.sin(elapsed * 1.1) * 0.032,
            phoneBlend,
          );
          let targetHeadPitch = headDownSign * lerpNum(
            choreo.headPitch,
            0.27 + Math.sin(elapsed * 2.2) * 0.014,
            phoneBlend,
          );
          let targetHeadRoll = lerpNum(choreo.headRoll, 0.025, phoneBlend);

          if (neckBone) {
            neckBone.rotation.y = damp(neckBone.rotation.y, targetHeadYaw * 0.45, 5.2, dt);
            neckBone.rotation.x = damp(neckBone.rotation.x, targetHeadPitch * 0.45, 5.2, dt);
            neckBone.rotation.z = damp(neckBone.rotation.z, targetHeadRoll * 0.4, 5.2, dt);
          }
          if (headBone) {
            headBone.rotation.y = damp(headBone.rotation.y, targetHeadYaw * 0.55, 6.0, dt);
            headBone.rotation.x = damp(headBone.rotation.x, targetHeadPitch * 0.55, 6.0, dt);
            headBone.rotation.z = damp(headBone.rotation.z, targetHeadRoll * 0.6, 6.0, dt);
          }

          // 4. Blinking (combines natural blink timer + relaxed stretch half-blink)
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
            blinkVal = Math.max(
              blinkVal,
              choreo.stretchBlink,
              choreo.drowsyBlink,
              choreo.yawnBlink,
            );
          }
          setExpr("blink", blinkVal);

          // 5. Mood & Lip-sync expressions
          const baseHappy =
            poked && !sleeping
              ? 0.68
              : texting
                ? 0.15
                : speaking
                  ? 0.18
                  : !sleeping && !woken && !drowsy
                    ? 0.1
                    : 0;
          const tHappy = Math.min(0.85, baseHappy + (drowsy ? 0 : choreo.smileBoost));
          const tAngry = woken ? 0.36 : 0;
          const tSad = woken ? 0.18 : drowsy ? 0.12 : 0;
          const tRelaxed = Math.min(
            0.55,
            (sleeping ? 0.34 : drowsy ? 0.28 : texting ? 0.14 : 0.06) + choreo.relaxedBoost,
          );

          curExpr.happy = damp(curExpr.happy, tHappy, 7, dt);
          curExpr.angry = damp(curExpr.angry, tAngry, 7, dt);
          curExpr.sad = damp(curExpr.sad, tSad, 7, dt);
          curExpr.relaxed = damp(curExpr.relaxed, tRelaxed, 5, dt);

          curExpr.aa = damp(
            curExpr.aa,
            Math.max(speaking ? speech.aa : 0, choreo.yawnAa),
            18,
            dt,
          );
          curExpr.oh = damp(
            curExpr.oh,
            Math.max(speaking ? speech.oh : 0, choreo.yawnOh),
            16,
            dt,
          );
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

          // Update beveled 3D smartphone position from live hand/finger geometry (ZERO clipping!)
          if (handPhoneHandle) {
            handPhoneHandle.group.visible = holdingPhone;
            if (handPhoneHandle.group.visible) {
              if (rawRightIndexProx && rawLeftIndexProx) {
                rawRightIndexProx.getWorldPosition(tmpRKnuckle);
                rawLeftIndexProx.getWorldPosition(tmpLKnuckle);
                tmpPhonePos.copy(tmpRKnuckle).lerp(tmpLKnuckle, 0.5);
                tmpPhonePos.y += 0.022;
              } else if (rawRightHand && rawLeftHand) {
                rawRightHand.getWorldPosition(tmpRHand);
                rawLeftHand.getWorldPosition(tmpLHand);
                tmpPhonePos.copy(tmpRHand).lerp(tmpLHand, 0.5);
                tmpPhonePos.y += 0.052;
              } else {
                tmpPhonePos.copy(phoneRefCenter);
              }

              // Strictly seat the phone's back glass cleanly in front of (-Z side of) curled back fingertips
              // and safely ahead of chest & above walnut tabletop!
              tmpPhonePos.y = Math.max(tmpPhonePos.y, deskAnchors.deskTopY + 0.13);
              if (rawRightMiddleDist && rawLeftMiddleDist) {
                rawRightMiddleDist.getWorldPosition(tmpRTip);
                rawLeftMiddleDist.getWorldPosition(tmpLTip);
                const backFingersZ = Math.min(tmpRTip.z, tmpLTip.z);
                tmpPhonePos.z = Math.max(
                  chestWorld.z + 0.24,
                  Math.min(tmpPhonePos.z - 0.004, backFingersZ - 0.011),
                );
              } else {
                tmpPhonePos.z = Math.max(tmpPhonePos.z, chestWorld.z + 0.25);
              }

              handPhoneHandle.group.position.copy(tmpPhonePos);
              tmpEyeLook.set(headWorld.x, headWorld.y + 0.02, headWorld.z + 0.04);
              handPhoneHandle.group.lookAt(tmpEyeLook);

              const baseGlow =
                daylightRef.current === "night" || daylightRef.current === "dusk" ? 1.15 : 0.52;
              handPhoneHandle.setTypingPulse(baseGlow * phoneBlend, elapsed);

              // Aim character's eyes directly down at the smartphone screen!
              lookAtTarget.position.x = damp(lookAtTarget.position.x, tmpPhonePos.x, 8, dt);
              lookAtTarget.position.y = damp(lookAtTarget.position.y, tmpPhonePos.y, 8, dt);
              lookAtTarget.position.z = damp(lookAtTarget.position.z, tmpPhonePos.z, 8, dt);
            } else {
              handPhoneHandle.glowLight.intensity = 0;
              lookAtTarget.position.x = damp(
                lookAtTarget.position.x,
                sleeping ? 0 : choreo.eyeOffsetX,
                7,
                dt,
              );
              lookAtTarget.position.y = damp(
                lookAtTarget.position.y,
                sleeping ? headWorld.y - 0.35 : headWorld.y + choreo.eyeOffsetY,
                7,
                dt,
              );
              lookAtTarget.position.z = damp(lookAtTarget.position.z, 1.8, 6, dt);
            }
          }

          // 6. Smooth seated companion camera choreography + drag orbit + gentle parallax
          const desired = computeDesiredCamera();
          const orbit = orbitTargetRef.current;
          const targetDist = Math.max(0.85, Math.min(4.4, desired.dist + orbit.zoom));

          curCam.offsetX = damp(curCam.offsetX, desired.offsetX, 4.5, dt);
          curCam.targetY = damp(curCam.targetY, desired.targetY, 4.5, dt);
          curCam.dist = damp(curCam.dist, targetDist, 5.5, dt);
          curCam.fov = damp(curCam.fov, desired.fov, 4.5, dt);
          curCam.yaw = damp(curCam.yaw, desired.baseYaw + orbit.yaw + ptr.x * 0.03, 6, dt);
          curCam.pitch = damp(curCam.pitch, desired.basePitch + orbit.pitch - ptr.y * 0.02, 6, dt);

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
      if (deskHandle) {
        try {
          deskHandle.dispose();
        } catch {
          /* ignore */
        }
      }
      if (handPhoneHandle) {
        try {
          handPhoneHandle.dispose();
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
      pokeCountRef.current += 1;
      onPoke?.();
    }
  };

  const handlePointerLeave = () => {
    pointerRef.current = { x: 0, y: 0 };
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    orbitTargetRef.current.zoom = Math.max(
      -1.55,
      Math.min(0.55, orbitTargetRef.current.zoom + e.deltaY * 0.00075),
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
          pokeCountRef.current += 1;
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
