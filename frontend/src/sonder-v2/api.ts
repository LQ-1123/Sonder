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
  ChatMessage,
  ExpressionItem,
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
