"use client";

import React, { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ChevronDown, ChevronUp, Cpu, Mic, MicOff, PhoneOff, Volume2 } from "lucide-react";

import { callSession, type CallPhase } from "../w4/v3/callSession";
import type { PenpalFriend } from "./types";
import { vrmSpeechBus } from "./vrm/audioLipSync";
import {
  defaultAppearanceForFriend,
  resolveDaylightPhase,
  type VrmAppearanceConfig,
  type VrmMoodState,
} from "./vrm/types";
import { VrmCanvas } from "./vrm/VrmCanvas";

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
  appearance?: VrmAppearanceConfig;
  onChangeAppearance?: (next: VrmAppearanceConfig) => void;
  isSleeping?: boolean;
}

export function CallOverlayV2({
  friend,
  appearance,
  onChangeAppearance,
  isSleeping = false,
}: CallOverlayV2Props) {
  const call = useCallSnapshot();
  const captionsRef = useRef<HTMLDivElement>(null);
  const [poked, setPoked] = useState(false);
  const [simSpeaking, setSimSpeaking] = useState(false);
  const pokeTimerRef = useRef<number | null>(null);

  const captionCount = call?.captions.length ?? 0;
  useEffect(() => {
    const el = captionsRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [captionCount]);

  useEffect(() => {
    vrmSpeechBus.setSimulatedSpeaking(simSpeaking);
    return () => {
      vrmSpeechBus.setSimulatedSpeaking(false);
      if (pokeTimerRef.current) window.clearTimeout(pokeTimerRef.current);
    };
  }, [simSpeaking]);

  if (!call) return null;

  const resolvedAppearance =
    appearance ??
    defaultAppearanceForFriend({
      id: friend?.id || call.friendId || "call-peer",
      gender: friend?.gender,
    });

  const daylightInfo = resolveDaylightPhase(friend?.timezone, isSleeping);
  const isPreview = call.callId === "preview-call";

  const callMood: VrmMoodState =
    simSpeaking || call.phase === "speaking"
      ? "speaking"
      : poked
        ? "poked"
        : call.phase === "responding"
          ? "thinking"
          : "idle";

  const handleToggleRenderMode = () => {
    onChangeAppearance?.({
      ...resolvedAppearance,
      renderMode: resolvedAppearance.renderMode === "3d" ? "2d" : "3d",
    });
  };

  const handlePoke = () => {
    setPoked(true);
    if (pokeTimerRef.current) window.clearTimeout(pokeTimerRef.current);
    pokeTimerRef.current = window.setTimeout(() => setPoked(false), 1800);
  };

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
      className={`sv2-call-overlay sv2-sky-${daylightInfo.phase} sv2-settle`}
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

        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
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
          {onChangeAppearance ? (
            <button
              type="button"
              className="sv2-glass-btn"
              onClick={handleToggleRenderMode}
              aria-label="切换通话 3D/2D 视图"
            >
              <Cpu size={13} />
              <span>{resolvedAppearance.renderMode === "3d" ? "3D" : "2D"}</span>
            </button>
          ) : null}
        </div>
      </header>

      <main className="sv2-call-body">
        <div className="sv2-call-stage">
          {resolvedAppearance.renderMode === "3d" ? (
            <VrmCanvas
              appearance={resolvedAppearance}
              storageKey={friend?.id || call.friendId || "call-peer"}
              mood={callMood}
              daylight={daylightInfo.phase}
              variant="call"
              fallbackAvatar={friend?.avatar || ""}
              friendName={call.friendName}
              onPoke={handlePoke}
            />
          ) : (
            <div className="sv2-call-2d-stage">
              <div
                className={`sv2-window-2d-halo is-large ${
                  callMood === "speaking" ? "is-speaking" : ""
                }`}
              >
                {friend?.avatar ? (
                  <img
                    className="sv2-window-2d-avatar"
                    src={friend.avatar}
                    alt={call.friendName}
                    width={136}
                    height={136}
                  />
                ) : null}
              </div>
            </div>
          )}
        </div>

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
      </main>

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
