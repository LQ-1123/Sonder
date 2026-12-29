"use client";

import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { BookMarked, Brain, MessageSquare, UserRound, X } from "lucide-react";

import { installAudioBus } from "../w4/audioBus";
import { installApiIdentity, type PersonaProfile } from "../w4/v3/api";
import { AuthGate } from "../w4/v3/AuthGate";
import { callSession } from "../w4/v3/callSession";
import {
  applyThemePreference,
  expressionApi,
  loadBootstrap,
  loadPenpalProfile,
  memoryApi,
  readStoredThemeMode,
} from "./api";
import { CallOverlayV2 } from "./CallOverlayV2";
import { ChatWorkspace } from "./ChatWorkspace";
import { ExpressionsPanel } from "./ExpressionsPanel";
import { LivingWindowPane } from "./LivingWindowPane";
import { MemoryInspector } from "./MemoryInspector";
import { PenpalDossier } from "./PenpalDossier";
import { PenpalStudio } from "./PenpalStudio";
import "./styles.css";
import type {
  ExpressionItem,
  MobileTab,
  PenpalFriend,
  PenpalLockState,
  PracticeSummary,
  SleepState,
  ThemeMode,
  WorkbenchTab,
} from "./types";
import { loadAppearance, saveAppearance } from "./vrm/storage";
import {
  defaultAppearanceForFriend,
  type VrmAppearanceConfig,
  type VrmMoodState,
} from "./vrm/types";

/* Patch window.fetch with session/device identity before AuthGate mounts */
installApiIdentity();

function useCallSnapshot() {
  return useSyncExternalStore(
    (listener) => callSession.subscribe(() => listener()),
    callSession.getSnapshot,
    () => null,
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
  const [wokenUntil, setWokenUntil] = useState(0);
  const [pokedUntil, setPokedUntil] = useState(0);
  const [pokeCaption, setPokeCaption] = useState("");
  const [wakeSignal, setWakeSignal] = useState(0);

  // Desktop slide-over drawer (default closed for calm 2-plane focus)
  const [drawerTab, setDrawerTab] = useState<WorkbenchTab | null>(null);
  const [mobileTab, setMobileTab] = useState<MobileTab>("chat");
  const [memoryCount, setMemoryCount] = useState<number>(0);
  const [hasNewMemory, setHasNewMemory] = useState(false);
  const [memoryRefreshTick, setMemoryRefreshTick] = useState(0);

  const memoryTimerRef = useRef<number | null>(null);
  const pokeTimerRef = useRef<number | null>(null);
  const wokenTimerRef = useRef<number | null>(null);
  const lastSeenMemoryCountRef = useRef<number | null>(null);

  const call = useCallSnapshot();
  const isCallFullScreen = Boolean(call && !call.minimized);

  useEffect(() => {
    installAudioBus();
    applyThemePreference(readStoredThemeMode(), false);
    return () => {
      if (memoryTimerRef.current) window.clearTimeout(memoryTimerRef.current);
      if (pokeTimerRef.current) window.clearTimeout(pokeTimerRef.current);
      if (wokenTimerRef.current) window.clearTimeout(wokenTimerRef.current);
    };
  }, []);

  // Close desktop slide-over drawer on Escape
  useEffect(() => {
    if (!drawerTab) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDrawerTab(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawerTab]);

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

  // Fetch penpal schedule/dossier once at shell level for both Living Window & Dossier drawer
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

  // Keep memory count synced quietly in background so new-memory dot lights up without open drawer
  useEffect(() => {
    if (!friend?.id) return;
    let alive = true;
    void memoryApi
      .list(friend.id)
      .then((res) => {
        if (!alive) return;
        const count = (res.items ?? []).length;
        setMemoryCount(count);
        if (
          lastSeenMemoryCountRef.current !== null &&
          count > lastSeenMemoryCountRef.current &&
          drawerTab !== "memories" &&
          mobileTab !== "memories"
        ) {
          setHasNewMemory(true);
        }
        if (lastSeenMemoryCountRef.current === null) {
          lastSeenMemoryCountRef.current = count;
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [friend?.id, memoryRefreshTick, drawerTab, mobileTab]);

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
    // Background memory extraction runs asynchronously right after a turn.
    if (memoryTimerRef.current) window.clearTimeout(memoryTimerRef.current);
    memoryTimerRef.current = window.setTimeout(() => {
      setMemoryRefreshTick((n) => n + 1);
    }, 4500);
  }, []);

  const handleWoken = useCallback(() => {
    const until = Date.now() + 7500;
    setWokenUntil(until);
    setPokeCaption("刚被吵醒，还有点起床气…");
    if (wokenTimerRef.current) window.clearTimeout(wokenTimerRef.current);
    wokenTimerRef.current = window.setTimeout(() => {
      setWokenUntil(0);
      setPokeCaption("");
    }, 7500);
  }, []);

  const handlePoke = useCallback(() => {
    if (!friend) return;
    const isSleeping = sleepState?.state === "waiting_sleep";
    const until = Date.now() + 2200;
    setPokedUntil(until);
    setPokeCaption(
      isSleeping
        ? `嘘，${friend.name} 睡得很沉，点下方可轻敲叫醒`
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

  const openDesktopDrawer = useCallback((tab: WorkbenchTab) => {
    setDrawerTab((prev) => (prev === tab ? null : tab));
    if (tab === "memories") {
      setHasNewMemory(false);
    }
  }, []);

  const selectMobileTab = useCallback((tab: MobileTab) => {
    setMobileTab(tab);
    if (tab === "memories") {
      setHasNewMemory(false);
    }
  }, []);

  const handleMemoryCountChange = useCallback((count: number) => {
    setMemoryCount(count);
    lastSeenMemoryCountRef.current = count;
  }, []);

  const nowTs = Date.now();
  const isSleeping = sleepState?.state === "waiting_sleep";
  const vrmMood: VrmMoodState = speaking
    ? "speaking"
    : wokenUntil > nowTs
      ? "woken"
      : isSleeping
        ? pokedUntil > nowTs
          ? "poked"
          : "sleeping"
        : pokedUntil > nowTs
          ? "poked"
          : thinking
            ? "thinking"
            : "idle";

  if (loading) {
    return (
      <div className="sv2-root">
        <div className="sv2-screen-center">
          <span className="sv2-wordmark">SONDER</span>
          <p>正在打开你的笔友窗桌…</p>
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

  const activeMobileSheet: WorkbenchTab | null = mobileTab !== "chat" ? mobileTab : null;
  const shownDrawerTab: WorkbenchTab | null = drawerTab ?? activeMobileSheet;

  return (
    <div className="sv2-root">
      <div className="sv2-workbench">
        {/* Desktop Left Living Presence Pane (hidden on <1024px where mobile peek takes over) */}
        <div className="sv2-presence-slot">
          <LivingWindowPane
            friend={friend}
            appearance={appearance}
            onChangeAppearance={handleChangeAppearance}
            mood={vrmMood}
            sleepState={sleepState}
            personaProfile={personaProfile}
            memoryCount={memoryCount}
            hasNewMemory={hasNewMemory}
            expressionCount={expressions.length}
            practiceSummary={practiceSummary}
            activeDrawer={drawerTab}
            onOpenDrawer={openDesktopDrawer}
            onPoke={handlePoke}
            onWake={() => setWakeSignal((n) => n + 1)}
            paused={isCallFullScreen}
            pokeCaption={pokeCaption}
          />
        </div>

        {/* Right Primary Correspondence Stream */}
        <div
          className={`sv2-chat-slot ${mobileTab !== "chat" ? "sv2-mobile-hidden" : ""}`}
        >
          <ChatWorkspace
            friend={friend}
            theme={theme}
            onToggleTheme={handleToggleTheme}
            inspectorOpen={drawerTab !== null}
            onToggleInspector={() =>
              setDrawerTab((prev) => (prev ? null : "memories"))
            }
            onOpenDrawerTab={openDesktopDrawer}
            onTurnComplete={handleTurnComplete}
            onSaveExpression={handleSaveExpression}
            appearance={appearance}
            onChangeAppearance={handleChangeAppearance}
            vrmMood={vrmMood}
            personaProfile={personaProfile}
            pokeCaption={pokeCaption}
            onPoke={handlePoke}
            onSleepStateChange={setSleepState}
            onSpeakingChange={setSpeaking}
            onThinkingChange={setThinking}
            onWoken={handleWoken}
            externalWakeSignal={wakeSignal}
            pauseMobileVrm={isCallFullScreen}
            hasNewMemory={hasNewMemory}
          />
        </div>

        {/* Desktop Slide-Over Drawer (on demand) & Mobile Full-Tab Inspector */}
        {shownDrawerTab ? (
          <>
            {drawerTab ? (
              <div
                className="sv2-drawer-backdrop"
                onClick={() => setDrawerTab(null)}
                aria-hidden
              />
            ) : null}
            <aside
              className={`sv2-drawer ${drawerTab ? "is-desktop-open" : ""} ${
                activeMobileSheet ? "is-mobile-open" : ""
              }`}
              aria-label="记忆本、表达本与笔友档案"
            >
              <div className="sv2-drawer-head">
                <div className="sv2-inspector-tabs" role="tablist" aria-label="笔记本切换">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={shownDrawerTab === "memories"}
                    className={`sv2-inspector-tab ${
                      shownDrawerTab === "memories" ? "is-active" : ""
                    }`}
                    onClick={() => {
                      if (drawerTab) setDrawerTab("memories");
                      else setMobileTab("memories");
                      setHasNewMemory(false);
                    }}
                  >
                    <span>TA 眼里的你</span>
                    {memoryCount > 0 ? <span className="sv2-tab-count">{memoryCount}</span> : null}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={shownDrawerTab === "expressions"}
                    className={`sv2-inspector-tab ${
                      shownDrawerTab === "expressions" ? "is-active" : ""
                    }`}
                    onClick={() => {
                      if (drawerTab) setDrawerTab("expressions");
                      else setMobileTab("expressions");
                    }}
                  >
                    <span>表达本</span>
                    {expressions.length > 0 ? (
                      <span className="sv2-tab-count">{expressions.length}</span>
                    ) : null}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={shownDrawerTab === "dossier"}
                    className={`sv2-inspector-tab ${
                      shownDrawerTab === "dossier" ? "is-active" : ""
                    }`}
                    onClick={() => {
                      if (drawerTab) setDrawerTab("dossier");
                      else setMobileTab("dossier");
                    }}
                  >
                    <span>笔友档案</span>
                  </button>
                </div>

                {drawerTab ? (
                  <button
                    type="button"
                    className="sv2-icon-btn sv2-drawer-close"
                    onClick={() => setDrawerTab(null)}
                    aria-label="收起侧抽屉"
                    title="收起 (Esc)"
                  >
                    <X size={16} />
                  </button>
                ) : null}
              </div>

              <div className="sv2-inspector-body">
                {shownDrawerTab === "memories" ? (
                  <MemoryInspector
                    friendId={friend.id}
                    friendName={friend.name}
                    refreshTick={memoryRefreshTick}
                    onCountChange={handleMemoryCountChange}
                  />
                ) : shownDrawerTab === "expressions" ? (
                  <ExpressionsPanel
                    expressions={expressions}
                    onChange={setExpressions}
                    practiceSummary={practiceSummary}
                  />
                ) : (
                  <PenpalDossier
                    friend={friend}
                    penpal={penpal}
                    theme={theme}
                    onChangeTheme={handleChangeTheme}
                    initialProfile={personaProfile}
                  />
                )}
              </div>
            </aside>
          </>
        ) : null}

        {/* Mobile bottom switcher (<1024px) */}
        <nav className="sv2-mobile-nav" aria-label="底部导航">
          <button
            type="button"
            className={mobileTab === "chat" ? "is-active" : ""}
            onClick={() => selectMobileTab("chat")}
          >
            <MessageSquare size={18} />
            <span>对话</span>
          </button>
          <button
            type="button"
            className={mobileTab === "memories" ? "is-active" : ""}
            onClick={() => selectMobileTab("memories")}
          >
            <Brain size={18} />
            <span>
              TA 眼里的你
              {hasNewMemory ? <i className="sv2-new-dot-inline" aria-hidden /> : null}
            </span>
          </button>
          <button
            type="button"
            className={mobileTab === "expressions" ? "is-active" : ""}
            onClick={() => selectMobileTab("expressions")}
          >
            <BookMarked size={18} />
            <span>表达本</span>
          </button>
          <button
            type="button"
            className={mobileTab === "dossier" ? "is-active" : ""}
            onClick={() => selectMobileTab("dossier")}
          >
            <UserRound size={18} />
            <span>笔友档案</span>
          </button>
        </nav>
      </div>

      <CallOverlayV2
        friend={friend}
        appearance={appearance}
        onChangeAppearance={handleChangeAppearance}
        isSleeping={isSleeping}
      />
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
