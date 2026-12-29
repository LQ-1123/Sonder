"use client";

import React, { useEffect, useState } from "react";
import {
  BellRing,
  BookMarked,
  Brain,
  ChevronRight,
  Cpu,
  SlidersHorizontal,
  Sparkles,
  UserRound,
} from "lucide-react";

import type { PersonaProfile } from "../w4/v3/api";
import {
  formatLocalClock,
  type PenpalFriend,
  type PracticeSummary,
  type SleepState,
  type WorkbenchTab,
} from "./types";
import {
  resolveDaylightPhase,
  type VrmAppearanceConfig,
  type VrmMoodState,
} from "./vrm/types";
import { VrmCanvas } from "./vrm/VrmCanvas";
import { VrmCustomizer } from "./vrm/VrmCustomizerPopover";

interface LivingWindowPaneProps {
  friend: PenpalFriend;
  appearance: VrmAppearanceConfig;
  onChangeAppearance: (next: VrmAppearanceConfig) => void;
  mood: VrmMoodState;
  sleepState: SleepState | null;
  personaProfile: PersonaProfile | null;
  memoryCount: number;
  hasNewMemory: boolean;
  expressionCount: number;
  practiceSummary: PracticeSummary | null;
  activeDrawer: WorkbenchTab | null;
  onOpenDrawer: (tab: WorkbenchTab) => void;
  onPoke: () => void;
  onWake?: () => void;
  waking?: boolean;
  paused?: boolean;
  pokeCaption?: string;
}

export function LivingWindowPane({
  friend,
  appearance,
  onChangeAppearance,
  mood,
  sleepState,
  personaProfile,
  memoryCount,
  hasNewMemory,
  expressionCount,
  practiceSummary,
  activeDrawer,
  onOpenDrawer,
  onPoke,
  onWake,
  waking = false,
  paused = false,
  pokeCaption = "",
}: LivingWindowPaneProps) {
  const [localClock, setLocalClock] = useState(() =>
    formatLocalClock(friend.timezone, friend.localTime),
  );
  const [customizerOpen, setCustomizerOpen] = useState(false);

  useEffect(() => {
    setLocalClock(formatLocalClock(friend.timezone, friend.localTime));
    const timer = window.setInterval(() => {
      setLocalClock(formatLocalClock(friend.timezone, friend.localTime));
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [friend.timezone, friend.localTime]);

  const isSleeping = sleepState?.state === "waiting_sleep";
  const daylightInfo = resolveDaylightPhase(friend.timezone, isSleeping);

  const scheduleEntries = personaProfile?.schedule?.entries ?? [];
  const currentSlot =
    personaProfile?.schedule?.current ??
    scheduleEntries.find((e) => e.status === "current") ??
    null;
  const nextSlot = scheduleEntries.find((e) => e.status === "planned") ?? null;

  const activityText = isSleeping
    ? "深夜睡眠中"
    : currentSlot?.title || friend.localActivity || daylightInfo.label;

  const toggleRenderMode = () => {
    onChangeAppearance({
      ...appearance,
      renderMode: appearance.renderMode === "3d" ? "2d" : "3d",
    });
  };

  return (
    <aside className="sv2-presence-pane" aria-label={`${friend.name} 的异地窗景`}>
      {/* Top Hero Atmospheric VRM Window */}
      <div
        className={`sv2-living-window sv2-sky-${daylightInfo.phase} ${
          isSleeping ? "is-sleeping" : ""
        } ${mood === "woken" ? "is-woken" : ""}`}
      >
        <div className="sv2-window-scrim-top" aria-hidden />
        <div className="sv2-window-scrim-bottom" aria-hidden />

        {/* Window Top Bar: Identity + Local Clock + Quiet Controls */}
        <div className="sv2-window-top">
          <div className="sv2-window-identity">
            <div className="sv2-window-name-row">
              <span className="sv2-window-name">{friend.name}</span>
              <span className="sv2-window-ai-pill">AI</span>
            </div>
            <div className="sv2-window-city">
              {friend.flag} {[friend.city, friend.country].filter(Boolean).join(", ")}
            </div>
          </div>

          <div className="sv2-window-controls">
            <button
              type="button"
              className="sv2-glass-btn"
              onClick={toggleRenderMode}
              aria-label={appearance.renderMode === "3d" ? "切换 2D 省电模式" : "切换 3D 活态模式"}
              title={appearance.renderMode === "3d" ? "切换 2D 省电模式" : "切换 3D 活态模式"}
            >
              <Cpu size={13} />
              <span>{appearance.renderMode === "3d" ? "3D" : "2D"}</span>
            </button>
            <button
              type="button"
              className={`sv2-glass-btn ${customizerOpen ? "is-active" : ""}`}
              onClick={() => setCustomizerOpen((prev) => !prev)}
              aria-label="调整笔友外观"
              title="形象与换装"
            >
              <SlidersHorizontal size={13} />
              <span>换装</span>
            </button>
          </div>
        </div>

        {/* Center 3D VRM Stage or 2D Breathing Portrait */}
        <div className="sv2-window-stage-wrap">
          {appearance.renderMode === "3d" ? (
            <VrmCanvas
              appearance={appearance}
              storageKey={friend.id}
              mood={mood}
              daylight={daylightInfo.phase}
              paused={paused}
              variant="window"
              fallbackAvatar={friend.avatar}
              friendName={friend.name}
              onPoke={onPoke}
            />
          ) : (
            <button
              type="button"
              className="sv2-window-2d-stage"
              onClick={onPoke}
              aria-label={`与 ${friend.name} 互动`}
            >
              <div
                className={`sv2-window-2d-halo ${
                  mood === "speaking" ? "is-speaking" : isSleeping ? "is-sleeping" : ""
                }`}
              >
                <img
                  className="sv2-window-2d-avatar"
                  src={friend.avatar}
                  alt={friend.name}
                  width={108}
                  height={108}
                />
              </div>
              <span className="sv2-window-2d-hint">2D 省电模式</span>
            </button>
          )}

          {isSleeping ? (
            <div className="sv2-sleep-zzz" aria-hidden>
              <span>z</span>
              <span>z</span>
              <span>Z</span>
            </div>
          ) : null}
        </div>

        {/* Window Bottom Overlay: Live Local Time + Activity + Poke/Wake */}
        <div className="sv2-window-bottom">
          <div className="sv2-window-clock-row">
            <span className="sv2-window-clock">{localClock || "--:--"}</span>
            <span className="sv2-window-period">{daylightInfo.label}</span>
          </div>
          <div className="sv2-window-activity">
            <span className={`sv2-dot ${isSleeping ? "is-sleeping" : ""}`} aria-hidden />
            <span>{pokeCaption || activityText}</span>
          </div>
          {isSleeping && onWake ? (
            <button
              type="button"
              className="sv2-window-wake-btn"
              disabled={waking}
              onClick={onWake}
            >
              <BellRing size={13} />
              {waking ? "轻敲叫醒中…" : "轻敲叫醒"}
            </button>
          ) : null}
        </div>

        {/* Customizer Popover inside Living Window */}
        {customizerOpen ? (
          <VrmCustomizer
            storageKey={friend.id}
            appearance={appearance}
            onChange={onChangeAppearance}
            mode="popover"
            onClose={() => setCustomizerOpen(false)}
          />
        ) : null}
      </div>

      {/* Lower Quiet Presence Footer: Schedule One-Liner + Hairline Drawer Nav */}
      <div className="sv2-presence-footer">
        <div className="sv2-presence-schedule-line">
          <Sparkles size={13} aria-hidden />
          <span>
            {currentSlot
              ? `此刻：${currentSlot.title}`
              : friend.localActivity
                ? `此刻：${friend.localActivity}`
                : `${friend.city} · ${daylightInfo.label}`}
            {nextSlot ? ` · 稍后 ${nextSlot.title}` : ""}
          </span>
        </div>

        <nav className="sv2-presence-nav" aria-label="笔友笔记本">
          <button
            type="button"
            className={`sv2-presence-row ${activeDrawer === "memories" ? "is-active" : ""}`}
            onClick={() => onOpenDrawer("memories")}
          >
            <span className="sv2-presence-row-icon">
              <Brain size={15} />
            </span>
            <span className="sv2-presence-row-text">
              <strong>
                TA 眼里的你
                {hasNewMemory ? (
                  <span className="sv2-new-dot" title="TA 刚刚记住了新细节" aria-label="有新记忆" />
                ) : null}
              </strong>
              <small>查看、修改或遗忘 TA 记住的细节</small>
            </span>
            <span className="sv2-presence-row-meta">
              {memoryCount > 0 ? <span className="sv2-tab-count">{memoryCount}</span> : null}
              <ChevronRight size={14} />
            </span>
          </button>

          <button
            type="button"
            className={`sv2-presence-row ${activeDrawer === "expressions" ? "is-active" : ""}`}
            onClick={() => onOpenDrawer("expressions")}
          >
            <span className="sv2-presence-row-icon">
              <BookMarked size={15} />
            </span>
            <span className="sv2-presence-row-text">
              <strong>表达本</strong>
              <small>
                {practiceSummary
                  ? `近 7 天练习量 ${practiceSummary.practiceUnits}`
                  : "收藏聊天中润色出的地道表达"}
              </small>
            </span>
            <span className="sv2-presence-row-meta">
              {expressionCount > 0 ? <span className="sv2-tab-count">{expressionCount}</span> : null}
              <ChevronRight size={14} />
            </span>
          </button>

          <button
            type="button"
            className={`sv2-presence-row ${activeDrawer === "dossier" ? "is-active" : ""}`}
            onClick={() => onOpenDrawer("dossier")}
          >
            <span className="sv2-presence-row-icon">
              <UserRound size={15} />
            </span>
            <span className="sv2-presence-row-text">
              <strong>笔友档案</strong>
              <small>已锁定 · 今日日程与外观设置</small>
            </span>
            <span className="sv2-presence-row-meta">
              <ChevronRight size={14} />
            </span>
          </button>
        </nav>
      </div>
    </aside>
  );
}
