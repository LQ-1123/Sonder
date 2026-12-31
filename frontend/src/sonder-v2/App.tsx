"use client";

import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { BookMarked, Brain, MessageSquare, UserRound } from "lucide-react";

import { installAudioBus } from "../w4/audioBus";
import { installApiIdentity, type PersonaProfile } from "../w4/v3/api";
import { AuthGate } from "../w4/v3/AuthGate";
import { callSession } from "../w4/v3/callSession";
import {
  applyThemePreference,
  expressionApi,
  fetchLocalWeather,
  loadBootstrap,
  loadPenpalProfile,
  memoryApi,
  readStoredThemeMode,
  resetCompanion,
  sendActivityPulse,
} from "./api";
import { CallOverlayV2 } from "./CallOverlayV2";
import { ChatWorkspace } from "./ChatWorkspace";
import { ExpressionsPanel } from "./ExpressionsPanel";
import { MemoryInspector } from "./MemoryInspector";
import {
  ACTIVITY_OVERRIDE_LABELS,
  MICRO_ACTION_LABELS,
  PanoramicHud,
} from "./PanoramicHud";
import { PenpalDossier } from "./PenpalDossier";
import { PenpalStudio } from "./PenpalStudio";
import { PhoneAppShell } from "./PhoneAppShell";
import "./styles.css";
import type {
  ExpressionItem,
  LocalWeatherSnapshot,
  PenpalFriend,
  PenpalLockState,
  PhoneAppTab,
  PracticeSummary,
  SleepState,
  ThemeMode,
} from "./types";
import { loadAppearance, saveAppearance } from "./vrm/storage";
import {
  defaultAppearanceForFriend,
  resolveDaylightPhase,
  resolveVrmMood,
  type DeskActivityId,
  type MicroActionId,
  type MicroActionTrigger,
  type VrmAppearanceConfig,
  type VrmMoodState,
  type VrmStageMode,
} from "./vrm/types";
import { VrmCanvas } from "./vrm/VrmCanvas";

/* Patch window.fetch with session/device identity before AuthGate mounts */
installApiIdentity();

function useCallSnapshot() {
  return useSyncExternalStore(
    (listener) => callSession.subscribe(() => listener()),
    callSession.getSnapshot,
    callSession.getSnapshot,
  );
}

function SonderV2Shell() {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [penpal, setPenpal] = useState<PenpalLockState | null>(null);
  const [friend, setFriend] = useState<PenpalFriend | null>(null);
  const [expressions, setExpressions] = useState<ExpressionItem[]>([]);
  const [practiceSummary, setPracticeSummary] = useState<PracticeSummary | null>(null);
  const [personaProfile, setPersonaProfile] = useState<PersonaProfile | null>(null);

  const [theme, setTheme] = useState<ThemeMode>(() => readStoredThemeMode());
  const [appearance, setAppearance] = useState<VrmAppearanceConfig>(() =>
    defaultAppearanceForFriend({ id: "default" }),
  );
  const [sleepState, setSleepState] = useState<SleepState | null>(null);
  const [speaking, setSpeaking] = useState(false);
  const [thinking, setThinking] = useState(false);
  const [texting, setTexting] = useState(false);
  const [waitingMore, setWaitingMore] = useState(false);
  const [phoneRingSignal, setPhoneRingSignal] = useState(0);
  const [weather, setWeather] = useState<LocalWeatherSnapshot | null>(null);
  const [waking, setWaking] = useState(false);
  const [previewTexting, setPreviewTexting] = useState(false);
  const [overrideActivity, setOverrideActivity] = useState<DeskActivityId | null>(null);
  const [microActionTrigger, setMicroActionTrigger] = useState<MicroActionTrigger | null>(null);
  const [activeMicroAction, setActiveMicroAction] = useState<MicroActionId>("none");
  const [callSimSpeaking, setCallSimSpeaking] = useState(false);
  const [wokenUntil, setWokenUntil] = useState(0);
  const [pokedUntil, setPokedUntil] = useState(0);
  const [glanceSmileUntil, setGlanceSmileUntil] = useState(0);
  const [pokeCaption, setPokeCaption] = useState("");
  const [wakeSignal, setWakeSignal] = useState(0);
  const [sleepRefreshSignal, setSleepRefreshSignal] = useState(0);

  const isPreviewMode =
    typeof window !== "undefined" &&
    typeof window.location?.search === "string" &&
    new URLSearchParams(window.location.search).get("preview") === "1";

  // Full-viewport 3D interaction state
  const [chatHidden, setChatHidden] = useState(false);
  const [mobileSheetMode, setMobileSheetMode] = useState<"half" | "expanded" | "collapsed">("half");
  const [customizerOpen, setCustomizerOpen] = useState(false);
  const [isOrbitOffCenter, setIsOrbitOffCenter] = useState(false);
  const [resetOrbitSignal, setResetOrbitSignal] = useState(0);

  // Unified Smartphone APP tab (shared between desktop phone shell & mobile bottom nav)
  const [activeTab, setActiveTab] = useState<PhoneAppTab>("chat");
  const [memoryCount, setMemoryCount] = useState<number>(0);
  const [hasNewMemory, setHasNewMemory] = useState(false);
  const [memoryRefreshTick, setMemoryRefreshTick] = useState(0);

  const memoryTimerRef = useRef<number | null>(null);
  const pokeTimerRef = useRef<number | null>(null);
  const wokenTimerRef = useRef<number | null>(null);
  const glanceTimerRef = useRef<number | null>(null);
  const lastSeenMemoryCountRef = useRef<number | null>(null);
  const microSeqRef = useRef(0);
  const lastPulsedMicroRef = useRef<MicroActionId>("none");
  const pulseEpochRef = useRef(0);
  const overrideExpiryTimerRef = useRef<number | null>(null);

  const call = useCallSnapshot();
  const isCallFullScreen = Boolean(call && !call.minimized);

  useEffect(() => {
    installAudioBus();
    applyThemePreference(readStoredThemeMode(), false);
    const offEndNotice = callSession.onEndNotice((notice) => {
      if (notice.reason === "fell_asleep") {
        setPokeCaption(notice.message || "对方太困睡着挂断了");
        setSleepRefreshSignal((n) => n + 1);
        if (pokeTimerRef.current) window.clearTimeout(pokeTimerRef.current);
        pokeTimerRef.current = window.setTimeout(() => {
          setPokeCaption("");
        }, 4200);
      }
    });
    return () => {
      offEndNotice();
      if (memoryTimerRef.current) window.clearTimeout(memoryTimerRef.current);
      if (pokeTimerRef.current) window.clearTimeout(pokeTimerRef.current);
      if (wokenTimerRef.current) window.clearTimeout(wokenTimerRef.current);
      if (glanceTimerRef.current) window.clearTimeout(glanceTimerRef.current);
      if (overrideExpiryTimerRef.current) window.clearTimeout(overrideExpiryTimerRef.current);
    };
  }, []);

  // Close customizer or return to chat tab on Escape
  useEffect(() => {
    if (!customizerOpen && activeTab === "chat") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (customizerOpen) setCustomizerOpen(false);
        else setActiveTab("chat");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeTab, customizerOpen]);

  const refreshBootstrap = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const data = await loadBootstrap();
      setPenpal(data.penpal);
      setFriend(data.friend);
      setExpressions(data.expressions);
      setPracticeSummary(data.practiceSummary);
      if (data.friend) {
        setAppearance(loadAppearance(data.friend.id, data.friend.gender));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "连接服务失败，请重试");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshBootstrap();
  }, [refreshBootstrap]);

  // Sync user's local weather every 30 min (optional GPS, silent fallback on deny/offline)
  useEffect(() => {
    let alive = true;
    const syncWeather = () => {
      if (typeof navigator !== "undefined" && navigator.geolocation?.getCurrentPosition) {
        let settled = false;
        const timer = window.setTimeout(() => {
          if (!settled) {
            settled = true;
            void fetchLocalWeather().then((w) => {
              if (alive) setWeather(w);
            });
          }
        }, 2000);
        navigator.geolocation.getCurrentPosition(
          (pos) => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            void fetchLocalWeather({
              lat: pos.coords.latitude,
              lon: pos.coords.longitude,
            }).then((w) => {
              if (alive) setWeather(w);
            });
          },
          () => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            void fetchLocalWeather().then((w) => {
              if (alive) setWeather(w);
            });
          },
          { timeout: 1800, maximumAge: 600_000 },
        );
      } else {
        void fetchLocalWeather().then((w) => {
          if (alive) setWeather(w);
        });
      }
    };
    syncWeather();
    const interval = window.setInterval(syncWeather, 30 * 60 * 1000);
    return () => {
      alive = false;
      window.clearInterval(interval);
    };
  }, []);

  const handleResetCompanion = useCallback(async () => {
    // Unmount ChatWorkspace & dispose all 2.2s/60s timers FIRST before deleting friend server-side
    setWaitingMore(false);
    setPhoneRingSignal(0);
    setTexting(false);
    setThinking(false);
    setOverrideActivity(null);
    pulseEpochRef.current += 1;
    if (overrideExpiryTimerRef.current) {
      window.clearTimeout(overrideExpiryTimerRef.current);
      overrideExpiryTimerRef.current = null;
    }
    setMicroActionTrigger(null);
    setActiveMicroAction("none");
    lastPulsedMicroRef.current = "none";
    setActiveTab("chat");
    setFriend(null);
    setPenpal(null);
    await resetCompanion();
    await refreshBootstrap();
  }, [refreshBootstrap]);

  // Fetch penpal schedule/dossier once at shell level for both Panoramic HUD & Dossier drawer
  useEffect(() => {
    if (!friend?.personaId) {
      setPersonaProfile(null);
      return;
    }
    let alive = true;
    void loadPenpalProfile(friend.personaId)
      .then((profile) => {
        if (alive) setPersonaProfile(profile);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [friend?.personaId]);

  // Live-person simulation: skip polling/exposing raw memory lists in UI

  const handleChangeAppearance = useCallback(
    (next: VrmAppearanceConfig) => {
      setAppearance(next);
      if (friend?.id) {
        saveAppearance(friend.id, next);
      }
    },
    [friend?.id],
  );

  const handleChangeTheme = useCallback((mode: ThemeMode) => {
    setTheme(mode);
    applyThemePreference(mode, true);
  }, []);

  const handleToggleTheme = useCallback(() => {
    const isCurrentlyDark =
      typeof document !== "undefined" && document.documentElement.dataset.theme === "dark";
    const next: ThemeMode = isCurrentlyDark ? "light" : "dark";
    handleChangeTheme(next);
  }, [handleChangeTheme]);

  const handleTurnComplete = useCallback(() => {
    // Let the character lower the phone naturally without jumping into the "poked" shocked smile
    if (memoryTimerRef.current) window.clearTimeout(memoryTimerRef.current);
    memoryTimerRef.current = window.setTimeout(() => {
      setMemoryRefreshTick((n) => n + 1);
    }, 4500);
  }, []);

  const handleWoken = useCallback(() => {
    const until = Date.now() + 3600;
    setWokenUntil(until);
    setPokeCaption("刚被吵醒，正伸着懒腰…");
    if (wokenTimerRef.current) window.clearTimeout(wokenTimerRef.current);
    wokenTimerRef.current = window.setTimeout(() => {
      setWokenUntil(0);
      setPokeCaption("");
    }, 3600);
  }, []);

  const handlePoke = useCallback(() => {
    if (!friend) return;
    const isSleeping = sleepState?.state === "waiting_sleep";
    const until = Date.now() + 2200;
    setPokedUntil(until);
    setPokeCaption(
      isSleeping
        ? `嘘，${friend.name} 睡得很沉，点上方可轻敲叫醒`
        : `${friend.name} 抬头冲你笑了笑`,
    );
    if (pokeTimerRef.current) window.clearTimeout(pokeTimerRef.current);
    pokeTimerRef.current = window.setTimeout(() => {
      setPokedUntil(0);
      setPokeCaption("");
    }, 2200);
  }, [friend, sleepState?.state]);

  const handleSaveExpression = useCallback(
    async (better: string, original: string, why: string) => {
      const created = await expressionApi.add(better, original, why);
      setExpressions((prev) => [created, ...prev]);
    },
    [],
  );

  const selectAppTab = useCallback((tab: PhoneAppTab) => {
    setActiveTab(tab);
    setCustomizerOpen(false);
    setChatHidden(false);
    if (tab === "memories") {
      setHasNewMemory(false);
    }
  }, []);

  const handleMemoryCountChange = useCallback((count: number) => {
    setMemoryCount(count);
    lastSeenMemoryCountRef.current = count;
  }, []);

  const isSleeping = sleepState?.state === "waiting_sleep";
  const scheduleEntries = personaProfile?.schedule?.entries ?? [];
  const currentSlot =
    personaProfile?.schedule?.current ??
    scheduleEntries.find((e) => e.status === "current") ??
    null;
  const effectiveActivity: DeskActivityId =
    overrideActivity ??
    ((sleepState?.override_activity?.activity as DeskActivityId | undefined) ??
      (sleepState?.schedule_activity?.activity as DeskActivityId | undefined) ??
      ((currentSlot as { activity?: string } | null)?.activity as DeskActivityId | undefined) ??
      "idle");

  const handleSelectActivity = useCallback(
    (activity: DeskActivityId | null) => {
      if (!friend) return;
      const epoch = (pulseEpochRef.current += 1);
      if (overrideExpiryTimerRef.current) {
        window.clearTimeout(overrideExpiryTimerRef.current);
        overrideExpiryTimerRef.current = null;
      }
      if (activity === null) {
        setOverrideActivity(null);
        setMicroActionTrigger(null);
        setActiveMicroAction("none");
        lastPulsedMicroRef.current = "none";
        setSleepState((prev) =>
          prev ? { ...prev, override_activity: null, micro_action: null } : prev,
        );
        void sendActivityPulse(friend.id, { override_activity: null, micro_action: null }).then(
          () => {
            if (pulseEpochRef.current === epoch) {
              setSleepRefreshSignal((n) => n + 1);
            }
          },
        );
        return;
      }
      const overrideLabel =
        activity === "idle" ? "" : (ACTIVITY_OVERRIDE_LABELS[activity] ?? "");
      setOverrideActivity(activity);
      overrideExpiryTimerRef.current = window.setTimeout(() => {
        overrideExpiryTimerRef.current = null;
        pulseEpochRef.current += 1;
        setOverrideActivity(null);
        setSleepState((prev) =>
          prev?.override_activity ? { ...prev, override_activity: null } : prev,
        );
        setSleepRefreshSignal((n) => n + 1);
      }, 300_000);
      setMicroActionTrigger(null);
      setActiveMicroAction("none");
      lastPulsedMicroRef.current = "none";
      setSleepState((prev) =>
        prev
          ? {
              ...prev,
              override_activity: { activity, label: overrideLabel },
              micro_action: null,
            }
          : prev,
      );
      void sendActivityPulse(friend.id, {
        override_activity: activity,
        override_label: overrideLabel,
      });
    },
    [friend],
  );

  const handleTriggerMicroAction = useCallback(
    (action: Exclude<MicroActionId, "none">) => {
      if (!friend || isSleeping || effectiveActivity === "sleep") return;
      pulseEpochRef.current += 1;
      microSeqRef.current += 1;
      const label = MICRO_ACTION_LABELS[action];
      lastPulsedMicroRef.current = action;
      setMicroActionTrigger({ kind: action, seq: microSeqRef.current });
      setActiveMicroAction(action);
      setSleepState((prev) =>
        prev ? { ...prev, micro_action: { kind: action, label, active: true } } : prev,
      );
      void sendActivityPulse(friend.id, { micro_action: action, label });
    },
    [friend, isSleeping, effectiveActivity],
  );

  const handleMicroActionChange = useCallback(
    (action: MicroActionId) => {
      setActiveMicroAction(action);
      if (action === "none") {
        lastPulsedMicroRef.current = "none";
        // Clear local display chip once the clip ends, while preserving backend 120s TTL for chat prompt.
        setSleepState((prev) => (prev?.micro_action ? { ...prev, micro_action: null } : prev));
        return;
      }
      if (!friend) return;
      const label = MICRO_ACTION_LABELS[action];
      setSleepState((prev) =>
        prev ? { ...prev, micro_action: { kind: action, label, active: true } } : prev,
      );
      if (lastPulsedMicroRef.current !== action) {
        pulseEpochRef.current += 1;
        lastPulsedMicroRef.current = action;
        void sendActivityPulse(friend.id, { micro_action: action, label });
      }
    },
    [friend],
  );

  const nowTs = Date.now();
  const callSpeaking = Boolean(
    isCallFullScreen && (call?.phase === "speaking" || callSimSpeaking),
  );
  const callThinking = Boolean(isCallFullScreen && call?.phase === "responding");

  const vrmMood: VrmMoodState = resolveVrmMood({
    speaking,
    callSpeaking,
    isWoken: wokenUntil > nowTs,
    texting,
    previewTexting,
    callThinking,
    isSleeping,
    isCallFullScreen,
    isPoked: pokedUntil > nowTs,
    isGlanceSmile: glanceSmileUntil > nowTs,
    thinking,
    wakePhase: sleepState?.wake_phase,
    lowWillingness: sleepState?.low_willingness,
  });

  const stageMode: VrmStageMode = isCallFullScreen
    ? "call"
    : chatHidden || (activeTab === "chat" && mobileSheetMode === "collapsed")
      ? "panorama"
      : "desk";

  if (loading) {
    return (
      <div className="sv2-root">
        <div className="sv2-screen-center">
          <span className="sv2-wordmark">SONDER</span>
          <p>正在推开房门…</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="sv2-root">
        <div className="sv2-screen-center">
          <span className="sv2-wordmark">SONDER</span>
          <p>{error}</p>
          <button
            type="button"
            className="sv2-btn sv2-btn-primary"
            onClick={() => void refreshBootstrap()}
          >
            重新连接
          </button>
        </div>
      </div>
    );
  }

  const needsCreate = !penpal?.locked || !friend;
  if (needsCreate) {
    return (
      <div className="sv2-root">
        <PenpalStudio
          theme={theme}
          onToggleTheme={handleToggleTheme}
          onCreated={refreshBootstrap}
        />
      </div>
    );
  }

  const daylightInfo = resolveDaylightPhase("Asia/Shanghai", isSleeping);

  return (
    <div className="sv2-root">
      <div className="sv2-stage-shell">
        {/* SINGLE Full-Viewport 3D Panoramic Room + VRM Stage (shared smoothly with Voice Call!) */}
        <div className="sv2-pano-stage">
          <VrmCanvas
            appearance={appearance}
            storageKey={friend.id}
            mood={vrmMood}
            daylight={weather?.daylight_phase || daylightInfo.phase}
            stageMode={stageMode}
            friendName={friend.name}
            weather={weather?.condition ?? "clear"}
            waitingMore={waitingMore}
            phoneRingSignal={phoneRingSignal}
            currentActivity={effectiveActivity}
            microActionTrigger={microActionTrigger}
            onMicroActionChange={handleMicroActionChange}
            onPoke={handlePoke}
            onOrbitChange={setIsOrbitOffCenter}
            resetOrbitSignal={resetOrbitSignal}
          />
          <div className="sv2-pano-vignette" aria-hidden />
        </div>

        {/* Floating Panoramic HUD (hidden cleanly while full-screen Voice Call is active) */}
        {!isCallFullScreen ? (
          <PanoramicHud
            friend={friend}
            appearance={appearance}
            onChangeAppearance={handleChangeAppearance}
            sleepState={sleepState}
            personaProfile={personaProfile}
            chatHidden={chatHidden}
            onToggleChatHidden={() => setChatHidden((prev) => !prev)}
            customizerOpen={customizerOpen}
            onToggleCustomizer={() => setCustomizerOpen((prev) => !prev)}
            isOrbitOffCenter={isOrbitOffCenter}
            onResetOrbit={() => setResetOrbitSignal((n) => n + 1)}
            weather={weather}
            onWake={() => setWakeSignal((n) => n + 1)}
            waking={waking}
            overrideActivity={overrideActivity}
            activeMicroAction={activeMicroAction}
            onSelectActivity={handleSelectActivity}
            onTriggerMicroAction={handleTriggerMicroAction}
            pokeCaption={
              waitingMore
                ? `${friend.name} 正看着手机等你把话说完…`
                : texting || previewTexting
                  ? `${friend.name} 正在看消息并回复你…`
                  : pokeCaption
            }
            showPreviewTexting={isPreviewMode}
            previewTexting={previewTexting}
            onTogglePreviewTexting={() => setPreviewTexting((p) => !p)}
          />
        ) : null}

        {/* Floating Light-Skeuomorphic Smartphone APP */}
        {!isCallFullScreen ? (
          <div
            className={`sv2-chat-float is-mobile-${mobileSheetMode} ${
              chatHidden ? "is-desktop-hidden" : ""
            } ${activeTab !== "chat" ? "is-mobile-fulltab" : ""}`}
          >
            <PhoneAppShell
              activeTab={activeTab}
              onSelectTab={selectAppTab}
              isTextingActive={texting || previewTexting}
              isSpeaking={speaking}
              isSleeping={isSleeping}
              memoryCount={memoryCount}
              hasNewMemory={hasNewMemory}
              expressionCount={expressions.length}
              chatSlot={
                <ChatWorkspace
                  friend={friend}
                  onTurnComplete={handleTurnComplete}
                  onSaveExpression={handleSaveExpression}
                  personaProfile={personaProfile}
                  activeActivityOverrideLabel={
                    overrideActivity && overrideActivity !== "idle"
                      ? ACTIVITY_OVERRIDE_LABELS[overrideActivity]
                      : sleepState?.override_activity?.activity &&
                          sleepState.override_activity.activity !== "idle"
                        ? sleepState.override_activity.label ||
                          ACTIVITY_OVERRIDE_LABELS[
                            sleepState.override_activity.activity as Exclude<DeskActivityId, "idle">
                          ]
                        : undefined
                  }
                  onSleepStateChange={setSleepState}
                  onSpeakingChange={setSpeaking}
                  onThinkingChange={setThinking}
                  onTextingChange={setTexting}
                  onWaitingMoreChange={setWaitingMore}
                  onIncomingPhoneRing={() => setPhoneRingSignal((n) => n + 1)}
                  onWakingChange={setWaking}
                  onWoken={handleWoken}
                  onOpenDossier={() => selectAppTab("dossier")}
                  externalWakeSignal={wakeSignal}
                  externalSleepRefreshSignal={sleepRefreshSignal}
                  pulseEpochRef={pulseEpochRef}
                  onToggleCustomizer={() => setCustomizerOpen((prev) => !prev)}
                  mobileSheetMode={mobileSheetMode}
                  onChangeMobileSheetMode={setMobileSheetMode}
                />
              }
              memoriesSlot={
                <MemoryInspector
                  friendId={friend.id}
                  friendName={friend.name}
                  refreshTick={memoryRefreshTick}
                  onCountChange={handleMemoryCountChange}
                />
              }
              expressionsSlot={
                <ExpressionsPanel
                  expressions={expressions}
                  onChange={setExpressions}
                  practiceSummary={practiceSummary}
                />
              }
              dossierSlot={
                <PenpalDossier
                  friend={friend}
                  penpal={penpal}
                  theme={theme}
                  onChangeTheme={handleChangeTheme}
                  initialProfile={personaProfile}
                  onResetCompanion={handleResetCompanion}
                />
              }
            />
          </div>
        ) : null}

        {/* Mobile bottom switcher (<660px) */}
        {!isCallFullScreen ? (
          <nav className="sv2-mobile-nav" aria-label="底部导航">
            <button
              type="button"
              className={activeTab === "chat" ? "is-active" : ""}
              onClick={() => selectAppTab("chat")}
            >
              <MessageSquare size={18} />
              <span>对话</span>
            </button>
            <button
              type="button"
              className={activeTab === "dossier" ? "is-active" : ""}
              onClick={() => selectAppTab("dossier")}
            >
              <UserRound size={18} />
              <span>名片</span>
            </button>
          </nav>
        ) : null}

        {/* Transparent Click-Through Call HUD over the SAME live 3D Panoramic Stage */}
        <CallOverlayV2
          friend={friend}
          onSimSpeakingChange={setCallSimSpeaking}
        />
      </div>
    </div>
  );
}

export function App() {
  return (
    <AuthGate>
      <SonderV2Shell />
    </AuthGate>
  );
}
