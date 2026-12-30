"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  BellRing,
  BookmarkCheck,
  BookmarkPlus,
  Brain,
  ChevronDown,
  ChevronUp,
  EyeOff,
  Image as ImageIcon,
  Languages,
  Mic,
  Moon,
  PanelRightClose,
  PanelRightOpen,
  Phone,
  Play,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Square,
  Sun,
  Volume2,
  X,
} from "lucide-react";

import { onAudioStart, stopAudio } from "../w4/audioBus";
import type { PersonaProfile } from "../w4/v3/api";
import { callSession } from "../w4/v3/callSession";
import {
  fetchSleepStatus,
  loadThreadMessages,
  requestPolishSuggestion,
  sendImageMessage,
  sendVoiceMessage,
  speakMessageOnDemand,
  streamChatText,
  translateMessageText,
  wakePenpal,
} from "./api";
import {
  formatDayLabel,
  formatDurationSeconds,
  formatLocalClock,
  formatMessageClock,
  type ChatMessage,
  type PenpalFriend,
  type SleepState,
  type ThemeMode,
  type WorkbenchTab,
} from "./types";
import { computeWakeExpiryDelayMs } from "./vrm/types";
import { vrmSpeechBus } from "./vrm/audioLipSync";
import { VrmPortraitBadge } from "./vrm/portraitStore";
import { resolveDaylightPhase } from "./vrm/types";

interface ChatWorkspaceProps {
  friend: PenpalFriend;
  theme: ThemeMode;
  onToggleTheme: () => void;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  onOpenDrawerTab?: (tab: WorkbenchTab) => void;
  onTurnComplete: () => void;
  onSaveExpression: (better: string, original: string, why: string) => Promise<void>;
  personaProfile?: PersonaProfile | null;
  onSleepStateChange?: (state: SleepState | null) => void;
  onSpeakingChange?: (speaking: boolean) => void;
  onThinkingChange?: (thinking: boolean) => void;
  onTextingChange?: (texting: boolean) => void;
  onWoken?: () => void;
  externalWakeSignal?: number;
  externalSleepRefreshSignal?: number;
  hasNewMemory?: boolean;
  onToggleCustomizer?: () => void;
  onHideChat?: () => void;
  mobileSheetMode?: "half" | "expanded" | "collapsed";
  onChangeMobileSheetMode?: (mode: "half" | "expanded" | "collapsed") => void;
  previewTexting?: boolean;
  /** Optional fixtures for deterministic SSR / unit tests */
  initialMessages?: ChatMessage[];
  initialSleepState?: SleepState | null;
}

function formatUserClock(): string {
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(new Date());
  } catch {
    return "09:41";
  }
}

function makeClientId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `msg-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

let sharedAudioCtx: AudioContext | null = null;
async function fallbackPlayWebAudio(url: string): Promise<boolean> {
  try {
    const res = await fetch(url);
    if (!res.ok) return false;
    const buf = await res.arrayBuffer();
    sharedAudioCtx = sharedAudioCtx ?? new AudioContext();
    if (sharedAudioCtx.state === "suspended") await sharedAudioCtx.resume();
    const decoded = await sharedAudioCtx.decodeAudioData(buf);
    const src = sharedAudioCtx.createBufferSource();
    src.buffer = decoded;
    src.connect(sharedAudioCtx.destination);
    src.start();
    return true;
  } catch {
    return false;
  }
}

function mergeThreadMessages(existing: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const byKey = new Map<string, ChatMessage>();
  const keyOf = (m: ChatMessage) => m.id || m.clientId || "";

  for (const m of existing) {
    const k = keyOf(m);
    if (!k) continue;
    byKey.set(k, m);
  }

  for (const next of incoming) {
    // Replace optimistic message matched by clientId
    if (next.clientId) {
      for (const [k, prev] of byKey.entries()) {
        if (prev.clientId && prev.clientId === next.clientId && k !== next.id) {
          byKey.delete(k);
        }
      }
    }
    const prev = byKey.get(next.id);
    byKey.set(next.id, {
      ...next,
      translation: prev?.translation,
      translationOpen: prev?.translationOpen,
      speakState: prev?.speakState === "playing" ? "playing" : next.speakState,
      suggestion: next.suggestion ?? prev?.suggestion,
    });
  }

  return Array.from(byKey.values()).sort((a, b) => {
    const ta = Date.parse(a.time) || 0;
    const tb = Date.parse(b.time) || 0;
    return ta - tb;
  });
}

export function ChatWorkspace({
  friend,
  theme,
  onToggleTheme,
  inspectorOpen,
  onToggleInspector,
  onOpenDrawerTab,
  onTurnComplete,
  onSaveExpression,
  personaProfile = null,
  onSleepStateChange,
  onSpeakingChange,
  onThinkingChange,
  onTextingChange,
  onWoken,
  externalWakeSignal = 0,
  externalSleepRefreshSignal = 0,
  hasNewMemory = false,
  onToggleCustomizer,
  onHideChat,
  mobileSheetMode = "half",
  onChangeMobileSheetMode,
  previewTexting = false,
  initialMessages,
  initialSleepState = null,
}: ChatWorkspaceProps) {
  const [messages, setMessages] = useState<ChatMessage[]>(initialMessages ?? []);
  const [loadingThread, setLoadingThread] = useState(!initialMessages);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasOlder, setHasOlder] = useState(false);
  const [threadError, setThreadError] = useState("");

  const [sleepState, setSleepState] = useState<SleepState | null>(initialSleepState);
  const [waking, setWaking] = useState(false);
  const [wakeRetryEventId, setWakeRetryEventId] = useState("");
  const wakeRequestIdRef = useRef<string>("");
  const detachLipSyncRef = useRef<(() => void) | null>(null);
  const lastWakeSignalRef = useRef<number>(externalWakeSignal);
  const lastSleepRefreshSignalRef = useRef<number>(externalSleepRefreshSignal);
  const [localClock, setLocalClock] = useState(() =>
    formatLocalClock(friend.timezone, friend.localTime),
  );
  const [userClock, setUserClock] = useState(() => formatUserClock());

  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [streamingText, setStreamingText] = useState("");
  const [composerNotice, setComposerNotice] = useState("");

  const [playingId, setPlayingId] = useState<string | null>(null);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);

  // Voice recording (F9)
  const [recording, setRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [uploadingVoice, setUploadingVoice] = useState(false);
  const [uploadingImage, setUploadingImage] = useState(false);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordChunksRef = useRef<Blob[]>([]);
  const recordStartedAtRef = useRef<number>(0);
  const recordCancelRef = useRef<boolean>(false);
  const recordTimerRef = useRef<number | null>(null);

  const streamElRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  // Live local clock (penpal timezone + user phone status bar clock)
  useEffect(() => {
    setLocalClock(formatLocalClock(friend.timezone, friend.localTime));
    setUserClock(formatUserClock());
    const timer = window.setInterval(() => {
      setLocalClock(formatLocalClock(friend.timezone, friend.localTime));
      setUserClock(formatUserClock());
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [friend.timezone, friend.localTime]);

  // Audio bus listener: reset playingId when another audio starts
  useEffect(() => {
    return onAudioStart((src) => {
      if (audioRef.current && audioRef.current.src !== src) {
        setPlayingId(null);
      }
    });
  }, []);

  // Load thread messages
  const reloadThread = useCallback(async () => {
    setThreadError("");
    try {
      const list = await loadThreadMessages(friend.id);
      setMessages((prev) => (prev.length ? mergeThreadMessages(prev, list) : list));
      setHasOlder(list.length >= 30);
    } catch (err) {
      setThreadError(err instanceof Error ? err.message : "聊天记录加载失败");
    } finally {
      setLoadingThread(false);
    }
  }, [friend.id]);

  useEffect(() => {
    if (initialMessages) return;
    setLoadingThread(true);
    void reloadThread();
  }, [reloadThread, initialMessages]);

  // Poll sleep status gently
  const refreshSleep = useCallback(async () => {
    try {
      const state = await fetchSleepStatus(friend.id);
      setSleepState(state);
    } catch {
      /* ignore transient sleep status failures */
    }
  }, [friend.id]);

  useEffect(() => {
    if (initialSleepState !== null) return;
    void refreshSleep();
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && !document.hidden) {
        void refreshSleep();
      }
    }, 20_000);
    const onFocus = () => void refreshSleep();
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [refreshSleep, initialSleepState]);

  // Exact one-shot timer at wake_until + 350ms so 60s fatigue or 30m insomnia expires immediately
  useEffect(() => {
    const delayMs = computeWakeExpiryDelayMs(sleepState, Date.now());
    if (delayMs === null) return;
    const timer = window.setTimeout(() => {
      void refreshSleep();
    }, delayMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [sleepState?.state, sleepState?.wake_until, refreshSleep]);

  // Immediate refresh triggered by external events (e.g. sleepy call auto-hangup)
  useEffect(() => {
    if (externalSleepRefreshSignal > lastSleepRefreshSignalRef.current) {
      lastSleepRefreshSignalRef.current = externalSleepRefreshSignal;
      void refreshSleep();
    }
  }, [externalSleepRefreshSignal, refreshSleep]);

  // Auto-scroll to bottom on new messages or streaming deltas
  useEffect(() => {
    const el = streamElRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom < 220 || streamingText) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages.length, streamingText]);

  // Sync sleepState & thinking/speaking upwards to LivingWindowPane
  useEffect(() => {
    onSleepStateChange?.(sleepState);
  }, [sleepState, onSleepStateChange]);

  useEffect(() => {
    onThinkingChange?.(sending && !streamingText);
  }, [sending, streamingText, onThinkingChange]);

  useEffect(() => {
    onTextingChange?.(sending);
  }, [sending, onTextingChange]);

  useEffect(() => {
    onSpeakingChange?.(playingId !== null);
  }, [playingId, onSpeakingChange]);

  // Cleanup recorder & lip-sync on unmount
  useEffect(() => {
    return () => {
      detachLipSyncRef.current?.();
      detachLipSyncRef.current = null;
      if (recordTimerRef.current) window.clearInterval(recordTimerRef.current);
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
        recordCancelRef.current = true;
        try {
          mediaRecorderRef.current.stop();
        } catch {
          /* ignore */
        }
      }
      stopAudio();
    };
  }, []);

  const handleLoadOlder = async () => {
    const oldest = messages[0];
    if (!oldest?.time || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const older = await loadThreadMessages(friend.id, oldest.time);
      if (older.length < 30) setHasOlder(false);
      setMessages((prev) => mergeThreadMessages(older, prev));
    } catch {
      setComposerNotice("更早的记录加载失败，请重试");
    } finally {
      setLoadingOlder(false);
    }
  };

  const playAudioUrl = async (msgId: string, url: string) => {
    stopAudio();
    detachLipSyncRef.current?.();
    detachLipSyncRef.current = null;

    const audio = new Audio(url);
    audio.crossOrigin = "anonymous";
    audioRef.current = audio;
    detachLipSyncRef.current = vrmSpeechBus.attachHtmlAudio(audio);
    setPlayingId(msgId);
    const finish = () => {
      detachLipSyncRef.current?.();
      detachLipSyncRef.current = null;
      setPlayingId((cur) => (cur === msgId ? null : cur));
    };
    audio.onended = finish;
    audio.onerror = finish;
    try {
      await audio.play();
    } catch {
      detachLipSyncRef.current?.();
      detachLipSyncRef.current = null;
      const ok = await fallbackPlayWebAudio(url);
      if (!ok) {
        setPlayingId(null);
        throw new Error("浏览器未能播放音频，请重试");
      }
    }
  };

  // F2 strictly on-demand click-to-speak
  const handleSpeak = async (msg: ChatMessage) => {
    if (playingId === msg.id) {
      stopAudio();
      setPlayingId(null);
      return;
    }

    if (msg.audio) {
      try {
        await playAudioUrl(msg.id, msg.audio);
      } catch (err) {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === msg.id
              ? {
                  ...m,
                  speakState: "error",
                  speakError: err instanceof Error ? err.message : "播放失败，请重试",
                }
              : m,
          ),
        );
      }
      return;
    }

    setMessages((prev) =>
      prev.map((m) =>
        m.id === msg.id ? { ...m, speakState: "loading", speakError: undefined } : m,
      ),
    );

    try {
      const { audioUrl } = await speakMessageOnDemand(msg.id, friend.id);
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msg.id
            ? { ...m, audio: audioUrl, speakState: "idle", speakError: undefined }
            : m,
        ),
      );
      await playAudioUrl(msg.id, audioUrl);
    } catch (err) {
      // Preserve text message intact and display inline retry
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msg.id
            ? {
                ...m,
                speakState: "error",
                speakError: err instanceof Error ? err.message : "朗读生成失败，请重试",
              }
            : m,
        ),
      );
    }
  };

  const handleTranslate = async (msg: ChatMessage) => {
    if (msg.translation) {
      setMessages((prev) =>
        prev.map((m) => (m.id === msg.id ? { ...m, translationOpen: !m.translationOpen } : m)),
      );
      return;
    }
    setMessages((prev) =>
      prev.map((m) => (m.id === msg.id ? { ...m, translationLoading: true } : m)),
    );
    try {
      const zh = await translateMessageText(msg.text, friend.id);
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msg.id
            ? { ...m, translation: zh, translationOpen: true, translationLoading: false }
            : m,
        ),
      );
    } catch (err) {
      setComposerNotice(err instanceof Error ? err.message : "翻译失败，请稍后重试");
      setMessages((prev) =>
        prev.map((m) => (m.id === msg.id ? { ...m, translationLoading: false } : m)),
      );
    }
  };

  const handlePolish = async (msg: ChatMessage) => {
    if (msg.suggestionLoading) return;
    setMessages((prev) =>
      prev.map((m) => (m.id === msg.id ? { ...m, suggestionLoading: true } : m)),
    );
    try {
      const updated = await requestPolishSuggestion(msg.id, friend.id);
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msg.id
            ? {
                ...m,
                suggestion: updated?.suggestion ?? m.suggestion,
                suggestionLoading: false,
              }
            : m,
        ),
      );
      if (!updated?.suggestion) {
        setComposerNotice("这句话已经很自然了，无需特别润色。");
      }
    } catch (err) {
      setComposerNotice(err instanceof Error ? err.message : "润色建议获取失败");
      setMessages((prev) =>
        prev.map((m) => (m.id === msg.id ? { ...m, suggestionLoading: false } : m)),
      );
    }
  };

  const handleSaveSuggestion = async (msg: ChatMessage) => {
    if (!msg.suggestion || msg.suggestion.saved) return;
    try {
      await onSaveExpression(msg.suggestion.better, msg.text, msg.suggestion.why);
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msg.id && m.suggestion
            ? { ...m, suggestion: { ...m.suggestion, saved: true } }
            : m,
        ),
      );
    } catch (err) {
      setComposerNotice(err instanceof Error ? err.message : "收藏到表达本失败");
    }
  };

  const sendTextInternal = async (textToSend: string, reuseClientId?: string) => {
    const clean = textToSend.trim();
    if (!clean || sending) return;
    const clientId = reuseClientId || makeClientId();
    const optimisticId = `local-${clientId}`;

    setComposerNotice("");
    setSending(true);
    setStreamingText("");

    if (reuseClientId) {
      setMessages((prev) =>
        prev.map((m) =>
          m.clientId === clientId
            ? { ...m, sending: true, failed: false, failReason: undefined }
            : m,
        ),
      );
    } else {
      setDraft("");
      if (textareaRef.current) textareaRef.current.style.height = "auto";
      const optimistic: ChatMessage = {
        id: optimisticId,
        clientId,
        friendId: friend.id,
        from: "me",
        kind: "text",
        text: clean,
        time: new Date().toISOString(),
        sending: true,
      };
      setMessages((prev) => [...prev, optimistic]);
    }

    try {
      const result = await streamChatText(friend.id, clean, clientId, {
        onUserMessage: (confirmedUserMsg) => {
          setMessages((prev) => mergeThreadMessages(prev, [confirmedUserMsg]));
        },
        onDelta: (delta) => {
          setStreamingText((prev) => prev + delta);
        },
      });
      setStreamingText("");
      setMessages((prev) => mergeThreadMessages(prev, result.messages));
      void refreshSleep();
      onTurnComplete();
    } catch (err) {
      setStreamingText("");
      const reason = err instanceof Error ? err.message : "发送失败，请重试";
      setMessages((prev) =>
        prev.map((m) =>
          m.clientId === clientId || m.id === optimisticId
            ? { ...m, sending: false, failed: true, failReason: reason }
            : m,
        ),
      );
    } finally {
      setSending(false);
    }
  };

  const handleWake = async (retryEventId = "") => {
    if (waking) return;
    setWaking(true);
    setComposerNotice("");
    try {
      if (!retryEventId && !wakeRequestIdRef.current) {
        wakeRequestIdRef.current = makeClientId();
      }
      const res = await wakePenpal(
        friend.id,
        retryEventId
          ? { retryEventId }
          : { requestId: wakeRequestIdRef.current },
      );
      setSleepState(res.sleepState);
      if (res.friendMessages.length > 0) {
        setMessages((prev) => mergeThreadMessages(prev, res.friendMessages));
      } else {
        await reloadThread();
      }
      if (res.replyFailed && res.retryEventId) {
        setWakeRetryEventId(res.retryEventId);
      } else {
        setWakeRetryEventId("");
        wakeRequestIdRef.current = "";
        if (res.woken) onWoken?.();
      }
      onTurnComplete();
    } catch (err) {
      setComposerNotice(err instanceof Error ? err.message : "叫醒未完成，请重试");
    } finally {
      setWaking(false);
    }
  };

  useEffect(() => {
    if (externalWakeSignal > lastWakeSignalRef.current) {
      lastWakeSignalRef.current = externalWakeSignal;
      void handleWake();
    }
  }, [externalWakeSignal]);

  const handleStartCall = () => {
    const wakeAndCall = sleepState?.state === "waiting_sleep";
    void callSession.start({ id: friend.id, name: friend.name }, wakeAndCall);
  };

  // Voice recording handlers (F9)
  const stopRecordTimer = () => {
    if (recordTimerRef.current) {
      window.clearInterval(recordTimerRef.current);
      recordTimerRef.current = null;
    }
  };

  const startVoiceRecording = async () => {
    if (recording || uploadingVoice || sending) return;
    setComposerNotice("");
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === "undefined"
    ) {
      setComposerNotice("当前浏览器不支持录音，请使用文字输入或更换现代浏览器。");
      return;
    }
    try {
      stopAudio();
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
        ? "audio/webm;codecs=opus"
        : MediaRecorder.isTypeSupported("audio/ogg;codecs=opus")
          ? "audio/ogg;codecs=opus"
          : "";
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);

      recordChunksRef.current = [];
      recordCancelRef.current = false;
      recordStartedAtRef.current = Date.now();
      mediaRecorderRef.current = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) recordChunksRef.current.push(ev.data);
      };

      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        stopRecordTimer();
        setRecording(false);
        const durationMs = Math.max(500, Date.now() - recordStartedAtRef.current);
        if (recordCancelRef.current) {
          recordChunksRef.current = [];
          return;
        }
        const blob = new Blob(recordChunksRef.current, {
          type: recorder.mimeType || "audio/webm",
        });
        recordChunksRef.current = [];
        if (blob.size === 0) return;

        setUploadingVoice(true);
        try {
          const updated = await sendVoiceMessage(friend.id, blob, durationMs, makeClientId());
          setMessages((prev) => mergeThreadMessages(prev, updated));
          void refreshSleep();
          onTurnComplete();
        } catch (err) {
          setComposerNotice(err instanceof Error ? err.message : "语音发送失败，请重试");
        } finally {
          setUploadingVoice(false);
        }
      };

      recorder.start();
      setRecordSeconds(0);
      setRecording(true);
      recordTimerRef.current = window.setInterval(() => {
        setRecordSeconds((s) => s + 1);
      }, 1000);
    } catch {
      setComposerNotice("未能获取麦克风权限，请在浏览器地址栏允许麦克风访问。");
    }
  };

  const finishVoiceRecording = (cancel: boolean) => {
    recordCancelRef.current = cancel;
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
      mediaRecorderRef.current.stop();
    } else {
      stopRecordTimer();
      setRecording(false);
    }
  };

  const handleImageSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || uploadingImage) return;
    setUploadingImage(true);
    setComposerNotice("");
    try {
      const updated = await sendImageMessage(friend.id, file);
      setMessages((prev) => mergeThreadMessages(prev, updated));
      onTurnComplete();
    } catch (err) {
      setComposerNotice(err instanceof Error ? err.message : "图片发送失败，请重试");
    } finally {
      setUploadingImage(false);
    }
  };

  const isSleeping = sleepState?.state === "waiting_sleep";

  // Group messages with day dividers
  const renderedRows = useMemo(() => {
    const rows: Array<{ type: "day"; label: string; key: string } | { type: "msg"; msg: ChatMessage }> = [];
    let lastDay = "";
    for (const msg of messages) {
      const day = formatDayLabel(msg.time);
      if (day && day !== lastDay) {
        rows.push({ type: "day", label: day, key: `day-${day}-${msg.id}` });
        lastDay = day;
      }
      rows.push({ type: "msg", msg });
    }
    return rows;
  }, [messages]);

  const daylightInfo = resolveDaylightPhase(friend.timezone, isSleeping);
  const currentActivity = isSleeping
    ? "深夜睡眠中"
    : personaProfile?.schedule?.current?.title || friend.localActivity || daylightInfo.label;

  const cycleMobileSheet = () => {
    if (!onChangeMobileSheetMode) return;
    if (mobileSheetMode === "half") onChangeMobileSheetMode("collapsed");
    else if (mobileSheetMode === "collapsed") onChangeMobileSheetMode("expanded");
    else onChangeMobileSheetMode("half");
  };

  const isTextingActive = sending || previewTexting;
  const islandExpanded = isTextingActive || playingId !== null || isSleeping;

  return (
    <section
      className={`sv2-chat ${isSleeping ? "is-sleeping-mode" : ""}`}
      aria-label={`与 ${friend.name} 的对话`}
    >
      {/* Desktop Light-Skeuomorphic Smartphone Status Bar + Interactive Dynamic Island */}
      <div className="sv2-phone-statusbar sv2-desktop-only" aria-hidden="true">
        <span className="sv2-phone-time">{userClock || "09:41"}</span>
        <div className={`sv2-phone-island ${islandExpanded ? "is-expanded" : ""}`}>
          {isTextingActive ? (
            <span className="sv2-island-state">
              <span className="sv2-island-dots">
                <i />
                <i />
                <i />
              </span>
              <span>正在回复…</span>
            </span>
          ) : playingId !== null ? (
            <span className="sv2-island-state is-speaking">
              <span className="sv2-eq">
                <i />
                <i />
                <i />
              </span>
              <span>朗读中</span>
            </span>
          ) : isSleeping ? (
            <span className="sv2-island-state is-sleep">
              <Moon size={10} />
              <span>睡眠中</span>
            </span>
          ) : (
            <span className="sv2-island-lens" />
          )}
        </div>
        <span className="sv2-phone-indicators">
          <svg width="15" height="10" viewBox="0 0 15 10" fill="currentColor">
            <rect x="0" y="6.5" width="2.5" height="3.5" rx="0.8" />
            <rect x="4" y="4.5" width="2.5" height="5.5" rx="0.8" />
            <rect x="8" y="2.2" width="2.5" height="7.8" rx="0.8" />
            <rect x="12" y="0" width="2.5" height="10" rx="0.8" opacity="0.45" />
          </svg>
          <svg width="20" height="10" viewBox="0 0 22 11" fill="none">
            <rect x="0.75" y="1" width="17.5" height="9" rx="2.6" stroke="currentColor" strokeWidth="1.2" opacity="0.75" />
            <rect x="2.6" y="2.8" width="12.6" height="5.4" rx="1.2" fill="currentColor" />
            <rect x="19.5" y="3.6" width="1.6" height="3.8" rx="0.8" fill="currentColor" opacity="0.55" />
          </svg>
        </span>
      </div>

      {/* Mobile subtle sheet drag handle */}
      <div className="sv2-mobile-sheet-pill sv2-mobile-only" aria-hidden="true" />

      {/* Top minimal frosted correspondence header */}
      <header className="sv2-chat-header">
        <div className="sv2-chat-peer">
          <span className="sv2-mobile-only">
            <VrmPortraitBadge storageKey={friend.id} name={friend.name} size={32} />
          </span>
          <div className="sv2-chat-peer-info">
            <div className="sv2-chat-peer-title">
              <span className="sv2-chat-peer-name">{friend.name}</span>
              <span className="sv2-ai-badge">AI</span>
              <span className="sv2-header-lang-pill sv2-desktop-only">
                {friend.languageLabel}
              </span>
            </div>
            <div className="sv2-chat-peer-meta">
              <span className={`sv2-dot ${isSleeping ? "is-sleeping" : ""}`} aria-hidden />
              <span>
                {friend.city || friend.country}
                {localClock ? ` · ${localClock}` : ""}
                {` · ${currentActivity}`}
              </span>
            </div>
          </div>
        </div>

        <div className="sv2-chat-header-actions">
          {onToggleCustomizer ? (
            <button
              type="button"
              className="sv2-icon-btn sv2-mobile-only"
              onClick={onToggleCustomizer}
              aria-label="调整笔友 3D 外观"
              title="换装"
            >
              <SlidersHorizontal size={16} />
            </button>
          ) : null}

          {onChangeMobileSheetMode ? (
            <button
              type="button"
              className="sv2-btn sv2-btn-secondary sv2-btn-sm sv2-mobile-only"
              onClick={cycleMobileSheet}
              aria-label="调整聊天面板高度"
            >
              {mobileSheetMode === "collapsed" ? (
                <>
                  <ChevronUp size={13} /> 展开
                </>
              ) : (
                <>
                  <ChevronDown size={13} /> {mobileSheetMode === "expanded" ? "半屏" : "全景"}
                </>
              )}
            </button>
          ) : null}

          {isSleeping ? (
            <button
              type="button"
              className="sv2-btn sv2-btn-primary sv2-btn-sm"
              disabled={waking}
              onClick={() => void handleWake()}
            >
              <BellRing size={14} />
              {waking ? "叫醒中…" : "叫醒"}
            </button>
          ) : null}

          <button
            type="button"
            className="sv2-btn sv2-btn-secondary sv2-btn-sm"
            onClick={handleStartCall}
            aria-label="发起语音通话"
          >
            <Phone size={14} />
            <span className="sv2-desktop-only">通话</span>
          </button>

          <button
            type="button"
            className="sv2-icon-btn"
            onClick={onToggleTheme}
            aria-label="切换浅色/深色外观"
            title="切换外观"
          >
            {theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
          </button>

          {onHideChat ? (
            <button
              type="button"
              className="sv2-icon-btn sv2-desktop-only"
              onClick={onHideChat}
              aria-label="隐藏对话看 3D 全景"
              title="隐藏对话看 3D 全景"
            >
              <EyeOff size={16} />
            </button>
          ) : null}

          <button
            type="button"
            className="sv2-icon-btn sv2-desktop-only"
            onClick={() => (onOpenDrawerTab ? onOpenDrawerTab("memories") : onToggleInspector())}
            aria-label={inspectorOpen ? "收起笔记本抽屉" : "打开笔记本抽屉"}
            title={inspectorOpen ? "收起记忆本与档案" : "打开记忆本与档案"}
          >
            {inspectorOpen ? (
              <PanelRightClose size={17} />
            ) : (
              <span style={{ position: "relative", display: "inline-flex" }}>
                {hasNewMemory ? <Brain size={17} /> : <PanelRightOpen size={17} />}
                {hasNewMemory ? <span className="sv2-new-dot-corner" aria-hidden /> : null}
              </span>
            )}
          </button>
        </div>
      </header>

      {/* Correspondence message stream */}
      <div className="sv2-chat-stream" ref={streamElRef}>
        <div className="sv2-chat-column">
          {hasOlder ? (
            <button
              type="button"
              className="sv2-load-older"
              disabled={loadingOlder}
              onClick={() => void handleLoadOlder()}
            >
              {loadingOlder ? "正在加载…" : "加载更早的对话"}
            </button>
          ) : null}

          {loadingThread ? (
            <div className="sv2-empty-note">正在同步对话记录…</div>
          ) : threadError ? (
            <div className="sv2-alert is-error" role="alert">
              <span>{threadError}</span>
              <button
                type="button"
                className="sv2-btn sv2-btn-secondary sv2-btn-sm"
                onClick={() => void reloadThread()}
              >
                重试
              </button>
            </div>
          ) : renderedRows.length === 0 ? (
            <div className="sv2-sys-note">
              你正在与由 AI 生成的外国笔友 {friend.name} 对话。发一句打招呼，开始你们的第一封信。
            </div>
          ) : (
            renderedRows.map((row) => {
              if (row.type === "day") {
                return (
                  <div key={row.key} className="sv2-day-divider">
                    <span>{row.label}</span>
                  </div>
                );
              }

              const msg = row.msg;
              if (msg.from === "system" || msg.kind === "system") {
                return (
                  <div key={msg.id} className="sv2-sys-note">
                    {msg.text}
                  </div>
                );
              }

              const isMe = msg.from === "me";
              const isPlaying = playingId === msg.id;
              const speakLoading = msg.speakState === "loading";
              const hasText = Boolean(msg.text?.trim());

              return (
                <div
                  key={msg.id}
                  className={`sv2-msg-row ${isMe ? "is-me" : "is-friend"}`}
                >
                  <div className="sv2-msg-bubble">
                    {msg.image ? (
                      <img
                        className="sv2-msg-img"
                        src={msg.image}
                        alt="对话图片"
                        onClick={() => setLightboxUrl(msg.image || null)}
                      />
                    ) : null}

                    {msg.kind === "voice" ? (
                      <div>
                        <button
                          type="button"
                          className="sv2-voice-chip"
                          onClick={() => void handleSpeak(msg)}
                          disabled={speakLoading}
                        >
                          {isPlaying ? (
                            <span className="sv2-eq" aria-hidden>
                              <i />
                              <i />
                              <i />
                            </span>
                          ) : (
                            <Play size={14} />
                          )}
                          <span>
                            {isPlaying
                              ? "播放中…"
                              : `语音消息 · ${formatDurationSeconds(msg.durationMs)}`}
                          </span>
                        </button>
                        {hasText ? (
                          <div className="sv2-voice-transcript">{msg.text}</div>
                        ) : null}
                      </div>
                    ) : hasText ? (
                      <span>{msg.text}</span>
                    ) : msg.kind === "call" ? (
                      <span>语音通话记录</span>
                    ) : null}
                  </div>

                  {/* Per-message quiet utility bar */}
                  <div className="sv2-msg-meta">
                    <span>{formatMessageClock(msg.time)}</span>
                    {!isMe ? <span style={{ fontFamily: "var(--sv2-font-mono)" }}>AI</span> : null}

                    {/* Penpal actions: F2 on-demand click-to-speak + translate */}
                    {!isMe && hasText && msg.kind !== "call" ? (
                      <>
                        <button
                          type="button"
                          className={`sv2-msg-action ${isPlaying ? "is-active" : ""}`}
                          disabled={speakLoading}
                          onClick={() => void handleSpeak(msg)}
                        >
                          {isPlaying ? (
                            <>
                              <Square size={11} /> 停止
                            </>
                          ) : speakLoading ? (
                            <>
                              <Volume2 size={12} /> 合成中…
                            </>
                          ) : (
                            <>
                              <Volume2 size={12} /> 朗读
                            </>
                          )}
                        </button>
                        <button
                          type="button"
                          className={`sv2-msg-action ${msg.translationOpen ? "is-active" : ""}`}
                          disabled={msg.translationLoading}
                          onClick={() => void handleTranslate(msg)}
                        >
                          <Languages size={12} />
                          {msg.translationLoading
                            ? "翻译中…"
                            : msg.translationOpen
                              ? "收起译文"
                              : "翻译"}
                        </button>
                      </>
                    ) : null}

                    {/* User actions: F8 polish suggestion + send retry */}
                    {isMe && hasText && !msg.sending && !msg.failed ? (
                      <button
                        type="button"
                        className={`sv2-msg-action ${msg.suggestion ? "is-active" : ""}`}
                        disabled={msg.suggestionLoading}
                        onClick={() => void handlePolish(msg)}
                      >
                        <Sparkles size={12} />
                        {msg.suggestionLoading ? "润色中…" : "润色"}
                      </button>
                    ) : null}

                    {isMe && msg.sending ? <span>发送中…</span> : null}
                    {isMe && msg.failed ? (
                      <button
                        type="button"
                        className="sv2-msg-action is-error"
                        onClick={() => void sendTextInternal(msg.text, msg.clientId)}
                      >
                        <RotateCcw size={12} /> 重试发送
                      </button>
                    ) : null}
                  </div>

                  {/* F2 TTS error notice — text stays intact with explicit retry */}
                  {!isMe && msg.speakError ? (
                    <div className="sv2-msg-inline-err" role="alert">
                      <span>{msg.speakError}</span>
                      <button
                        type="button"
                        className="sv2-msg-action is-error"
                        onClick={() => void handleSpeak(msg)}
                      >
                        <RotateCcw size={11} /> 重试
                      </button>
                    </div>
                  ) : null}

                  {/* Translation note */}
                  {!isMe && msg.translationOpen && msg.translation ? (
                    <div className="sv2-translation-note">{msg.translation}</div>
                  ) : null}

                  {/* Polish suggestion note + save to expression book */}
                  {isMe && msg.suggestion?.better ? (
                    <div className="sv2-polish-note">
                      <div className="sv2-polish-top">
                        <span className="sv2-polish-tag">{msg.suggestion.tag}表达</span>
                        <button
                          type="button"
                          className={`sv2-msg-action ${msg.suggestion.saved ? "is-active" : ""}`}
                          disabled={Boolean(msg.suggestion.saved)}
                          onClick={() => void handleSaveSuggestion(msg)}
                        >
                          {msg.suggestion.saved ? (
                            <>
                              <BookmarkCheck size={12} /> 已收进表达本
                            </>
                          ) : (
                            <>
                              <BookmarkPlus size={12} /> 收进表达本
                            </>
                          )}
                        </button>
                      </div>
                      <p className="sv2-polish-better">{msg.suggestion.better}</p>
                      {msg.suggestion.why ? (
                        <p className="sv2-polish-why">{msg.suggestion.why}</p>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })
          )}

          {/* Live streaming penpal reply */}
          {sending && (streamingText || !isSleeping) ? (
            <div className="sv2-msg-row is-friend">
              <div className="sv2-msg-bubble">
                {streamingText ? (
                  <>
                    <span>{streamingText}</span>
                    <span className="sv2-stream-cursor" aria-hidden />
                  </>
                ) : (
                  <span style={{ color: "var(--sv2-muted)" }}>
                    {friend.name} 正在输入…
                    <span className="sv2-stream-cursor" aria-hidden />
                  </span>
                )}
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {/* Failed wake-reply retry bar (F7.7: retries same event without duplicating wake count) */}
      {wakeRetryEventId ? (
        <div className="sv2-sleep-banner">
          <p>已叫醒 {friend.name}，但起床回复生成失败。重试不会重复记录叫醒次数。</p>
          <button
            type="button"
            className="sv2-btn sv2-btn-primary sv2-btn-sm"
            disabled={waking}
            onClick={() => void handleWake(wakeRetryEventId)}
          >
            <RotateCcw size={13} />
            {waking ? "重试中…" : "重试生成回复"}
          </button>
        </div>
      ) : null}

      {/* Sleeping inline banner (F7) */}
      {isSleeping ? (
        <div className="sv2-sleep-banner">
          <p>
            {friend.name} 当地现在正在睡觉。你可以直接留言等 TA 醒来回复，或者现在把 TA 叫醒。
          </p>
          <button
            type="button"
            className="sv2-btn sv2-btn-primary sv2-btn-sm"
            disabled={waking}
            onClick={() => void handleWake()}
          >
            <BellRing size={13} />
            {waking ? "叫醒中…" : "叫醒 TA"}
          </button>
        </div>
      ) : null}

      {/* Composer (F9 prominent voice button, safe at 320px+) */}
      <div className="sv2-composer-wrap">
        <div className="sv2-composer-inner">
          {composerNotice ? (
            <div className="sv2-alert is-info" style={{ marginBottom: 8 }}>
              <span>{composerNotice}</span>
              <button
                type="button"
                onClick={() => setComposerNotice("")}
                aria-label="关闭提示"
              >
                <X size={14} />
              </button>
            </div>
          ) : null}

          {recording ? (
            <div className="sv2-recording-bar">
              <div className="sv2-rec-status">
                <span className="sv2-rec-dot" aria-hidden />
                <span>正在录音</span>
                <span className="sv2-rec-timer">
                  {String(Math.floor(recordSeconds / 60)).padStart(2, "0")}:
                  {String(recordSeconds % 60).padStart(2, "0")}
                </span>
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                <button
                  type="button"
                  className="sv2-btn sv2-btn-ghost sv2-btn-sm"
                  onClick={() => finishVoiceRecording(true)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="sv2-btn sv2-btn-primary sv2-btn-sm"
                  onClick={() => finishVoiceRecording(false)}
                >
                  发送语音
                </button>
              </div>
            </div>
          ) : (
            <div className="sv2-composer-bar">
              <button
                type="button"
                className="sv2-voice-trigger"
                disabled={uploadingVoice || sending}
                onClick={() => void startVoiceRecording()}
                aria-label="语音输入"
              >
                <Mic size={16} />
                <span>{uploadingVoice ? "发送中…" : "说语音"}</span>
              </button>

              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                hidden
                onChange={(e) => void handleImageSelected(e)}
              />
              <button
                type="button"
                className="sv2-icon-btn"
                disabled={uploadingImage || sending}
                onClick={() => fileInputRef.current?.click()}
                aria-label="发送图片"
                title="发送图片"
              >
                <ImageIcon size={18} />
              </button>

              <textarea
                ref={textareaRef}
                className="sv2-composer-input"
                rows={1}
                value={draft}
                placeholder={
                  isSleeping
                    ? `给 ${friend.name} 留言…`
                    : `给 ${friend.name} 发消息…`
                }
                onChange={(e) => {
                  setDraft(e.target.value);
                  e.target.style.height = "auto";
                  e.target.style.height = `${Math.min(128, e.target.scrollHeight)}px`;
                }}
                onCompositionStart={() => {
                  composingRef.current = true;
                }}
                onCompositionEnd={() => {
                  composingRef.current = false;
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !composingRef.current) {
                    e.preventDefault();
                    void sendTextInternal(draft);
                  }
                }}
              />

              <button
                type="button"
                className="sv2-send-btn"
                disabled={sending || !draft.trim()}
                onClick={() => void sendTextInternal(draft)}
                aria-label="发送消息"
              >
                <ArrowUp size={18} />
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Desktop Light-Skeuomorphic Smartphone Home Indicator Bar */}
      <div className="sv2-phone-homebar sv2-desktop-only" aria-hidden="true">
        <span />
      </div>

      {lightboxUrl ? (
        <div
          className="sv2-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label="查看大图"
          onClick={() => setLightboxUrl(null)}
        >
          <img src={lightboxUrl} alt="对话原图" />
        </div>
      ) : null}
    </section>
  );
}
