import {
  addExpression as apiAddExpression,
  deleteExpressionOnServer,
  fetchMessages,
  loadExpressions,
  mapClientBootstrap,
  mapMessage,
  markThreadRead,
  mediaUrl,
  patchExpression,
  sendTextStream,
  sendVoiceBlob,
  translate as apiTranslate,
  uploadChatImage,
  VoiceSendError,
} from "../w4/api";
import { fetchPersona, type PersonaProfile } from "../w4/v3/api";
import {
  clientApi,
  type ActivityPulsePayload,
  type ClientPreferences,
  type MemoryCategory,
  type MemoryListResponse,
  type PenpalDraftPayload,
  type PenpalOptionsResponse,
  type PenpalPreviewResponse,
  type SleepState,
} from "../w4/v3/clientApi";
import type { Message as LegacyMessage } from "../w4/model";
import type {
  BufferEvalResponse,
  BufferedReplyMode,
  ChatMessage,
  ExpressionItem,
  HeroGender,
  LocalWeatherSnapshot,
  PenpalFriend,
  PenpalLockState,
  PracticeSummary,
  ThemeMode,
} from "./types";

function toChatMessage(m: LegacyMessage): ChatMessage | null {
  if (m.kind === "ad") return null;
  return {
    id: m.id,
    clientId: m.clientId,
    friendId: m.friendId,
    from: m.from,
    kind: m.kind,
    text: m.text,
    time: m.time,
    durationMs: m.durationMs,
    audio: m.audio,
    image: m.image,
    suggestion: m.suggestion
      ? {
          better: m.suggestion.better,
          why: m.suggestion.why,
          tag: m.suggestion.tag,
          saved: m.suggestion.saved,
        }
      : undefined,
  };
}

export interface BootstrapPayload {
  penpal: PenpalLockState;
  friend: PenpalFriend | null;
  expressions: ExpressionItem[];
  practiceSummary: PracticeSummary | null;
}

export async function loadBootstrap(): Promise<BootstrapPayload> {
  const boot = await clientApi.bootstrap();
  const snap = mapClientBootstrap(boot);
  const rawFriends = (boot.friends ?? []) as Array<Record<string, unknown>>;
  const penpal: PenpalLockState = snap.penpal ?? {
    singlePenpalMode: true,
    locked: snap.friends.length > 0,
    friendId: snap.friends[0]?.id ?? null,
    personaId: snap.friends[0]?.personaId ?? null,
    lockedAt: null,
  };

  const targetFriend =
    (penpal.friendId ? snap.friends.find((f) => f.id === penpal.friendId) : undefined) ??
    snap.friends[0] ??
    null;

  let friend: PenpalFriend | null = null;
  if (targetFriend) {
    const rawMatch = rawFriends.find((r) => String(r.id ?? r.friend_id ?? "") === targetFriend.id);
    const rawInterests = rawMatch?.interests;
    friend = {
      id: targetFriend.id,
      personaId: targetFriend.personaId ?? penpal.personaId ?? undefined,
      name: targetFriend.name,
      gender: targetFriend.gender ?? "",
      avatar: targetFriend.avatar,
      city: targetFriend.city,
      country: targetFriend.country,
      flag: targetFriend.flag,
      language: targetFriend.language,
      languageLabel: targetFriend.languageLabel,
      timezone: targetFriend.timezone,
      localTime: targetFriend.localTime,
      localPeriod: targetFriend.localPeriod,
      localActivity: targetFriend.localActivity,
      occupation: targetFriend.occupation,
      age: targetFriend.age,
      bio: targetFriend.bio,
      personality: rawMatch?.personality ? String(rawMatch.personality) : undefined,
      interests: Array.isArray(rawInterests)
        ? rawInterests.map((item) => String(item)).filter(Boolean)
        : undefined,
      quirks: targetFriend.quirks,
      turns: targetFriend.turns,
      online: Boolean(targetFriend.online),
      voiceLabel: targetFriend.voiceLabel,
    };
  }

  const expressions: ExpressionItem[] = snap.expressions.map((e) => ({
    id: e.id,
    original: e.original,
    better: e.better,
    why: e.why,
    sourceFriendId: e.sourceFriendId,
    createdAt: e.createdAt,
    status: e.status,
    mastery: e.mastery,
  }));

  const rawPractice = boot.practice_summary;
  const practiceSummary: PracticeSummary | null = rawPractice
    ? {
        windowDays: Number(rawPractice.window_days ?? 7),
        textMessages: Number(rawPractice.text_messages ?? 0),
        voiceMessages: Number(rawPractice.voice_messages ?? 0),
        voiceSeconds: Number(rawPractice.voice_seconds ?? 0),
        voiceMinutes: Number(rawPractice.voice_minutes ?? 0),
        practiceUnits: Number(rawPractice.practice_units ?? 0),
        expressionsTotal: Number(rawPractice.expressions_total ?? expressions.length),
        expressionsSaved7d: Number(rawPractice.expressions_saved_7d ?? 0),
        expressionsMastered: Number(rawPractice.expressions_mastered ?? 0),
      }
    : null;

  return { penpal, friend, expressions, practiceSummary };
}

export async function loadThreadMessages(
  friendId: string,
  before?: string,
): Promise<ChatMessage[]> {
  const list = await fetchMessages(friendId, before);
  if (!list) throw new Error("聊天记录加载失败，请重试");
  if (!before) {
    void markThreadRead(friendId).catch(() => undefined);
  }
  return list.map(toChatMessage).filter((m): m is ChatMessage => m !== null);
}

export interface StreamTextResult {
  messages: ChatMessage[];
  ttftMs: number;
  totalMs: number;
}

export async function streamChatText(
  friendId: string,
  text: string,
  clientMessageId: string,
  callbacks: {
    onUserMessage?: (msg: ChatMessage) => void;
    onDelta?: (delta: string) => void;
  },
): Promise<StreamTextResult> {
  const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
  let ttftMs = 0;

  const returned = await sendTextStream(friendId, text, clientMessageId, {
    onUserMessage: (legacyMsg) => {
      const mapped = toChatMessage(legacyMsg);
      if (mapped) callbacks.onUserMessage?.(mapped);
    },
    onDelta: (delta) => {
      if (!ttftMs) {
        const now = typeof performance !== "undefined" ? performance.now() : Date.now();
        ttftMs = Math.max(1, Math.round(now - startedAt));
      }
      callbacks.onDelta?.(delta);
    },
  });

  if (!returned) {
    throw new Error("发送失败，请稍后重试");
  }

  const finishedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
  const totalMs = Math.max(1, Math.round(finishedAt - startedAt));
  if (!ttftMs) ttftMs = totalMs;

  void clientApi
    .latency({
      turn_ref: clientMessageId,
      channel: "chat_text",
      client_ttft_ms: ttftMs,
      client_total_ms: totalMs,
    })
    .catch(() => undefined);

  return {
    messages: returned.map(toChatMessage).filter((m): m is ChatMessage => m !== null),
    ttftMs,
    totalMs,
  };
}

export async function sendVoiceMessage(
  friendId: string,
  blob: Blob,
  durationMs: number,
  clientMessageId: string,
): Promise<ChatMessage[]> {
  try {
    const result = await sendVoiceBlob(friendId, blob, durationMs, clientMessageId);
    if (!result) throw new Error("语音发送失败，请重试");
    return result.map(toChatMessage).filter((m): m is ChatMessage => m !== null);
  } catch (err) {
    if (err instanceof VoiceSendError) throw err;
    throw new Error(err instanceof Error ? err.message : "语音发送失败，请重试");
  }
}

export async function sendImageMessage(
  friendId: string,
  file: File,
): Promise<ChatMessage[]> {
  const ok = await uploadChatImage(friendId, file);
  if (!ok) throw new Error("图片发送失败，请重试");
  return loadThreadMessages(friendId);
}

/**
 * F2 strictly on-demand click-to-speak.
 * Never prefetches or auto-synthesizes; reports client latency for F1.
 */
export async function speakMessageOnDemand(
  messageId: string,
  friendId: string,
): Promise<{ message: ChatMessage | null; audioUrl: string }> {
  const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
  const result = await clientApi.speakMessage(messageId);
  const finishedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
  const elapsedMs = Math.max(1, Math.round(finishedAt - startedAt));

  const mappedLegacy = result.message ? mapMessage(result.message, friendId) : null;
  const mapped = mappedLegacy ? toChatMessage(mappedLegacy) : null;
  const audioUrl = mapped?.audio ?? mediaUrl(result.audio_url ?? undefined) ?? "";

  if (!audioUrl) {
    throw new Error("未获取到朗读音频，请稍后重试");
  }

  void clientApi
    .latency({
      turn_ref: messageId,
      channel: "tts_click",
      client_ttft_ms: elapsedMs,
      client_total_ms: elapsedMs,
    })
    .catch(() => undefined);

  return { message: mapped, audioUrl };
}

export async function translateMessageText(
  text: string,
  friendId: string,
): Promise<string> {
  const translated = await apiTranslate(text, friendId, "zh");
  if (!translated) throw new Error("翻译暂不可用，请稍后重试");
  return translated;
}

export async function requestPolishSuggestion(
  messageId: string,
  friendId: string,
): Promise<ChatMessage | null> {
  const result = await clientApi.suggestMessage(messageId);
  const legacy = result.message ? mapMessage(result.message, friendId) : null;
  return legacy ? toChatMessage(legacy) : null;
}

export async function fetchSleepStatus(friendId: string): Promise<SleepState> {
  return clientApi.sleepStatus(friendId);
}

export async function sendActivityPulse(
  friendId: string,
  payload: ActivityPulsePayload,
): Promise<void> {
  try {
    await clientApi.activityPulse(friendId, payload);
  } catch {
    /* ignore transient activity pulse errors so UX is never disrupted */
  }
}

export interface WakePenpalResult {
  sleepState: SleepState;
  woken: boolean;
  replyFailed: boolean;
  retryEventId: string;
  friendMessages: ChatMessage[];
}

export async function wakePenpal(
  friendId: string,
  opts?: { requestId?: string; retryEventId?: string },
): Promise<WakePenpalResult> {
  const payload: { request_id?: string; retry_event_id?: string } = {};
  if (opts?.requestId) payload.request_id = opts.requestId;
  if (opts?.retryEventId) payload.retry_event_id = opts.retryEventId;
  const res = await clientApi.wakeFriend(friendId, payload);
  const rawMsgs = Array.isArray(res.friend_messages) ? res.friend_messages : [];
  const friendMessages = rawMsgs
    .map((raw) => mapMessage(raw, friendId))
    .filter((m): m is LegacyMessage => m !== null)
    .map(toChatMessage)
    .filter((m): m is ChatMessage => m !== null);
  return {
    sleepState: {
      state: res.state,
      next_wake_at: res.next_wake_at ?? null,
      wake_until: res.wake_until ?? null,
      ...(res.wake_phase !== undefined ? { wake_phase: res.wake_phase } : {}),
      ...(res.wake_count !== undefined ? { wake_count: res.wake_count } : {}),
      ...(res.low_willingness !== undefined ? { low_willingness: res.low_willingness } : {}),
      ...(res.wake_turns !== undefined ? { wake_turns: res.wake_turns } : {}),
      ...(res.insomnia_turns_target !== undefined ? { insomnia_turns_target: res.insomnia_turns_target } : {}),
      ...(res.wake_started_at !== undefined ? { wake_started_at: res.wake_started_at } : {}),
      ...(res.insomnia_recorded !== undefined ? { insomnia_recorded: res.insomnia_recorded } : {}),
    },
    woken: Boolean(res.woken),
    replyFailed: Boolean(res.reply_failed),
    retryEventId: String(res.retry_event_id ?? ""),
    friendMessages,
  };
}

export async function loadPenpalProfile(personaId: string): Promise<PersonaProfile> {
  return fetchPersona(personaId);
}

export const penpalStudioApi = {
  options: (): Promise<PenpalOptionsResponse> => clientApi.penpalOptions(),
  preview: (draft: PenpalDraftPayload): Promise<PenpalPreviewResponse> =>
    clientApi.previewPenpal(draft),
  create: (draft: PenpalDraftPayload) => clientApi.createPenpal(draft),
};

export const memoryApi = {
  list: (friendId?: string): Promise<MemoryListResponse> => clientApi.listMemories(friendId),
  create: (payload: {
    friend_id?: string;
    category: MemoryCategory;
    content: string;
    slot_key?: string;
  }) => clientApi.createMemory(payload),
  update: (itemId: string, payload: { content: string; loop_status?: string }) =>
    clientApi.updateMemory(itemId, payload),
  remove: (itemId: string) => clientApi.deleteMemory(itemId),
};

export const expressionApi = {
  list: async (): Promise<ExpressionItem[]> => {
    const items = await loadExpressions();
    return (items ?? []).map((e) => ({
      id: e.id,
      original: e.original,
      better: e.better,
      why: e.why,
      sourceFriendId: e.sourceFriendId,
      createdAt: e.createdAt,
      status: e.status,
      mastery: e.mastery,
    }));
  },
  add: async (better: string, original = "", why = ""): Promise<ExpressionItem> => {
    const created = await apiAddExpression(better, original, why);
    if (!created) throw new Error("收藏表达失败，请重试");
    return {
      id: created.id,
      original: created.original,
      better: created.better,
      why: created.why,
      sourceFriendId: created.sourceFriendId,
      createdAt: created.createdAt,
      status: created.status,
      mastery: created.mastery,
    };
  },
  toggleMastered: async (item: ExpressionItem): Promise<ExpressionItem> => {
    const nextStatus = item.status === "mastered" ? "learning" : "mastered";
    const nextMastery = nextStatus === "mastered" ? 3 : 1;
    await patchExpression(item.id, { status: nextStatus, mastery_count: nextMastery });
    return { ...item, status: nextStatus, mastery: nextMastery };
  },
  remove: async (id: string): Promise<void> => {
    await deleteExpressionOnServer(id);
  },
};

// ---------------------------------------------------------------------------
// Stage 1: Dual-Hero Quick-Start, Local Weather & WeChat-Style Message Buffer
// ---------------------------------------------------------------------------

export interface QuickStartHeroResult {
  created: boolean;
  idempotent: boolean;
  locked: boolean;
  hero: {
    name: string;
    gender: HeroGender;
    vrm_preset: "shino" | "male_casual";
    archetype_id: string;
  };
  penpal: {
    friend_id: string;
    persona_id: string;
    locked_at?: string;
  } | null;
}

export async function quickStartHero(
  gender: HeroGender,
  requestId?: string,
): Promise<QuickStartHeroResult> {
  const res = await fetch("/api/v3/penpal/quick-start", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ gender, request_id: requestId ?? "" }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(String(err.detail || "开启初见失败，请重试"));
  }
  return res.json();
}

export async function previewHeroVoice(
  gender: HeroGender,
): Promise<{ audio_url: string | null; fallback: boolean; sample_text: string }> {
  try {
    const res = await fetch("/api/v3/penpal/preview-voice", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ gender }),
    });
    if (!res.ok) {
      return { audio_url: null, fallback: true, sample_text: "你好，刚刚这边好像接通了。" };
    }
    return res.json();
  } catch {
    return { audio_url: null, fallback: true, sample_text: "你好，刚刚这边好像接通了。" };
  }
}

export async function resetCompanion(): Promise<{ reset: boolean; had_penpal: boolean }> {
  const res = await fetch("/api/v3/penpal/reset", { method: "POST" });
  if (!res.ok) {
    throw new Error("重置失败，请稍后重试");
  }
  return res.json();
}

function buildFallbackWeather(): LocalWeatherSnapshot {
  let hhmm = "12:00";
  let hour = 12;
  try {
    const parts = new Intl.DateTimeFormat("zh-CN", {
      timeZone: "Asia/Shanghai",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date());
    const h = parts.find((p) => p.type === "hour")?.value ?? "12";
    const m = parts.find((p) => p.type === "minute")?.value ?? "00";
    hhmm = `${h}:${m}`;
    hour = Number(h) || 12;
  } catch {
    /* keep default */
  }
  const daylight_phase: LocalWeatherSnapshot["daylight_phase"] =
    hour >= 5 && hour <= 7
      ? "dawn"
      : hour >= 8 && hour <= 16
        ? "day"
        : hour >= 17 && hour <= 18
          ? "dusk"
          : "night";
  return {
    condition: "cloudy",
    label_zh: "多云",
    temp_c: null,
    daylight_phase,
    beijing_time: hhmm,
    source: "fallback",
  };
}

export async function fetchLocalWeather(coords?: {
  lat: number;
  lon: number;
}): Promise<LocalWeatherSnapshot> {
  try {
    const qs = coords
      ? `?lat=${encodeURIComponent(String(coords.lat))}&lon=${encodeURIComponent(String(coords.lon))}`
      : "";
    const res = await fetch(`/api/v3/world/local-weather${qs}`);
    if (!res.ok) return buildFallbackWeather();
    return (await res.json()) as LocalWeatherSnapshot;
  } catch {
    return buildFallbackWeather();
  }
}

export async function enqueueChatBubble(
  friendId: string,
  text: string,
  clientMessageId: string,
): Promise<{ message: ChatMessage; inserted: boolean }> {
  const res = await fetch(`/api/v3/chat/${encodeURIComponent(friendId)}/enqueue`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, client_message_id: clientMessageId }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(String(err.detail || "消息发送失败"));
  }
  const data = await res.json();
  const mappedLegacy = data.message ? mapMessage(data.message, friendId) : null;
  const mapped = mappedLegacy ? toChatMessage(mappedLegacy) : null;
  if (!mapped) throw new Error("消息格式异常");
  return { message: mapped, inserted: Boolean(data.inserted) };
}

export async function evaluateChatBuffer(
  friendId: string,
  messageIds?: string[],
): Promise<BufferEvalResponse> {
  const res = await fetch(`/api/v3/chat/${encodeURIComponent(friendId)}/evaluate-buffer`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(messageIds ? { message_ids: messageIds } : {}),
  });
  if (!res.ok) {
    return {
      status: "complete",
      pending_ids: messageIds ?? [],
      combined_text: "",
      wait_seconds: 60,
      judge: "fallback",
    };
  }
  return res.json();
}

export async function streamBufferedReply(
  friendId: string,
  params: {
    bufferedMessageIds: string[];
    mode: BufferedReplyMode;
    clientReplyId?: string;
    signal?: AbortSignal;
  },
  callbacks: {
    onDelta?: (delta: string) => void;
  },
): Promise<{ messages: ChatMessage[]; totalTurns?: number }> {
  const res = await fetch(`/api/v3/chat/${encodeURIComponent(friendId)}/reply/stream`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: params.signal,
    body: JSON.stringify({
      buffered_message_ids: params.bufferedMessageIds,
      mode: params.mode,
      client_reply_id: params.clientReplyId ?? "",
    }),
  });
  if (!res.ok || !res.body) {
    throw new Error("回复生成失败，请重试");
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let messages: ChatMessage[] = [];
  let totalTurns: number | undefined;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (ev.type === "delta" && typeof ev.text === "string") {
        callbacks.onDelta?.(ev.text);
      } else if (ev.type === "error") {
        throw new Error(String(ev.detail || "回复生成失败"));
      } else if (ev.type === "done") {
        const rawFriendMsgs = Array.isArray(ev.friend_messages) ? ev.friend_messages : [];
        messages = rawFriendMsgs
          .map((raw) => mapMessage(raw as Record<string, unknown>, friendId))
          .filter((m): m is LegacyMessage => m !== null)
          .map(toChatMessage)
          .filter((m): m is ChatMessage => m !== null);
        if (typeof ev.total_turns === "number") totalTurns = ev.total_turns;
      }
    }
  }
  return { messages, totalTurns };
}

const THEME_SETTINGS_KEY = "se.theme.settings.v2";

export function readStoredThemeMode(): ThemeMode {
  if (typeof window === "undefined") return "system";
  try {
    const parsed = JSON.parse(window.localStorage.getItem(THEME_SETTINGS_KEY) || "{}") as {
      preference?: string;
    };
    if (parsed.preference === "light" || parsed.preference === "dark" || parsed.preference === "system") {
      return parsed.preference;
    }
  } catch {
    /* ignore */
  }
  return "system";
}

export function applyThemePreference(mode: ThemeMode, persistRemote = true): void {
  if (typeof window === "undefined") return;
  const prefersDark =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches;
  const resolved = mode === "dark" || (mode === "system" && prefersDark) ? "dark" : "light";
  document.documentElement.dataset.theme = resolved;
  try {
    const existing = JSON.parse(window.localStorage.getItem(THEME_SETTINGS_KEY) || "{}") as Record<
      string,
      unknown
    >;
    window.localStorage.setItem(
      THEME_SETTINGS_KEY,
      JSON.stringify({ ...existing, preference: mode }),
    );
  } catch {
    /* ignore */
  }
  if (persistRemote) {
    void clientApi.savePreferences({ theme: mode } as Partial<ClientPreferences>).catch(() => undefined);
  }
}
