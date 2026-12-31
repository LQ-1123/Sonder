export type VrmPresetId = "vita" | "male_casual" | "shino" | "victoria" | "custom";
export type VrmOutfitPresetId = "default" | VrmPresetId;
export type VrmAccessoryId = "none" | "round_glasses" | "square_glasses" | "headphones";
export type VrmMoodState =
  | "idle"
  | "thinking"
  | "texting"
  | "speaking"
  | "sleeping"
  | "woken"
  | "drowsy"
  | "poked";
export type DaylightPhase = "dawn" | "day" | "dusk" | "night";
export type WeatherCondition = "clear" | "cloudy" | "rain" | "storm" | "snow" | "fog";
export type VrmStageMode = "desk" | "panorama" | "call" | "studio";
export type DeskActivityId = "laptop" | "drawing" | "gaming" | "reading" | "sleep" | "idle";
export type MicroActionId = "none" | "tea" | "relaxing";
export type MicroActionTrigger = { kind: Exclude<MicroActionId, "none">; seq: number };

export interface VrmAppearanceConfig {
  presetId: VrmPresetId;
  hairTint: string;
  outfitTint: string;
  accessory: VrmAccessoryId;
  customFileName?: string;
  /** Optional hot-swapped outfit VRM preset (`default` wears base avatar's native clothes). */
  outfitPresetId?: VrmOutfitPresetId;
  customOutfitFileName?: string;
}

export interface VrmOutfitPresetMeta {
  id: Exclude<VrmOutfitPresetId, "custom">;
  label: string;
  subtitle: string;
  url?: string;
}

export const VRM_OUTFIT_PRESETS: VrmOutfitPresetMeta[] = [
  { id: "default", label: "原装穿搭", subtitle: "角色自带服装" },
  { id: "shino", label: "学院马甲裙", subtitle: "Shino 套装", url: "/vrm/shino.vrm" },
  { id: "victoria", label: "长袖优雅风衣", subtitle: "Victoria 套装", url: "/vrm/victoria.vrm" },
  { id: "vita", label: "清爽休闲外套", subtitle: "Vita 套装", url: "/vrm/vita.vrm" },
  { id: "male_casual", label: "连帽卫衣", subtitle: "Kai 套装", url: "/vrm/male_casual.vrm" },
];

export function resolveOutfitPresetUrl(outfitPresetId?: VrmOutfitPresetId): string | null {
  if (!outfitPresetId || outfitPresetId === "default" || outfitPresetId === "custom") {
    return null;
  }
  const found = VRM_OUTFIT_PRESETS.find((p) => p.id === outfitPresetId);
  return found?.url ?? null;
}

export interface VrmPresetMeta {
  id: Exclude<VrmPresetId, "custom">;
  label: string;
  subtitle: string;
  genderHint: "male" | "female";
  url: string;
  swatchColor: string;
}

export const VRM_PRESETS: VrmPresetMeta[] = [
  {
    id: "vita",
    label: "Vita",
    subtitle: "清爽少年感",
    genderHint: "male",
    url: "/vrm/vita.vrm",
    swatchColor: "#5b6d82",
  },
  {
    id: "male_casual",
    label: "Kai",
    subtitle: "都市松弛男",
    genderHint: "male",
    url: "/vrm/male_casual.vrm",
    swatchColor: "#6e5a49",
  },
  {
    id: "shino",
    label: "Shino",
    subtitle: "温柔知性女",
    genderHint: "female",
    url: "/vrm/shino.vrm",
    swatchColor: "#8f6556",
  },
  {
    id: "victoria",
    label: "Victoria",
    subtitle: "优雅文艺女",
    genderHint: "female",
    url: "/vrm/victoria.vrm",
    swatchColor: "#70596e",
  },
];

export interface ColorSwatch {
  label: string;
  value: string;
  preview: string;
}

export const HAIR_TINT_SWATCHES: ColorSwatch[] = [
  { label: "原色", value: "", preview: "linear-gradient(135deg, #d8cfc3, #8f8477)" },
  { label: "深栗", value: "#4A3224", preview: "#4A3224" },
  { label: "暖棕", value: "#7C5238", preview: "#7C5238" },
  { label: "浅金", value: "#C9A875", preview: "#C9A875" },
  { label: "雾灰", value: "#7A7F8A", preview: "#7A7F8A" },
  { label: "乌黑", value: "#26262A", preview: "#26262A" },
  { label: "酒红", value: "#6E2F36", preview: "#6E2F36" },
];

export const OUTFIT_TINT_SWATCHES: ColorSwatch[] = [
  { label: "原色", value: "", preview: "linear-gradient(135deg, #e2dcd2, #9e968b)" },
  { label: "燕麦米", value: "#DDD4C6", preview: "#DDD4C6" },
  { label: "陶土棕", value: "#B86344", preview: "#B86344" },
  { label: "森林绿", value: "#3E5C4E", preview: "#3E5C4E" },
  { label: "雾霾蓝", value: "#4B647A", preview: "#4B647A" },
  { label: "炭黑", value: "#2C2B2E", preview: "#2C2B2E" },
];

export const ACCESSORY_OPTIONS: Array<{ id: VrmAccessoryId; label: string }> = [
  { id: "none", label: "无配饰" },
  { id: "round_glasses", label: "圆框眼镜" },
  { id: "square_glasses", label: "方框眼镜" },
  { id: "headphones", label: "头戴耳机" },
];

export function resolvePresetUrl(presetId: VrmPresetId): string {
  const found = VRM_PRESETS.find((p) => p.id === presetId);
  return found ? found.url : VRM_PRESETS[0].url;
}

export function resolveDaylightPhase(
  timezone?: string,
  isSleeping?: boolean,
  now: Date = new Date(),
): { phase: DaylightPhase; hour: number; label: string } {
  let hour = now.getHours();
  if (timezone) {
    try {
      const formatted = new Intl.DateTimeFormat("en-US", {
        timeZone: timezone,
        hour: "numeric",
        hourCycle: "h23",
      }).format(now);
      const parsed = Number.parseInt(formatted, 10);
      if (Number.isFinite(parsed)) {
        hour = ((parsed % 24) + 24) % 24;
      }
    } catch {
      /* fallback to local hour */
    }
  }

  if (isSleeping) {
    return { phase: "night", hour, label: "深夜睡眠中" };
  }
  if (hour >= 5 && hour <= 8) {
    return { phase: "dawn", hour, label: "清晨" };
  }
  if (hour >= 9 && hour <= 16) {
    return { phase: "day", hour, label: "白昼" };
  }
  if (hour >= 17 && hour <= 20) {
    return { phase: "dusk", hour, label: "傍晚" };
  }
  return { phase: "night", hour, label: "夜间" };
}

function stableHash(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

export function defaultAppearanceForFriend(friend: {
  id: string;
  gender?: string;
}): VrmAppearanceConfig {
  const g = (friend.gender || "").trim().toLowerCase();
  const h = stableHash(friend.id || "penpal");
  let presetId: Exclude<VrmPresetId, "custom">;
  if (g === "male" || g === "m" || g === "男") {
    presetId = h % 2 === 0 ? "vita" : "male_casual";
  } else if (g === "female" || g === "f" || g === "女") {
    presetId = h % 2 === 0 ? "shino" : "victoria";
  } else {
    presetId = VRM_PRESETS[h % VRM_PRESETS.length].id;
  }
  return {
    presetId,
    hairTint: "",
    outfitTint: "",
    accessory: "none",
  };
}

export interface ResolveVrmMoodInput {
  speaking: boolean;
  callSpeaking: boolean;
  isWoken: boolean;
  texting: boolean;
  previewTexting: boolean;
  callThinking: boolean;
  isSleeping: boolean;
  isCallFullScreen: boolean;
  isPoked: boolean;
  isGlanceSmile: boolean;
  thinking: boolean;
  wakePhase?: "none" | "fatigued" | "insomnia";
  lowWillingness?: boolean;
}

export function resolveVrmMood(input: ResolveVrmMoodInput): VrmMoodState {
  if (input.speaking || input.callSpeaking) return "speaking";
  if (input.isWoken) return "woken";
  if (input.texting || input.previewTexting || input.callThinking) return "texting";
  if (input.isSleeping && !input.isCallFullScreen) {
    return input.isPoked ? "poked" : "sleeping";
  }
  if (input.isPoked) return "poked";
  if (input.wakePhase === "fatigued") return "drowsy";
  // Insomnia returns 3D to normal idle/thinking even when low_willingness is true.
  if (input.wakePhase === "insomnia") return input.thinking ? "thinking" : "idle";
  if (input.lowWillingness) return "drowsy";
  if (input.isGlanceSmile) return "poked";
  if (input.thinking) return "thinking";
  return "idle";
}

export function computeWakeExpiryDelayMs(
  state: { state: string; wake_until: string | null } | null | undefined,
  nowMs = Date.now(),
): number | null {
  if (!state || state.state !== "awake" || !state.wake_until) return null;
  const targetMs = Date.parse(state.wake_until);
  if (!Number.isFinite(targetMs)) return null;
  return Math.max(50, targetMs + 350 - nowMs);
}

export function computeScheduleRefreshDelayMs(
  endAtIso: string | null | undefined,
  nowMs = Date.now(),
): number | null {
  if (!endAtIso) return null;
  const targetMs = Date.parse(endAtIso);
  if (!Number.isFinite(targetMs)) return null;
  return Math.max(50, targetMs - nowMs + 500);
}
