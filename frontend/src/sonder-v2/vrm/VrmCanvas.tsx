"use client";

import React, { useEffect, useRef, useState } from "react";
import type * as THREE_TYPE from "three";
import type { VRM } from "@pixiv/three-vrm";

import {
  buildHandActivityProps,
  DESK_PROP_LAYOUT,
  PROP_RESTING_ZONES,
  resolvePropVisibilityState,
  type HandActivityPropsHandle,
} from "./activityProps";
import { buildAccessoryGroup, disposeObject3D, type HeadMetrics } from "./accessories";
import { vrmSpeechBus } from "./audioLipSync";
import {
  buildSeatedDeskSet,
  DESK_CUP_REST_YAW,
  type DeskAnchors,
  type SeatedDeskHandle,
} from "./deskProps";
import {
  blendHandFingerPose,
  blendWeightedHandFingerPoses,
  computeGamingFingerPose,
  computeIdleFingerPose,
  computeLaptopFingerPose,
  computeLeftDrawingFingerPose,
  computeReadingFingerPose,
  computeRightDrawingFingerPose,
  computeSleepNapFingerPose,
  computeSoftCupFingerPose,
  computeTeaLeftFingerPose,
  computeWaveFingerPose,
  scalarCurlToHandPose,
  type HandFingerPose,
  type WeightedHandFingerPose,
} from "./fingerPose";
import { buildRealisticPhone, type RealisticPhoneHandle } from "./phoneMesh";
import { setVrmPortrait } from "./portraitStore";
import {
  createPropTransitionController,
  type LaptopSlot,
} from "./propTransitions";
import {
  buildPanoramaEnvironment,
  clampCameraInsideRoom,
  ROOM_BOUNDS,
  type PanoramicRoomHandle,
} from "./roomScene";
import {
  createSeatedChoreographer,
  type SeatedPostureId,
} from "./seatedChoreography";
import {
  deleteCustomVrmBlob,
  loadCustomVrmBlob,
  loadCustomOutfitBlob,
} from "./storage";
import {
  resolveOutfitPresetUrl,
  resolvePresetUrl,
  type DaylightPhase,
  type DeskActivityId,
  type MicroActionId,
  type MicroActionTrigger,
  type VrmAppearanceConfig,
  type VrmMoodState,
  type VrmOutfitPresetId,
  type VrmStageMode,
  type WeatherCondition,
} from "./types";
import {
  applyBaseAndOutfitVisibility,
  calibrateOutfitScale,
  syncOutfitSkinToneToBaseFace,
  syncOutfitVrmPose,
} from "./vrmOutfitSwap";

interface VrmCanvasProps {
  appearance: VrmAppearanceConfig;
  storageKey: string;
  mood: VrmMoodState;
  daylight: DaylightPhase;
  stageMode: VrmStageMode;
  paused?: boolean;
  friendName: string;
  weather?: WeatherCondition;
  waitingMore?: boolean;
  phoneRingSignal?: number;
  currentActivity?: DeskActivityId;
  microActionTrigger?: MicroActionTrigger | null;
  onMicroActionChange?: (action: MicroActionId) => void;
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
  weather = "clear",
  waitingMore = false,
  phoneRingSignal = 0,
  currentActivity = "idle",
  microActionTrigger = null,
  onMicroActionChange,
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
  const weatherRef = useRef<WeatherCondition>(weather ?? "clear");
  const waitingMoreRef = useRef<boolean>(Boolean(waitingMore));
  const phoneRingSignalRef = useRef<number>(phoneRingSignal);
  const currentActivityRef = useRef<DeskActivityId>(currentActivity);
  const microActionTriggerRef = useRef<MicroActionTrigger | null>(microActionTrigger);
  const onMicroActionChangeRef = useRef<((action: MicroActionId) => void) | undefined>(
    onMicroActionChange,
  );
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
  weatherRef.current = weather ?? "clear";
  waitingMoreRef.current = Boolean(waitingMore);
  phoneRingSignalRef.current = phoneRingSignal;
  currentActivityRef.current = currentActivity;
  microActionTriggerRef.current = microActionTrigger;
  onMicroActionChangeRef.current = onMicroActionChange;
  pausedRef.current = paused;
  appearanceRef.current = appearance;
  storageKeyRef.current = storageKey;

  const liveRigRef = useRef<{
    THREE: typeof THREE_TYPE;
    vrm: VRM;
    snapshots: OriginalMaterialSnapshot[];
    outfitSnapshots: OriginalMaterialSnapshot[];
    headBone: THREE_TYPE.Object3D | null;
    headMetrics: HeadMetrics;
    accessoryGroup: THREE_TYPE.Group | null;
    lights: {
      hemi: THREE_TYPE.HemisphereLight;
      key: THREE_TYPE.DirectionalLight;
      rim: THREE_TYPE.DirectionalLight;
    };
    requestPortraitCapture: () => void;
    syncOutfit: (outfitPresetId?: VrmOutfitPresetId, customOutfitFileName?: string) => void;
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
    applyMaterialTints(
      rig.THREE,
      rig.outfitSnapshots,
      "",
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

  // Hot-swap outfit VRM without reloading renderer, room, desk, or base avatar
  useEffect(() => {
    liveRigRef.current?.syncOutfit(
      appearance.outfitPresetId,
      appearance.customOutfitFileName,
    );
  }, [appearance.outfitPresetId, appearance.customOutfitFileName, storageKey]);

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
    let handActivityProps: HandActivityPropsHandle | null = null;
    let vrmUtilsRef: { deepDispose: (obj: THREE_TYPE.Object3D) => void } | null = null;
    let objectUrlToRevoke: string | null = null;
    let activeOutfitVrm: VRM | null = null;
    let outfitObjectUrlToRevoke: string | null = null;
    let restoreBaseVis: (() => void) | null = null;
    let disposeOutfitSkinSync: (() => void) | null = null;
    let outfitLoadSeq = 0;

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
        key.shadow.camera.left = -1.85;
        key.shadow.camera.right = 1.85;
        key.shadow.camera.top = 2.35;
        key.shadow.camera.bottom = -0.6;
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
        const rawLeftIndexInter = humanoid?.getRawBoneNode("leftIndexIntermediate") ?? null;
        const rawRightIndexInter = humanoid?.getRawBoneNode("rightIndexIntermediate") ?? null;
        const rawLeftMiddleInter = humanoid?.getRawBoneNode("leftMiddleIntermediate") ?? null;
        const rawRightMiddleInter = humanoid?.getRawBoneNode("rightMiddleIntermediate") ?? null;
        const rawLeftRingInter = humanoid?.getRawBoneNode("leftRingIntermediate") ?? null;
        const rawRightRingInter = humanoid?.getRawBoneNode("rightRingIntermediate") ?? null;
        const rawLeftLittleInter = humanoid?.getRawBoneNode("leftLittleIntermediate") ?? null;
        const rawRightLittleInter = humanoid?.getRawBoneNode("rightLittleIntermediate") ?? null;
        const rawLeftMiddleDist =
          humanoid?.getRawBoneNode("leftMiddleDistal") ?? rawLeftMiddleInter ?? null;
        const rawRightMiddleDist =
          humanoid?.getRawBoneNode("rightMiddleDistal") ?? rawRightMiddleInter ?? null;
        const rawLeftIndexDist =
          humanoid?.getRawBoneNode("leftIndexDistal") ?? rawLeftIndexInter ?? null;
        const rawRightIndexDist =
          humanoid?.getRawBoneNode("rightIndexDistal") ?? rawRightIndexInter ?? null;
        const rawLeftRingDist =
          humanoid?.getRawBoneNode("leftRingDistal") ?? rawLeftRingInter ?? null;
        const rawRightRingDist =
          humanoid?.getRawBoneNode("rightRingDistal") ?? rawRightRingInter ?? null;
        const rawLeftLittleDist =
          humanoid?.getRawBoneNode("leftLittleDistal") ?? rawLeftLittleInter ?? null;
        const rawRightLittleDist =
          humanoid?.getRawBoneNode("rightLittleDistal") ?? rawRightLittleInter ?? null;
        const rawLeftThumbProx = humanoid?.getRawBoneNode("leftThumbProximal") ?? null;
        const rawRightThumbProx = humanoid?.getRawBoneNode("rightThumbProximal") ?? null;
        const rawLeftThumbDist =
          humanoid?.getRawBoneNode("leftThumbDistal") ?? rawLeftThumbProx ?? null;
        const rawRightThumbDist =
          humanoid?.getRawBoneNode("rightThumbDistal") ?? rawRightThumbProx ?? null;

        const tmpPadA = new THREE.Vector3();
        const tmpPadB = new THREE.Vector3();
        const getFingertipPadWorld = (
          rawDist: THREE_TYPE.Object3D | null,
          rawParent: THREE_TYPE.Object3D | null,
          out: THREE_TYPE.Vector3,
          ratio = 0.7,
        ): THREE_TYPE.Vector3 | null => {
          if (!rawDist) return null;
          rawDist.getWorldPosition(tmpPadA);
          if (!rawParent || rawParent === rawDist) {
            return out.copy(tmpPadA);
          }
          rawParent.getWorldPosition(tmpPadB);
          out.subVectors(tmpPadA, tmpPadB).multiplyScalar(ratio).add(tmpPadA);
          return out;
        };

        interface HandAxisSet {
          fingerCurl: CurlAxisSpec;
          fingerSplay: CurlAxisSpec;
          thumbCurl: CurlAxisSpec;
          thumbMetaOpp: CurlAxisSpec;
          thumbMetaFlex: CurlAxisSpec;
        }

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

        const setBoneDualAxis = (
          bone: THREE_TYPE.Object3D | null,
          specA: CurlAxisSpec,
          angleA: number,
          specB: CurlAxisSpec,
          angleB: number,
        ) => {
          if (!bone) return;
          const rx = 0;
          const ry = 0;
          const rz = 0;
          bone.rotation.set(rx, ry, rz);
          if (specA.axis === "x") bone.rotation.x += specA.sign * angleA;
          else if (specA.axis === "y") bone.rotation.y += specA.sign * angleA;
          else bone.rotation.z += specA.sign * angleA;
          if (specB.axis === "x") bone.rotation.x += specB.sign * angleB;
          else if (specB.axis === "y") bone.rotation.y += specB.sign * angleB;
          else bone.rotation.z += specB.sign * angleB;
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

        const probeFingerSplayAxis = (
          prox: THREE_TYPE.Object3D | null,
          rawIdxProx: THREE_TYPE.Object3D | null,
          rawLitProx: THREE_TYPE.Object3D | null,
          rawIdxDist: THREE_TYPE.Object3D | null,
          curlAxis: CurlAxisSpec,
          fallback: CurlAxisSpec,
        ): CurlAxisSpec => {
          if (!prox || !rawIdxProx || !rawLitProx || !rawIdxDist) return fallback;
          const idxW = new THREE.Vector3();
          const litW = new THREE.Vector3();
          const baseDistW = new THREE.Vector3();
          rawIdxProx.getWorldPosition(idxW);
          rawLitProx.getWorldPosition(litW);
          rawIdxDist.getWorldPosition(baseDistW);
          const radial = idxW.clone().sub(litW);
          if (radial.lengthSq() < 1e-6) return fallback;
          radial.normalize();

          const candidates: CurlAxisSpec[] = [];
          for (const axis of ["x", "y", "z"] as const) {
            if (axis === curlAxis.axis) continue;
            candidates.push({ axis, sign: 1 }, { axis, sign: -1 });
          }

          let best = fallback;
          let bestScore = Number.NEGATIVE_INFINITY;
          const pos = new THREE.Vector3();
          const delta = new THREE.Vector3();
          for (const c of candidates) {
            setBoneAxis(prox, c, 0.45);
            humanoid?.update();
            vrm.scene.updateMatrixWorld(true);
            rawIdxDist.getWorldPosition(pos);
            delta.subVectors(pos, baseDistW);
            const score = delta.dot(radial) - Math.abs(delta.y) * 0.6;
            if (score > bestScore) {
              bestScore = score;
              best = c;
            }
          }
          prox.rotation.set(0, 0, 0);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          return best;
        };

        const probeThumbMetaOppAxis = (
          meta: THREE_TYPE.Object3D | null,
          rawThumbDist: THREE_TYPE.Object3D | null,
          rawIdxDist: THREE_TYPE.Object3D | null,
          fallback: CurlAxisSpec,
        ): CurlAxisSpec => {
          if (!meta || !rawThumbDist || !rawIdxDist) return fallback;
          const idxW = new THREE.Vector3();
          rawIdxDist.getWorldPosition(idxW);
          const candidates: CurlAxisSpec[] = [
            { axis: "y", sign: 1 },
            { axis: "y", sign: -1 },
            { axis: "z", sign: 1 },
            { axis: "z", sign: -1 },
            { axis: "x", sign: 1 },
            { axis: "x", sign: -1 },
          ];
          let best = fallback;
          let bestScore = Number.POSITIVE_INFINITY;
          const pos = new THREE.Vector3();
          for (const c of candidates) {
            setBoneAxis(meta, c, 0.6);
            humanoid?.update();
            vrm.scene.updateMatrixWorld(true);
            rawThumbDist.getWorldPosition(pos);
            const score = pos.distanceTo(idxW) + pos.y * 0.25;
            if (score < bestScore) {
              bestScore = score;
              best = c;
            }
          }
          meta.rotation.set(0, 0, 0);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          return best;
        };

        const probeThumbMetaFlexAxis = (
          meta: THREE_TYPE.Object3D | null,
          rawThumbDist: THREE_TYPE.Object3D | null,
          oppAxis: CurlAxisSpec,
          fallback: CurlAxisSpec,
        ): CurlAxisSpec => {
          if (!meta || !rawThumbDist) return fallback;
          const candidates: CurlAxisSpec[] = [];
          for (const axis of ["x", "y", "z"] as const) {
            if (axis === oppAxis.axis) continue;
            candidates.push({ axis, sign: 1 }, { axis, sign: -1 });
          }
          let best = fallback;
          let lowestY = Number.POSITIVE_INFINITY;
          const pos = new THREE.Vector3();
          for (const c of candidates) {
            setBoneAxis(meta, c, 0.5);
            humanoid?.update();
            vrm.scene.updateMatrixWorld(true);
            rawThumbDist.getWorldPosition(pos);
            if (pos.y < lowestY) {
              lowestY = pos.y;
              best = c;
            }
          }
          meta.rotation.set(0, 0, 0);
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
        const leftFingerSplayAxis = probeFingerSplayAxis(
          leftFingers[0].proximal,
          rawLeftIndexProx,
          rawLeftLittleProx,
          rawLeftIndexDist,
          leftFingerAxis,
          { axis: "y", sign: 1 },
        );
        const rightFingerSplayAxis = probeFingerSplayAxis(
          rightFingers[0].proximal,
          rawRightIndexProx,
          rawRightLittleProx,
          rawRightIndexDist,
          rightFingerAxis,
          { axis: "y", sign: -1 },
        );
        const leftThumbMetaOppAxis = probeThumbMetaOppAxis(
          leftThumb.metacarpal,
          rawLeftThumbDist,
          rawLeftIndexDist,
          leftThumbAxis,
        );
        const rightThumbMetaOppAxis = probeThumbMetaOppAxis(
          rightThumb.metacarpal,
          rawRightThumbDist,
          rawRightIndexDist,
          rightThumbAxis,
        );
        const leftThumbMetaFlexAxis = probeThumbMetaFlexAxis(
          leftThumb.metacarpal,
          rawLeftThumbDist,
          leftThumbMetaOppAxis,
          { axis: "x", sign: -1 },
        );
        const rightThumbMetaFlexAxis = probeThumbMetaFlexAxis(
          rightThumb.metacarpal,
          rawRightThumbDist,
          rightThumbMetaOppAxis,
          { axis: "x", sign: 1 },
        );

        const leftHandAxes: HandAxisSet = {
          fingerCurl: leftFingerAxis,
          fingerSplay: leftFingerSplayAxis,
          thumbCurl: leftThumbAxis,
          thumbMetaOpp: leftThumbMetaOppAxis,
          thumbMetaFlex: leftThumbMetaFlexAxis,
        };
        const rightHandAxes: HandAxisSet = {
          fingerCurl: rightFingerAxis,
          fingerSplay: rightFingerSplayAxis,
          thumbCurl: rightThumbAxis,
          thumbMetaOpp: rightThumbMetaOppAxis,
          thumbMetaFlex: rightThumbMetaFlexAxis,
        };

        const applyHandPose = (
          fingers: FingerChain[],
          thumb: ThumbChain,
          axes: HandAxisSet,
          pose: HandFingerPose,
        ) => {
          for (let i = 0; i < 4; i += 1) {
            const f = fingers[i];
            const a = pose.fingers[i];
            if (Math.abs(a.splay) > 1e-4) {
              setBoneDualAxis(f.proximal, axes.fingerCurl, a.prox, axes.fingerSplay, a.splay);
            } else {
              setBoneAxis(f.proximal, axes.fingerCurl, a.prox);
            }
            setBoneAxis(f.intermediate, axes.fingerCurl, a.inter);
            setBoneAxis(f.distal, axes.fingerCurl, a.dist);
          }
          if (Math.abs(pose.thumb.metaFlex) > 1e-4) {
            setBoneDualAxis(
              thumb.metacarpal,
              axes.thumbMetaOpp,
              pose.thumb.metaOpp,
              axes.thumbMetaFlex,
              pose.thumb.metaFlex,
            );
          } else {
            setBoneAxis(thumb.metacarpal, axes.thumbMetaOpp, pose.thumb.metaOpp);
          }
          setBoneAxis(thumb.proximal, axes.thumbCurl, pose.thumb.prox);
          setBoneAxis(thumb.distal, axes.thumbCurl, pose.thumb.dist);
        };

        const applyHandCurl = (
          fingers: FingerChain[],
          thumb: ThumbChain,
          fAxis: CurlAxisSpec,
          tAxis: CurlAxisSpec,
          curlAmount: number,
          thumbTap = 0,
        ) => {
          const axes = fAxis === leftFingerAxis ? leftHandAxes : rightHandAxes;
          const pose = scalarCurlToHandPose(curlAmount, thumbTap);
          for (let i = 0; i < 4; i += 1) {
            const f = fingers[i];
            const a = pose.fingers[i];
            setBoneAxis(f.proximal, fAxis, a.prox);
            setBoneAxis(f.intermediate, fAxis, a.inter);
            setBoneAxis(f.distal, fAxis, a.dist);
          }
          setBoneAxis(thumb.metacarpal, tAxis, pose.thumb.metaOpp);
          setBoneAxis(thumb.proximal, axes.thumbCurl, pose.thumb.prox);
          setBoneAxis(thumb.distal, axes.thumbCurl, pose.thumb.dist);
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

        // Apply relaxed, horizontal seated lower-body posture (thighs level, knees neatly together)
        const baseLeftThighX = leftThighSign * 1.54;
        const baseRightThighX = rightThighSign * 1.56;
        const baseLeftThighZ = -leftThighOutSign * 0.032;
        const baseRightThighZ = -rightThighOutSign * 0.028;
        const baseLeftKneeX = leftKneeSign * 1.52;
        const baseRightKneeX = rightKneeSign * 1.56;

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

        // Auto-detect physiological elbow forward-flexion sign (+Z) so elbows never bend backward
        const probeElbowFlexSign = (
          upper: THREE_TYPE.Object3D | null,
          lower: THREE_TYPE.Object3D | null,
          rawHand: THREE_TYPE.Object3D | null,
          fallback: 1 | -1,
        ): 1 | -1 => {
          if (!upper || !lower || !rawHand) return fallback;
          const prevU = upper.rotation.clone();
          upper.rotation.set(0, 0, 0);
          const pPos = new THREE.Vector3();
          const pNeg = new THREE.Vector3();
          lower.rotation.set(0, 1.0, 0);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          rawHand.getWorldPosition(pPos);
          lower.rotation.set(0, -1.0, 0);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          rawHand.getWorldPosition(pNeg);
          lower.rotation.set(0, 0, 0);
          upper.rotation.copy(prevU);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          return pPos.z >= pNeg.z ? 1 : -1;
        };
        const leftElbowFlexSign = probeElbowFlexSign(leftUpperArm, leftLowerArm, rawLeftHand, -1);
        const rightElbowFlexSign = probeElbowFlexSign(rightUpperArm, rightLowerArm, rawRightHand, 1);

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

        const rawLeftUpperLeg = humanoid?.getRawBoneNode("leftUpperLeg") ?? leftUpperLeg;
        const rawRightUpperLeg = humanoid?.getRawBoneNode("rightUpperLeg") ?? rightUpperLeg;
        let kneeTopY = hipsWorld.y + 0.02;
        let thighAxisMinY = hipsWorld.y - 0.045;
        if (rawLeftLowerLeg && rawRightLowerLeg) {
          const lk = new THREE.Vector3();
          const rk = new THREE.Vector3();
          rawLeftLowerLeg.getWorldPosition(lk);
          rawRightLowerLeg.getWorldPosition(rk);
          kneeTopY = Math.max(lk.y, rk.y);
          thighAxisMinY = Math.min(thighAxisMinY, lk.y, rk.y);
        }
        if (rawLeftUpperLeg && rawRightUpperLeg) {
          const lu = new THREE.Vector3();
          const ru = new THREE.Vector3();
          rawLeftUpperLeg.getWorldPosition(lu);
          rawRightUpperLeg.getWorldPosition(ru);
          thighAxisMinY = Math.min(thighAxisMinY, lu.y, ru.y);
        }

        const deskBottomY = Math.max(kneeTopY + 0.072, hipsWorld.y + 0.162);
        const deskAnchors: DeskAnchors = {
          footY,
          seatTopY: Math.min(hipsWorld.y - 0.105, thighAxisMinY - 0.064),
          backrestZ: hipsWorld.z - 0.145,
          deskTopY: deskBottomY + 0.032,
          deskNearZ: Math.max(chestWorld.z + 0.16, hipsWorld.z + 0.185),
        };

        // Mount high-craft walnut study desk, curved Nordic boucle chair & tactile props!
        deskHandle = buildSeatedDeskSet(THREE, deskAnchors);
        scene.add(deskHandle.group);

        // Realistic downward-gravity skirt cloth physics resting on seated thighs & cream cushion!
        const seatPlaneCollider = new threeVrm.VRMSpringBoneCollider(
          new threeVrm.VRMSpringBoneColliderShapePlane({
            offset: new THREE.Vector3(0, 0, 0),
            normal: new THREE.Vector3(0, 1, 0),
          }),
        );
        seatPlaneCollider.position.set(0, deskAnchors.seatTopY + 0.01, 0);
        scene.add(seatPlaneCollider as unknown as THREE_TYPE.Object3D);
        seatPlaneCollider.updateWorldMatrix(true, false);

        const configureSeatedSkirtPhysics = (targetVrm: VRM) => {
          if (!targetVrm.springBoneManager) return;
          targetVrm.scene.updateMatrixWorld(true);

          // Accurate seated thigh capsule + hip sphere colliders matching measured skin (0.076–0.079m)
          const seatedColliders = [seatPlaneCollider];
          const attachThighCapsule = (
            upperNode: THREE_TYPE.Object3D | null | undefined,
            lowerNode: THREE_TYPE.Object3D | null | undefined,
          ) => {
            if (!upperNode || !lowerNode) return;
            const kneeW = new THREE.Vector3();
            lowerNode.getWorldPosition(kneeW);
            const localTail = upperNode.worldToLocal(kneeW.clone()).multiplyScalar(0.78);
            const cap = new threeVrm.VRMSpringBoneCollider(
              new threeVrm.VRMSpringBoneColliderShapeCapsule({
                offset: new THREE.Vector3(0, 0, 0),
                tail: localTail,
                radius: 0.082,
              }),
            );
            upperNode.add(cap as unknown as THREE_TYPE.Object3D);
            cap.updateWorldMatrix(true, false);
            seatedColliders.push(cap);

            const hipSphere = new threeVrm.VRMSpringBoneCollider(
              new threeVrm.VRMSpringBoneColliderShapeSphere({
                offset: new THREE.Vector3(0, 0, 0),
                radius: 0.088,
              }),
            );
            upperNode.add(hipSphere as unknown as THREE_TYPE.Object3D);
            hipSphere.updateWorldMatrix(true, false);
            seatedColliders.push(hipSphere);
          };
          attachThighCapsule(
            targetVrm.humanoid?.getRawBoneNode("leftUpperLeg"),
            targetVrm.humanoid?.getRawBoneNode("leftLowerLeg"),
          );
          attachThighCapsule(
            targetVrm.humanoid?.getRawBoneNode("rightUpperLeg"),
            targetVrm.humanoid?.getRawBoneNode("rightLowerLeg"),
          );
          const seatAndThighGroup = { colliders: seatedColliders };
          const seatOnlyGroup = { colliders: [seatPlaneCollider] };

          const tmpSkirtW = new THREE.Vector3();
          const targetW = new THREE.Vector3();
          for (const joint of targetVrm.springBoneManager.joints) {
            const bName = (joint.bone?.name || "").toLowerCase();
            if (!bName.includes("skirt")) continue;
            if (bName.includes("front")) {
              joint.settings.gravityDir.set(0, -1, 0);
              joint.settings.gravityPower = 0.85;
              joint.settings.stiffness = 0.65;
              joint.settings.dragForce = 0.72;
              joint.settings.hitRadius = 0.016;
              joint.colliderGroups = [seatAndThighGroup];
            } else if (bName.includes("side")) {
              joint.settings.gravityDir.set(0, -1, 0);
              joint.settings.gravityPower = 0.55;
              joint.settings.stiffness = 0.95;
              joint.settings.dragForce = 0.75;
              joint.settings.hitRadius = 0.016;
              joint.colliderGroups = [seatAndThighGroup];
            } else {
              joint.bone.getWorldPosition(tmpSkirtW);
              if (tmpSkirtW.y < deskAnchors.seatTopY + 0.015 && joint.bone.parent) {
                targetW.set(
                  tmpSkirtW.x,
                  deskAnchors.seatTopY + 0.022,
                  Math.min(tmpSkirtW.z, hipsWorld.z - 0.06),
                );
                joint.bone.parent.worldToLocal(targetW);
                joint.bone.position.copy(targetW);
                joint.bone.updateMatrix();
              }
              joint.settings.gravityDir.set(0, -1, 0);
              joint.settings.gravityPower = 1.2;
              joint.settings.stiffness = 0.25;
              joint.settings.dragForce = 0.72;
              joint.settings.hitRadius = 0.014;
              joint.colliderGroups = [seatOnlyGroup];
            }
          }
          targetVrm.scene.updateMatrixWorld(true);
          targetVrm.springBoneManager.setInitState();
          targetVrm.springBoneManager.reset();
          for (let i = 0; i < 60; i += 1) {
            targetVrm.springBoneManager.update(1 / 60);
          }
        };
        configureSeatedSkirtPhysics(vrm);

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
          flexSign: 1 | -1,
        ): ArmPoseAngles => {
          const fallback: ArmPoseAngles = {
            uX: 0.32,
            uY: 0,
            uZ: dropSign * 1.05,
            lX: 0,
            lY: flexSign * 1.25,
            lZ: dropSign * 0.06,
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

          // Coarse arm search (strictly physiological forward elbow flexion!)
          const uZCands = [dropSign * 0.86, dropSign * 1.04, dropSign * 1.2];
          const uXCands = [-0.46, -0.22, 0.04, 0.28, 0.5];
          const uYCands = [-0.42, 0, 0.42];
          const lYCands = [flexSign * 0.75, flexSign * 1.1, flexSign * 1.45, flexSign * 1.72];
          const lXCands = [-0.8, -0.35, 0, 0.35, 0.8];

          for (const uZ of uZCands) {
            for (const uX of uXCands) {
              for (const uY of uYCands) {
                for (const lY of lYCands) {
                  for (const lX of lXCands) {
                    const lZ = dropSign * 0.06;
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
                  if (flexSign * lY < 0.25) continue;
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
                (hX * hX + hY * hY) * 0.22 +
                hZ * hZ * 0.32 +
                pen
              );
            };

            const wVals = [-0.72, -0.36, 0, 0.36, 0.72];
            for (const hX of wVals) {
              for (const hY of wVals) {
                for (const hZ of [-0.52, -0.26, 0, 0.26, 0.52]) {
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

            // Fine wrist refinement clamped to anatomical limits
            const baseW = { hX: best.hX, hY: best.hY, hZ: best.hZ };
            for (const dx of [-0.14, 0, 0.14]) {
              for (const dy of [-0.14, 0, 0.14]) {
                for (const dz of [-0.14, 0, 0.14]) {
                  const hX = Math.max(-0.82, Math.min(0.82, baseW.hX + dx));
                  const hY = Math.max(-0.82, Math.min(0.82, baseW.hY + dy));
                  const hZ = Math.max(-0.58, Math.min(0.58, baseW.hZ + dz));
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
          rightElbowFlexSign,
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
          leftElbowFlexSign,
        );

        // Dedicated zero-gap two-handed prop grip solver (mirrors calibrateTextingArmAndWrist
        // with runtime calSpinePitch/calChestPitch and Phase-1 lX locked before wrist-only Phase 2!)
        const calibrateTwoHandPropGrip = (opts: {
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
          flexSign: 1 | -1;
          calSpinePitch: number;
          calChestPitch?: number;
          targetWristPos: THREE_TYPE.Vector3;
          targetKnuckle: THREE_TYPE.Vector3;
          targetBackTip: THREE_TYPE.Vector3;
          propCenterZ: number;
          minIdxAboveLit: number;
          minBackZOffset: number;
          minTipSideX: number;
          minWristSideX: number;
          minWristY: number;
          minWristZ: number;
          minElbowY: number;
          minThumbAboveWrist: number;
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
            flexSign,
            calSpinePitch,
            calChestPitch = 0,
            targetWristPos,
            targetKnuckle,
            targetBackTip,
            propCenterZ,
            minIdxAboveLit,
            minBackZOffset,
            minTipSideX,
            minWristSideX,
            minWristY,
            minWristZ,
            minElbowY,
            minThumbAboveWrist,
            curlForWrist,
          } = opts;
          const fallback: ArmPoseAngles = {
            uX: 0.32,
            uY: 0,
            uZ: dropSign * 1.05,
            lX: 0,
            lY: flexSign * 1.25,
            lZ: dropSign * 0.06,
            hX: 0,
            hY: 0,
            hZ: 0,
          };
          if (!upper || !lower || !rawUpper || !rawLower || !rawHand) return fallback;

          if (spineBone) spineBone.rotation.x = spineForwardSign * calSpinePitch;
          if (chestBone) chestBone.rotation.x = spineForwardSign * calChestPitch;
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);

          let best = { ...fallback };
          let bestArmScore = Number.POSITIVE_INFINITY;
          const handW = new THREE.Vector3();
          const elbowW = new THREE.Vector3();
          const shoulderW = new THREE.Vector3();
          const curHeadW = headWorld.clone();
          rawUpper.getWorldPosition(shoulderW);
          if (rawHeadBone) rawHeadBone.getWorldPosition(curHeadW);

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

            let penalty = 0;
            if (elbowW.y > shoulderW.y - 0.1) penalty += 3.5;
            if (elbowW.y < minElbowY) penalty += 5.0 + (minElbowY - elbowW.y) * 16;
            if (sideSign * elbowW.x < 0.15) penalty += 3.5;
            if (elbowW.z < shoulderW.z - 0.08) penalty += 2.5;
            if (handW.z < minWristZ) penalty += 4.5;
            if (handW.y < minWristY) penalty += 4.5;
            if (sideSign * handW.x < minWristSideX) penalty += 5.5;
            if (handW.y > curHeadW.y - 0.16) penalty += 2.0;

            return handW.distanceTo(targetWristPos) + penalty;
          };

          const uZCands = [dropSign * 0.86, dropSign * 1.04, dropSign * 1.2];
          const uXCands = [-0.46, -0.22, 0.04, 0.28, 0.5];
          const uYCands = [-0.42, 0, 0.42];
          const lYCands = [flexSign * 0.75, flexSign * 1.1, flexSign * 1.45, flexSign * 1.72];
          const lXCands = [-0.8, -0.35, 0, 0.35, 0.8];

          for (const uZ of uZCands) {
            for (const uX of uXCands) {
              for (const uY of uYCands) {
                for (const lY of lYCands) {
                  for (const lX of lXCands) {
                    const lZ = dropSign * 0.06;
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

          const baseArm = { ...best };
          for (const duX of [-0.12, 0, 0.12]) {
            for (const duZ of [-0.1, 0, 0.1]) {
              for (const dlX of [-0.14, 0, 0.14]) {
                for (const dlY of [-0.14, 0, 0.14]) {
                  const uX = baseArm.uX + duX;
                  const uZ = baseArm.uZ + duZ;
                  const lX = baseArm.lX + dlX;
                  const lY = baseArm.lY + dlY;
                  if (flexSign * lY < 0.25) continue;
                  const score = evalArm(uX, baseArm.uY, uZ, lX, lY, baseArm.lZ);
                  if (score < bestArmScore) {
                    bestArmScore = score;
                    best = { ...best, uX, uZ, lX, lY };
                  }
                }
              }
            }
          }

          // Phase 2: lock lower.rotation strictly, optimize wrist (hX, hY, hZ) only!
          if (hand && rawIdxProx && rawLitProx && rawMidDist) {
            upper.rotation.set(best.uX, best.uY, best.uZ);
            lower.rotation.set(best.lX, best.lY, best.lZ);
            applyHandCurl(fingers, thumb, fAxis, tAxis, curlForWrist, 0);

            const idxW = new THREE.Vector3();
            const litW = new THREE.Vector3();
            const midTipW = new THREE.Vector3();
            const thmTipW = new THREE.Vector3();
            const curWristW = new THREE.Vector3();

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
              if (idxW.y < litW.y + minIdxAboveLit) pen += 3.5;
              if (midTipW.z < propCenterZ + minBackZOffset) pen += 4.5;
              if (sideSign * midTipW.x < minTipSideX) pen += 4.5;
              if (rawThumbDist) {
                if (thmTipW.z > midTipW.z - 0.01) pen += 3.0;
                if (thmTipW.y < curWristW.y + minThumbAboveWrist) pen += 1.8;
              }

              return (
                idxW.distanceTo(targetKnuckle) * 1.15 +
                midTipW.distanceTo(targetBackTip) * 1.35 +
                (hX * hX + hY * hY) * 0.22 +
                hZ * hZ * 0.32 +
                pen
              );
            };

            const wVals = [-0.72, -0.36, 0, 0.36, 0.72];
            for (const hX of wVals) {
              for (const hY of wVals) {
                for (const hZ of [-0.52, -0.26, 0, 0.26, 0.52]) {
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

            const baseW = { hX: best.hX, hY: best.hY, hZ: best.hZ };
            for (const dx of [-0.14, 0, 0.14]) {
              for (const dy of [-0.14, 0, 0.14]) {
                for (const dz of [-0.14, 0, 0.14]) {
                  const hX = Math.max(-0.82, Math.min(0.82, baseW.hX + dx));
                  const hY = Math.max(-0.82, Math.min(0.82, baseW.hY + dy));
                  const hZ = Math.max(-0.58, Math.min(0.58, baseW.hZ + dz));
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

          upper.rotation.set(0.06, 0, dropSign * 1.18);
          lower.rotation.set(0, dropSign * 0.14, dropSign * 0.08);
          if (hand) hand.rotation.set(0, 0, 0);
          if (spineBone) spineBone.rotation.x = 0;
          if (chestBone) chestBone.rotation.x = 0;
          applyHandCurl(fingers, thumb, fAxis, tAxis, 0.14, 0);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          return best;
        };

        // Generalized 2-phase anatomical arm + forearm pronation + wrist-only orientation solver!
        // Phase 1 searches (uX, uY, uZ, lX, lY) in exact default Euler "XYZ" order; Phase 2 LOCKS lower.rotation
        // so wrist adjustments NEVER swing rawHand off targetHandPos.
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
          flexSign: 1 | -1;
          targetHandPos: THREE_TYPE.Vector3;
          targetElbowPos?: THREE_TYPE.Vector3;
          minElbowY: number;
          minHandY: number;
          minHandZ: number;
          headClearance?: number;
          allowRaisedArms?: boolean;
          avoidNotebook?: boolean;
          compactGrid?: boolean;
          calSpinePitch?: number;
          calSpineYaw?: number;
          calChestPitch?: number;
          minLandmarkY?: number;
          cupInHandMatrix?: THREE_TYPE.Matrix4;
          handAxes?: HandAxisSet;
          fingerPoseForWrist?: HandFingerPose;
          extraTipPairs?: Array<[THREE_TYPE.Object3D | null, THREE_TYPE.Object3D | null, number]>;
          wristMode:
            | "palm_down"
            | "pen_grip"
            | "chin_cup"
            | "wave_front"
            | "stretch_open"
            | "yawn_cover"
            | "hold_side"
            | "cup_reach"
            | "cup_sip";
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
            flexSign,
            targetHandPos,
            targetElbowPos,
            minElbowY,
            minHandY,
            minHandZ,
            headClearance = 0,
            allowRaisedArms = false,
            avoidNotebook = false,
            compactGrid = false,
            calSpinePitch = 0,
            calSpineYaw = 0,
            calChestPitch = 0,
            minLandmarkY,
            cupInHandMatrix,
            handAxes,
            fingerPoseForWrist,
            extraTipPairs,
            wristMode,
            curlForWrist,
          } = opts;
          const fallback: ArmPoseAngles = {
            uX: 0.25,
            uY: 0,
            uZ: dropSign * 1.05,
            lX: 0,
            lY: flexSign * 0.9,
            lZ: dropSign * 0.06,
            hX: 0,
            hY: 0,
            hZ: 0,
          };
          if (!upper || !lower || !rawUpper || !rawLower || !rawHand) return fallback;

          // Apply runtime spine & chest pitch/yaw BEFORE Phase 1 & Phase 2
          if (spineBone) {
            spineBone.rotation.x = spineForwardSign * calSpinePitch;
            spineBone.rotation.y = calSpineYaw;
          }
          if (chestBone) chestBone.rotation.x = spineForwardSign * calChestPitch;
          if (hand) hand.rotation.set(0, 0, 0);
          if (fingerPoseForWrist && handAxes) {
            applyHandPose(fingers, thumb, handAxes, fingerPoseForWrist);
          } else {
            applyHandCurl(fingers, thumb, fAxis, tAxis, curlForWrist, 0);
          }
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);

          const matTopY = deskAnchors.deskTopY + 0.0035;
          const cupCenterX = PROP_RESTING_ZONES.teacup.x;
          const cupCenterZ = deskAnchors.deskNearZ + PROP_RESTING_ZONES.teacup.zOffset;
          const cupHandleW = new THREE.Vector3(
            cupCenterX + 0.056 * Math.cos(DESK_CUP_REST_YAW),
            deskAnchors.deskTopY + 0.056,
            cupCenterZ - 0.056 * Math.sin(DESK_CUP_REST_YAW),
          );

          // Phase 1: Arm, elbow, AND forearm roll (lX) search in exact default Euler "XYZ" order
          let best = { ...fallback };
          let bestScore = Number.POSITIVE_INFINITY;
          const handW = new THREE.Vector3();
          const elbowW = new THREE.Vector3();
          const shoulderW = new THREE.Vector3();
          const curHeadW = headWorld.clone();
          const pIdxW = new THREE.Vector3();
          const pLitW = new THREE.Vector3();
          const pTipW = new THREE.Vector3();
          const pThmW = new THREE.Vector3();
          const tmpCupMat = new THREE.Matrix4();
          const cupRimW = new THREE.Vector3();
          const cupCenterW = new THREE.Vector3();
          const cupUpW = new THREE.Vector3();
          rawUpper.getWorldPosition(shoulderW);
          if (rawHeadBone) rawHeadBone.getWorldPosition(curHeadW);
          const targetSipRimW = new THREE.Vector3(
            curHeadW.x + 0.018,
            curHeadW.y - 0.045,
            curHeadW.z + 0.105,
          );

          const evalCupReachAntiClip = (
            cW: THREE_TYPE.Vector3,
            iW: THREE_TYPE.Vector3,
            lW: THREE_TYPE.Vector3,
            tW: THREE_TYPE.Vector3,
            thW: THREE_TYPE.Vector3,
            includeThumb: boolean,
          ): number => {
            let p = 0;
            const pts = includeThumb ? [cW, iW, lW, tW, thW] : [cW, iW, lW, tW];
            for (const pt of pts) {
              const distXZ = Math.hypot(pt.x - cupCenterX, pt.z - cupCenterZ);
              if (distXZ < 0.036) p += 7.5 + (0.036 - distXZ) * 38;
              if (pt.x < cupCenterX + 0.032) p += 6.0 + (cupCenterX + 0.032 - pt.x) * 38;
            }
            return p;
          };

          const evalArm = (
            uX: number,
            uY: number,
            uZ: number,
            lX: number,
            lY: number,
          ) => {
            const lZ = dropSign * 0.06;
            upper.rotation.set(uX, uY, uZ);
            lower.rotation.set(lX, lY, lZ);
            humanoid?.update();
            vrm.scene.updateMatrixWorld(true);
            rawHand.getWorldPosition(handW);
            rawLower.getWorldPosition(elbowW);

            let pen = 0;
            // Hard anti-clipping clearance: elbows & hands stay above walnut tabletop and outside torso!
            if (elbowW.y < minElbowY) pen += 5.5 + (minElbowY - elbowW.y) * 16;
            if (handW.y < minHandY) pen += 5.5 + (minHandY - handW.y) * 16;
            if (handW.z < minHandZ) pen += 4.5;
            if (sideSign * elbowW.x < 0.145) pen += 4.0;
            if (!allowRaisedArms) {
              if (elbowW.y > shoulderW.y - 0.08) pen += 3.0;
              if (elbowW.z < shoulderW.z - 0.08) pen += 2.5;
            }
            // Anti-plunge forearm slope penalty for desk-resting poses (no steep diving forearms!)
            if (wristMode === "palm_down" && elbowW.y - handW.y > 0.065) {
              pen += (elbowW.y - handW.y - 0.065) * 18.0;
            }
            if (headClearance > 0 && handW.distanceTo(curHeadW) < headClearance) {
              pen += 6.0;
            }

            // Evaluate actual carried cup transform directly when calibrating sip pose!
            if (wristMode === "cup_sip" && cupInHandMatrix) {
              rawHand.updateWorldMatrix(true, false);
              tmpCupMat.multiplyMatrices(rawHand.matrixWorld, cupInHandMatrix);
              cupRimW.set(0, 0.09, 0).applyMatrix4(tmpCupMat);
              cupCenterW.set(0, 0.045, 0).applyMatrix4(tmpCupMat);
              cupUpW.set(0, 1, 0).transformDirection(tmpCupMat);
              if (cupUpW.y < 0.78) pen += 4.5 + (0.78 - cupUpW.y) * 18.0;
              if (Math.abs(cupUpW.x) > 0.45) pen += (Math.abs(cupUpW.x) - 0.45) * 6.0;
              if (cupUpW.z > 0.15) pen += (cupUpW.z - 0.15) * 5.0;
              const faceDist = cupCenterW.distanceTo(curHeadW);
              if (faceDist < 0.088) pen += 6.5 + (0.088 - faceDist) * 30.0;
              return (
                cupRimW.distanceTo(targetSipRimW) * 1.8 +
                Math.max(0, 0.94 - cupUpW.y) * 0.55 +
                pen
              );
            }

            // Gentle Phase-1 palm/roll orientation bonus so chosen lX aligns naturally
            let orientBonus = 0;
            if (rawIdxProx && rawLitProx && rawMidDist) {
              rawIdxProx.getWorldPosition(pIdxW);
              rawLitProx.getWorldPosition(pLitW);
              rawMidDist.getWorldPosition(pTipW);
              if (rawThumbDist) rawThumbDist.getWorldPosition(pThmW);

              if (wristMode === "palm_down") {
                if (rawThumbDist && sideSign * (pThmW.x - pLitW.x) > -0.008) {
                  orientBonus += 0.35;
                }
                orientBonus += Math.abs(pIdxW.y - pLitW.y) * 0.45;
                if (pTipW.z < handW.z + 0.025) orientBonus += 0.25;
                const floorY = minLandmarkY ?? matTopY + 0.014;
                if (pTipW.y < floorY) orientBonus += 0.4 + (floorY - pTipW.y) * 10;
              } else if (wristMode === "pen_grip") {
                // Natural ~40° ulnar writing tilt: index knuckle clearly above pinky knuckle
                orientBonus += Math.abs(pIdxW.y - pLitW.y - 0.022) * 1.4;
                if (pTipW.z < handW.z + 0.02) orientBonus += 0.25;
                if (rawThumbDist && pThmW.x < pLitW.x + 0.01) orientBonus += 0.3;
                const floorY = minLandmarkY ?? matTopY + 0.016;
                if (pTipW.y < floorY) orientBonus += 0.45 + (floorY - pTipW.y) * 10;
              } else if (wristMode === "cup_reach") {
                orientBonus += evalCupReachAntiClip(
                  handW,
                  pIdxW,
                  pLitW,
                  pTipW,
                  pThmW,
                  Boolean(rawThumbDist),
                ) * 0.35;
                if (pIdxW.y < pLitW.y + 0.01) orientBonus += 0.25;
                if (pTipW.z < handW.z + 0.01) orientBonus += 0.2;
                orientBonus += pTipW.distanceTo(cupHandleW) * 0.25;
              } else if (wristMode === "hold_side") {
                if (pIdxW.y < pLitW.y + 0.01) orientBonus += 0.25;
                if (pTipW.z < handW.z + 0.01) orientBonus += 0.2;
              } else if (wristMode === "wave_front" || wristMode === "stretch_open") {
                if (pTipW.y < handW.y + 0.04) orientBonus += 0.25;
              } else if (wristMode === "chin_cup" || wristMode === "yawn_cover") {
                if (pTipW.y < handW.y + 0.03) orientBonus += 0.2;
              }
            }

            let score = handW.distanceTo(targetHandPos) * 1.45 + orientBonus + pen;
            if (targetElbowPos) {
              score += elbowW.distanceTo(targetElbowPos) * 0.5;
            }
            return score;
          };

          const uZCands = allowRaisedArms
            ? [-dropSign * 0.95, -dropSign * 0.65, -dropSign * 0.35, 0, dropSign * 0.25]
            : wristMode === "cup_sip"
              ? [dropSign * 0.62, dropSign * 0.85, dropSign * 1.08]
              : [dropSign * 0.72, dropSign * 0.94, dropSign * 1.16];
          const uXCands = allowRaisedArms
            ? [-0.95, -0.55, -0.15, 0.25, 0.65]
            : wristMode === "cup_sip"
              ? [-0.65, -0.3, 0.05, 0.35]
              : compactGrid
                ? [-0.58, -0.18, 0.26]
                : [-0.55, -0.22, 0.12, 0.44];
          const uYCands = [-0.45, 0, 0.45];
          const lYCands =
            wristMode === "cup_sip"
              ? [flexSign * 0.65, flexSign * 1.05, flexSign * 1.45, flexSign * 1.82]
              : compactGrid
                ? [flexSign * 0.35, flexSign * 0.82, flexSign * 1.28, flexSign * 1.72]
                : [
                    flexSign * 0.24,
                    flexSign * 0.54,
                    flexSign * 0.86,
                    flexSign * 1.18,
                    flexSign * 1.5,
                    flexSign * 1.76,
                  ];
          const lXCands = compactGrid
            ? [-0.95, -0.45, 0, 0.45, 0.95]
            : [-0.8, -0.35, 0, 0.35, 0.8];

          for (const uZ of uZCands) {
            for (const uX of uXCands) {
              for (const uY of uYCands) {
                for (const lY of lYCands) {
                  for (const lX of lXCands) {
                    const s = evalArm(uX, uY, uZ, lX, lY);
                    if (s < bestScore) {
                      bestScore = s;
                      best = { ...best, uX, uY, uZ, lX, lY, lZ: dropSign * 0.06 };
                    }
                  }
                }
              }
            }
          }

          // Fine local arm + forearm roll refinement
          const base = { ...best };
          const duYRefine = compactGrid ? [0] : [-0.14, 0, 0.14];
          for (const duX of [-0.12, 0, 0.12]) {
            for (const duY of duYRefine) {
              for (const duZ of [-0.1, 0, 0.1]) {
                for (const dlX of [-0.14, 0, 0.14]) {
                  for (const dlY of [-0.14, 0, 0.14]) {
                    const uX = base.uX + duX;
                    const uY = base.uY + duY;
                    const uZ = base.uZ + duZ;
                    const lX = base.lX + dlX;
                    const lY = base.lY + dlY;
                    if (flexSign * lY < 0.15) continue;
                    const s = evalArm(uX, uY, uZ, lX, lY);
                    if (s < bestScore) {
                      bestScore = s;
                      best = { ...best, uX, uY, uZ, lX, lY };
                    }
                  }
                }
              }
            }
          }

          // Phase 2: LOCK lower.rotation (best.lX, best.lY, best.lZ) and optimize ONLY hand.rotation (hX, hY, hZ)
          // so rawHand NEVER swings off targetHandPos!
          if (hand && rawIdxProx && rawLitProx && rawMidDist) {
            upper.rotation.set(best.uX, best.uY, best.uZ);
            lower.rotation.set(best.lX, best.lY, best.lZ);
            if (fingerPoseForWrist && handAxes) {
              applyHandPose(fingers, thumb, handAxes, fingerPoseForWrist);
            } else {
              applyHandCurl(fingers, thumb, fAxis, tAxis, curlForWrist, 0);
            }

            const elbowPosW = new THREE.Vector3();
            const curW = new THREE.Vector3();
            const idxW = new THREE.Vector3();
            const litW = new THREE.Vector3();
            const tipW = new THREE.Vector3();
            const thmW = new THREE.Vector3();
            const extraPadW = new THREE.Vector3();
            const forearmDir = new THREE.Vector3();
            const handDir = new THREE.Vector3();

            let bestWScore = Number.POSITIVE_INFINITY;
            const evalOrientation = (hX: number, hY: number, hZ: number) => {
              hand.rotation.set(hX, hY, hZ);
              humanoid?.update();
              vrm.scene.updateMatrixWorld(true);
              rawLower.getWorldPosition(elbowPosW);
              rawHand.getWorldPosition(curW);
              rawIdxProx.getWorldPosition(idxW);
              rawLitProx.getWorldPosition(litW);
              rawMidDist.getWorldPosition(tipW);
              if (rawThumbDist) rawThumbDist.getWorldPosition(thmW);

              // Universal straight-wrist guard + anatomical strain regularization
              // (hX is axial forearm/wrist pronation-supination which causes zero wrist kink)
              forearmDir.subVectors(curW, elbowPosW).normalize();
              handDir.subVectors(tipW, curW).normalize();
              const straightness = forearmDir.dot(handDir);
              let pen = hX * hX * 0.25 + hY * hY * 0.65 + hZ * hZ * 0.85;
              const minStraight = wristMode === "cup_sip" ? 0.72 : 0.78;
              if (straightness < minStraight) {
                pen += (minStraight - straightness) * 12.0;
              }

              if (wristMode === "palm_down") {
                const baseCurMin = Math.max(matTopY + 0.028, minLandmarkY ?? 0);
                const baseIdxMin = Math.max(matTopY + 0.022, minLandmarkY ?? 0);
                const baseLitMin = Math.max(matTopY + 0.02, minLandmarkY ?? 0);
                const baseTipMin = Math.max(matTopY + 0.014, minLandmarkY ?? 0);
                const baseThmMin = Math.max(matTopY + 0.016, minLandmarkY ?? 0);

                if (curW.y < baseCurMin) pen += 6.0 + (baseCurMin - curW.y) * 24;
                if (idxW.y < baseIdxMin) pen += 6.0 + (baseIdxMin - idxW.y) * 24;
                if (litW.y < baseLitMin) pen += 6.0 + (baseLitMin - litW.y) * 24;
                if (tipW.y < baseTipMin) pen += 6.0 + (baseTipMin - tipW.y) * 24;
                if (rawThumbDist && thmW.y < baseThmMin) {
                  pen += 5.0 + (baseThmMin - thmW.y) * 24;
                }
                if (rawThumbDist && sideSign * (thmW.x - litW.x) > -0.012) pen += 5.0;
                if (tipW.z < curW.z + 0.035) pen += 3.5;
                if (
                  avoidNotebook &&
                  tipW.x > -0.055 &&
                  tipW.x < 0.215 &&
                  tipW.z > deskAnchors.deskNearZ + 0.235
                ) {
                  pen += 4.5;
                }
                if (extraTipPairs) {
                  for (const [dBone, pBone, ratio] of extraTipPairs) {
                    const pad = getFingertipPadWorld(dBone, pBone, extraPadW, ratio);
                    if (pad && pad.y < baseTipMin) {
                      pen += 5.5 + (baseTipMin - pad.y) * 26;
                    }
                  }
                }
                const targetTipY = Math.max(matTopY + 0.022, (minLandmarkY ?? 0) + 0.006);
                const targetKnuckY = Math.max(matTopY + 0.032, (minLandmarkY ?? 0) + 0.012);
                return (
                  Math.abs(tipW.y - targetTipY) * 2.5 +
                  Math.abs(idxW.y - litW.y) * 2.8 +
                  Math.abs((idxW.y + litW.y) * 0.5 - targetKnuckY) * 2.0 +
                  pen
                );
              }
              if (wristMode === "pen_grip") {
                const paperMinY = Math.max(matTopY + 0.016, minLandmarkY ?? dY + 0.019);
                const curMinY = dY + 0.034;
                const litMinY = dY + 0.024;
                const idxMinY = dY + 0.042;
                if (curW.y < curMinY) pen += 6.0 + (curMinY - curW.y) * 24;
                if (litW.y < litMinY) pen += 6.0 + (litMinY - litW.y) * 24;
                if (idxW.y < idxMinY) pen += 6.0 + (idxMinY - idxW.y) * 24;
                if (tipW.y < paperMinY) pen += 6.0 + (paperMinY - tipW.y) * 26;
                if (rawThumbDist && thmW.y < paperMinY) {
                  pen += 6.0 + (paperMinY - thmW.y) * 26;
                }
                if (extraTipPairs) {
                  for (const [dBone, pBone, ratio] of extraTipPairs) {
                    const pad = getFingertipPadWorld(dBone, pBone, extraPadW, ratio);
                    if (pad && pad.y < paperMinY) {
                      pen += 6.5 + (paperMinY - pad.y) * 30;
                    }
                  }
                }
                // Forward-inward hand orientation over sketchbook + natural thumb side
                if (tipW.z < curW.z + 0.022) pen += 3.5;
                if (rawThumbDist && thmW.x < litW.x + 0.012) pen += 4.5;
                const ulnarDiff = idxW.y - litW.y;
                if (ulnarDiff < 0.012) pen += 4.0 + (0.012 - ulnarDiff) * 30;
                if (ulnarDiff > 0.038) pen += 3.0 + (ulnarDiff - 0.038) * 24;
                return (
                  Math.abs(ulnarDiff - 0.022) * 3.2 +
                  Math.abs(tipW.y - (paperMinY + 0.008)) * 2.0 +
                  pen
                );
              }
              if (wristMode === "chin_cup") {
                const targetTip = new THREE.Vector3(
                  curHeadW.x - 0.078,
                  curHeadW.y - 0.014,
                  curHeadW.z + 0.068,
                );
                if (tipW.distanceTo(curHeadW) < 0.075) pen += 6.0;
                if (tipW.y < curW.y + 0.045) pen += 3.5;
                return tipW.distanceTo(targetTip) * 2.0 + pen;
              }
              if (wristMode === "yawn_cover") {
                const targetTip = new THREE.Vector3(
                  curHeadW.x - 0.04,
                  curHeadW.y - 0.032,
                  curHeadW.z + 0.105,
                );
                if (tipW.distanceTo(curHeadW) < 0.088) pen += 6.0;
                if (tipW.y < curW.y + 0.035) pen += 2.5;
                return tipW.distanceTo(targetTip) * 2.4 + pen;
              }
              if (wristMode === "hold_side") {
                if (idxW.y < litW.y + 0.014) pen += 3.5;
                if (tipW.z < curW.z + 0.01) pen += 2.5;
                if (rawThumbDist && thmW.y < curW.y + 0.004) pen += 2.0;
                if (sideSign * tipW.x < 0.025) pen += 3.5;
                return (
                  Math.abs(sideSign * (tipW.x - curW.x) + 0.025) * 1.4 +
                  Math.abs(idxW.y - (curW.y + 0.04)) * 1.2 +
                  pen
                );
              }
              if (wristMode === "cup_reach") {
                if (curW.y < matTopY + 0.024) pen += 5.5 + (matTopY + 0.024 - curW.y) * 24;
                if (idxW.y < matTopY + 0.02) pen += 5.0 + (matTopY + 0.02 - idxW.y) * 24;
                if (litW.y < matTopY + 0.018) pen += 5.0 + (matTopY + 0.018 - litW.y) * 24;
                if (tipW.y < matTopY + 0.016) pen += 5.5 + (matTopY + 0.016 - tipW.y) * 24;
                if (rawThumbDist && thmW.y < matTopY + 0.018) {
                  pen += 5.0 + (matTopY + 0.018 - thmW.y) * 24;
                }
                pen += evalCupReachAntiClip(
                  curW,
                  idxW,
                  litW,
                  tipW,
                  thmW,
                  Boolean(rawThumbDist),
                );
                if (tipW.z < curW.z + 0.015) pen += 2.5;
                return (
                  tipW.distanceTo(cupHandleW) * 1.8 +
                  idxW.distanceTo(cupHandleW) * 0.9 +
                  Math.abs(idxW.y - litW.y - 0.018) * 1.2 +
                  pen
                );
              }
              if (wristMode === "cup_sip") {
                if (cupInHandMatrix) {
                  rawHand.updateWorldMatrix(true, false);
                  tmpCupMat.multiplyMatrices(rawHand.matrixWorld, cupInHandMatrix);
                  cupRimW.set(0, 0.09, 0).applyMatrix4(tmpCupMat);
                  cupCenterW.set(0, 0.045, 0).applyMatrix4(tmpCupMat);
                  cupUpW.set(0, 1, 0).transformDirection(tmpCupMat);
                  if (cupUpW.y < 0.78) pen += 4.5 + (0.78 - cupUpW.y) * 18.0;
                  if (Math.abs(cupUpW.x) > 0.45) pen += (Math.abs(cupUpW.x) - 0.45) * 6.0;
                  if (cupUpW.z > 0.15) pen += (cupUpW.z - 0.15) * 5.0;
                  const faceDist = cupCenterW.distanceTo(curHeadW);
                  if (faceDist < 0.088) pen += 6.5 + (0.088 - faceDist) * 30.0;
                  return (
                    cupRimW.distanceTo(targetSipRimW) * 2.2 +
                    Math.max(0, 0.94 - cupUpW.y) * 0.8 +
                    pen
                  );
                }
                const targetTip = new THREE.Vector3(
                  curHeadW.x + 0.06,
                  curHeadW.y - 0.04,
                  curHeadW.z + 0.115,
                );
                if (curW.distanceTo(curHeadW) < 0.09) pen += 6.5;
                if (tipW.distanceTo(curHeadW) < 0.082) pen += 6.0;
                if (idxW.y < litW.y + 0.008) pen += 2.8;
                return tipW.distanceTo(targetTip) * 1.6 + pen;
              }
              if (wristMode === "stretch_open") {
                if (tipW.y < curW.y + 0.05) pen += 3.5;
                return Math.abs(tipW.z - curW.z) * 1.4 - (tipW.y - curW.y) * 2.2 + pen;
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

            const hXCands =
              wristMode === "pen_grip"
                ? [-0.85, -0.5, -0.15, 0.2, 0.55, 0.85]
                : [-0.6, -0.3, 0, 0.3, 0.6];
            const hYCands = compactGrid ? [-0.26, 0, 0.26] : [-0.3, 0, 0.3];
            const hZCands = [-0.24, 0, 0.24];
            for (const hX of hXCands) {
              for (const hY of hYCands) {
                for (const hZ of hZCands) {
                  const s = evalOrientation(hX, hY, hZ);
                  if (s < bestWScore) {
                    bestWScore = s;
                    best.hX = hX;
                    best.hY = hY;
                    best.hZ = hZ;
                  }
                }
              }
            }

            // Fine local wrist-only refinement clamped within natural wrist range
            const baseO = { hX: best.hX, hY: best.hY, hZ: best.hZ };
            const dhYRefine = compactGrid ? [0] : [-0.06, 0, 0.06];
            const dhZRefine = compactGrid ? [0] : [-0.06, 0, 0.06];
            const hXMax = wristMode === "pen_grip" ? 0.9 : 0.72;
            const hYMax = wristMode === "cup_sip" ? 0.42 : 0.34;
            const hZMax = wristMode === "cup_sip" ? 0.34 : 0.28;
            for (const dhX of [-0.1, 0, 0.1]) {
              for (const dhY of dhYRefine) {
                for (const dhZ of dhZRefine) {
                  const hX = Math.max(-hXMax, Math.min(hXMax, baseO.hX + dhX));
                  const hY = Math.max(-hYMax, Math.min(hYMax, baseO.hY + dhY));
                  const hZ = Math.max(-hZMax, Math.min(hZMax, baseO.hZ + dhZ));
                  const s = evalOrientation(hX, hY, hZ);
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

          // Restore clean relaxed idle pose AND reset spine/chest pitch/yaw back to 0!
          upper.rotation.set(0.06, 0, dropSign * 1.18);
          lower.rotation.set(0, flexSign * 0.14, dropSign * 0.06);
          if (hand) hand.rotation.set(0, 0, 0);
          if (spineBone) {
            spineBone.rotation.x = 0;
            spineBone.rotation.y = 0;
          }
          if (chestBone) chestBone.rotation.x = 0;
          applyHandCurl(fingers, thumb, fAxis, tAxis, 0.14, 0);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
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
          flexSign: rightElbowFlexSign,
          targetHandPos: new THREE.Vector3(-0.185, dY + 0.046, dZ + 0.115),
          targetElbowPos: new THREE.Vector3(-0.275, dY + 0.068, dZ - 0.005),
          minElbowY: dY + 0.044,
          minHandY: dY + 0.038,
          minHandZ: dZ + 0.05,
          avoidNotebook: true,
          calSpinePitch: 0.055,
          wristMode: "palm_down",
          curlForWrist: 0.24,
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
          flexSign: leftElbowFlexSign,
          targetHandPos: new THREE.Vector3(0.225, dY + 0.046, dZ + 0.085),
          targetElbowPos: new THREE.Vector3(0.295, dY + 0.068, dZ - 0.02),
          minElbowY: dY + 0.044,
          minHandY: dY + 0.038,
          minHandZ: dZ + 0.04,
          avoidNotebook: true,
          calSpinePitch: 0.055,
          wristMode: "palm_down",
          curlForWrist: 0.22,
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
          flexSign: rightElbowFlexSign,
          targetHandPos: new THREE.Vector3(
            headWorld.x - 0.088,
            headWorld.y - 0.078,
            headWorld.z + 0.068,
          ),
          targetElbowPos: new THREE.Vector3(-0.155, dY + 0.048, dZ + 0.11),
          minElbowY: dY + 0.042,
          minHandY: dY + 0.12,
          minHandZ: headWorld.z + 0.03,
          headClearance: 0.082,
          wristMode: "chin_cup",
          curlForWrist: 0.34,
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
          flexSign: rightElbowFlexSign,
          targetHandPos: new THREE.Vector3(-0.235, dY + 0.046, dZ + 0.068),
          minElbowY: dY + 0.042,
          minHandY: dY + 0.038,
          minHandZ: dZ + 0.02,
          avoidNotebook: true,
          wristMode: "palm_down",
          curlForWrist: 0.22,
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
          flexSign: leftElbowFlexSign,
          targetHandPos: new THREE.Vector3(0.235, dY + 0.046, dZ + 0.065),
          minElbowY: dY + 0.042,
          minHandY: dY + 0.038,
          minHandZ: dZ + 0.02,
          avoidNotebook: true,
          wristMode: "palm_down",
          curlForWrist: 0.22,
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
          flexSign: rightElbowFlexSign,
          targetHandPos: new THREE.Vector3(-0.115, dY + 0.046, dZ + 0.16),
          minElbowY: dY + 0.042,
          minHandY: dY + 0.038,
          minHandZ: dZ + 0.06,
          avoidNotebook: true,
          calSpinePitch: 0.145,
          calChestPitch: 0.075,
          wristMode: "palm_down",
          curlForWrist: 0.38,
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
          flexSign: leftElbowFlexSign,
          targetHandPos: new THREE.Vector3(0.115, dY + 0.046, dZ + 0.155),
          minElbowY: dY + 0.042,
          minHandY: dY + 0.038,
          minHandZ: dZ + 0.06,
          avoidNotebook: true,
          calSpinePitch: 0.145,
          calChestPitch: 0.075,
          wristMode: "palm_down",
          curlForWrist: 0.38,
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
          flexSign: rightElbowFlexSign,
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
          flexSign: rightElbowFlexSign,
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
          flexSign: leftElbowFlexSign,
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
          flexSign: rightElbowFlexSign,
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
          curlForWrist: 0.34,
        });

        // Two-stage physical phone pickup reach target (right hand meets resting desk phone)
        const deskPhonePos = new THREE.Vector3(
          -0.23,
          deskAnchors.deskTopY + 0.0077,
          deskAnchors.deskNearZ + 0.27,
        );
        const rightPhonePickupPose = calibrateDeskArmPose({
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
          flexSign: rightElbowFlexSign,
          targetHandPos: new THREE.Vector3(
            -0.22,
            deskAnchors.deskTopY + 0.058,
            deskAnchors.deskNearZ + 0.235,
          ),
          minElbowY: deskAnchors.deskTopY + 0.042,
          minHandY: deskAnchors.deskTopY + 0.04,
          minHandZ: chestWorld.z + 0.14,
          wristMode: "palm_down",
          curlForWrist: 0.36,
        });

        // Shared full-hand fingertip-pad clearance lists reused across laptop/drawing calibration
        const leftAllTipPairs: Array<
          [THREE_TYPE.Object3D | null, THREE_TYPE.Object3D | null, number]
        > = [
          [rawLeftIndexDist, rawLeftIndexInter, 0.7],
          [rawLeftMiddleDist, rawLeftMiddleInter, 0.7],
          [rawLeftRingDist, rawLeftRingInter, 0.7],
          [rawLeftLittleDist, rawLeftLittleInter, 0.7],
          [rawLeftThumbDist, rawLeftThumbProx, 0.7],
        ];
        const rightAllTipPairs: Array<
          [THREE_TYPE.Object3D | null, THREE_TYPE.Object3D | null, number]
        > = [
          [rawRightIndexDist, rawRightIndexInter, 0.7],
          [rawRightMiddleDist, rawRightMiddleInter, 0.7],
          [rawRightRingDist, rawRightRingInter, 0.7],
          [rawRightLittleDist, rawRightLittleInter, 0.7],
          [rawRightThumbDist, rawRightThumbProx, 0.7],
        ];
        const neutralLeftLaptopPose = computeLaptopFingerPose("left", {
          tapIntensity: 0.5,
          elapsed: 0,
        });
        const neutralRightLaptopPose = computeLaptopFingerPose("right", {
          tapIntensity: 0.5,
          elapsed: 0,
        });
        const neutralTeaGripPose = computeTeaLeftFingerPose({
          teaStage: 1.0,
          elapsed: 0,
        });

        // Calibrate 6 scheduled desk activity & tea micro-action postures (compact grids keep load snappy!)
        const leftActLaptop = calibrateDeskArmPose({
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
          handAxes: leftHandAxes,
          fingerPoseForWrist: neutralLeftLaptopPose,
          extraTipPairs: leftAllTipPairs,
          dropSign: leftArmDropSign,
          flexSign: leftElbowFlexSign,
          targetHandPos: new THREE.Vector3(0.072, dY + 0.048, dZ + 0.175),
          targetElbowPos: new THREE.Vector3(0.235, dY + 0.065, dZ + 0.02),
          minElbowY: dY + 0.044,
          minHandY: dY + 0.04,
          minHandZ: dZ + 0.08,
          compactGrid: true,
          calSpinePitch: 0.07,
          calChestPitch: 0.03,
          minLandmarkY: dY + 0.021,
          wristMode: "palm_down",
          curlForWrist: 0.38,
        });
        const rightActLaptop = calibrateDeskArmPose({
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
          handAxes: rightHandAxes,
          fingerPoseForWrist: neutralRightLaptopPose,
          extraTipPairs: rightAllTipPairs,
          dropSign: rightArmDropSign,
          flexSign: rightElbowFlexSign,
          targetHandPos: new THREE.Vector3(-0.072, dY + 0.048, dZ + 0.175),
          targetElbowPos: new THREE.Vector3(-0.235, dY + 0.065, dZ + 0.02),
          minElbowY: dY + 0.044,
          minHandY: dY + 0.04,
          minHandZ: dZ + 0.08,
          compactGrid: true,
          calSpinePitch: 0.07,
          calChestPitch: 0.03,
          minLandmarkY: dY + 0.021,
          wristMode: "palm_down",
          curlForWrist: 0.38,
        });
        const neutralLeftDrawPose = computeLeftDrawingFingerPose({
          strokeX: 0,
          strokeZ: 0,
          strokePressure: 1,
          elapsed: 0,
        });
        const neutralRightDrawPose = computeRightDrawingFingerPose({
          strokeX: 0,
          strokeZ: 0,
          strokePressure: 1,
          elapsed: 0,
        });

        const leftActDrawing = calibrateDeskArmPose({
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
          handAxes: leftHandAxes,
          fingerPoseForWrist: neutralLeftDrawPose,
          extraTipPairs: leftAllTipPairs,
          dropSign: leftArmDropSign,
          flexSign: leftElbowFlexSign,
          targetHandPos: new THREE.Vector3(0.125, dY + 0.044, dZ + 0.17),
          minElbowY: dY + 0.04,
          minHandY: dY + 0.036,
          minHandZ: dZ + 0.06,
          compactGrid: true,
          calSpinePitch: 0.1,
          calChestPitch: 0.05,
          minLandmarkY: dY + 0.019,
          wristMode: "palm_down",
          curlForWrist: 0.24,
        });
        const rightActDrawing = calibrateDeskArmPose({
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
          handAxes: rightHandAxes,
          fingerPoseForWrist: neutralRightDrawPose,
          extraTipPairs: rightAllTipPairs,
          dropSign: rightArmDropSign,
          flexSign: rightElbowFlexSign,
          targetHandPos: new THREE.Vector3(-0.088, dY + 0.048, dZ + 0.165),
          minElbowY: dY + 0.04,
          minHandY: dY + 0.038,
          minHandZ: dZ + 0.06,
          compactGrid: true,
          calSpinePitch: 0.1,
          calChestPitch: 0.05,
          minLandmarkY: dY + 0.019,
          wristMode: "pen_grip",
          curlForWrist: 0.66,
        });

        // Compute rigid hand-local pencil matrix + local thumb-index web anchor in live tripod pen grip!
        const pencilGripLocalX = 0.041;
        const pencilTipFromGrip = 0.077 - pencilGripLocalX;
        const M_pencilInRightHand = new THREE.Matrix4();
        const pencilWebLocal = new THREE.Vector3(0, 0.025, 0.015);
        if (rightUpperArm && rightLowerArm && rightHandBone && rawRightHand) {
          if (spineBone) spineBone.rotation.x = spineForwardSign * 0.1;
          if (chestBone) chestBone.rotation.x = spineForwardSign * 0.05;
          rightUpperArm.rotation.set(rightActDrawing.uX, rightActDrawing.uY, rightActDrawing.uZ);
          rightLowerArm.rotation.set(rightActDrawing.lX, rightActDrawing.lY, rightActDrawing.lZ);
          rightHandBone.rotation.set(rightActDrawing.hX, rightActDrawing.hY, rightActDrawing.hZ);
          applyHandPose(rightFingers, rightThumb, rightHandAxes, neutralRightDrawPose);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          rawRightHand.updateWorldMatrix(true, false);

          const handW = new THREE.Vector3();
          const idxProxW = new THREE.Vector3();
          const litProxW = new THREE.Vector3();
          const thmProxW = new THREE.Vector3();
          const idxTipW = new THREE.Vector3();
          const thmTipW = new THREE.Vector3();
          const midTipW = new THREE.Vector3();
          rawRightHand.getWorldPosition(handW);

          if (rawRightIndexProx) rawRightIndexProx.getWorldPosition(idxProxW);
          else idxProxW.set(handW.x + 0.03, handW.y + 0.02, handW.z + 0.04);
          if (rawRightLittleProx) rawRightLittleProx.getWorldPosition(litProxW);
          else litProxW.set(handW.x - 0.03, handW.y, handW.z + 0.04);
          if (rawRightThumbProx) rawRightThumbProx.getWorldPosition(thmProxW);
          else thmProxW.copy(idxProxW).lerp(handW, 0.35);

          const hasIdxTip = Boolean(
            getFingertipPadWorld(rawRightIndexDist, rawRightIndexInter, idxTipW, 0.7),
          );
          const hasThmTip = Boolean(
            getFingertipPadWorld(rawRightThumbDist, rawRightThumbProx, thmTipW, 0.7),
          );
          const hasMidTip = Boolean(
            getFingertipPadWorld(rawRightMiddleDist, rawRightMiddleInter, midTipW, 0.7),
          );

          const pinchW = new THREE.Vector3();
          if (hasIdxTip && hasThmTip && hasMidTip) {
            pinchW
              .copy(idxTipW)
              .multiplyScalar(0.45)
              .addScaledVector(thmTipW, 0.4)
              .addScaledVector(midTipW, 0.15);
          } else if (hasIdxTip && hasThmTip) {
            pinchW.copy(idxTipW).lerp(thmTipW, 0.5);
          } else {
            pinchW.copy(handW);
          }

          // Hand-back normal pointing generally +Y so pencil rests neatly on thumb-index web
          const handBackN = new THREE.Vector3()
            .subVectors(idxProxW, handW)
            .cross(new THREE.Vector3().subVectors(litProxW, handW));
          if (handBackN.lengthSq() < 1e-6) handBackN.set(0, 1, 0);
          handBackN.normalize();
          if (handBackN.y < 0) handBackN.negate();

          const webCandidateW = new THREE.Vector3()
            .copy(idxProxW)
            .lerp(thmProxW, 0.35)
            .addScaledVector(handBackN, 0.012);

          const shaftX = new THREE.Vector3().subVectors(pinchW, webCandidateW);
          if (shaftX.lengthSq() < 1e-6) shaftX.set(0.35, -0.78, 0.52);
          shaftX.normalize();

          // Tilt slightly so graphite tip lands right on sketchbook surface (dY + 0.0165)
          const targetSy = Math.max(
            -0.86,
            Math.min(-0.48, (dY + 0.0165 - pinchW.y) / pencilTipFromGrip),
          );
          const horizLen = Math.sqrt(Math.max(0, 1 - targetSy * targetSy));
          const horiz = new THREE.Vector3(shaftX.x, 0, shaftX.z);
          if (horiz.lengthSq() < 1e-6) horiz.set(0.55, 0, 0.83);
          horiz.normalize().multiplyScalar(horizLen);
          shaftX.set(horiz.x, targetSy, horiz.z).normalize();

          const webDist = Math.max(0.055, Math.min(0.095, pinchW.distanceTo(webCandidateW)));
          const calibratedWebW = pinchW.clone().addScaledVector(shaftX, -webDist);
          const invRightHand = rawRightHand.matrixWorld.clone().invert();
          pencilWebLocal.copy(calibratedWebW).applyMatrix4(invRightHand);

          const upRef = new THREE.Vector3(0, 1, 0);
          const shaftZ = new THREE.Vector3().crossVectors(shaftX, upRef);
          if (shaftZ.lengthSq() < 1e-6) shaftZ.set(0, 0, 1);
          shaftZ.normalize();
          const shaftY = new THREE.Vector3().crossVectors(shaftZ, shaftX).normalize();

          const pencilBasis = new THREE.Matrix4().makeBasis(shaftX, shaftY, shaftZ);
          const pencilQuat = new THREE.Quaternion().setFromRotationMatrix(pencilBasis);
          const pencilOriginW = pinchW.clone().addScaledVector(shaftX, -pencilGripLocalX);
          const M_pencilTarget = new THREE.Matrix4().compose(
            pencilOriginW,
            pencilQuat,
            new THREE.Vector3(1, 1, 1),
          );
          M_pencilInRightHand.multiplyMatrices(invRightHand, M_pencilTarget);

          rightUpperArm.rotation.set(0.06, 0, rightArmDropSign * 1.18);
          rightLowerArm.rotation.set(0, rightElbowFlexSign * 0.14, rightArmDropSign * 0.06);
          rightHandBone.rotation.set(0, 0, 0);
          if (spineBone) spineBone.rotation.x = 0;
          if (chestBone) chestBone.rotation.x = 0;
          applyHandCurl(rightFingers, rightThumb, rightFingerAxis, rightThumbAxis, 0.14, 0);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
        }

        // Compute pitched chest reference for two-handed gaming console (consoleW = 0.165m, halfW = 0.0825m)
        if (spineBone) spineBone.rotation.x = spineForwardSign * 0.03;
        if (chestBone) chestBone.rotation.x = 0;
        humanoid?.update();
        vrm.scene.updateMatrixWorld(true);
        const gameChestW = chestWorld.clone();
        if (rawChestBone) rawChestBone.getWorldPosition(gameChestW);
        if (spineBone) spineBone.rotation.x = 0;
        humanoid?.update();
        vrm.scene.updateMatrixWorld(true);
        const consoleRefCenter = new THREE.Vector3(
          0,
          Math.min(gameChestW.y - 0.045, dY + 0.105),
          gameChestW.z + 0.285,
        );

        const leftActGaming = calibrateTwoHandPropGrip({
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
          flexSign: leftElbowFlexSign,
          calSpinePitch: 0.03,
          targetWristPos: new THREE.Vector3(
            0.118,
            consoleRefCenter.y - 0.028,
            consoleRefCenter.z - 0.016,
          ),
          targetKnuckle: new THREE.Vector3(
            0.084,
            consoleRefCenter.y + 0.012,
            consoleRefCenter.z + 0.002,
          ),
          targetBackTip: new THREE.Vector3(
            0.052,
            consoleRefCenter.y + 0.002,
            consoleRefCenter.z + 0.014,
          ),
          propCenterZ: consoleRefCenter.z,
          minIdxAboveLit: 0.018,
          minBackZOffset: 0.006,
          minTipSideX: 0.035,
          minWristSideX: 0.085,
          minWristY: dY + 0.068,
          minWristZ: gameChestW.z + 0.2,
          minElbowY: dY + 0.036,
          minThumbAboveWrist: 0.008,
          curlForWrist: 0.78,
        });
        const rightActGaming = calibrateTwoHandPropGrip({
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
          flexSign: rightElbowFlexSign,
          calSpinePitch: 0.03,
          targetWristPos: new THREE.Vector3(
            -0.118,
            consoleRefCenter.y - 0.028,
            consoleRefCenter.z - 0.016,
          ),
          targetKnuckle: new THREE.Vector3(
            -0.084,
            consoleRefCenter.y + 0.012,
            consoleRefCenter.z + 0.002,
          ),
          targetBackTip: new THREE.Vector3(
            -0.052,
            consoleRefCenter.y + 0.002,
            consoleRefCenter.z + 0.014,
          ),
          propCenterZ: consoleRefCenter.z,
          minIdxAboveLit: 0.018,
          minBackZOffset: 0.006,
          minTipSideX: 0.035,
          minWristSideX: 0.085,
          minWristY: dY + 0.068,
          minWristZ: gameChestW.z + 0.2,
          minElbowY: dY + 0.036,
          minThumbAboveWrist: 0.008,
          curlForWrist: 0.78,
        });

        // Compute pitched chest reference for two-handed open book (openBookW ≈ 0.236m, halfW = 0.118m)
        if (spineBone) spineBone.rotation.x = spineForwardSign * 0.06;
        if (chestBone) chestBone.rotation.x = spineForwardSign * 0.03;
        humanoid?.update();
        vrm.scene.updateMatrixWorld(true);
        const readChestW = chestWorld.clone();
        if (rawChestBone) rawChestBone.getWorldPosition(readChestW);
        if (spineBone) spineBone.rotation.x = 0;
        if (chestBone) chestBone.rotation.x = 0;
        humanoid?.update();
        vrm.scene.updateMatrixWorld(true);
        const bookRefCenter = new THREE.Vector3(
          0,
          Math.min(readChestW.y - 0.055, dY + 0.098),
          readChestW.z + 0.275,
        );

        const leftActReading = calibrateTwoHandPropGrip({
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
          flexSign: leftElbowFlexSign,
          calSpinePitch: 0.06,
          calChestPitch: 0.03,
          targetWristPos: new THREE.Vector3(
            0.148,
            bookRefCenter.y - 0.026,
            bookRefCenter.z - 0.016,
          ),
          targetKnuckle: new THREE.Vector3(
            0.126,
            bookRefCenter.y + 0.012,
            bookRefCenter.z + 0.004,
          ),
          targetBackTip: new THREE.Vector3(
            0.085,
            bookRefCenter.y - 0.004,
            bookRefCenter.z + 0.016,
          ),
          propCenterZ: bookRefCenter.z,
          minIdxAboveLit: 0.016,
          minBackZOffset: 0.008,
          minTipSideX: 0.055,
          minWristSideX: 0.115,
          minWristY: dY + 0.068,
          minWristZ: readChestW.z + 0.19,
          minElbowY: dY + 0.036,
          minThumbAboveWrist: 0.006,
          curlForWrist: 0.58,
        });
        const rightActReading = calibrateTwoHandPropGrip({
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
          flexSign: rightElbowFlexSign,
          calSpinePitch: 0.06,
          calChestPitch: 0.03,
          targetWristPos: new THREE.Vector3(
            -0.148,
            bookRefCenter.y - 0.026,
            bookRefCenter.z - 0.016,
          ),
          targetKnuckle: new THREE.Vector3(
            -0.126,
            bookRefCenter.y + 0.012,
            bookRefCenter.z + 0.004,
          ),
          targetBackTip: new THREE.Vector3(
            -0.085,
            bookRefCenter.y - 0.004,
            bookRefCenter.z + 0.016,
          ),
          propCenterZ: bookRefCenter.z,
          minIdxAboveLit: 0.016,
          minBackZOffset: 0.008,
          minTipSideX: 0.055,
          minWristSideX: 0.115,
          minWristY: dY + 0.068,
          minWristZ: readChestW.z + 0.19,
          minElbowY: dY + 0.036,
          minThumbAboveWrist: 0.006,
          curlForWrist: 0.58,
        });

        const cupRestPos = new THREE.Vector3(
          PROP_RESTING_ZONES.teacup.x,
          dY + 0.005,
          dZ + PROP_RESTING_ZONES.teacup.zOffset,
        );
        const M_deskCupRest = new THREE.Matrix4().compose(
          cupRestPos,
          new THREE.Quaternion().setFromEuler(new THREE.Euler(0, DESK_CUP_REST_YAW, 0)),
          new THREE.Vector3(1, 1, 1),
        );

        const leftMicroTeaReach = calibrateDeskArmPose({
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
          handAxes: leftHandAxes,
          fingerPoseForWrist: neutralTeaGripPose,
          dropSign: leftArmDropSign,
          flexSign: leftElbowFlexSign,
          targetHandPos: new THREE.Vector3(
            cupRestPos.x + 0.068,
            dY + 0.056,
            cupRestPos.z - 0.058,
          ),
          minElbowY: dY + 0.036,
          minHandY: dY + 0.038,
          minHandZ: dZ + 0.08,
          compactGrid: true,
          calSpinePitch: 0.06,
          wristMode: "cup_reach",
          curlForWrist: 0.68,
        });

        // Compute rigid hand-local teacup offset matrix ONCE in live leftMicroTeaReach pose!
        const M_cupInLeftHand = new THREE.Matrix4();
        if (leftUpperArm && leftLowerArm && leftHandBone && rawLeftHand) {
          if (spineBone) spineBone.rotation.x = spineForwardSign * 0.06;
          if (chestBone) chestBone.rotation.x = 0;
          leftUpperArm.rotation.set(
            leftMicroTeaReach.uX,
            leftMicroTeaReach.uY,
            leftMicroTeaReach.uZ,
          );
          leftLowerArm.rotation.set(
            leftMicroTeaReach.lX,
            leftMicroTeaReach.lY,
            leftMicroTeaReach.lZ,
          );
          leftHandBone.rotation.set(
            leftMicroTeaReach.hX,
            leftMicroTeaReach.hY,
            leftMicroTeaReach.hZ,
          );
          applyHandPose(leftFingers, leftThumb, leftHandAxes, neutralTeaGripPose);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          rawLeftHand.updateWorldMatrix(true, false);

          const invLeftHand = rawLeftHand.matrixWorld.clone().invert();
          M_cupInLeftHand.multiplyMatrices(invLeftHand, M_deskCupRest);

          leftUpperArm.rotation.set(0.06, 0, leftArmDropSign * 1.18);
          leftLowerArm.rotation.set(0, leftElbowFlexSign * 0.14, leftArmDropSign * 0.06);
          leftHandBone.rotation.set(0, 0, 0);
          if (spineBone) spineBone.rotation.x = 0;
          if (chestBone) chestBone.rotation.x = 0;
          applyHandCurl(leftFingers, leftThumb, leftFingerAxis, leftThumbAxis, 0.14, 0);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
        }

        const leftMicroTeaSip = calibrateDeskArmPose({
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
          flexSign: leftElbowFlexSign,
          targetHandPos: new THREE.Vector3(
            headWorld.x + 0.06,
            headWorld.y - 0.04,
            headWorld.z + 0.115,
          ),
          minElbowY: dY + 0.03,
          minHandY: dY + 0.14,
          minHandZ: headWorld.z + 0.06,
          headClearance: 0.088,
          compactGrid: true,
          calSpinePitch: 0.01,
          calChestPitch: -0.02,
          cupInHandMatrix: M_cupInLeftHand,
          wristMode: "cup_sip",
          curlForWrist: 0.68,
        });

        // Calibrate 9 coordinate-aligned prop-interaction milestone arm poses for seamless transitions
        const rightLaptopLidOpen = calibrateDeskArmPose({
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
          flexSign: rightElbowFlexSign,
          targetHandPos: new THREE.Vector3(-0.11, dY + 0.185, dZ + 0.34),
          minElbowY: dY + 0.06,
          minHandY: dY + 0.14,
          minHandZ: dZ + 0.12,
          compactGrid: true,
          calSpinePitch: 0.1,
          wristMode: "palm_down",
          curlForWrist: 0.24,
        });
        const rightLaptopLidMid = calibrateDeskArmPose({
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
          flexSign: rightElbowFlexSign,
          targetHandPos: new THREE.Vector3(-0.11, dY + 0.135, dZ + 0.21),
          minElbowY: dY + 0.05,
          minHandY: dY + 0.1,
          minHandZ: dZ + 0.08,
          compactGrid: true,
          calSpinePitch: 0.1,
          wristMode: "palm_down",
          curlForWrist: 0.22,
        });
        const rightLaptopActiveTop = calibrateDeskArmPose({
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
          flexSign: rightElbowFlexSign,
          targetHandPos: new THREE.Vector3(-0.09, dY + 0.048, dZ + 0.155),
          minElbowY: dY + 0.042,
          minHandY: dY + 0.036,
          minHandZ: dZ + 0.06,
          compactGrid: true,
          calSpinePitch: 0.08,
          minLandmarkY: dY + 0.024,
          wristMode: "palm_down",
          curlForWrist: 0.22,
        });
        const rightLaptopParkedTop = calibrateDeskArmPose({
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
          flexSign: rightElbowFlexSign,
          targetHandPos: new THREE.Vector3(-0.09, dY + 0.048, dZ + 0.315),
          minElbowY: dY + 0.042,
          minHandY: dY + 0.036,
          minHandZ: dZ + 0.08,
          compactGrid: true,
          calSpinePitch: 0.16,
          minLandmarkY: dY + 0.024,
          wristMode: "palm_down",
          curlForWrist: 0.22,
        });
        const rightLaptopSideParkedTop = calibrateDeskArmPose({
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
          flexSign: rightElbowFlexSign,
          targetHandPos: new THREE.Vector3(-0.32, dY + 0.048, dZ + 0.335),
          minElbowY: dY + 0.042,
          minHandY: dY + 0.036,
          minHandZ: dZ + 0.08,
          compactGrid: true,
          calSpinePitch: 0.16,
          calSpineYaw: 0.12,
          minLandmarkY: dY + 0.024,
          wristMode: "palm_down",
          curlForWrist: 0.22,
        });
        const leftBookDeskGrab = calibrateDeskArmPose({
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
          flexSign: leftElbowFlexSign,
          targetHandPos: new THREE.Vector3(0.3, dY + 0.048, dZ + 0.29),
          minElbowY: dY + 0.038,
          minHandY: dY + 0.036,
          minHandZ: dZ + 0.08,
          compactGrid: true,
          calSpinePitch: 0.16,
          calSpineYaw: -0.14,
          minLandmarkY: dY + 0.022,
          wristMode: "palm_down",
          curlForWrist: 0.56,
        });
        const leftConsoleDeskGrab = calibrateDeskArmPose({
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
          flexSign: leftElbowFlexSign,
          targetHandPos: new THREE.Vector3(0.41, dY + 0.072, dZ + 0.11),
          minElbowY: dY + 0.038,
          minHandY: dY + 0.05,
          minHandZ: dZ + 0.04,
          compactGrid: true,
          calSpinePitch: 0.1,
          calSpineYaw: -0.1,
          wristMode: "hold_side",
          curlForWrist: 0.64,
        });
        const rightSketchParkedTouch = calibrateDeskArmPose({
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
          flexSign: rightElbowFlexSign,
          targetHandPos: new THREE.Vector3(-0.34, dY + 0.046, dZ + 0.21),
          minElbowY: dY + 0.038,
          minHandY: dY + 0.036,
          minHandZ: dZ + 0.06,
          compactGrid: true,
          calSpinePitch: 0.12,
          calSpineYaw: 0.1,
          minLandmarkY: dY + 0.02,
          wristMode: "palm_down",
          curlForWrist: 0.24,
        });
        const rightSketchActiveTouch = calibrateDeskArmPose({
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
          flexSign: rightElbowFlexSign,
          targetHandPos: new THREE.Vector3(-0.05, dY + 0.046, dZ + 0.18),
          minElbowY: dY + 0.038,
          minHandY: dY + 0.036,
          minHandZ: dZ + 0.06,
          compactGrid: true,
          calSpinePitch: 0.1,
          minLandmarkY: dY + 0.02,
          wristMode: "palm_down",
          curlForWrist: 0.24,
        });

        // Measure calibrated world XZ hand anchors for coordinate-coupled sliding props
        const measureRightIdxXZ = (
          pose: ArmPoseAngles,
          spPitch: number,
          spYaw: number,
        ): { x: number; z: number } => {
          const out = new THREE.Vector3();
          if (rightUpperArm && rightLowerArm && rightHandBone && (rawRightIndexProx ?? rawRightHand)) {
            if (spineBone) {
              spineBone.rotation.x = spineForwardSign * spPitch;
              spineBone.rotation.y = spYaw;
            }
            if (chestBone) chestBone.rotation.x = 0;
            rightUpperArm.rotation.set(pose.uX, pose.uY, pose.uZ);
            rightLowerArm.rotation.set(pose.lX, pose.lY, pose.lZ);
            rightHandBone.rotation.set(pose.hX, pose.hY, pose.hZ);
            humanoid?.update();
            vrm.scene.updateMatrixWorld(true);
            (rawRightIndexProx ?? rawRightHand)!.getWorldPosition(out);
            if (spineBone) {
              spineBone.rotation.x = 0;
              spineBone.rotation.y = 0;
            }
          }
          return { x: out.x, z: out.z };
        };
        const handLapActiveXZ = measureRightIdxXZ(rightLaptopActiveTop, 0.08, 0);
        const handLapCenterXZ = measureRightIdxXZ(rightLaptopParkedTop, 0.16, 0);
        const handLapSideXZ = measureRightIdxXZ(rightLaptopSideParkedTop, 0.16, 0.12);
        const handSketchParkXZ = measureRightIdxXZ(rightSketchParkedTouch, 0.12, 0.1);
        const handSketchActiveXZ = measureRightIdxXZ(rightSketchActiveTouch, 0.1, 0);

        // Compute rigid hand-local pickup matrices for closed desk book & resting console (zero pop!)
        const M_bookInLeftHand = new THREE.Matrix4();
        const M_consoleInLeftHand = new THREE.Matrix4();
        if (leftUpperArm && leftLowerArm && leftHandBone && rawLeftHand) {
          // 1. Closed navy book aligned identically to deskBook at DESK_PROP_LAYOUT.bookRest
          const bRest = DESK_PROP_LAYOUT.bookRest;
          const bQuat = new THREE.Quaternion().setFromEuler(
            new THREE.Euler(0, bRest.yaw, -Math.PI / 2, "YXZ"),
          );
          const bSpineOffset = new THREE.Vector3(bRest.spineLocalX, bRest.centerY, 0).applyEuler(
            new THREE.Euler(0, bRest.yaw, 0),
          );
          const bWorldPos = new THREE.Vector3(
            bRest.x + bSpineOffset.x,
            dY + bRest.yOffset + bSpineOffset.y,
            dZ + bRest.zOffset + bSpineOffset.z,
          );
          const M_deskBookClosed = new THREE.Matrix4().compose(
            bWorldPos,
            bQuat,
            new THREE.Vector3(1, 1, 1),
          );

          if (spineBone) {
            spineBone.rotation.x = spineForwardSign * 0.16;
            spineBone.rotation.y = -0.14;
          }
          if (chestBone) chestBone.rotation.x = 0;
          leftUpperArm.rotation.set(leftBookDeskGrab.uX, leftBookDeskGrab.uY, leftBookDeskGrab.uZ);
          leftLowerArm.rotation.set(leftBookDeskGrab.lX, leftBookDeskGrab.lY, leftBookDeskGrab.lZ);
          leftHandBone.rotation.set(leftBookDeskGrab.hX, leftBookDeskGrab.hY, leftBookDeskGrab.hZ);
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          rawLeftHand.updateWorldMatrix(true, false);
          M_bookInLeftHand.multiplyMatrices(
            rawLeftHand.matrixWorld.clone().invert(),
            M_deskBookClosed,
          );

          // 2. Resting handheld console aligned identically to deskConsole at DESK_PROP_LAYOUT.consoleRest
          const cRest = DESK_PROP_LAYOUT.consoleRest;
          const cQuat = new THREE.Quaternion().setFromEuler(
            new THREE.Euler(cRest.rotX, cRest.rotY, cRest.rotZ, "YXZ"),
          );
          const cWorldPos = new THREE.Vector3(cRest.x, dY + cRest.yOffset, dZ + cRest.zOffset);
          const M_deskConsoleRest = new THREE.Matrix4().compose(
            cWorldPos,
            cQuat,
            new THREE.Vector3(1, 1, 1),
          );

          if (spineBone) {
            spineBone.rotation.x = spineForwardSign * 0.1;
            spineBone.rotation.y = -0.1;
          }
          leftUpperArm.rotation.set(
            leftConsoleDeskGrab.uX,
            leftConsoleDeskGrab.uY,
            leftConsoleDeskGrab.uZ,
          );
          leftLowerArm.rotation.set(
            leftConsoleDeskGrab.lX,
            leftConsoleDeskGrab.lY,
            leftConsoleDeskGrab.lZ,
          );
          leftHandBone.rotation.set(
            leftConsoleDeskGrab.hX,
            leftConsoleDeskGrab.hY,
            leftConsoleDeskGrab.hZ,
          );
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
          rawLeftHand.updateWorldMatrix(true, false);
          M_consoleInLeftHand.multiplyMatrices(
            rawLeftHand.matrixWorld.clone().invert(),
            M_deskConsoleRest,
          );

          if (spineBone) {
            spineBone.rotation.x = 0;
            spineBone.rotation.y = 0;
          }
          humanoid?.update();
          vrm.scene.updateMatrixWorld(true);
        }

        const rightPostures: Record<SeatedPostureId, ArmPoseAngles> = {
          desk_relaxed: rightDeskRelaxed,
          chin_rest: rightChinRest,
          lean_back: rightLeanBack,
          desk_nap: rightDeskNap,
          wave_hi: rightWaveHi,
          wake_stretch: rightWakeStretch,
          yawn_cover: rightYawnCover,
          act_laptop: rightActLaptop,
          act_drawing: rightActDrawing,
          act_gaming: rightActGaming,
          act_reading: rightActReading,
          micro_tea_reach: rightDeskRelaxed,
          micro_tea_sip: rightDeskRelaxed,
        };
        const leftPostures: Record<SeatedPostureId, ArmPoseAngles> = {
          desk_relaxed: leftDeskRelaxed,
          chin_rest: leftDeskRelaxed,
          lean_back: leftLeanBack,
          desk_nap: leftDeskNap,
          wave_hi: leftDeskRelaxed,
          wake_stretch: leftWakeStretch,
          yawn_cover: leftDeskRelaxed,
          act_laptop: leftActLaptop,
          act_drawing: leftActDrawing,
          act_gaming: leftActGaming,
          act_reading: leftActReading,
          micro_tea_reach: leftMicroTeaReach,
          micro_tea_sip: leftMicroTeaSip,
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

        // Build attachable hand props for desk activities (pencil, handheld console, open book, stoneware cup)
        handActivityProps = buildHandActivityProps(THREE);
        handActivityProps.handPencil.visible = false;
        handActivityProps.handConsole.visible = false;
        handActivityProps.handBook.visible = false;
        handActivityProps.handCup.visible = false;
        scene.add(
          handActivityProps.handPencil,
          handActivityProps.handConsole,
          handActivityProps.handBook,
          handActivityProps.handCup,
        );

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

        const outfitScratch = {
          baseAnchor: new THREE.Vector3(),
          outfitAnchor: new THREE.Vector3(),
        };
        const outfitSnapshots: OriginalMaterialSnapshot[] = [];

        const clearActiveOutfit = () => {
          if (disposeOutfitSkinSync) {
            disposeOutfitSkinSync();
            disposeOutfitSkinSync = null;
          }
          if (activeOutfitVrm) {
            scene.remove(activeOutfitVrm.scene);
            try {
              threeVrm.VRMUtils.deepDispose(activeOutfitVrm.scene);
            } catch {
              /* ignore */
            }
            activeOutfitVrm = null;
          }
          if (outfitObjectUrlToRevoke) {
            URL.revokeObjectURL(outfitObjectUrlToRevoke);
            outfitObjectUrlToRevoke = null;
          }
          if (restoreBaseVis) {
            restoreBaseVis();
            restoreBaseVis = null;
          }
          outfitSnapshots.length = 0;
        };

        const syncOutfit = async (
          outfitPresetId?: VrmOutfitPresetId,
          _customOutfitFileName?: string,
        ) => {
          const mySeq = ++outfitLoadSeq;
          const isDefault =
            !outfitPresetId ||
            outfitPresetId === "default" ||
            (outfitPresetId !== "custom" && outfitPresetId === appearanceRef.current.presetId);

          if (isDefault) {
            clearActiveOutfit();
            applyMaterialTints(
              THREE,
              snapshots,
              appearanceRef.current.hairTint,
              appearanceRef.current.outfitTint,
            );
            pendingPortraitFrames = 2;
            return;
          }

          let oUrl: string | null = resolveOutfitPresetUrl(outfitPresetId);
          let localObjUrl: string | null = null;
          if (outfitPresetId === "custom") {
            const oBuf = await loadCustomOutfitBlob(storageKeyRef.current);
            if (disposed || mySeq !== outfitLoadSeq) return;
            if (!oBuf) {
              clearActiveOutfit();
              return;
            }
            localObjUrl = URL.createObjectURL(
              new Blob([oBuf], { type: "model/gltf-binary" }),
            );
            oUrl = localObjUrl;
          }
          if (!oUrl) {
            if (localObjUrl) URL.revokeObjectURL(localObjUrl);
            clearActiveOutfit();
            return;
          }

          try {
            const oLoader = new gltfMod.GLTFLoader();
            oLoader.register((parser) => new threeVrm.VRMLoaderPlugin(parser));
            const oGltf = await oLoader.loadAsync(oUrl);
            if (disposed || mySeq !== outfitLoadSeq) {
              if (localObjUrl) URL.revokeObjectURL(localObjUrl);
              const staleVrm = oGltf.userData.vrm as VRM | undefined;
              if (staleVrm) {
                try {
                  threeVrm.VRMUtils.deepDispose(staleVrm.scene);
                } catch {
                  /* ignore */
                }
              }
              return;
            }

            const oVrm = oGltf.userData.vrm as VRM | undefined;
            if (!oVrm) {
              if (localObjUrl) URL.revokeObjectURL(localObjUrl);
              return;
            }

            threeVrm.VRMUtils.removeUnnecessaryVertices(oGltf.scene);
            threeVrm.VRMUtils.combineSkeletons(oGltf.scene);
            threeVrm.VRMUtils.rotateVRM0(oVrm);

            clearActiveOutfit();
            outfitObjectUrlToRevoke = localObjUrl;
            activeOutfitVrm = oVrm;

            calibrateOutfitScale(THREE, vrm, oVrm);
            const visHandle = applyBaseAndOutfitVisibility(THREE, vrm, oVrm);
            restoreBaseVis = visHandle.restoreBaseVisibility;
            const skinSyncHandle = syncOutfitSkinToneToBaseFace(THREE, vrm, oVrm);
            disposeOutfitSkinSync = skinSyncHandle.dispose;

            scene.add(oVrm.scene);

            // Snapshot tintable cloth materials on the swapped outfit VRM
            const seenOMats = new Set<THREE_TYPE.Material>();
            oVrm.scene.traverse((obj) => {
              const mesh = obj as THREE_TYPE.Mesh;
              if (!mesh.isMesh || !mesh.visible || !mesh.material) return;
              const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
              for (const mat of mats) {
                if (!mat || seenOMats.has(mat)) continue;
                const cat = classifyMaterial(mesh.name || "", mat.name || "");
                if (cat !== "outfit") continue;
                const typedMat = mat as THREE_TYPE.Material & {
                  color?: THREE_TYPE.Color;
                  shadeColorFactor?: THREE_TYPE.Color;
                };
                if (!typedMat.color) continue;
                seenOMats.add(mat);
                outfitSnapshots.push({
                  material: mat,
                  category: "outfit",
                  baseColor: typedMat.color.clone(),
                  shadeColor: typedMat.shadeColorFactor?.clone(),
                });
              }
            });

            applyMaterialTints(THREE, outfitSnapshots, "", appearanceRef.current.outfitTint);
            syncOutfitVrmPose(vrm, oVrm, 0.016, outfitScratch, true);
            configureSeatedSkirtPhysics(oVrm);
            pendingPortraitFrames = 2;
          } catch {
            if (localObjUrl) URL.revokeObjectURL(localObjUrl);
          }
        };

        liveRigRef.current = {
          THREE,
          vrm,
          snapshots,
          outfitSnapshots,
          headBone: rawHeadBone,
          headMetrics,
          accessoryGroup,
          lights,
          requestPortraitCapture: () => {
            pendingPortraitFrames = 2;
          },
          syncOutfit: (outfitPresetId, customOutfitFileName) => {
            void syncOutfit(outfitPresetId, customOutfitFileName);
          },
        };

        if (
          appearanceRef.current.outfitPresetId &&
          appearanceRef.current.outfitPresetId !== "default"
        ) {
          void syncOutfit(
            appearanceRef.current.outfitPresetId,
            appearanceRef.current.customOutfitFileName,
          );
        }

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
        const propTransitionCtrl = createPropTransitionController();
        let lastMicroAction: MicroActionId = "none";
        const laptopSlotPos = (slot: LaptopSlot): { x: number; y: number; z: number } => {
          const L = DESK_PROP_LAYOUT;
          const s =
            slot === "active"
              ? L.laptopActive
              : slot === "side"
                ? L.laptopParkedSide
                : L.laptopParkedCenter;
          return { x: s.x, y: dY + s.yOffset, z: dZ + s.zOffset };
        };
        const laptopHandXZ = (slot: LaptopSlot): { x: number; z: number } =>
          slot === "active"
            ? handLapActiveXZ
            : slot === "side"
              ? handLapSideXZ
              : handLapCenterXZ;
        const blendPosePair = (
          a: ArmPoseAngles,
          b: ArmPoseAngles,
          t: number,
        ): ArmPoseAngles => {
          const u = Math.max(0, Math.min(1, t));
          return {
            uX: a.uX + (b.uX - a.uX) * u,
            uY: a.uY + (b.uY - a.uY) * u,
            uZ: a.uZ + (b.uZ - a.uZ) * u,
            lX: a.lX + (b.lX - a.lX) * u,
            lY: a.lY + (b.lY - a.lY) * u,
            lZ: a.lZ + (b.lZ - a.lZ) * u,
            hX: a.hX + (b.hX - a.hX) * u,
            hY: a.hY + (b.hY - a.hY) * u,
            hZ: a.hZ + (b.hZ - a.hZ) * u,
          };
        };
        const evalQuadBezierPose = (
          p0: ArmPoseAngles,
          p1: ArmPoseAngles,
          p2: ArmPoseAngles,
          t: number,
        ): ArmPoseAngles => {
          const u = Math.max(0, Math.min(1, t));
          const inv = 1 - u;
          const evalField = (k: keyof ArmPoseAngles) =>
            inv * inv * p0[k] + 2 * inv * u * p1[k] + u * u * p2[k];
          return {
            uX: evalField("uX"),
            uY: evalField("uY"),
            uZ: evalField("uZ"),
            lX: evalField("lX"),
            lY: evalField("lY"),
            lZ: evalField("lZ"),
            hX: evalField("hX"),
            hY: evalField("hY"),
            hZ: evalField("hZ"),
          };
        };
        const projectHandAlongSegment = (
          hx: number,
          hz: number,
          ax: number,
          az: number,
          bx: number,
          bz: number,
        ): number | null => {
          const vx = bx - ax;
          const vz = bz - az;
          const lenSq = vx * vx + vz * vz;
          if (lenSq < 1e-5) return null;
          return Math.max(0, Math.min(1, ((hx - ax) * vx + (hz - az) * vz) / lenSq));
        };
        const tmpCarryPos = new THREE.Vector3();
        const tmpCarryQuat = new THREE.Quaternion();
        const tmpDeskPencilPos = new THREE.Vector3();
        const tmpDeskPencilQuat = new THREE.Quaternion();
        const tmpLiveHandIdx = new THREE.Vector3();
        const tmpBookTargetQuat = new THREE.Quaternion().setFromEuler(
          new THREE.Euler(-0.58, 0, 0, "YXZ"),
        );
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
            map.yawn_cover[key] * w.yawn_cover +
            map.act_laptop[key] * w.act_laptop +
            map.act_drawing[key] * w.act_drawing +
            map.act_gaming[key] * w.act_gaming +
            map.act_reading[key] * w.act_reading +
            map.micro_tea_reach[key] * w.micro_tea_reach +
            map.micro_tea_sip[key] * w.micro_tea_sip;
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
        // Two-stage physical phone pickup state in [0, 2]:
        //   0 -> 1: right hand reaches to resting desk phone (phone stays on desk, left hand stays resting)
        //   1 -> 2: right hand lifts & rotates phone up toward eyes; left hand rises to meet for two-handed grip
        let phoneStage = 0;
        let lastPhoneRingSignal = phoneRingSignalRef.current;
        let phoneRingAge = 999;
        let pickupHoldRemaining = 0;
        let deskGlanceBlend = 0;
        const deskPhoneFlatQuat = new THREE.Quaternion().setFromEuler(
          new THREE.Euler(-Math.PI / 2, 0.22, 0, "YXZ"),
        );
        const tmpLookMat = new THREE.Matrix4();
        const tmpLookQuat = new THREE.Quaternion();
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
        const tmpPropPos = new THREE.Vector3();
        const tmpEyeLook = new THREE.Vector3();
        const tmpAttachMat = new THREE.Matrix4();
        const tmpScale = new THREE.Vector3();
        const tmpTiltQuat = new THREE.Quaternion();
        const tmpLocalTiltAxis = new THREE.Vector3(1, 0, 0);
        const tmpRigidPos = new THREE.Vector3();
        const tmpRigidQuat = new THREE.Quaternion();
        const tmpLiveIdxTip = new THREE.Vector3();
        const tmpLiveThmTip = new THREE.Vector3();
        const tmpLiveMidTip = new THREE.Vector3();
        const tmpLivePinch = new THREE.Vector3();
        const tmpLiveWeb = new THREE.Vector3();
        const tmpLiveShaftX = new THREE.Vector3();
        const tmpLiveShaftY = new THREE.Vector3();
        const tmpLiveShaftZ = new THREE.Vector3();
        const tmpLiveOrigin = new THREE.Vector3();
        const tmpLiveBasis = new THREE.Matrix4();
        const tmpLiveQuat = new THREE.Quaternion();
        const tmpWorldUp = new THREE.Vector3(0, 1, 0);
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
          const curActivity = currentActivityRef.current;
          const speech = vrmSpeechBus.sampleSpeech(elapsed);
          const speaking = curMood === "speaking" || speech.level > 0.04;
          const sleeping =
            curMood === "sleeping" ||
            (curMood === "idle" &&
              !speaking &&
              stageModeRef.current !== "call" &&
              curActivity === "sleep");
          const texting = curMood === "texting";
          const woken = curMood === "woken";
          const drowsy = curMood === "drowsy";
          const poked = curMood === "poked" || pokeImpulseRef.current > 0.05;
          if (pokeImpulseRef.current > 0) {
            pokeImpulseRef.current = Math.max(0, pokeImpulseRef.current - dt);
          }

          const smooth01 = (edge0: number, edge1: number, x: number) => {
            const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
            return t * t * (3 - 2 * t);
          };
          const moveTowards = (cur: number, target: number, maxDelta: number) =>
            Math.abs(target - cur) <= maxDelta ? target : cur + Math.sign(target - cur) * maxDelta;

          // Incoming phone ring reaction: desk phone lights up/vibrates -> eyes saccade -> head turns -> hand reaches
          if (phoneRingSignalRef.current !== lastPhoneRingSignal) {
            lastPhoneRingSignal = phoneRingSignalRef.current;
            phoneRingAge = 0;
            if (phoneStage < 0.08 && !sleeping && stageModeRef.current !== "call") {
              pickupHoldRemaining = 0.56;
            }
          }
          phoneRingAge = Math.min(10, phoneRingAge + dt);
          pickupHoldRemaining = Math.max(0, pickupHoldRemaining - dt);

          // Two-stage physical pickup (0 -> 1 reach, 1 -> 2 lift & left hand meets) and smooth reverse put-down
          const wantPhone = (texting || waitingMoreRef.current) && stageModeRef.current !== "call";
          phoneStage = moveTowards(
            phoneStage,
            wantPhone ? (pickupHoldRemaining > 0 ? 0 : 2) : 0,
            dt * (wantPhone ? 3.1 : 2.3),
          );
          const reachT = smooth01(0, 1, phoneStage);
          const liftT = smooth01(1, 2, phoneStage);
          const leftMeetT = smooth01(1.18, 1.98, phoneStage);
          const phoneOverallT = smooth01(0, 2, phoneStage);

          const targetDeskGlance =
            phoneStage > 1
              ? 1
              : wantPhone
                ? phoneRingAge < 0.12 && pickupHoldRemaining > 0
                  ? 0
                  : 1
                : reachT;
          deskGlanceBlend = damp(deskGlanceBlend, targetDeskGlance, wantPhone ? 8.2 : 10.0, dt);

          // Step physical prop transition state machine (freezes cleanly when phone/tea/sleep interrupts)
          const holdingPhone = phoneStage >= 0.96;
          const transitionPaused =
            holdingPhone ||
            sleeping ||
            speaking ||
            woken ||
            drowsy ||
            curMood === "thinking" ||
            lastMicroAction !== "none";
          const propTransition = propTransitionCtrl.step({
            dt,
            desiredActivity: curActivity,
            paused: transitionPaused,
          });

          // Step living seated choreographer (relaxed posture cycling, activities, micro-actions, glances, stretches, waves!)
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
            activity: propTransition.choreoActivity,
            microActionTrigger: microActionTriggerRef.current,
          });
          if (choreo.activeMicroAction !== lastMicroAction) {
            lastMicroAction = choreo.activeMicroAction;
            onMicroActionChangeRef.current?.(choreo.activeMicroAction);
          }

          // Update 360° room panorama with mutually exclusive prop carry visibility
          const propCarry = {
            pencilInHand: propTransition.pencilInHand,
            consoleInHand: propTransition.consoleInHand,
            bookInHand: propTransition.bookInHand,
          };
          const propVis = resolvePropVisibilityState({
            activeActivity: propTransition.choreoActivity,
            activeMicroAction: choreo.activeMicroAction,
            teaStage: choreo.teaStage,
            holdingPhone,
            propCarry,
          });
          roomHandle?.update(
            daylightRef.current,
            sleeping,
            woken,
            elapsed,
            holdingPhone,
            weatherRef.current,
          );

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

          // 1. Multi-posture seated arms <-> staged physical prop transitions <-> two-stage phone pickup
          const breath = Math.sin(elapsed * (sleeping ? 1.1 : 1.75));
          let leftSeated = blendArmPose(leftPostures, choreo.weights);
          let rightSeated = blendArmPose(rightPostures, choreo.weights);

          const inPropTransition =
            propTransition.phase !== "steady" &&
            !holdingPhone &&
            choreo.activeMicroAction === "none" &&
            !sleeping &&
            !speaking &&
            !woken;

          const topPoseForSlot = (slot: LaptopSlot): ArmPoseAngles =>
            slot === "active"
              ? rightLaptopActiveTop
              : slot === "side"
                ? rightLaptopSideParkedTop
                : rightLaptopParkedTop;

          if (inPropTransition) {
            const st = propTransition.stage;
            const u = propTransition.stageT;
            if (st === "laptop_close_lid") {
              leftSeated = blendPosePair(leftSeated, leftDeskRelaxed, u);
              rightSeated = evalQuadBezierPose(
                rightLaptopLidOpen,
                rightLaptopLidMid,
                rightLaptopActiveTop,
                1 - propTransition.laptopLidOpen,
              );
            } else if (st === "laptop_open_lid") {
              leftSeated = blendPosePair(leftDeskRelaxed, leftActLaptop, smooth01(0.4, 1, u));
              const lidArm = evalQuadBezierPose(
                rightLaptopActiveTop,
                rightLaptopLidMid,
                rightLaptopLidOpen,
                u,
              );
              rightSeated =
                u > 0.78
                  ? blendPosePair(lidArm, rightActLaptop, smooth01(0.78, 1, u))
                  : lidArm;
            } else if (st === "laptop_reach_park") {
              leftSeated = leftDeskRelaxed;
              rightSeated = blendPosePair(
                rightDeskRelaxed,
                topPoseForSlot(propTransition.laptopParkSlot),
                u,
              );
            } else if (st === "laptop_release") {
              leftSeated = leftDeskRelaxed;
              rightSeated = blendPosePair(
                topPoseForSlot(propTransition.laptopSlideTo),
                rightDeskRelaxed,
                u,
              );
            } else if (
              st === "laptop_slide_park" ||
              st === "laptop_slide_active" ||
              st === "laptop_nudge_side"
            ) {
              leftSeated = leftDeskRelaxed;
              rightSeated = blendPosePair(
                topPoseForSlot(propTransition.laptopSlideFrom),
                topPoseForSlot(propTransition.laptopSlideTo),
                propTransition.laptopSlideT,
              );
            } else if (st === "book_reach_desk") {
              leftSeated = blendPosePair(leftDeskRelaxed, leftBookDeskGrab, u);
              rightSeated = rightDeskRelaxed;
            } else if (st === "book_release_desk") {
              leftSeated = blendPosePair(leftBookDeskGrab, leftDeskRelaxed, u);
              rightSeated = rightDeskRelaxed;
            } else if (st === "book_lift_open" || st === "book_close_lower") {
              leftSeated = blendPosePair(
                leftBookDeskGrab,
                leftActReading,
                propTransition.bookCarryT,
              );
              rightSeated = blendPosePair(
                rightDeskRelaxed,
                rightActReading,
                smooth01(0.35, 0.95, propTransition.bookCarryT),
              );
            } else if (st === "console_reach_cradle") {
              leftSeated = blendPosePair(leftDeskRelaxed, leftConsoleDeskGrab, u);
              rightSeated = rightDeskRelaxed;
            } else if (st === "console_release_cradle") {
              leftSeated = blendPosePair(leftConsoleDeskGrab, leftDeskRelaxed, u);
              rightSeated = rightDeskRelaxed;
            } else if (st === "console_lift" || st === "console_lower_cradle") {
              leftSeated = blendPosePair(
                leftConsoleDeskGrab,
                leftActGaming,
                propTransition.consoleCarryT,
              );
              rightSeated = blendPosePair(
                rightDeskRelaxed,
                rightActGaming,
                smooth01(0.35, 0.95, propTransition.consoleCarryT),
              );
            } else if (st === "sketch_reach_park") {
              leftSeated = leftDeskRelaxed;
              rightSeated = blendPosePair(rightDeskRelaxed, rightSketchParkedTouch, u);
            } else if (st === "sketch_release") {
              leftSeated = leftDeskRelaxed;
              rightSeated = blendPosePair(rightSketchParkedTouch, rightDeskRelaxed, u);
            } else if (st === "sketch_slide_active" || st === "sketch_slide_park") {
              leftSeated = blendPosePair(
                leftDeskRelaxed,
                leftActDrawing,
                propTransition.sketchSlideT,
              );
              rightSeated = blendPosePair(
                rightSketchParkedTouch,
                rightSketchActiveTouch,
                propTransition.sketchSlideT,
              );
            } else if (st === "pencil_pick" || st === "pencil_put_down") {
              leftSeated = leftActDrawing;
              rightSeated = blendPosePair(
                rightSketchActiveTouch,
                rightActDrawing,
                propTransition.pencilCarryT,
              );
            }
          }

          // Gentle conversational hand emphasis while speaking (subtle so hands never twist into desk mat)
          const speakLiftL = speaking ? Math.sin(elapsed * 3.8) * speech.level * 0.035 : 0;
          const speakLiftR = speaking ? Math.sin(elapsed * 4.4 + 1.1) * speech.level * 0.04 : 0;
          // Playful right-hand wrist wave when wave_hi is active
          const waveZ = choreo.weights.wave_hi * choreo.wavePhase * 0.34;

          const activelyTyping = texting && !waitingMoreRef.current && phoneStage > 1.82;
          const burstEnv = Math.max(0, Math.sin(elapsed * 2.15) * 0.5 + 0.55);
          const typingWeight = activelyTyping
            ? smooth01(1.82, 1.98, phoneStage) * Math.min(1, burstEnv * 1.15)
            : 0;
          const phoneThumbTapL =
            typingWeight > 0.01 ? Math.sin(elapsed * 10.6) * 0.072 * typingWeight : 0;
          const phoneThumbTapR =
            typingWeight > 0.01
              ? Math.sin(elapsed * 10.6 + Math.PI * 0.85) * 0.072 * typingWeight
              : 0;
          const microWristL = typingWeight * Math.sin(elapsed * 4.4) * 0.008;
          const microWristR = typingWeight * Math.sin(elapsed * 4.9 + 1.2) * 0.008;

          // Subtle live procedural activity motion overlays (typing fingers lead, wrists stay composed)
          const tapWristL = choreo.laptopTapL * 0.022;
          const tapWristR = choreo.laptopTapR * 0.022;
          const drawArmYaw = choreo.drawStrokeX * 0.016;
          const drawWristX = choreo.drawStrokeZ * 0.02;
          const drawWristY = choreo.drawStrokeX * 0.022;
          const gameWristRollL = choreo.gameThumbL * 0.014;
          const gameWristRollR = choreo.gameThumbR * 0.014;

          // Left arm stays relaxed on desk during Stage A, rises to meet phone in Stage B (leftMeetT)
          if (leftUpperArm) {
            leftUpperArm.rotation.x = lerpNum(leftSeated.uX, leftTextPose.uX, leftMeetT);
            leftUpperArm.rotation.y = lerpNum(leftSeated.uY, leftTextPose.uY, leftMeetT);
            leftUpperArm.rotation.z = lerpNum(
              leftSeated.uZ + leftArmDropSign * (breath * 0.01),
              leftTextPose.uZ,
              leftMeetT,
            );
          }
          if (leftLowerArm) {
            leftLowerArm.rotation.x = lerpNum(
              leftSeated.lX + speakLiftL + tapWristL * 0.45,
              leftTextPose.lX,
              leftMeetT,
            );
            leftLowerArm.rotation.y = lerpNum(leftSeated.lY, leftTextPose.lY, leftMeetT);
            leftLowerArm.rotation.z = lerpNum(leftSeated.lZ, leftTextPose.lZ, leftMeetT);
          }
          if (leftHandBone) {
            leftHandBone.rotation.x = lerpNum(
              leftSeated.hX + tapWristL,
              leftTextPose.hX + microWristL,
              leftMeetT,
            );
            leftHandBone.rotation.y = lerpNum(leftSeated.hY, leftTextPose.hY, leftMeetT);
            leftHandBone.rotation.z = lerpNum(
              leftSeated.hZ + gameWristRollL,
              leftTextPose.hZ,
              leftMeetT,
            );
          }

          // Right arm reaches to resting desk phone in Stage A, then lifts it to two-handed grip in Stage B
          if (rightUpperArm) {
            rightUpperArm.rotation.x =
              phoneStage <= 1
                ? lerpNum(rightSeated.uX, rightPhonePickupPose.uX, reachT)
                : lerpNum(rightPhonePickupPose.uX, rightTextPose.uX, liftT);
            rightUpperArm.rotation.y =
              phoneStage <= 1
                ? lerpNum(rightSeated.uY + drawArmYaw, rightPhonePickupPose.uY, reachT)
                : lerpNum(rightPhonePickupPose.uY, rightTextPose.uY, liftT);
            rightUpperArm.rotation.z =
              phoneStage <= 1
                ? lerpNum(
                    rightSeated.uZ + rightArmDropSign * (breath * 0.01),
                    rightPhonePickupPose.uZ,
                    reachT,
                  )
                : lerpNum(rightPhonePickupPose.uZ, rightTextPose.uZ, liftT);
          }
          if (rightLowerArm) {
            rightLowerArm.rotation.x =
              phoneStage <= 1
                ? lerpNum(
                    rightSeated.lX + speakLiftR + tapWristR * 0.45,
                    rightPhonePickupPose.lX,
                    reachT,
                  )
                : lerpNum(rightPhonePickupPose.lX, rightTextPose.lX, liftT);
            rightLowerArm.rotation.y =
              phoneStage <= 1
                ? lerpNum(rightSeated.lY + drawArmYaw * 0.6, rightPhonePickupPose.lY, reachT)
                : lerpNum(rightPhonePickupPose.lY, rightTextPose.lY, liftT);
            rightLowerArm.rotation.z =
              phoneStage <= 1
                ? lerpNum(rightSeated.lZ + waveZ * 0.35, rightPhonePickupPose.lZ, reachT)
                : lerpNum(rightPhonePickupPose.lZ, rightTextPose.lZ, liftT);
          }
          if (rightHandBone) {
            rightHandBone.rotation.x =
              phoneStage <= 1
                ? lerpNum(
                    rightSeated.hX + tapWristR + drawWristX,
                    rightPhonePickupPose.hX,
                    reachT,
                  )
                : lerpNum(rightPhonePickupPose.hX, rightTextPose.hX + microWristR, liftT);
            rightHandBone.rotation.y =
              phoneStage <= 1
                ? lerpNum(rightSeated.hY + drawWristY, rightPhonePickupPose.hY, reachT)
                : lerpNum(rightPhonePickupPose.hY, rightTextPose.hY, liftT);
            rightHandBone.rotation.z =
              phoneStage <= 1
                ? lerpNum(rightSeated.hZ + waveZ + gameWristRollR, rightPhonePickupPose.hZ, reachT)
                : lerpNum(rightPhonePickupPose.hZ, rightTextPose.hZ, liftT);
          }

          // Per-finger posture-aware poses across ALL activities, micro-actions, and idle reactions
          const w = choreo.weights;
          const idleBaseL = computeIdleFingerPose("left", {
            tapSignal: choreo.fingerTapL,
            elapsed,
          });
          const idleBaseR = computeIdleFingerPose("right", {
            tapSignal: choreo.fingerTapR,
            elapsed,
          });

          const leftEntries: WeightedHandFingerPose[] = [];
          const rightEntries: WeightedHandFingerPose[] = [];

          const wIdleBaseL =
            w.desk_relaxed + w.lean_back + w.chin_rest + w.yawn_cover + w.wave_hi;
          if (wIdleBaseL > 0.002) {
            leftEntries.push({ weight: wIdleBaseL, pose: idleBaseL });
          }
          const wTea = w.micro_tea_reach + w.micro_tea_sip;
          const wIdleBaseR = w.desk_relaxed + w.lean_back + wTea;
          if (wIdleBaseR > 0.002) {
            rightEntries.push({ weight: wIdleBaseR, pose: idleBaseR });
          }
          if (w.chin_rest > 0.002) {
            rightEntries.push({
              weight: w.chin_rest,
              pose: computeSoftCupFingerPose(0.85, elapsed),
            });
          }
          if (w.yawn_cover > 0.002) {
            rightEntries.push({
              weight: w.yawn_cover,
              pose: computeSoftCupFingerPose(1.0, elapsed),
            });
          }
          if (w.desk_nap > 0.002) {
            const napPose = computeSleepNapFingerPose(elapsed);
            leftEntries.push({ weight: w.desk_nap, pose: napPose });
            rightEntries.push({ weight: w.desk_nap, pose: napPose });
          }
          if (w.wave_hi > 0.002) {
            rightEntries.push({
              weight: w.wave_hi,
              pose: computeWaveFingerPose({ wavePhase: choreo.wavePhase, elapsed }),
            });
          }
          if (w.wake_stretch > 0.002) {
            const stretchPose = computeWaveFingerPose({ wavePhase: 0, elapsed });
            leftEntries.push({ weight: w.wake_stretch, pose: stretchPose });
            rightEntries.push({ weight: w.wake_stretch, pose: stretchPose });
          }
          if (w.act_laptop > 0.002) {
            leftEntries.push({
              weight: w.act_laptop,
              pose: computeLaptopFingerPose("left", {
                tapIntensity: choreo.laptopTapL,
                elapsed,
              }),
            });
            rightEntries.push({
              weight: w.act_laptop,
              pose: computeLaptopFingerPose("right", {
                tapIntensity: choreo.laptopTapR,
                elapsed,
              }),
            });
          }
          if (w.act_drawing > 0.002) {
            leftEntries.push({
              weight: w.act_drawing,
              pose: computeLeftDrawingFingerPose({
                strokeX: choreo.drawStrokeX,
                strokeZ: choreo.drawStrokeZ,
                strokePressure: choreo.drawStrokePressure,
                elapsed,
              }),
            });
            rightEntries.push({
              weight: w.act_drawing,
              pose: computeRightDrawingFingerPose({
                strokeX: choreo.drawStrokeX,
                strokeZ: choreo.drawStrokeZ,
                strokePressure: choreo.drawStrokePressure,
                elapsed,
              }),
            });
          }
          if (w.act_gaming > 0.002) {
            leftEntries.push({
              weight: w.act_gaming,
              pose: computeGamingFingerPose("left", {
                thumbSignal: choreo.gameThumbL,
                elapsed,
              }),
            });
            rightEntries.push({
              weight: w.act_gaming,
              pose: computeGamingFingerPose("right", {
                thumbSignal: choreo.gameThumbR,
                elapsed,
              }),
            });
          }
          if (w.act_reading > 0.002) {
            leftEntries.push({
              weight: w.act_reading,
              pose: computeReadingFingerPose("left", {
                pageTurnPhase: choreo.pageTurnPhase,
                elapsed,
              }),
            });
            rightEntries.push({
              weight: w.act_reading,
              pose: computeReadingFingerPose("right", {
                pageTurnPhase: choreo.pageTurnPhase,
                elapsed,
              }),
            });
          }
          if (wTea > 0.002) {
            leftEntries.push({
              weight: wTea,
              pose: computeTeaLeftFingerPose({
                teaStage: choreo.teaStage,
                elapsed,
              }),
            });
          }

          let leftPose = blendWeightedHandFingerPoses(leftEntries, idleBaseL);
          let rightPose = blendWeightedHandFingerPoses(rightEntries, idleBaseR);

          if (leftMeetT > 0.001) {
            leftPose = blendHandFingerPose(
              leftPose,
              scalarCurlToHandPose(1.0, phoneThumbTapL),
              leftMeetT,
            );
          }
          if (phoneStage <= 1) {
            if (reachT > 0.001) {
              rightPose = blendHandFingerPose(
                rightPose,
                scalarCurlToHandPose(0.55, 0),
                reachT,
              );
            }
          } else {
            rightPose = blendHandFingerPose(
              scalarCurlToHandPose(0.55, 0),
              scalarCurlToHandPose(1.0, phoneThumbTapR),
              liftT,
            );
          }

          if (inPropTransition) {
            const st = propTransition.stage;
            if (
              st === "laptop_close_lid" ||
              st === "laptop_open_lid" ||
              st === "laptop_reach_park" ||
              st === "laptop_release" ||
              st === "laptop_slide_park" ||
              st === "laptop_slide_active" ||
              st === "laptop_nudge_side" ||
              st === "sketch_reach_park" ||
              st === "sketch_release" ||
              st === "sketch_slide_active" ||
              st === "sketch_slide_park"
            ) {
              rightPose = blendHandFingerPose(
                rightPose,
                scalarCurlToHandPose(0.24, 0),
                0.9,
              );
            } else if (st === "pencil_pick" || st === "pencil_put_down") {
              rightPose = blendHandFingerPose(
                scalarCurlToHandPose(0.22, 0),
                computeRightDrawingFingerPose({
                  strokeX: 0,
                  strokeZ: 0,
                  strokePressure: 0.9,
                  elapsed,
                }),
                propTransition.pencilCarryT,
              );
            } else if (
              st === "book_reach_desk" ||
              st === "book_release_desk" ||
              st === "console_reach_cradle" ||
              st === "console_release_cradle"
            ) {
              leftPose = blendHandFingerPose(
                leftPose,
                scalarCurlToHandPose(0.56, 0),
                0.85,
              );
            }
          }

          const drawWeightR = inPropTransition
            ? propTransition.pencilCarryT * (1 - Math.max(reachT, liftT))
            : w.act_drawing * (1 - Math.max(reachT, liftT));
          applyHandPose(leftFingers, leftThumb, leftHandAxes, leftPose);
          applyHandPose(rightFingers, rightThumb, rightHandAxes, rightPose);

          if (leftShoulder) {
            leftShoulder.rotation.z = leftArmDropSign * (0.03 + breath * 0.01);
          }
          if (rightShoulder) {
            rightShoulder.rotation.z = rightArmDropSign * (0.03 + breath * 0.01);
          }

          // 2. Relaxed asymmetric torso posture, breathing & stretch (using probed spineForwardSign!)
          const tt = propTransition.torsoTarget;
          const torsoMix = inPropTransition ? tt.weight : 0;
          if (spineBone) {
            const basePitch = lerpNum(choreo.spinePitch, tt.spinePitch, torsoMix);
            const baseYaw = lerpNum(choreo.spineYaw, tt.spineYaw, torsoMix);
            const targetPitch = lerpNum(basePitch, 0.04, phoneOverallT);
            const targetYaw = lerpNum(baseYaw, 0.01, liftT);
            const targetRoll = lerpNum(choreo.spineRoll, 0, phoneOverallT);
            spineBone.rotation.x = damp(
              spineBone.rotation.x,
              spineForwardSign * targetPitch,
              5.0,
              dt,
            );
            spineBone.rotation.y = damp(spineBone.rotation.y, targetYaw, 4.6, dt);
            spineBone.rotation.z = damp(spineBone.rotation.z, targetRoll, 3.8, dt);
          }
          if (chestBone) {
            const baseChest = lerpNum(choreo.chestPitch, tt.chestPitch, torsoMix);
            chestBone.rotation.x = damp(
              chestBone.rotation.x,
              spineForwardSign * lerpNum(baseChest, 0.015, phoneOverallT),
              5.0,
              dt,
            );
          }

          // 3. Head, neck & eye gaze (notice ringing desk phone first, reach, then follow lifted screen)
          const gt = propTransition.gazeTarget;
          const gazeMix = inPropTransition ? gt.weight : 0;
          const baseHeadYaw = lerpNum(choreo.headYaw, gt.yaw, gazeMix);
          const baseHeadPitch = lerpNum(choreo.headPitch, gt.pitch, gazeMix);
          let targetHeadYaw =
            phoneStage <= 1
              ? lerpNum(baseHeadYaw, -0.22, deskGlanceBlend)
              : lerpNum(-0.22, Math.sin(elapsed * 1.1) * 0.032, liftT);
          let targetHeadPitch =
            headDownSign *
            (phoneStage <= 1
              ? lerpNum(baseHeadPitch, 0.34, deskGlanceBlend)
              : lerpNum(0.34, 0.27 + Math.sin(elapsed * 2.2) * 0.014, liftT));
          let targetHeadRoll = lerpNum(choreo.headRoll, 0.025, liftT);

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
                  ? 0.12
                  : !sleeping && !woken && !drowsy
                    ? 0.1
                    : 0;
          const tHappy = Math.min(speaking ? 0.14 : 0.85, baseHappy + (drowsy ? 0 : choreo.smileBoost));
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

          const targetAa = Math.max(speaking ? speech.aa : 0, choreo.yawnAa);
          const targetOh = Math.max(speaking ? speech.oh : 0, choreo.yawnOh);
          const targetOu = speaking ? speech.ou : 0;
          const targetIh = speaking ? speech.ih : 0;
          const targetEe = speaking ? speech.ee : 0;

          curExpr.aa = damp(curExpr.aa, targetAa, targetAa > curExpr.aa ? 22 : 28, dt);
          curExpr.oh = damp(curExpr.oh, targetOh, targetOh > curExpr.oh ? 22 : 28, dt);
          curExpr.ou = damp(curExpr.ou, targetOu, targetOu > curExpr.ou ? 22 : 28, dt);
          curExpr.ih = damp(curExpr.ih, targetIh, targetIh > curExpr.ih ? 22 : 28, dt);
          curExpr.ee = damp(curExpr.ee, targetEe, targetEe > curExpr.ee ? 22 : 28, dt);

          // Hard additive morph safety clamp so jaw never clips through chin/neck
          const MAX_MOUTH_SUM = 0.68;
          const mouthSum = curExpr.aa + curExpr.oh + curExpr.ou + curExpr.ih + curExpr.ee;
          const mouthScale = mouthSum > MAX_MOUTH_SUM ? MAX_MOUTH_SUM / mouthSum : 1;

          setExpr("happy", curExpr.happy);
          setExpr("angry", curExpr.angry);
          setExpr("sad", curExpr.sad);
          setExpr("relaxed", curExpr.relaxed);
          setExpr("aa", curExpr.aa * mouthScale);
          setExpr("oh", curExpr.oh * mouthScale);
          setExpr("ou", curExpr.ou * mouthScale);
          setExpr("ih", curExpr.ih * mouthScale);
          setExpr("ee", curExpr.ee * mouthScale);

          vrm.update(dt);
          if (activeOutfitVrm) {
            syncOutfitVrmPose(vrm, activeOutfitVrm, dt, outfitScratch, false);
          }

          // Coordinate-coupled desk prop positions (laptop slide & sketchbook slide track live hand bone!)
          const lapFromPos = laptopSlotPos(propTransition.laptopSlideFrom);
          const lapToPos = laptopSlotPos(propTransition.laptopSlideTo);
          let coupledLapT = propTransition.laptopSlideT;
          if (
            (propTransition.stage === "laptop_slide_park" ||
              propTransition.stage === "laptop_slide_active" ||
              propTransition.stage === "laptop_nudge_side") &&
            (rawRightIndexProx ?? rawRightHand)
          ) {
            (rawRightIndexProx ?? rawRightHand)!.getWorldPosition(tmpLiveHandIdx);
            const hA = laptopHandXZ(propTransition.laptopSlideFrom);
            const hB = laptopHandXZ(propTransition.laptopSlideTo);
            const proj = projectHandAlongSegment(
              tmpLiveHandIdx.x,
              tmpLiveHandIdx.z,
              hA.x,
              hA.z,
              hB.x,
              hB.z,
            );
            if (proj !== null) {
              coupledLapT = lerpNum(propTransition.laptopSlideT, proj, 0.55);
            }
          }
          const explicitLaptopX = lerpNum(lapFromPos.x, lapToPos.x, coupledLapT);
          const explicitLaptopY = lerpNum(lapFromPos.y, lapToPos.y, coupledLapT);
          const explicitLaptopZ = lerpNum(lapFromPos.z, lapToPos.z, coupledLapT);

          let coupledSketchT = propTransition.sketchSlideT;
          if (
            (propTransition.stage === "sketch_slide_active" ||
              propTransition.stage === "sketch_slide_park") &&
            (rawRightIndexProx ?? rawRightHand)
          ) {
            (rawRightIndexProx ?? rawRightHand)!.getWorldPosition(tmpLiveHandIdx);
            const proj = projectHandAlongSegment(
              tmpLiveHandIdx.x,
              tmpLiveHandIdx.z,
              handSketchParkXZ.x,
              handSketchParkXZ.z,
              handSketchActiveXZ.x,
              handSketchActiveXZ.z,
            );
            if (proj !== null) {
              coupledSketchT = lerpNum(propTransition.sketchSlideT, proj, 0.55);
            }
          }
          const sp = DESK_PROP_LAYOUT.sketchParked;
          const sa = DESK_PROP_LAYOUT.sketchActive;
          deskHandle?.update(
            daylightRef.current,
            sleeping,
            elapsed,
            holdingPhone,
            phoneRingAge < 1.5 ? phoneRingAge : -1,
            {
              activity: propTransition.activePropActivity,
              microAction: choreo.activeMicroAction,
              teaStage: choreo.teaStage,
              pageTurnPhase: choreo.pageTurnPhase,
              holdingPhone,
              propCarry,
              explicitPoses: {
                laptopX: explicitLaptopX,
                laptopY: explicitLaptopY,
                laptopZ: explicitLaptopZ,
                laptopLidOpen: propTransition.laptopLidOpen,
                sketchX: lerpNum(sp.x, sa.x, coupledSketchT),
                sketchY: dY + lerpNum(sp.yOffset, sa.yOffset, coupledSketchT),
                sketchZ: dZ + lerpNum(sp.zOffset, sa.zOffset, coupledSketchT),
                sketchYaw: lerpNum(sp.yaw, sa.yaw, coupledSketchT),
              },
            },
          );

          // Position attachable hand activity props strictly synced with resolvePropVisibilityState
          if (handActivityProps) {
            handActivityProps.update({
              elapsedSec: elapsed,
              daylight: daylightRef.current,
              pageTurnPhase: choreo.pageTurnPhase,
              bookOpen: propTransition.bookOpenT,
            });

            // 1. Hand pencil: rigid fallback smoothly blended to live 2-point fingertip-tracked pinch while sketching
            handActivityProps.handPencil.visible = propVis.handPencilVisible;
            if (propVis.handPencilVisible && rawRightHand) {
              rawRightHand.updateWorldMatrix(true, false);
              tmpAttachMat.multiplyMatrices(rawRightHand.matrixWorld, M_pencilInRightHand);
              tmpAttachMat.decompose(tmpRigidPos, tmpRigidQuat, tmpScale);

              const liveBlend = smooth01(0.65, 0.95, drawWeightR);
              if (
                liveBlend > 0.001 &&
                rawRightIndexDist &&
                rawRightThumbDist &&
                rawRightMiddleDist &&
                getFingertipPadWorld(rawRightIndexDist, rawRightIndexInter, tmpLiveIdxTip, 0.7) &&
                getFingertipPadWorld(rawRightThumbDist, rawRightThumbProx, tmpLiveThmTip, 0.7) &&
                getFingertipPadWorld(rawRightMiddleDist, rawRightMiddleInter, tmpLiveMidTip, 0.7)
              ) {
                tmpLiveWeb.copy(pencilWebLocal).applyMatrix4(rawRightHand.matrixWorld);
                tmpLivePinch
                  .copy(tmpLiveIdxTip)
                  .multiplyScalar(0.45)
                  .addScaledVector(tmpLiveThmTip, 0.4)
                  .addScaledVector(tmpLiveMidTip, 0.15);

                if (tmpLivePinch.distanceToSquared(tmpLiveWeb) > 1e-6) {
                  tmpLiveShaftX.subVectors(tmpLivePinch, tmpLiveWeb).normalize();
                  tmpLiveShaftZ.crossVectors(tmpLiveShaftX, tmpWorldUp);
                  if (tmpLiveShaftZ.lengthSq() < 1e-6) tmpLiveShaftZ.set(0, 0, 1);
                  tmpLiveShaftZ.normalize();
                  tmpLiveShaftY.crossVectors(tmpLiveShaftZ, tmpLiveShaftX).normalize();
                  tmpLiveBasis.makeBasis(tmpLiveShaftX, tmpLiveShaftY, tmpLiveShaftZ);
                  tmpLiveQuat.setFromRotationMatrix(tmpLiveBasis);

                  tmpLiveOrigin.copy(tmpLivePinch).addScaledVector(tmpLiveShaftX, -pencilGripLocalX);
                  // Keep graphite tip from piercing below the sketchbook page surface
                  const tipY = tmpLiveOrigin.y + tmpLiveShaftX.y * 0.077;
                  const pageFloorY = dY + 0.0155;
                  if (tipY < pageFloorY) {
                    const retract = Math.min(
                      0.01,
                      (pageFloorY - tipY) / Math.max(0.35, -tmpLiveShaftX.y),
                    );
                    tmpLiveOrigin.addScaledVector(tmpLiveShaftX, -retract);
                  }

                  handActivityProps.handPencil.position
                    .copy(tmpRigidPos)
                    .lerp(tmpLiveOrigin, liveBlend);
                  handActivityProps.handPencil.quaternion
                    .copy(tmpRigidQuat)
                    .slerp(tmpLiveQuat, liveBlend);
                } else {
                  handActivityProps.handPencil.position.copy(tmpRigidPos);
                  handActivityProps.handPencil.quaternion.copy(tmpRigidQuat);
                }
              } else {
                handActivityProps.handPencil.position.copy(tmpRigidPos);
                handActivityProps.handPencil.quaternion.copy(tmpRigidQuat);
              }
              if (propTransition.pencilCarryT < 0.999) {
                const deskPencilObj = deskHandle?.group.getObjectByName("sv2-desk-pencil");
                if (deskPencilObj) {
                  deskPencilObj.updateWorldMatrix(true, false);
                  deskPencilObj.getWorldPosition(tmpDeskPencilPos);
                  deskPencilObj.getWorldQuaternion(tmpDeskPencilQuat);
                  handActivityProps.handPencil.position
                    .copy(tmpDeskPencilPos)
                    .lerp(handActivityProps.handPencil.position, propTransition.pencilCarryT);
                  handActivityProps.handPencil.quaternion
                    .copy(tmpDeskPencilQuat)
                    .slerp(handActivityProps.handPencil.quaternion, propTransition.pencilCarryT);
                }
              }
            }

            // 2. Retro handheld console: continuous rigid pickup/put-down <-> two-handed gaming grip
            handActivityProps.handConsole.visible = propVis.handConsoleVisible;
            if (propVis.handConsoleVisible) {
              if (rawRightIndexProx && rawLeftIndexProx) {
                rawRightIndexProx.getWorldPosition(tmpRKnuckle);
                rawLeftIndexProx.getWorldPosition(tmpLKnuckle);
                tmpPropPos.copy(tmpRKnuckle).lerp(tmpLKnuckle, 0.5);
                tmpPropPos.y -= 0.012;
              } else if (rawRightHand && rawLeftHand) {
                rawRightHand.getWorldPosition(tmpRHand);
                rawLeftHand.getWorldPosition(tmpLHand);
                tmpPropPos.copy(tmpRHand).lerp(tmpLHand, 0.5);
              } else {
                tmpPropPos.copy(consoleRefCenter);
              }
              tmpPropPos.y = Math.max(tmpPropPos.y, deskAnchors.deskTopY + 0.068);
              if (rawRightMiddleDist && rawLeftMiddleDist) {
                rawRightMiddleDist.getWorldPosition(tmpRTip);
                rawLeftMiddleDist.getWorldPosition(tmpLTip);
                const backFingersZ = Math.min(tmpRTip.z, tmpLTip.z);
                tmpPropPos.z = Math.max(
                  chestWorld.z + 0.21,
                  Math.min(tmpPropPos.z - 0.004, backFingersZ - 0.011),
                );
              } else {
                tmpPropPos.z = Math.max(tmpPropPos.z, chestWorld.z + 0.22);
              }
              tmpEyeLook.set(headWorld.x, headWorld.y + 0.01, headWorld.z + 0.04);
              tmpLookMat.lookAt(tmpEyeLook, tmpPropPos, THREE.Object3D.DEFAULT_UP);
              tmpLookQuat.setFromRotationMatrix(tmpLookMat);

              if (propTransition.consoleCarryT < 0.999 && rawLeftHand) {
                rawLeftHand.updateWorldMatrix(true, false);
                tmpAttachMat.multiplyMatrices(rawLeftHand.matrixWorld, M_consoleInLeftHand);
                tmpAttachMat.decompose(tmpCarryPos, tmpCarryQuat, tmpScale);
                const meetT = smooth01(0.3, 0.95, propTransition.consoleCarryT);
                handActivityProps.handConsole.position.copy(tmpCarryPos).lerp(tmpPropPos, meetT);
                handActivityProps.handConsole.quaternion
                  .copy(tmpCarryQuat)
                  .slerp(tmpLookQuat, meetT);
                // High upward lift arc clearing both felt mat & ceramic mug top rim (deskTopY + 0.095)
                const liftArcY = Math.sin(propTransition.consoleCarryT * Math.PI) * 0.135;
                const minLiftY =
                  deskAnchors.deskTopY +
                  0.055 +
                  smooth01(0.08, 0.35, propTransition.consoleCarryT) * 0.055;
                handActivityProps.handConsole.position.y = Math.max(
                  handActivityProps.handConsole.position.y + liftArcY,
                  minLiftY,
                );
              } else {
                handActivityProps.handConsole.position.copy(tmpPropPos);
                handActivityProps.handConsole.quaternion.copy(tmpLookQuat);
              }
            }

            // 3. Open hardcover book: continuous closed desk pickup <-> unfolded two-handed reading grip
            handActivityProps.handBook.visible = propVis.handBookVisible;
            if (propVis.handBookVisible) {
              if (rawRightIndexProx && rawLeftIndexProx) {
                rawRightIndexProx.getWorldPosition(tmpRKnuckle);
                rawLeftIndexProx.getWorldPosition(tmpLKnuckle);
                tmpPropPos.copy(tmpRKnuckle).lerp(tmpLKnuckle, 0.5);
                tmpPropPos.y -= 0.012;
              } else if (rawRightHand && rawLeftHand) {
                rawRightHand.getWorldPosition(tmpRHand);
                rawLeftHand.getWorldPosition(tmpLHand);
                tmpPropPos.copy(tmpRHand).lerp(tmpLHand, 0.5);
              } else {
                tmpPropPos.copy(bookRefCenter);
              }
              tmpPropPos.y = Math.max(tmpPropPos.y, deskAnchors.deskTopY + 0.068);
              if (rawRightMiddleDist && rawLeftMiddleDist) {
                rawRightMiddleDist.getWorldPosition(tmpRTip);
                rawLeftMiddleDist.getWorldPosition(tmpLTip);
                const backFingersZ = Math.min(tmpRTip.z, tmpLTip.z);
                tmpPropPos.z = Math.max(
                  chestWorld.z + 0.2,
                  Math.min(tmpPropPos.z - 0.004, backFingersZ - 0.01),
                );
              } else {
                tmpPropPos.z = Math.max(tmpPropPos.z, chestWorld.z + 0.21);
              }

              if (propTransition.bookCarryT < 0.999 && rawLeftHand) {
                rawLeftHand.updateWorldMatrix(true, false);
                tmpAttachMat.multiplyMatrices(rawLeftHand.matrixWorld, M_bookInLeftHand);
                tmpAttachMat.decompose(tmpCarryPos, tmpCarryQuat, tmpScale);
                const meetT = smooth01(0.3, 0.95, propTransition.bookCarryT);
                handActivityProps.handBook.position.copy(tmpCarryPos).lerp(tmpPropPos, meetT);
                handActivityProps.handBook.quaternion
                  .copy(tmpCarryQuat)
                  .slerp(tmpBookTargetQuat, meetT);
                // Gentle lift arc keeping closed book cleanly above desk & mat during carry
                const liftArcY = Math.sin(propTransition.bookCarryT * Math.PI) * 0.055;
                handActivityProps.handBook.position.y = Math.max(
                  handActivityProps.handBook.position.y + liftArcY,
                  deskAnchors.deskTopY + 0.025,
                );
              } else {
                handActivityProps.handBook.position.copy(tmpPropPos);
                handActivityProps.handBook.quaternion.copy(tmpBookTargetQuat);
              }
            }

            // 4. Stoneware cup rigidly parented to left hand bone (zero world-space lerp!)
            handActivityProps.handCup.visible = propVis.handCupVisible;
            if (propVis.handCupVisible && rawLeftHand) {
              rawLeftHand.updateWorldMatrix(true, false);
              tmpAttachMat.multiplyMatrices(rawLeftHand.matrixWorld, M_cupInLeftHand);
              tmpAttachMat.decompose(
                handActivityProps.handCup.position,
                handActivityProps.handCup.quaternion,
                tmpScale,
              );
              const peakSipTilt = smooth01(1.75, 2.0, choreo.teaStage) * 0.14;
              if (peakSipTilt > 0.001) {
                tmpTiltQuat.setFromAxisAngle(tmpLocalTiltAxis, -peakSipTilt);
                handActivityProps.handCup.quaternion.premultiply(tmpTiltQuat);
              }
            }
          }

          // Update beveled 3D smartphone position from live hand/finger geometry (ZERO clipping!)
          if (handPhoneHandle) {
            handPhoneHandle.group.visible = propVis.handPhoneVisible;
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

              // Smoothly interpolate from exact resting desk phone pose to dual-palm grip (zero teleport!)
              const arcY = Math.sin(liftT * Math.PI) * 0.032;
              handPhoneHandle.group.position.set(
                lerpNum(deskPhonePos.x, tmpPhonePos.x, liftT),
                lerpNum(deskPhonePos.y, tmpPhonePos.y, liftT) + arcY,
                lerpNum(deskPhonePos.z, tmpPhonePos.z, liftT),
              );
              tmpEyeLook.set(headWorld.x, headWorld.y + 0.02, headWorld.z + 0.04);
              tmpLookMat.lookAt(tmpEyeLook, handPhoneHandle.group.position, THREE.Object3D.DEFAULT_UP);
              tmpLookQuat.setFromRotationMatrix(tmpLookMat);
              handPhoneHandle.group.quaternion
                .copy(deskPhoneFlatQuat)
                .slerp(tmpLookQuat, smooth01(0.0, 0.85, liftT));

              const baseGlow =
                daylightRef.current === "night" || daylightRef.current === "dusk" ? 1.15 : 0.52;
              const pulseAmount = activelyTyping ? 1 : liftT * 0.65;
              const handRingBoost =
                phoneRingAge >= 0 && phoneRingAge < 0.55
                  ? Math.sin((phoneRingAge / 0.55) * Math.PI) * 0.45
                  : 0;
              handPhoneHandle.setTypingPulse(
                baseGlow * pulseAmount + handRingBoost,
                activelyTyping ? elapsed : 0,
              );

              // Aim character's eyes directly down at the smartphone screen!
              lookAtTarget.position.x = damp(lookAtTarget.position.x, handPhoneHandle.group.position.x, 8, dt);
              lookAtTarget.position.y = damp(lookAtTarget.position.y, handPhoneHandle.group.position.y, 8, dt);
              lookAtTarget.position.z = damp(lookAtTarget.position.z, handPhoneHandle.group.position.z, 8, dt);
            } else {
              handPhoneHandle.glowLight.intensity = 0;
              const engageActivityGaze =
                !sleeping &&
                !speaking &&
                !poked &&
                !woken &&
                !drowsy &&
                curMood !== "thinking" &&
                stageModeRef.current !== "call";

              if (deskGlanceBlend > 0.06 || (wantPhone && phoneRingAge >= 0.08 && phoneRingAge < 1.5)) {
                lookAtTarget.position.x = damp(lookAtTarget.position.x, deskPhonePos.x, 8, dt);
                lookAtTarget.position.y = damp(lookAtTarget.position.y, deskPhonePos.y, 8, dt);
                lookAtTarget.position.z = damp(lookAtTarget.position.z, deskPhonePos.z, 8, dt);
              } else if (engageActivityGaze && choreo.activeMicroAction === "relaxing") {
                // Natural sideways/upward daydream glance
                lookAtTarget.position.x = damp(lookAtTarget.position.x, 0.95, 4.5, dt);
                lookAtTarget.position.y = damp(
                  lookAtTarget.position.y,
                  headWorld.y + 0.12,
                  4.5,
                  dt,
                );
                lookAtTarget.position.z = damp(lookAtTarget.position.z, 0.5, 4.5, dt);
              } else if (engageActivityGaze && choreo.activeMicroAction === "tea") {
                if (handActivityProps && propVis.handCupVisible) {
                  lookAtTarget.position.x = damp(
                    lookAtTarget.position.x,
                    handActivityProps.handCup.position.x,
                    6.5,
                    dt,
                  );
                  lookAtTarget.position.y = damp(
                    lookAtTarget.position.y,
                    handActivityProps.handCup.position.y + 0.04,
                    6.5,
                    dt,
                  );
                  lookAtTarget.position.z = damp(
                    lookAtTarget.position.z,
                    handActivityProps.handCup.position.z,
                    6.5,
                    dt,
                  );
                } else {
                  lookAtTarget.position.x = damp(lookAtTarget.position.x, 0.34, 6.0, dt);
                  lookAtTarget.position.y = damp(
                    lookAtTarget.position.y,
                    deskAnchors.deskTopY + 0.06,
                    6.0,
                    dt,
                  );
                  lookAtTarget.position.z = damp(
                    lookAtTarget.position.z,
                    deskAnchors.deskNearZ + 0.23,
                    6.0,
                    dt,
                  );
                }
              } else if (engageActivityGaze && curActivity === "laptop") {
                lookAtTarget.position.x = damp(lookAtTarget.position.x, -0.02, 6.0, dt);
                lookAtTarget.position.y = damp(
                  lookAtTarget.position.y,
                  deskAnchors.deskTopY + 0.13,
                  6.0,
                  dt,
                );
                lookAtTarget.position.z = damp(
                  lookAtTarget.position.z,
                  deskAnchors.deskNearZ + 0.29,
                  6.0,
                  dt,
                );
              } else if (engageActivityGaze && curActivity === "drawing") {
                lookAtTarget.position.x = damp(
                  lookAtTarget.position.x,
                  -0.03 + choreo.drawStrokeX * 0.04,
                  6.5,
                  dt,
                );
                lookAtTarget.position.y = damp(
                  lookAtTarget.position.y,
                  deskAnchors.deskTopY + 0.02,
                  6.5,
                  dt,
                );
                lookAtTarget.position.z = damp(
                  lookAtTarget.position.z,
                  deskAnchors.deskNearZ + 0.2 + choreo.drawStrokeZ * 0.03,
                  6.5,
                  dt,
                );
              } else if (
                engageActivityGaze &&
                curActivity === "gaming" &&
                handActivityProps &&
                propVis.handConsoleVisible
              ) {
                lookAtTarget.position.x = damp(
                  lookAtTarget.position.x,
                  handActivityProps.handConsole.position.x,
                  7.0,
                  dt,
                );
                lookAtTarget.position.y = damp(
                  lookAtTarget.position.y,
                  handActivityProps.handConsole.position.y,
                  7.0,
                  dt,
                );
                lookAtTarget.position.z = damp(
                  lookAtTarget.position.z,
                  handActivityProps.handConsole.position.z,
                  7.0,
                  dt,
                );
              } else if (
                engageActivityGaze &&
                curActivity === "reading" &&
                handActivityProps &&
                propVis.handBookVisible
              ) {
                lookAtTarget.position.x = damp(
                  lookAtTarget.position.x,
                  handActivityProps.handBook.position.x + choreo.eyeOffsetX * 0.08,
                  7.0,
                  dt,
                );
                lookAtTarget.position.y = damp(
                  lookAtTarget.position.y,
                  handActivityProps.handBook.position.y + 0.01,
                  7.0,
                  dt,
                );
                lookAtTarget.position.z = damp(
                  lookAtTarget.position.z,
                  handActivityProps.handBook.position.z,
                  7.0,
                  dt,
                );
              } else {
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
          }

          // 6. Smooth seated companion camera choreography + drag orbit + gentle parallax
          const desired = computeDesiredCamera();
          const orbit = orbitTargetRef.current;
          const targetDist = Math.max(
            0.85,
            Math.min(ROOM_BOUNDS.maxCameraDist, desired.dist + orbit.zoom),
          );

          curCam.offsetX = damp(curCam.offsetX, desired.offsetX, 4.5, dt);
          curCam.targetY = damp(curCam.targetY, desired.targetY, 4.5, dt);
          curCam.dist = Math.min(ROOM_BOUNDS.maxCameraDist, damp(curCam.dist, targetDist, 5.5, dt));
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

          const clampedCam = clampCameraInsideRoom({ x: camX, y: camY, z: camZ }, footY);
          camera.position.set(clampedCam.x, clampedCam.y, clampedCam.z);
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
      if (outfitObjectUrlToRevoke) URL.revokeObjectURL(outfitObjectUrlToRevoke);
      if (disposeOutfitSkinSync) {
        disposeOutfitSkinSync();
        disposeOutfitSkinSync = null;
      }
      if (activeOutfitVrm && vrmUtilsRef) {
        try {
          vrmUtilsRef.deepDispose(activeOutfitVrm.scene);
        } catch {
          /* ignore */
        }
        activeOutfitVrm = null;
      }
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
      if (handActivityProps) {
        try {
          handActivityProps.dispose();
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
