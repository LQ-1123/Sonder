"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { BookMarked, Brain, MessageSquare, UserRound } from "lucide-react";

import { installAudioBus } from "../w4/audioBus";
import { installApiIdentity } from "../w4/v3/api";
import { AuthGate } from "../w4/v3/AuthGate";
import {
  applyThemePreference,
  expressionApi,
  loadBootstrap,
  readStoredThemeMode,
} from "./api";
import { CallOverlayV2 } from "./CallOverlayV2";
import { ChatWorkspace } from "./ChatWorkspace";
import { ExpressionsPanel } from "./ExpressionsPanel";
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
  ThemeMode,
  WorkbenchTab,
} from "./types";

/* Patch window.fetch with session/device identity before AuthGate mounts */
installApiIdentity();

function SonderV2Shell() {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [penpal, setPenpal] = useState<PenpalLockState | null>(null);
  const [friend, setFriend] = useState<PenpalFriend | null>(null);
  const [expressions, setExpressions] = useState<ExpressionItem[]>([]);
  const [practiceSummary, setPracticeSummary] = useState<PracticeSummary | null>(null);

  const [theme, setTheme] = useState<ThemeMode>(() => readStoredThemeMode());
  const [inspectorTab, setInspectorTab] = useState<WorkbenchTab>("memories");
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [mobileTab, setMobileTab] = useState<MobileTab>("chat");
  const [memoryCount, setMemoryCount] = useState<number>(0);
  const [memoryRefreshTick, setMemoryRefreshTick] = useState(0);

  const memoryTimerRef = useRef<number | null>(null);

  useEffect(() => {
    installAudioBus();
    applyThemePreference(readStoredThemeMode(), false);
    return () => {
      if (memoryTimerRef.current) window.clearTimeout(memoryTimerRef.current);
    };
  }, []);

  const refreshBootstrap = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const data = await loadBootstrap();
      setPenpal(data.penpal);
      setFriend(data.friend);
      setExpressions(data.expressions);
      setPracticeSummary(data.practiceSummary);
    } catch (err) {
      setError(err instanceof Error ? err.message : "连接服务失败，请重试");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshBootstrap();
  }, [refreshBootstrap]);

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
    }, 3500);
  }, []);

  const handleSaveExpression = useCallback(
    async (better: string, original: string, why: string) => {
      const created = await expressionApi.add(better, original, why);
      setExpressions((prev) => [created, ...prev]);
    },
    [],
  );

  const selectDesktopTab = (tab: WorkbenchTab) => {
    setInspectorTab(tab);
    setInspectorOpen(true);
  };

  const selectMobileTab = (tab: MobileTab) => {
    setMobileTab(tab);
    if (tab !== "chat") {
      setInspectorTab(tab);
    }
  };

  if (loading) {
    return (
      <div className="sv2-root">
        <div className="sv2-screen-center">
          <span className="sv2-wordmark">SONDER</span>
          <p>正在打开你的笔友书桌…</p>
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

  const activeInspectorTab: WorkbenchTab =
    mobileTab !== "chat" ? mobileTab : inspectorTab;

  return (
    <div className="sv2-root">
      <div
        className={`sv2-workbench ${inspectorOpen ? "" : "is-inspector-collapsed"}`}
      >
        <div
          className={mobileTab !== "chat" ? "sv2-mobile-hidden" : ""}
          style={{ display: "flex", flexDirection: "column", minHeight: 0, minWidth: 0 }}
        >
          <ChatWorkspace
            friend={friend}
            theme={theme}
            onToggleTheme={handleToggleTheme}
            inspectorOpen={inspectorOpen}
            onToggleInspector={() => setInspectorOpen((prev) => !prev)}
            onTurnComplete={handleTurnComplete}
            onSaveExpression={handleSaveExpression}
          />
        </div>

        {/* Right persistent inspector on desktop (default open on TA 眼里的你); full tab on mobile */}
        <aside
          className={`sv2-inspector ${mobileTab === "chat" ? "sv2-mobile-hidden" : ""}`}
          aria-label="记忆本、表达本与笔友档案"
        >
          <div className="sv2-inspector-tabs" role="tablist" aria-label="右侧栏切换">
            <button
              type="button"
              role="tab"
              aria-selected={activeInspectorTab === "memories"}
              className={`sv2-inspector-tab ${
                activeInspectorTab === "memories" ? "is-active" : ""
              }`}
              onClick={() => selectDesktopTab("memories")}
            >
              <span>TA 眼里的你</span>
              {memoryCount > 0 ? <span className="sv2-tab-count">{memoryCount}</span> : null}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeInspectorTab === "expressions"}
              className={`sv2-inspector-tab ${
                activeInspectorTab === "expressions" ? "is-active" : ""
              }`}
              onClick={() => selectDesktopTab("expressions")}
            >
              <span>表达本</span>
              {expressions.length > 0 ? (
                <span className="sv2-tab-count">{expressions.length}</span>
              ) : null}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeInspectorTab === "dossier"}
              className={`sv2-inspector-tab ${
                activeInspectorTab === "dossier" ? "is-active" : ""
              }`}
              onClick={() => selectDesktopTab("dossier")}
            >
              <span>笔友档案</span>
            </button>
          </div>

          <div className="sv2-inspector-body">
            {activeInspectorTab === "memories" ? (
              <MemoryInspector
                friendId={friend.id}
                friendName={friend.name}
                refreshTick={memoryRefreshTick}
                onCountChange={setMemoryCount}
              />
            ) : activeInspectorTab === "expressions" ? (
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
              />
            )}
          </div>
        </aside>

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
            <span>TA 眼里的你</span>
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

      <CallOverlayV2 friend={friend} />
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
