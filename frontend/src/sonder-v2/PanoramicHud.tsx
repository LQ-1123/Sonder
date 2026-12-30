"use client";

import React, { useEffect, useState } from "react";
import {
  BellRing,
  BookMarked,
  Brain,
  Compass,
  Eye,
  EyeOff,
  SlidersHorizontal,
  Smartphone,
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
import { resolveDaylightPhase, type VrmAppearanceConfig } from "./vrm/types";
import { VrmCustomizer } from "./vrm/VrmCustomizerPopover";

interface PanoramicHudProps {
  friend: PenpalFriend;
  appearance: VrmAppearanceConfig;
  onChangeAppearance: (next: VrmAppearanceConfig) => void;
  sleepState: SleepState | null;
  personaProfile: PersonaProfile | null;
  memoryCount: number;
  hasNewMemory: boolean;
  expressionCount: number;
  practiceSummary: PracticeSummary | null;
  activeDrawer: WorkbenchTab | null;
  onOpenDrawer: (tab: WorkbenchTab) => void;
  chatHidden: boolean;
  onToggleChatHidden: () => void;
  customizerOpen: boolean;
  onToggleCustomizer: () => void;
  isOrbitOffCenter: boolean;
  onResetOrbit: () => void;
  onWake?: () => void;
  waking?: boolean;
  pokeCaption?: string;
  showPreviewTexting?: boolean;
  previewTexting?: boolean;
  onTogglePreviewTexting?: () => void;
}

export function PanoramicHud({
  friend,
  appearance,
  onChangeAppearance,
  sleepState,
  personaProfile,
  memoryCount,
  hasNewMemory,
  expressionCount,
  practiceSummary,
  activeDrawer,
  onOpenDrawer,
  chatHidden,
  onToggleChatHidden,
  customizerOpen,
  onToggleCustomizer,
  isOrbitOffCenter,
  onResetOrbit,
  onWake,
  waking = false,
  pokeCaption = "",
  showPreviewTexting = false,
  previewTexting = false,
  onTogglePreviewTexting,
}: PanoramicHudProps) {
  const [localClock, setLocalClock] = useState(() =>
    formatLocalClock(friend.timezone, friend.localTime),
  );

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
    : sleepState?.wake_phase === "insomnia"
      ? "彻底聊精神了，现在睡不着"
      : sleepState?.low_willingness
        ? "被吵醒太多次，有点不想聊"
        : sleepState?.wake_phase === "fatigued"
          ? "犯困中 · 随时可能睡回去"
          : currentSlot?.title || friend.localActivity || daylightInfo.label;

  return (
    <div className="sv2-pano-hud" aria-label={`${friend.name} 的 3D 异地空间状态`}>
      {/* Top-left floating identity & live city clock */}
      <div className="sv2-hud-top">
        <div className="sv2-hud-identity">
          <div className="sv2-window-name-row">
            <span className="sv2-window-name">{friend.name}</span>
            <span className="sv2-window-ai-pill">AI</span>
            <span className="sv2-hud-lang-chip">{friend.languageLabel}</span>
          </div>
          <div className="sv2-window-city">
            {friend.flag} {[friend.city, friend.country].filter(Boolean).join(", ")}
          </div>
          <div className="sv2-hud-clock-line">
            <span className="sv2-window-clock">{localClock || "--:--"}</span>
            <span className="sv2-window-period">{daylightInfo.label}</span>
          </div>
          <div className="sv2-window-activity">
            <span className={`sv2-dot ${isSleeping ? "is-sleeping" : ""}`} aria-hidden />
            <span>{pokeCaption || activityText}</span>
          </div>
          {nextSlot && !isSleeping ? (
            <div className="sv2-hud-next-slot">
              <Sparkles size={11} aria-hidden />
              <span>稍后：{nextSlot.title}</span>
            </div>
          ) : null}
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
      </div>

      {/* Subtle sleeping zzz indicator */}
      {isSleeping ? (
        <div className="sv2-sleep-zzz is-pano" aria-hidden>
          <span>z</span>
          <span>z</span>
          <span>Z</span>
        </div>
      ) : null}

      {/* Floating 3D Customizer Popover (sits on far left so penpal stays visible) */}
      {customizerOpen ? (
        <div className="sv2-hud-customizer-wrap">
          <VrmCustomizer
            storageKey={friend.id}
            appearance={appearance}
            onChange={onChangeAppearance}
            mode="popover"
            onClose={onToggleCustomizer}
          />
        </div>
      ) : null}

      {/* Bottom-left sleek glass dock (Desktop) */}
      <div className="sv2-hud-dock sv2-desktop-only" role="toolbar" aria-label="笔友空间工具栏">
        <button
          type="button"
          className={`sv2-glass-dock-btn ${customizerOpen ? "is-active" : ""}`}
          onClick={onToggleCustomizer}
          aria-label="调整笔友 3D 外观"
        >
          <SlidersHorizontal size={14} />
          <span>换装</span>
        </button>

        <button
          type="button"
          className={`sv2-glass-dock-btn ${activeDrawer === "memories" ? "is-active" : ""}`}
          onClick={() => onOpenDrawer("memories")}
        >
          <Brain size={14} />
          <span>TA 眼里的你</span>
          {memoryCount > 0 ? <em className="sv2-glass-count">{memoryCount}</em> : null}
          {hasNewMemory ? (
            <span className="sv2-new-dot" title="TA 刚刚记住了新细节" aria-label="有新记忆" />
          ) : null}
        </button>

        <button
          type="button"
          className={`sv2-glass-dock-btn ${activeDrawer === "expressions" ? "is-active" : ""}`}
          onClick={() => onOpenDrawer("expressions")}
          title={
            practiceSummary
              ? `近 ${practiceSummary.windowDays} 天练习量 ${practiceSummary.practiceUnits}`
              : undefined
          }
        >
          <BookMarked size={14} />
          <span>表达本</span>
          {expressionCount > 0 ? <em className="sv2-glass-count">{expressionCount}</em> : null}
        </button>

        <button
          type="button"
          className={`sv2-glass-dock-btn ${activeDrawer === "dossier" ? "is-active" : ""}`}
          onClick={() => onOpenDrawer("dossier")}
        >
          <UserRound size={14} />
          <span>笔友档案</span>
        </button>

        <button
          type="button"
          className={`sv2-glass-dock-btn ${chatHidden ? "is-active" : ""}`}
          onClick={onToggleChatHidden}
          aria-label={chatHidden ? "显示对话窗" : "隐藏对话看全景"}
          title={chatHidden ? "显示对话窗" : "隐藏对话看 3D 全景"}
        >
          {chatHidden ? <Eye size={14} /> : <EyeOff size={14} />}
          <span>{chatHidden ? "显示对话" : "看全景"}</span>
        </button>

        {showPreviewTexting && onTogglePreviewTexting ? (
          <button
            type="button"
            className={`sv2-glass-dock-btn ${previewTexting ? "is-active" : ""}`}
            onClick={onTogglePreviewTexting}
          >
            <Smartphone size={14} />
            <span>{previewTexting ? "放下手机" : "试看玩手机"}</span>
          </button>
        ) : null}

        {isOrbitOffCenter ? (
          <button
            type="button"
            className="sv2-glass-dock-btn"
            onClick={onResetOrbit}
            aria-label="重置 3D 视角"
          >
            <Compass size={14} />
            <span>重置视角</span>
          </button>
        ) : null}
      </div>

      {/* Mobile compact floating orbit reset + hint */}
      {isOrbitOffCenter ? (
        <button
          type="button"
          className="sv2-glass-dock-btn sv2-mobile-orbit-reset sv2-mobile-only"
          onClick={onResetOrbit}
          aria-label="重置 3D 视角"
        >
          <Compass size={13} />
          <span>重置视角</span>
        </button>
      ) : null}
    </div>
  );
}
