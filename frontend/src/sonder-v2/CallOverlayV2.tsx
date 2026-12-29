"use client";

import React, { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ChevronDown, ChevronUp, Mic, MicOff, PhoneOff, Volume2 } from "lucide-react";

import { callSession, type CallPhase } from "../w4/v3/callSession";
import type { PenpalFriend } from "./types";
import { vrmSpeechBus } from "./vrm/audioLipSync";
import { VrmPortraitBadge } from "./vrm/portraitStore";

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
    callSession.getSnapshot,
  );
}

interface CallOverlayV2Props {
  friend: PenpalFriend | null;
  onSimSpeakingChange?: (active: boolean) => void;
}

/**
 * Translucent, click-through Voice Call HUD layered directly over the single
 * shared 3D Panoramic VRM stage (which smoothly glides into close-up face-to-face mode).
 */
export function CallOverlayV2({ friend, onSimSpeakingChange }: CallOverlayV2Props) {
  const call = useCallSnapshot();
  const captionsRef = useRef<HTMLDivElement>(null);
  const [simSpeaking, setSimSpeaking] = useState(false);

  const captionCount = call?.captions.length ?? 0;
  useEffect(() => {
    const el = captionsRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [captionCount]);

  useEffect(() => {
    if (!call) setSimSpeaking(false);
  }, [call]);

  useEffect(() => {
    vrmSpeechBus.setSimulatedSpeaking(simSpeaking);
    onSimSpeakingChange?.(simSpeaking);
    return () => {
      vrmSpeechBus.setSimulatedSpeaking(false);
      onSimSpeakingChange?.(false);
    };
  }, [simSpeaking, onSimSpeakingChange]);

  if (!call) return null;

  const isPreview = call.callId === "preview-call";
  const storageKey = friend?.id || call.friendId || "call-peer";

  if (call.minimized) {
    return (
      <div className="sv2-call-dock sv2-settle" role="region" aria-label="缩小通话条">
        <button
          type="button"
          className="sv2-btn sv2-btn-ghost sv2-btn-sm"
          onClick={() => callSession.expand()}
        >
          <VrmPortraitBadge storageKey={storageKey} name={call.friendName} size={24} />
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
      <div className="sv2-call-scrim-top" aria-hidden />
      <div className="sv2-call-scrim-bottom" aria-hidden />

      <header className="sv2-call-header">
        <button
          type="button"
          className="sv2-glass-btn"
          onClick={() => callSession.minimize()}
        >
          <ChevronDown size={15} /> 收起
        </button>

        <div className="sv2-call-title-block">
          <div className="sv2-call-title-row">
            <span className="sv2-call-peer-name">{call.friendName}</span>
            <span className="sv2-window-ai-pill">AI</span>
          </div>
          <span className="sv2-call-phase-sub">
            {call.error ? call.error : simSpeaking ? "正在模拟口型说话…" : PHASE_LABEL[call.phase]}
          </span>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 64, justifyContent: "flex-end" }}>
          {isPreview ? (
            <button
              type="button"
              className={`sv2-glass-btn ${simSpeaking ? "is-active" : ""}`}
              onClick={() => setSimSpeaking((s) => !s)}
            >
              <Volume2 size={13} />
              <span>{simSpeaking ? "停止口型" : "试口型"}</span>
            </button>
          ) : null}
        </div>
      </header>

      <div className="sv2-call-body">
        <div className="sv2-call-captions" ref={captionsRef} aria-live="polite">
          {call.captions.length === 0 ? (
            <p className="sv2-call-caption-empty">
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
      </div>

      <footer className="sv2-call-controls">
        <button
          type="button"
          className={`sv2-call-ctrl-btn ${call.muted ? "is-muted" : ""}`}
          onClick={() => callSession.setMuted(!call.muted)}
        >
          {call.muted ? <MicOff size={17} /> : <Mic size={17} />}
          <span>{call.muted ? "已静音" : "静音"}</span>
        </button>
        <button
          type="button"
          className="sv2-call-ctrl-btn is-hangup"
          onClick={() => void callSession.end()}
        >
          <PhoneOff size={17} />
          <span>挂断</span>
        </button>
      </footer>
    </section>
  );
}
