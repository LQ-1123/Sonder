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

interface PenpalDossierProps {
  friend: PenpalFriend;
  penpal: PenpalLockState;
  theme: ThemeMode;
  onChangeTheme: (mode: ThemeMode) => void;
  /** Optional schedule fixture for deterministic SSR / unit tests */
  initialProfile?: PersonaProfile | null;
}

export function PenpalDossier({
  friend,
  penpal,
  theme,
  onChangeTheme,
  initialProfile = null,
}: PenpalDossierProps) {
  const [persona, setPersona] = useState<PersonaProfile | null>(initialProfile);
  const [loadingSchedule, setLoadingSchedule] = useState(!initialProfile && Boolean(friend.personaId));
  const [localClock, setLocalClock] = useState(() =>
    formatLocalClock(friend.timezone, friend.localTime),
  );
  const [loggingOut, setLoggingOut] = useState(false);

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
    <section aria-label="笔友档案">
      <div className="sv2-dossier-head">
        <img
          className="sv2-avatar"
          src={friend.avatar}
          alt={friend.name}
          width={52}
          height={52}
        />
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
            <span className="sv2-ai-badge">AI 外国笔友</span>
          </div>
          <div style={{ marginTop: 4 }}>
            <span className="sv2-lock-badge">
              <Lock size={11} /> 已锁定 · 不可更换
            </span>
          </div>
        </div>
      </div>

      <dl className="sv2-kv-list" style={{ marginBottom: 14 }}>
        <div className="sv2-kv-row">
          <dt>所在地</dt>
          <dd>
            {friend.flag} {[friend.city, friend.country].filter(Boolean).join(", ")}
          </dd>
        </div>
        <div className="sv2-kv-row">
          <dt>交流语言</dt>
          <dd>{friend.languageLabel}</dd>
        </div>
        <div className="sv2-kv-row">
          <dt>当地时间</dt>
          <dd>
            {localClock || "—"}
            {friend.timezone ? ` · ${friend.timezone}` : ""}
          </dd>
        </div>
        {friend.occupation ? (
          <div className="sv2-kv-row">
            <dt>职业</dt>
            <dd>{friend.occupation}</dd>
          </div>
        ) : null}
        {personality ? (
          <div className="sv2-kv-row">
            <dt>性格</dt>
            <dd>{personality}</dd>
          </div>
        ) : null}
        {friend.age ? (
          <div className="sv2-kv-row">
            <dt>年龄</dt>
            <dd>{friend.age} 岁</dd>
          </div>
        ) : null}
        {interests.length ? (
          <div className="sv2-kv-row">
            <dt>兴趣</dt>
            <dd>{interests.join(" · ")}</dd>
          </div>
        ) : null}
        {bio ? (
          <div className="sv2-kv-row">
            <dt>简介</dt>
            <dd>{bio}</dd>
          </div>
        ) : null}
        {lockedDateLabel ? (
          <div className="sv2-kv-row">
            <dt>锁定日期</dt>
            <dd>{lockedDateLabel}</dd>
          </div>
        ) : null}
      </dl>

      {/* F7 Local Schedule */}
      <div className="sv2-dossier-section">
        <h3>TA 的今日日程</h3>
        {loadingSchedule ? (
          <p className="sv2-item-sub">正在同步当地日程…</p>
        ) : schedule && schedule.entries.length > 0 ? (
          <>
            <p className="sv2-item-sub" style={{ marginBottom: 8 }}>
              {roleDayLabel(schedule.local_date, friend.city, schedule.timezone)}
            </p>
            <div>
              {schedule.entries.map((entry) => (
                <div
                  key={`${entry.start_at}-${entry.title}`}
                  className={`sv2-schedule-item ${entry.status === "current" ? "is-current" : ""}`}
                >
                  <span>
                    {entry.status === "current" ? "● " : ""}
                    {entry.title}
                  </span>
                  <time className="sv2-schedule-time" dateTime={entry.start_at}>
                    {formatScheduleRange(entry, displayZone)}
                  </time>
                </div>
              ))}
            </div>
          </>
        ) : (
          <p className="sv2-item-sub">
            {friend.localActivity
              ? `当前状态：${friend.localActivity}`
              : "今天的当地日程正在按时区自然生成。"}
          </p>
        )}
      </div>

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
      </div>
    </section>
  );
}
