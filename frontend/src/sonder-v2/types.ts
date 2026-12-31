import type {
  ActivityPulsePayload,
  MemoryCategory,
  MemoryItem,
  MicroActionSnapshot,
  OverrideActivitySnapshot,
  ScheduleActivitySlot,
  SleepState,
} from "../w4/v3/clientApi";
import type { DaylightPhase, WeatherCondition } from "./vrm/types";

export type HeroGender = "female" | "male";
export type BufferedReplyMode = "normal" | "incomplete_timeout";

export interface LocalWeatherSnapshot {
  condition: WeatherCondition;
  label_zh: string;
  temp_c: number | null;
  daylight_phase: DaylightPhase;
  beijing_time: string;
  source: "moji" | "amap" | "open_meteo" | "fallback";
}

export interface BufferEvalResponse {
  status: "complete" | "incomplete";
  pending_ids: string[];
  combined_text: string;
  wait_seconds: number;
  judge: "rule" | "llm" | "fallback";
}

export type { DaylightPhase, WeatherCondition };

export type WorkbenchTab = "memories" | "expressions" | "dossier";
export type MobileTab = "chat" | WorkbenchTab;
export type PhoneAppTab = MobileTab;
export type ThemeMode = "system" | "light" | "dark";

export interface PenpalLockState {
  singlePenpalMode: boolean;
  locked: boolean;
  friendId: string | null;
  personaId: string | null;
  lockedAt: string | null;
}

export interface PenpalFriend {
  id: string;
  personaId?: string;
  name: string;
  gender: string;
  avatar: string;
  city: string;
  country: string;
  flag: string;
  language: string;
  languageLabel: string;
  timezone: string;
  localTime: string;
  localPeriod: string;
  localActivity: string;
  occupation: string;
  age: number;
  bio: string;
  personality?: string;
  interests?: string[];
  quirks: string[];
  turns: number;
  online: boolean;
  voiceLabel: string;
}

export interface MessageSuggestion {
  better: string;
  why: string;
  tag: "地道" | "自然" | "礼貌" | "语法";
  saved?: boolean;
}

export interface ChatMessage {
  id: string;
  clientId?: string;
  friendId: string;
  from: "me" | "friend" | "system";
  kind: "text" | "voice" | "image" | "call" | "system";
  text: string;
  time: string;
  durationMs?: number;
  audio?: string;
  image?: string;
  suggestion?: MessageSuggestion;
  sending?: boolean;
  failed?: boolean;
  failReason?: string;
  streaming?: boolean;
  speakState?: "idle" | "loading" | "playing" | "error";
  speakError?: string;
  translation?: string;
  translationOpen?: boolean;
  translationLoading?: boolean;
  suggestionLoading?: boolean;
}

export interface ExpressionItem {
  id: string;
  original: string;
  better: string;
  why: string;
  sourceFriendId: string;
  createdAt: string;
  status: "learning" | "mastered";
  mastery: number;
}

export interface PracticeSummary {
  windowDays: number;
  textMessages: number;
  voiceMessages: number;
  voiceSeconds: number;
  voiceMinutes: number;
  practiceUnits: number;
  expressionsTotal: number;
  expressionsSaved7d: number;
  expressionsMastered: number;
}

export interface MemoryCategoryMeta {
  key: MemoryCategory | "all";
  label: string;
}

export const MEMORY_CATEGORIES: MemoryCategoryMeta[] = [
  { key: "all", label: "全部" },
  { key: "profile", label: "基本情况" },
  { key: "interest", label: "兴趣爱好" },
  { key: "recent_event", label: "近期动态" },
  { key: "episode", label: "共同经历" },
  { key: "open_loop", label: "待跟进" },
  { key: "weakness", label: "语言薄弱点" },
];

export const MEMORY_CATEGORY_LABEL: Record<string, string> = {
  profile: "基本情况",
  interest: "兴趣爱好",
  recent_event: "近期动态",
  episode: "共同经历",
  open_loop: "待跟进",
  weakness: "语言薄弱点",
};

export function formatLocalClock(timezone?: string, fallback?: string): string {
  if (timezone) {
    try {
      return new Intl.DateTimeFormat("zh-CN", {
        timeZone: timezone,
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).format(new Date());
    } catch {
      /* invalid IANA zone falls back */
    }
  }
  return fallback || "";
}

export function formatMessageClock(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function formatDayLabel(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return "今天";
  const yest = new Date(now);
  yest.setDate(now.getDate() - 1);
  if (d.toDateString() === yest.toDateString()) return "昨天";
  const sameYear = d.getFullYear() === now.getFullYear();
  return d.toLocaleDateString("zh-CN", {
    ...(sameYear ? {} : { year: "numeric" }),
    month: "long",
    day: "numeric",
  });
}

export function formatDurationSeconds(ms?: number): string {
  const sec = Math.max(1, Math.round((ms ?? 0) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export type {
  ActivityPulsePayload,
  MemoryCategory,
  MemoryItem,
  MicroActionSnapshot,
  OverrideActivitySnapshot,
  ScheduleActivitySlot,
  SleepState,
};
