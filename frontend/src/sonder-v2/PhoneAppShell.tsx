"use client";

import React, { useEffect, useState } from "react";
import { BookMarked, Brain, MessageSquare, Moon, UserRound } from "lucide-react";

import type { PhoneAppTab } from "./types";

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

export interface PhoneAppShellProps {
  activeTab: PhoneAppTab;
  onSelectTab: (tab: PhoneAppTab) => void;
  isTextingActive: boolean;
  isSpeaking: boolean;
  isSleeping: boolean;
  memoryCount: number;
  hasNewMemory: boolean;
  expressionCount: number;
  chatSlot: React.ReactNode;
  memoriesSlot: React.ReactNode;
  expressionsSlot: React.ReactNode;
  dossierSlot: React.ReactNode;
}

export function PhoneAppShell({
  activeTab,
  onSelectTab,
  isTextingActive,
  isSpeaking,
  isSleeping,
  memoryCount,
  hasNewMemory,
  expressionCount,
  chatSlot,
  memoriesSlot,
  expressionsSlot,
  dossierSlot,
}: PhoneAppShellProps) {
  const [userClock, setUserClock] = useState(() => formatUserClock());

  useEffect(() => {
    setUserClock(formatUserClock());
    const timer = window.setInterval(() => {
      setUserClock(formatUserClock());
    }, 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const islandExpanded = isTextingActive || isSpeaking || isSleeping;

  return (
    <div className="sv2-phone-screen">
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
          ) : isSpeaking ? (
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
            <rect
              x="0.75"
              y="1"
              width="17.5"
              height="9"
              rx="2.6"
              stroke="currentColor"
              strokeWidth="1.2"
              opacity="0.75"
            />
            <rect x="2.6" y="2.8" width="12.6" height="5.4" rx="1.2" fill="currentColor" />
            <rect
              x="19.5"
              y="3.6"
              width="1.6"
              height="3.8"
              rx="0.8"
              fill="currentColor"
              opacity="0.55"
            />
          </svg>
        </span>
      </div>

      {/* Mobile subtle sheet drag handle */}
      <div className="sv2-mobile-sheet-pill sv2-mobile-only" aria-hidden="true" />

      {/* App viewport: keep ChatWorkspace mounted so streaming/audio/timers persist across tabs */}
      <div className="sv2-phone-viewport">
        <div
          className={`sv2-phone-pane sv2-phone-pane-chat ${
            activeTab === "chat" ? "is-active" : "is-hidden"
          }`}
          role="tabpanel"
          aria-hidden={activeTab !== "chat"}
        >
          {chatSlot}
        </div>

        {activeTab === "dossier" ? (
          <div className="sv2-phone-pane sv2-phone-pane-scroll sv2-settle" role="tabpanel">
            {dossierSlot}
          </div>
        ) : null}
      </div>

      {/* Desktop Smartphone Bottom Tab Bar (2 authentic tabs: 对话 / 名片) */}
      <nav className="sv2-phone-tabbar sv2-desktop-only" role="tablist" aria-label="手机应用导航">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "chat"}
          aria-label="对话"
          className={activeTab === "chat" ? "is-active" : ""}
          onClick={() => onSelectTab("chat")}
        >
          <span className="sv2-phone-tab-icon">
            <MessageSquare size={18} />
          </span>
          <span>对话</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "dossier"}
          aria-label="名片"
          title="名片"
          className={activeTab === "dossier" ? "is-active" : ""}
          onClick={() => onSelectTab("dossier")}
        >
          <span className="sv2-phone-tab-icon">
            <UserRound size={18} />
          </span>
          <span>名片</span>
        </button>
      </nav>

      {/* Desktop Light-Skeuomorphic Smartphone Home Indicator Bar */}
      <div className="sv2-phone-homebar sv2-desktop-only" aria-hidden="true">
        <span />
      </div>
    </div>
  );
}
