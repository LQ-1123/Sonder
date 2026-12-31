import { API_ORIGIN } from "../api";
import { emailCodeAuthEnabled } from "./authMode";
import { readSession } from "./session";
import type { Identity } from "./api";

export interface PracticeSummary {
  window_days: number;
  text_messages: number;
  voice_messages: number;
  voice_seconds: number;
  voice_minutes: number;
  practice_units: number;
  expressions_total: number;
  expressions_saved_7d: number;
  expressions_mastered: number;
}

export interface ClientBootstrap {
  profile: Record<string, unknown>;
  friends: Record<string, unknown>[];
  requests: Record<string, unknown>[];
  conversations: Array<{ friend_id: string; last_message: Record<string, unknown> | null; unread: number }>;
  expressions: Record<string, unknown>[];
  capabilities: Record<string, unknown>;
  unread_events: number;
  penpal?: {
    single_penpal_mode?: boolean;
    locked?: boolean;
    friend_id?: string | null;
    persona_id?: string | null;
    locked_at?: string | null;
  };
  practice_summary?: PracticeSummary;
}

export interface PenpalOptionsResponse {
  single_penpal_mode: boolean;
  languages: Array<{ code: string; label: string; native: string; flag: string }>;
  preset_locations: Array<{ city: string; country: string; label: string; language: string; timezone: string }>;
  timezones: Array<{ value: string; label: string }>;
  preset_personalities: string[];
  preset_occupations: string[];
  preset_interests: string[];
  voices: Array<{ voice_id: string; label: string; language: string; gender: string }>;
}

export interface PenpalDraftPayload {
  nickname: string;
  country: string;
  city: string;
  timezone?: string;
  language: string;
  personality: string;
  occupation: string;
  age?: number;
  gender?: string;
  interests?: string[];
  bio?: string;
  voice_preference?: string;
  request_id?: string;
}

export interface PenpalPreviewResponse {
  valid: boolean;
  preview: {
    nickname: string;
    country: string;
    city: string;
    timezone: string;
    timezone_inferred: boolean;
    language: string;
    personality: string;
    occupation: string;
    age: number;
    gender: string;
    interests: string[];
    bio: string;
    voice_preference: string;
    avatar_seed: string;
    avatar_style: string;
    local_time: string;
    local_period: string;
    local_activity: string;
    sample_opening: string;
    is_ai: boolean;
  };
}

export interface PenpalApiError extends Error {
  status?: number;
  field?: string;
  code?: string;
}

export type MemoryCategory = "profile" | "interest" | "weakness" | "recent_event" | "episode" | "open_loop";

export interface MemoryItem {
  id: string;
  friend_id: string;
  category: MemoryCategory;
  slot_key: string;
  content: string;
  follow_up_after: string;
  loop_status: string;
  source: "auto" | "user" | string;
  user_edited: boolean;
  created_at: string;
  updated_at: string;
}

export interface MemoryListResponse {
  friend_id: string;
  friend_name: string;
  items: MemoryItem[];
  tombstone_count: number;
}

export interface CallTicket {
  call_id: string;
  ticket: string;
  ws_path: string;
  expires_in: number;
}

export type WakePhase = "none" | "fatigued" | "insomnia";
export type ScheduleActivityKind =
  | "laptop"
  | "drawing"
  | "gaming"
  | "reading"
  | "sleep"
  | "idle";
export interface ScheduleActivitySlot {
  id?: string;
  kind: string;
  activity?: ScheduleActivityKind | string;
  title: string;
  start_at: string;
  end_at: string;
}
export interface MicroActionSnapshot {
  kind: "tea" | "relaxing";
  label: string;
  active: boolean;
}
export interface OverrideActivitySnapshot {
  activity: ScheduleActivityKind | string;
  label: string;
}
export interface ActivityPulsePayload {
  micro_action?: "tea" | "relaxing" | null;
  label?: string;
  override_activity?: ScheduleActivityKind | null;
  override_label?: string;
}
export interface SleepState {
  state: "awake" | "waiting_sleep";
  next_wake_at: string | null;
  wake_until: string | null;
  wake_phase?: WakePhase;
  wake_count?: number;
  low_willingness?: boolean;
  wake_turns?: number;
  insomnia_turns_target?: number;
  wake_started_at?: string | null;
  insomnia_recorded?: boolean;
  schedule_activity?: ScheduleActivitySlot | null;
  next_schedule_activity?: ScheduleActivitySlot | null;
  micro_action?: MicroActionSnapshot | null;
  override_activity?: OverrideActivitySnapshot | null;
}
export interface WakeFriendResponse extends SleepState {
  woken?: boolean;
  wake_event?: Record<string, unknown> | null;
  reply_failed?: boolean;
  retry_event_id?: string;
  friend_messages?: Record<string, unknown>[];
}
export const sleepHeaders = { "X-Chat-Protocol": "sleep-v1" };

export interface ClientPreferences {
  messages: boolean;
  interactions: boolean;
  sound: boolean;
  theme: "system" | "light" | "dark";
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try { response = await fetch(`${API_ORIGIN}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...sleepHeaders, ...init?.headers },
    cache: "no-store",
    signal: init?.signal ?? AbortSignal.timeout(15_000),
  }); } catch { throw new Error("连接未完成，请检查网络后重试。"); }
  if (!response.ok) {
    const message = response.status === 401 ? "账户验证已过期，请重试。" : response.status === 403 ? "当前账户无法执行此操作。" : response.status === 429 ? "操作较频繁，请稍后再试。" : "请求未完成，请稍后重试。";
    throw new Error(message);
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export const clientApi = {
  notificationCount: () => request<{unread:number}>("/api/v3/client/notification-count"),
  notifications: () => request<{items:Array<{id:string;type:string;payload:Record<string,unknown>;is_read:boolean;created_at:string}>;unread:number}>("/api/v3/client/notifications"),
  readNotifications: () => request<void>("/api/v3/client/notifications/read",{method:"POST"}),
  sleepStatus: (friendId: string) => request<SleepState>(`/api/v2/friends/${encodeURIComponent(friendId)}/status`),
  activityPulse: (friendId: string, payload: ActivityPulsePayload) =>
    request<{ ok: boolean; micro_action?: MicroActionSnapshot | null; override_activity?: OverrideActivitySnapshot | null }>(
      `/api/v2/friends/${encodeURIComponent(friendId)}/activity-pulse`,
      { method: "POST", body: JSON.stringify(payload) },
    ),
  wakeFriend: (
    friendId: string,
    payload?: { request_id?: string; retry_event_id?: string },
  ) =>
    request<WakeFriendResponse>(`/api/v2/friends/${encodeURIComponent(friendId)}/wake`, {
      method: "POST",
      body: JSON.stringify(payload ?? {}),
      signal: AbortSignal.timeout(120_000),
    }),
  telemetry: (value: { device_id: string; platform: string; app_version: string; notification_permission: string }) =>
    request<void>("/api/v3/client/telemetry", { method: "POST", body: JSON.stringify(value) }),
  latency: (value: { turn_ref: string; channel: "chat_text" | "chat_voice" | "chat_image" | "tts_click" | "call"; client_ttft_ms: number; client_total_ms: number }) =>
    request<{ ok: boolean; id?: string }>("/api/v3/client/latency", { method: "POST", body: JSON.stringify(value) }),
  reading: (session_id: string, active: boolean) => request<{ qualified: boolean; day: string }>("/api/v3/client/engagement/feed", {
    method: "POST", body: JSON.stringify({ session_id, active }), keepalive: !active,
  }),
  suggestMessage: (messageId: string) => request<{ message?: Record<string, unknown> }>(
    `/api/v2/messages/${encodeURIComponent(messageId)}/suggestion`, { method: "POST", signal: AbortSignal.timeout(35_000) },
  ),
  retryAudio: (messageId: string) => request<{ message?: Record<string, unknown> }>(
    `/api/v2/messages/${encodeURIComponent(messageId)}/audio/retry`, { method: "POST", signal: AbortSignal.timeout(35_000) },
  ),
  speakMessage: async (messageId: string): Promise<{
    message?: Record<string, unknown>;
    audio_url?: string | null;
    cache_hit?: boolean;
    adapter?: string;
    model?: string;
    voice_id?: string;
    tts_ms?: number;
  }> => {
    let response: Response;
    try {
      response = await fetch(`${API_ORIGIN}/api/v2/messages/${encodeURIComponent(messageId)}/speak`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...sleepHeaders },
        cache: "no-store",
        signal: AbortSignal.timeout(35_000),
      });
    } catch {
      throw new Error("连接未完成，请检查网络后重试。");
    }
    if (!response.ok) {
      let detail = "";
      try {
        const body = (await response.json()) as { detail?: unknown; message?: unknown };
        if (typeof body.detail === "string") detail = body.detail;
        else if (typeof body.message === "string") detail = body.message;
      } catch {
        /* ignore non-json error body */
      }
      const fallback = response.status === 401
        ? "账户验证已过期，请重试。"
        : response.status === 403
          ? "当前账户无法执行此操作。"
          : response.status === 429
            ? "操作较频繁，请稍后再试。"
            : "朗读生成失败，请稍后重试。";
      throw new Error(detail || fallback);
    }
    return (await response.json()) as {
      message?: Record<string, unknown>;
      audio_url?: string | null;
      cache_hit?: boolean;
      adapter?: string;
      model?: string;
      voice_id?: string;
      tts_ms?: number;
    };
  },
  bootstrap: () => request<ClientBootstrap>("/api/v3/client/bootstrap"),
  penpalOptions: () => request<PenpalOptionsResponse>("/api/v3/penpal/options"),
  getPenpal: () =>
    request<{ single_penpal_mode: boolean; locked: boolean; penpal: Record<string, unknown> | null }>("/api/v3/penpal"),
  previewPenpal: async (draft: PenpalDraftPayload): Promise<PenpalPreviewResponse> => {
    let response: Response;
    try {
      response = await fetch(`${API_ORIGIN}/api/v3/penpal/preview`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...sleepHeaders },
        body: JSON.stringify(draft),
        cache: "no-store",
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new Error("连接未完成，请检查网络后重试。");
    }
    if (!response.ok) {
      const err: PenpalApiError = new Error("请检查填写内容后再试。");
      err.status = response.status;
      try {
        const body = (await response.json()) as { detail?: string; field?: string; code?: string };
        if (body.detail) err.message = body.detail;
        if (body.field) err.field = body.field;
        if (body.code) err.code = body.code;
      } catch {
        /* ignore */
      }
      throw err;
    }
    return (await response.json()) as PenpalPreviewResponse;
  },
  createPenpal: async (draft: PenpalDraftPayload): Promise<{
    created: boolean;
    idempotent: boolean;
    locked: boolean;
    sleeping_on_create?: boolean;
    penpal: { friend_id: string; persona_id: string; locked_at: string; is_ai: boolean };
  }> => {
    let response: Response;
    try {
      response = await fetch(`${API_ORIGIN}/api/v3/penpal`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...sleepHeaders },
        body: JSON.stringify(draft),
        cache: "no-store",
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new Error("连接未完成，请检查网络后重试（未消耗创建机会）。");
    }
    if (!response.ok) {
      const err: PenpalApiError = new Error("创建未完成，请稍后重试。");
      err.status = response.status;
      try {
        const body = (await response.json()) as { detail?: string; field?: string; code?: string };
        if (body.detail) err.message = body.detail;
        if (body.field) err.field = body.field;
        if (body.code) err.code = body.code;
      } catch {
        /* ignore */
      }
      throw err;
    }
    return (await response.json()) as {
      created: boolean;
      idempotent: boolean;
      locked: boolean;
      sleeping_on_create?: boolean;
      penpal: { friend_id: string; persona_id: string; locked_at: string; is_ai: boolean };
    };
  },
  messages: (friendId: string, cursor?: string) => {
    const q = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
    return request<{ messages: Record<string, unknown>[]; next_cursor?: string }>(
      `/api/v2/friends/${encodeURIComponent(friendId)}/messages${q}`,
    );
  },
  createCall: (friendId: string, requestId: string, wakeAndCall = false) =>
    request<CallTicket>("/api/v3/calls", {
      method: "POST",
      signal: AbortSignal.timeout(120_000),
      body: JSON.stringify({ friend_id: friendId, request_id: requestId, wake_and_call: wakeAndCall }),
    }),
  refreshCallTicket: (callId: string, signal?: AbortSignal) =>
    request<CallTicket>(`/api/v3/calls/${encodeURIComponent(callId)}/ticket`, { method: "POST", signal }),
  endCall: (callId: string) =>
    request<void>(`/api/v3/calls/${encodeURIComponent(callId)}`, { method: "DELETE" }),
  eventTicket: () => request<CallTicket & { current_sequence: number }>("/api/v3/client/event-ticket", { method: "POST" }),
  markEventRead: async (id: string) => {
    await request<void>(`/api/v3/client/events/${encodeURIComponent(id)}/read`, { method: "PATCH" });
    nativeBridge()?.cancelNotification?.(id);
  },
  preferences: () => request<ClientPreferences>("/api/v3/client/preferences"),
  savePreferences: (value: Partial<ClientPreferences>) =>
    request<ClientPreferences>("/api/v3/client/preferences", { method: "PATCH", body: JSON.stringify(value) }),
  addExpression: (fields: { original_text: string; better_expression: string; explanation: string }) =>
    request<{ expression: Record<string, unknown> }>("/api/v2/expressions", {
      method: "POST",
      body: JSON.stringify(fields),
    }),
  listMemories: (friendId?: string) => {
    const q = friendId ? `?friend_id=${encodeURIComponent(friendId)}` : "";
    return request<MemoryListResponse>(`/api/v3/memories${q}`);
  },
  createMemory: (payload: { friend_id?: string; category: MemoryCategory; content: string; slot_key?: string }) =>
    request<{ item: MemoryItem }>("/api/v3/memories", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateMemory: (itemId: string, payload: { content: string; loop_status?: string }) =>
    request<{ item: MemoryItem }>(`/api/v3/memories/${encodeURIComponent(itemId)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  deleteMemory: (itemId: string) =>
    request<{ ok: boolean; deleted_id: string }>(`/api/v3/memories/${encodeURIComponent(itemId)}`, {
      method: "DELETE",
    }),
  registerDevice: (registration_id: string, vendor?: string) =>
    request<void>("/api/v3/client/devices", {
      method: "POST",
      body: JSON.stringify({ registration_id, platform: "android", vendor, enabled: true }),
    }),
};

/* -------------------------------------------------- 推送绑定状态（显性化） */

/**
 * 设备上报（POST /devices）的结果跟踪。
 *
 * 极光注册成功 ≠ 后端已绑定：上报失败以前被静默吞掉，用户看到「推送已注册」
 * 但管理台永远是 0 台设备。这里把最近一次结果暴露给设置卡片，失败时给出
 * 具体原因（409 抢绑 / 401 未登录 / 网络错误），并支持订阅刷新。
 */
export interface PushBindState {
  ok: boolean;
  at: number;
  registrationId: string;
  error?: string;
}

let lastBind: PushBindState | null = null;
const bindListeners = new Set<() => void>();

export function pushBindState(): PushBindState | null {
  return lastBind;
}

export function subscribePushBind(listener: () => void): () => void {
  bindListeners.add(listener);
  return () => bindListeners.delete(listener);
}

export async function registerDeviceTracked(registration_id: string, vendor?: string): Promise<boolean> {
  try {
    await clientApi.registerDevice(registration_id, vendor);
    lastBind = { ok: true, at: Date.now(), registrationId: registration_id };
  } catch (error) {
    lastBind = {
      ok: false,
      at: Date.now(),
      registrationId: registration_id,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  bindListeners.forEach((listener) => listener());
  return lastBind.ok;
}

export interface NativeCallPayload {
  apiOrigin: string;
  callId: string;
  friendId?: string;
  ticket: string;
  wsPath: string;
  friendName: string;
  userId: string;
  token?: string;
  sessionToken?: string;
}

export interface NativeNotificationStatus {
  /** Runtime notification permission (POST_NOTIFICATIONS on Android 13+). */
  permission: "granted" | "denied";
  /** NotificationManager.areNotificationsEnabled() — user can still mute the app. */
  enabled: boolean;
  channelReady: boolean;
  /** Whether this build was compiled with a usable JPush app key. */
  push: boolean;
  pushEnabled: boolean;
  pushState: "unconfigured" | "disabled" | "idle" | "registered" | string;
  registrationId?: string | null;
  /** Last observed push event, so the settings card can show a real failure. */
  lastPushStatus?: string;
  lastPushMessage?: string;
  lastPushAt?: number;
  /** JPush long-connection state (diagnostics for registration timeouts). */
  jpushConnected?: boolean;
  pushStopped?: boolean;
  /** Result of the user-triggered JPush host connectivity probe. */
  networkResult?: string;
  networkResultAt?: number;
  /** Build.MANUFACTURER, sent with device registration. */
  vendor?: string;
  sound?: boolean;
  messages?: boolean;
  interactions?: boolean;
}

export interface SpeakEasyNative {
  getAppVersion?: () => string;
  getCapabilities?: () => string;
  /** New bridge: complete light/dark ThemeSnapshot JSON. */
  getThemeSnapshot?: () => string;
  /** Legacy compatibility bridge (accent/onAccent only). */
  getTheme?: () => string;
  /** Returns true when the platform actually vibrated (native, not just JS). */
  performHaptic?: (type: string) => boolean;
  readSession?: () => string | null;
  saveSession?: (json: string) => boolean;
  clearSession?: () => void;
  getInstallationId?: () => string;
  getIdentity?: () => string;
  saveIdentity?: (json: string) => void;
  startCall?: (json: string) => void;
  callAction?: (json: string) => void;
  getCallState?: () => string;
  requestPush?: () => void;
  /** Starts the native JPush host connectivity probe (result arrives via status). */
  probePushNetwork?: () => void;
  /** {id,title,body,route}: local system notification; returns whether the OS accepted it. */
  postNotification?: (json: string) => boolean;
  getNotificationStatus?: () => string;
  requestNotificationPermission?: () => boolean;
  openNotificationSettings?: () => void;
  setPreferences?: (json: string) => void;
  playSound?: (kind: string) => void;
  cancelNotification?: (eventId: string) => void;
}

declare global {
  interface Window {
    SpeakEasyNative?: SpeakEasyNative;
  }
}

export function nativeBridge(): SpeakEasyNative | undefined {
  if (typeof window === "undefined") return undefined;
  return window.SpeakEasyNative;
}

export async function nativeClientIdentity(): Promise<Identity | null> {
  const native = nativeBridge();
  if (native?.getIdentity) {
    let capabilities: { identityMigration?: string; identityError?: string } = {};
    try { capabilities = JSON.parse(native.getCapabilities?.() || "{}"); } catch { /* old bridge */ }
    if (capabilities.identityMigration === "pending") {
      await new Promise<void>((resolve, reject) => {
        const timeout = window.setTimeout(() => {
          window.removeEventListener("speakeasy:native", listener);
          reject(new Error("Identity migration is taking longer than expected. Please reopen the app."));
        }, 20_000);
        const listener = (raw: Event) => {
          const detail = (raw as CustomEvent<{ type?: string; status?: string; error?: string }>).detail;
          if (detail.type !== "identity" || detail.status === "pending") return;
          window.clearTimeout(timeout);
          window.removeEventListener("speakeasy:native", listener);
          if (detail.status === "failed") reject(new Error(detail.error || "Your existing identity could not be restored. Please retry."));
          else resolve();
        };
        window.addEventListener("speakeasy:native", listener);
      });
    } else if (capabilities.identityMigration === "failed") {
      throw new Error(capabilities.identityError || "Your existing identity could not be restored. Please retry.");
    }
    try {
      const value = native.getIdentity();
      if (value && value !== "null") {
        const identity = JSON.parse(value) as Identity;
        if (identity?.user_id && identity.token) return identity;
      }
    } catch { /* use the web identity */ }
  }
  return null;
}

export async function currentClientIdentity(): Promise<Identity | null> {
  if (emailCodeAuthEnabled()) {
    const session = readSession();
    return session ? { user_id: session.user_id, token: session.token } : null;
  }
  const native = await nativeClientIdentity();
  if (native) return native;
  const { ensureIdentity } = await import("./api");
  return ensureIdentity();
}

export function websocketUrl(path: string): string {
  const url = new URL(path, API_ORIGIN || window.location.origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}
