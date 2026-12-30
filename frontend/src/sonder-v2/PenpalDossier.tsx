"use client";

import React, { useEffect, useState } from "react";
import { Lock, LogOut } from "lucide-react";

import type { PersonaProfile } from "../w4/v3/api";
import { emailCodeAuthEnabled } from "../w4/v3/authMode";
import { performLogout } from "../w4/v3/logoutFlow";
import { formatScheduleRange, roleDayLabel, viewerTimezone } from "../w4/v3/scheduleTime";
import { readSession } from "../w4/v3/session";
import { loadPenpalProfile } from "./api";
import {
  formatLocalClock,
  type PenpalFriend,
  type PenpalLockState,
  type ThemeMode,
} from "./types";
import { VrmPortraitBadge } from "./vrm/portraitStore";

interface PenpalDossierProps {
  friend: PenpalFriend;
  penpal: PenpalLockState;
  theme: ThemeMode;
  onChangeTheme: (mode: ThemeMode) => void;
  onResetCompanion?: () => Promise<void> | void;
  /** Optional schedule fixture for deterministic SSR / unit tests */
  initialProfile?: PersonaProfile | null;
}

export function PenpalDossier({
  friend,
  penpal,
  theme,
  onChangeTheme,
  onResetCompanion,
  initialProfile = null,
}: PenpalDossierProps) {
  const [persona, setPersona] = useState<PersonaProfile | null>(initialProfile);
  const [loadingSchedule, setLoadingSchedule] = useState(!initialProfile && Boolean(friend.personaId));
  const [localClock, setLocalClock] = useState(() =>
    formatLocalClock(friend.timezone, friend.localTime),
  );
  const [loggingOut, setLoggingOut] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetting, setResetting] = useState(false);

  const session = typeof window !== "undefined" ? readSession() : null;
  const showLogout = emailCodeAuthEnabled() || Boolean(session);

  useEffect(() => {
    setLocalClock(formatLocalClock(friend.timezone, friend.localTime));
    const timer = window.setInterval(() => {
      setLocalClock(formatLocalClock(friend.timezone, friend.localTime));
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [friend.timezone, friend.localTime]);

  useEffect(() => {
    if (initialProfile) {
      setPersona(initialProfile);
      setLoadingSchedule(false);
      return;
    }
    if (!friend.personaId) {
      setLoadingSchedule(false);
      return;
    }
    let alive = true;
    setLoadingSchedule(true);
    void loadPenpalProfile(friend.personaId)
      .then((data) => {
        if (alive) setPersona(data);
      })
      .catch(() => undefined)
      .finally(() => {
        if (alive) setLoadingSchedule(false);
      });
    return () => {
      alive = false;
    };
  }, [friend.personaId, initialProfile]);

  const schedule = persona?.schedule;
  const displayZone = viewerTimezone();
  const interests = persona?.interests?.length ? persona.interests : friend.interests ?? [];
  const personality = persona?.personality || friend.personality || "";
  const bio = persona?.bio || friend.bio || "";

  const lockedDateLabel = penpal.lockedAt
    ? (() => {
        const d = new Date(penpal.lockedAt);
        return Number.isNaN(d.getTime())
          ? penpal.lockedAt
          : d.toLocaleDateString("zh-CN", { year: "numeric", month: "long", day: "numeric" });
      })()
    : "";

  const handleLogout = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await performLogout(false);
      window.location.reload();
    } catch {
      setLoggingOut(false);
    }
  };

  return (
    <section aria-label="名片">
      <div className="sv2-panel-head">
        <div>
          <h2>名片</h2>
        </div>
      </div>

      <div className="sv2-dossier-head">
        <VrmPortraitBadge storageKey={friend.id} name={friend.name} size={54} />
        <div style={{ minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <strong
              style={{
                fontFamily: "var(--sv2-font-serif)",
                fontSize: 18,
                fontWeight: 600,
              }}
            >
              {friend.name}
            </strong>
          </div>
          <div style={{ marginTop: 4 }} className="sv2-item-sub">
            {friend.city || "雨声巷 · 暖灯公寓"}
          </div>
        </div>
      </div>

      <dl className="sv2-kv-list" style={{ marginBottom: 14 }}>
        <div className="sv2-kv-row">
          <dt>街区</dt>
          <dd>{friend.city || "雨声巷 · 暖灯公寓"}</dd>
        </div>
        <div className="sv2-kv-row">
          <dt>时间</dt>
          <dd>北京时间 {localClock || "—"}</dd>
        </div>
        {bio ? (
          <div className="sv2-kv-row">
            <dt>简介</dt>
            <dd>{bio}</dd>
          </div>
        ) : null}
      </dl>

      {/* Appearance & Account */}
      <div className="sv2-dossier-section">
        <h3>外观与账号</h3>
        <div className="sv2-segmented" role="group" aria-label="界面外观">
          {(
            [
              { id: "system", label: "跟随系统" },
              { id: "light", label: "浅色" },
              { id: "dark", label: "深色" },
            ] as const
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              className={theme === opt.id ? "is-active" : ""}
              onClick={() => onChangeTheme(opt.id)}
            >
              {opt.label}
            </button>
          ))}
        </div>

        {showLogout ? (
          <div style={{ marginTop: 14, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
            <span className="sv2-item-sub" style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
              {session?.email || "当前已登录账号"}
            </span>
            <button
              type="button"
              className="sv2-btn sv2-btn-secondary sv2-btn-sm"
              disabled={loggingOut}
              onClick={() => void handleLogout()}
            >
              <LogOut size={13} />
              {loggingOut ? "退出中…" : "退出登录"}
            </button>
          </div>
        ) : null}

        {onResetCompanion ? (
          <div style={{ marginTop: 18, display: "flex", justifyContent: "flex-end" }}>
            {!confirmReset ? (
              <button
                type="button"
                className="sv2-reset-link"
                onClick={() => setConfirmReset(true)}
              >
                重新初见
              </button>
            ) : (
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span className="sv2-item-sub">清空当前记录重头开始？</span>
                <button
                  type="button"
                  className="sv2-btn sv2-btn-secondary sv2-btn-sm"
                  disabled={resetting}
                  onClick={() => setConfirmReset(false)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="sv2-btn sv2-btn-primary sv2-btn-sm"
                  disabled={resetting}
                  onClick={async () => {
                    setResetting(true);
                    try {
                      await onResetCompanion();
                    } finally {
                      setResetting(false);
                      setConfirmReset(false);
                    }
                  }}
                >
                  {resetting ? "重置中…" : "确认重开"}
                </button>
              </div>
            )}
          </div>
        ) : null}
      </div>
    </section>
  );
}
