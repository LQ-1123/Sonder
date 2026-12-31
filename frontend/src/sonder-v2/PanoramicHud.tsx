"use client";

import React, { useEffect, useState } from "react";
import {
  BellRing,
  Cloud,
  CloudFog,
  CloudLightning,
  CloudRain,
  CloudSnow,
  Compass,
  EyeOff,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  Sun,
} from "lucide-react";

import type { PersonaProfile } from "../w4/v3/api";
import {
  formatLocalClock,
  type LocalWeatherSnapshot,
  type PenpalFriend,
  type SleepState,
  type WeatherCondition,
} from "./types";
import {
  resolveDaylightPhase,
  type DeskActivityId,
  type MicroActionId,
  type VrmAppearanceConfig,
} from "./vrm/types";
import { VrmCustomizer } from "./vrm/VrmCustomizerPopover";

export const ACTIVITY_OVERRIDE_LABELS: Record<Exclude<DeskActivityId, "idle">, string> = {
  laptop: "在用电脑处理东西",
  drawing: "在素描本上画画",
  gaming: "在玩掌机游戏",
  reading: "在翻书看",
  sleep: "在书桌边小憩",
};

export const MICRO_ACTION_LABELS: Record<Exclude<MicroActionId, "none">, string> = {
  tea: "刚端起热茶抿了一口",
  relaxing: "刚后靠舒展了一下，看了看窗外",
};

type QuickTriggerItem =
  | { kind: "auto"; label: string }
  | { kind: "activity"; id: Exclude<DeskActivityId, "idle">; label: string }
  | { kind: "micro"; id: Exclude<MicroActionId, "none">; label: string };

const PROTOTYPE_QUICK_TRIGGERS: QuickTriggerItem[] = [
  { kind: "auto", label: "自动" },
  { kind: "activity", id: "laptop", label: "电脑" },
  { kind: "activity", id: "drawing", label: "画画" },
  { kind: "activity", id: "gaming", label: "游戏" },
  { kind: "activity", id: "reading", label: "看书" },
  { kind: "micro", id: "tea", label: "喝茶" },
  { kind: "micro", id: "relaxing", label: "放空" },
  { kind: "activity", id: "sleep", label: "小憩" },
];

function WeatherIcon({ condition }: { condition: WeatherCondition }) {
  switch (condition) {
    case "clear":
      return <Sun size={12} aria-hidden />;
    case "rain":
      return <CloudRain size={12} aria-hidden />;
    case "storm":
      return <CloudLightning size={12} aria-hidden />;
    case "snow":
      return <CloudSnow size={12} aria-hidden />;
    case "fog":
      return <CloudFog size={12} aria-hidden />;
    default:
      return <Cloud size={12} aria-hidden />;
  }
}

interface PanoramicHudProps {
  friend: PenpalFriend;
  appearance: VrmAppearanceConfig;
  onChangeAppearance: (next: VrmAppearanceConfig) => void;
  sleepState: SleepState | null;
  personaProfile: PersonaProfile | null;
  chatHidden: boolean;
  onToggleChatHidden: () => void;
  customizerOpen: boolean;
  onToggleCustomizer: () => void;
  isOrbitOffCenter: boolean;
  onResetOrbit: () => void;
  weather?: LocalWeatherSnapshot | null;
  onWake?: () => void;
  waking?: boolean;
  pokeCaption?: string;
  overrideActivity?: DeskActivityId | null;
  activeMicroAction?: MicroActionId;
  onSelectActivity?: (activity: DeskActivityId | null) => void;
  onTriggerMicroAction?: (action: Exclude<MicroActionId, "none">) => void;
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
  chatHidden,
  onToggleChatHidden,
  customizerOpen,
  onToggleCustomizer,
  isOrbitOffCenter,
  onResetOrbit,
  weather = null,
  onWake,
  waking = false,
  pokeCaption = "",
  overrideActivity = null,
  activeMicroAction = "none",
  onSelectActivity,
  onTriggerMicroAction,
  showPreviewTexting = false,
  previewTexting = false,
  onTogglePreviewTexting,
}: PanoramicHudProps) {
  const [localClock, setLocalClock] = useState(() =>
    formatLocalClock("Asia/Shanghai", weather?.beijing_time || friend.localTime),
  );

  useEffect(() => {
    setLocalClock(formatLocalClock("Asia/Shanghai", weather?.beijing_time || friend.localTime));
    const timer = window.setInterval(() => {
      setLocalClock(formatLocalClock("Asia/Shanghai", weather?.beijing_time || friend.localTime));
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [weather?.beijing_time, friend.localTime]);

  const isSleeping = sleepState?.state === "waiting_sleep";
  const daylightInfo = resolveDaylightPhase("Asia/Shanghai", isSleeping);
  const clockDaylight = resolveDaylightPhase("Asia/Shanghai", false);
  const clockPeriodLabel =
    isSleeping && clockDaylight.hour >= 0 && clockDaylight.hour < 5
      ? "凌晨"
      : clockDaylight.label;

  const scheduleEntries = personaProfile?.schedule?.entries ?? [];
  const currentSlot =
    sleepState?.schedule_activity ??
    personaProfile?.schedule?.current ??
    scheduleEntries.find((e) => e.status === "current") ??
    null;
  const nextSlot =
    sleepState?.next_schedule_activity ??
    scheduleEntries.find((e) => e.status === "planned") ??
    null;

  const effectiveOverrideActivity: Exclude<DeskActivityId, "idle"> | null =
    overrideActivity && overrideActivity !== "idle"
      ? overrideActivity
      : sleepState?.override_activity?.activity &&
          sleepState.override_activity.activity !== "idle"
        ? (sleepState.override_activity.activity as Exclude<DeskActivityId, "idle">)
        : null;

  const isMicroDisabled =
    isSleeping ||
    effectiveOverrideActivity === "sleep" ||
    (!effectiveOverrideActivity &&
      (currentSlot as { activity?: string } | null)?.activity === "sleep");

  const effectiveMicroAction: MicroActionId =
    activeMicroAction && activeMicroAction !== "none"
      ? activeMicroAction
      : sleepState?.micro_action?.active && sleepState.micro_action.kind
        ? sleepState.micro_action.kind
        : "none";

  const baseActivityText = effectiveOverrideActivity
    ? sleepState?.override_activity?.activity === effectiveOverrideActivity &&
        sleepState.override_activity.label
      ? sleepState.override_activity.label
      : ACTIVITY_OVERRIDE_LABELS[effectiveOverrideActivity] ?? currentSlot?.title ?? ""
    : currentSlot?.title || friend.localActivity || daylightInfo.label;

  const activeMicroLabel =
    effectiveMicroAction !== "none"
      ? sleepState?.micro_action?.active &&
          sleepState.micro_action.kind === effectiveMicroAction &&
          sleepState.micro_action.label
        ? sleepState.micro_action.label
        : MICRO_ACTION_LABELS[effectiveMicroAction]
      : "";

  const liveActivityCopy =
    activeMicroLabel && baseActivityText
      ? `${baseActivityText} · ${activeMicroLabel}`
      : activeMicroLabel || baseActivityText;

  const activityText = isSleeping
    ? "深夜睡眠中"
    : sleepState?.wake_phase === "insomnia"
      ? "彻底聊精神了，现在睡不着"
      : sleepState?.low_willingness
        ? "被吵醒太多次，有点不想聊"
        : sleepState?.wake_phase === "fatigued"
          ? "犯困中 · 随时可能睡回去"
          : liveActivityCopy;

  const statusLineText = pokeCaption || activityText;

  return (
    <div className="sv2-pano-hud" aria-label={`${friend.name} 的房间状态`}>
      {/* Top-left floating identity & live Beijing clock + local weather */}
      <div className="sv2-hud-top">
        <div className="sv2-hud-identity">
          <div className="sv2-window-name-row">
            <span className="sv2-window-name">{friend.name}</span>
          </div>
          <div className="sv2-window-city">
            {friend.city || "雨声巷 · 暖灯公寓"}
          </div>
          <div className="sv2-hud-clock-line">
            <span className="sv2-window-clock">{localClock || "--:--"}</span>
            <span className="sv2-window-period">{clockPeriodLabel}</span>
            {weather ? (
              <span className="sv2-hud-weather-chip" title="窗外天气">
                <WeatherIcon condition={weather.condition} />
                <span>{weather.label_zh}</span>
                {weather.temp_c !== null ? <span>{weather.temp_c}°</span> : null}
              </span>
            ) : null}
          </div>
          {statusLineText && statusLineText !== clockPeriodLabel ? (
            <div className="sv2-window-activity">
              <span className={`sv2-dot ${isSleeping ? "is-sleeping" : ""}`} aria-hidden />
              <span>{statusLineText}</span>
            </div>
          ) : null}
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

      {/* Bottom-left sleek glass dock (Desktop: direct 3D scene controls + prototype action triggers) */}
      <div className="sv2-hud-dock sv2-desktop-only" role="toolbar" aria-label="笔友空间工具栏">
        <div className="sv2-hud-dock-row">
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
            className={`sv2-glass-dock-btn ${chatHidden ? "is-active" : ""}`}
            onClick={onToggleChatHidden}
            aria-label={chatHidden ? "打开手机" : "隐藏手机看全景"}
            title={chatHidden ? "打开手机" : "隐藏手机看 3D 全景"}
          >
            {chatHidden ? <Smartphone size={14} /> : <EyeOff size={14} />}
            <span>{chatHidden ? "打开手机" : "看全景"}</span>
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

        <div className="sv2-proto-action-strip" role="group" aria-label="动作快捷触发">
          {PROTOTYPE_QUICK_TRIGGERS.map((item) => {
            const isActive =
              item.kind === "auto"
                ? !effectiveOverrideActivity && effectiveMicroAction === "none"
                : item.kind === "activity"
                  ? effectiveOverrideActivity === item.id
                  : effectiveMicroAction === item.id;
            const disabled = item.kind === "micro" && isMicroDisabled;
            return (
              <button
                key={item.kind === "auto" ? "auto" : `${item.kind}-${item.id}`}
                type="button"
                className={`sv2-proto-action-btn ${isActive ? "is-active" : ""}`}
                aria-pressed={isActive}
                disabled={disabled}
                onClick={() => {
                  if (disabled) return;
                  if (item.kind === "auto") {
                    onSelectActivity?.(null);
                  } else if (item.kind === "activity") {
                    onSelectActivity?.(item.id);
                  } else {
                    onTriggerMicroAction?.(item.id);
                  }
                }}
              >
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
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
