"use client";

import React, { useEffect, useRef, useSyncExternalStore } from "react";
import { ChevronDown, ChevronUp, Mic, MicOff, PhoneOff } from "lucide-react";

import { callSession, type CallPhase } from "../w4/v3/callSession";
import type { PenpalFriend } from "./types";

const PHASE_LABEL: Record<CallPhase, string> = {
  idle: "",
  connecting: "正在接通…",
  listening: "正在聆听",
  responding: "正在回应…",
  speaking: "对方正在说话",
  reconnecting: "正在重新连接…",
  error: "通话已中断",
};

function useCallSnapshot() {
  return useSyncExternalStore(
    (listener) => callSession.subscribe(() => listener()),
    callSession.getSnapshot,
    () => null,
  );
}

export function CallOverlayV2({ friend }: { friend: PenpalFriend | null }) {
  const call = useCallSnapshot();
  const captionsRef = useRef<HTMLDivElement>(null);

  const captionCount = call?.captions.length ?? 0;
  useEffect(() => {
    const el = captionsRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [captionCount]);

  if (!call) return null;

  if (call.minimized) {
    return (
      <div className="sv2-call-dock sv2-settle" role="region" aria-label="缩小通话条">
        <button
          type="button"
          className="sv2-btn sv2-btn-ghost sv2-btn-sm"
          onClick={() => callSession.expand()}
        >
          <span className="sv2-rec-dot" aria-hidden />
          <span>{call.friendName}</span>
          <span className="sv2-ai-badge">AI</span>
          <span style={{ color: "var(--sv2-muted)" }}>{PHASE_LABEL[call.phase]}</span>
          <ChevronUp size={14} />
        </button>
        <button
          type="button"
          className="sv2-icon-btn"
          style={{ color: "var(--sv2-danger)" }}
          aria-label="挂断通话"
          onClick={() => void callSession.end()}
        >
          <PhoneOff size={16} />
        </button>
      </div>
    );
  }

  return (
    <section
      className="sv2-call-overlay sv2-settle"
      role="dialog"
      aria-modal="true"
      aria-label="语音通话"
    >
      <header className="sv2-call-header">
        <button
          type="button"
          className="sv2-btn sv2-btn-ghost sv2-btn-sm"
          onClick={() => callSession.minimize()}
        >
          <ChevronDown size={16} /> 收起
        </button>
        <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
          <span style={{ fontWeight: 600 }}>语音通话</span>
          <span className="sv2-ai-badge">AI</span>
        </div>
        <span style={{ width: 52 }} />
      </header>

      <main className="sv2-call-body">
        {friend?.avatar ? (
          <img
            className="sv2-avatar"
            src={friend.avatar}
            alt={call.friendName}
            width={80}
            height={80}
          />
        ) : null}

        <div style={{ textAlign: "center" }}>
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 8,
              fontFamily: "var(--sv2-font-serif)",
              fontSize: 22,
              fontWeight: 600,
            }}
          >
            <span>{call.friendName}</span>
            <span className="sv2-ai-badge">AI</span>
          </div>
          <p style={{ margin: "6px 0 0", fontSize: 13.5, color: "var(--sv2-muted)" }}>
            {call.error ? call.error : PHASE_LABEL[call.phase]}
          </p>
        </div>

        <div className="sv2-call-captions" ref={captionsRef} aria-live="polite">
          {call.captions.length === 0 ? (
            <p className="sv2-empty-note" style={{ padding: "18px 0" }}>
              开口说话即可开始对话，字幕会实时显示在这里。
            </p>
          ) : (
            call.captions.map((cap) => (
              <div key={cap.key} className="sv2-call-caption">
                <strong>{cap.role === "me" ? "你" : `${call.friendName} (AI)`}</strong>
                <span>{cap.text}</span>
              </div>
            ))
          )}
        </div>
      </main>

      <footer className="sv2-call-controls">
        <button
          type="button"
          className={`sv2-btn ${call.muted ? "sv2-btn-primary" : "sv2-btn-secondary"}`}
          onClick={() => callSession.setMuted(!call.muted)}
        >
          {call.muted ? <MicOff size={16} /> : <Mic size={16} />}
          {call.muted ? "已静音" : "静音"}
        </button>
        <button
          type="button"
          className="sv2-btn"
          style={{ background: "var(--sv2-danger)", color: "#ffffff" }}
          onClick={() => void callSession.end()}
        >
          <PhoneOff size={16} /> 挂断
        </button>
      </footer>
    </section>
  );
}
