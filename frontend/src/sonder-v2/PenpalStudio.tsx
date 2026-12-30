"use client";

import React, { useEffect, useRef, useState } from "react";
import { ArrowRight, Moon, Sun, Volume2 } from "lucide-react";

import type { PenpalOptionsResponse } from "../w4/v3/clientApi";
import { previewHeroVoice, quickStartHero } from "./api";
import type { HeroGender, ThemeMode } from "./types";
import { vrmSpeechBus } from "./vrm/audioLipSync";
import { saveAppearance } from "./vrm/storage";
import { defaultAppearanceForFriend, type VrmAppearanceConfig } from "./vrm/types";
import { VrmCanvas } from "./vrm/VrmCanvas";

interface PenpalStudioProps {
  theme: ThemeMode;
  onToggleTheme: () => void;
  onCreated: () => Promise<void> | void;
  /** Optional unused legacy prop kept for type compatibility with older callers/tests */
  initialOptions?: PenpalOptionsResponse | null;
}

const HERO_CARDS: Record<
  HeroGender,
  {
    name: string;
    subtitle: string;
    presetId: "shino" | "male_casual";
  }
> = {
  female: {
    name: "桑妮薇娅",
    subtitle: "安静街角的小屋 · 手机亮起了一道陌生微光",
    presetId: "shino",
  },
  male: {
    name: "桑尼维亚",
    subtitle: "木桌旁的台灯下 · 桌面多出一个删不掉的 App",
    presetId: "male_casual",
  },
};

function makeRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `hero-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function PenpalStudio({
  theme,
  onToggleTheme,
  onCreated,
}: PenpalStudioProps) {
  const [selectedGender, setSelectedGender] = useState<HeroGender>("female");
  const [previewingVoice, setPreviewingVoice] = useState(false);
  const [voicePlaying, setVoicePlaying] = useState(false);
  const [voiceCaption, setVoiceCaption] = useState("");
  const [entering, setEntering] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const reqIdRef = useRef<string>("");
  const stopPreviewRef = useRef<(() => void) | null>(null);

  const stopPreviewAudio = () => {
    stopPreviewRef.current?.();
    stopPreviewRef.current = null;
    vrmSpeechBus.stop();
    setVoicePlaying(false);
  };

  useEffect(() => {
    return () => {
      stopPreviewAudio();
    };
  }, []);

  const activeHero = HERO_CARDS[selectedGender];
  const appearance: VrmAppearanceConfig = {
    ...defaultAppearanceForFriend({ id: "hero-select", gender: selectedGender }),
    presetId: activeHero.presetId,
  };

  const handleSelectGender = (gender: HeroGender) => {
    stopPreviewAudio();
    setSelectedGender(gender);
    setVoiceCaption("");
    setErrorMsg("");
    reqIdRef.current = "";
  };

  const handlePreviewVoice = async () => {
    // Must unlock AudioContext synchronously inside user click gesture (before any await)
    vrmSpeechBus.unlock();
    if (previewingVoice || voicePlaying) {
      stopPreviewAudio();
      setPreviewingVoice(false);
      return;
    }
    setPreviewingVoice(true);
    setErrorMsg("");
    try {
      const res = await previewHeroVoice(selectedGender);
      setVoiceCaption(res.sample_text);
      if (res.audio_url) {
        const stop = await vrmSpeechBus.playUrl(res.audio_url, {
          onStarted: () => {
            setPreviewingVoice(false);
            setVoicePlaying(true);
          },
          onEnded: () => {
            stopPreviewRef.current = null;
            setVoicePlaying(false);
          },
          onError: () => {
            stopPreviewRef.current = null;
            setVoicePlaying(false);
            setErrorMsg("语音播放失败，请检查浏览器声音设置");
          },
        });
        stopPreviewRef.current = stop;
        return;
      }
    } catch {
      setVoiceCaption(activeHero.subtitle);
    }
    setPreviewingVoice(false);
  };

  const handleEnter = async () => {
    if (entering) return;
    setEntering(true);
    setErrorMsg("");
    if (!reqIdRef.current) {
      reqIdRef.current = makeRequestId();
    }
    try {
      const result = await quickStartHero(selectedGender, reqIdRef.current);
      if (result.penpal?.friend_id) {
        saveAppearance(result.penpal.friend_id, appearance);
      }
      await onCreated();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "推门失败，请稍后重试");
      setEntering(false);
    }
  };

  return (
    <div className="sv2-hero-select-shell" aria-label="双主角初见选择">
      <div className="sv2-hero-select-stage">
        <VrmCanvas
          appearance={appearance}
          storageKey={`hero-preview-${selectedGender}`}
          mood={voicePlaying ? "speaking" : "idle"}
          daylight="night"
          stageMode="studio"
          friendName={activeHero.name}
        />
        <div className="sv2-hero-select-vignette" aria-hidden />
      </div>

      <div className="sv2-hero-select-top">
        <span className="sv2-wordmark">SONDER</span>
        <button
          type="button"
          className="sv2-icon-btn"
          aria-label={theme === "dark" ? "切换浅色外观" : "切换深色外观"}
          onClick={onToggleTheme}
        >
          {theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
        </button>
      </div>

      <div className="sv2-hero-select-bottom">
        <div className="sv2-hero-select-title">
          <h1>{activeHero.name}</h1>
          <p>{voiceCaption || activeHero.subtitle}</p>
        </div>

        <div className="sv2-hero-toggle-group" role="tablist" aria-label="选择主角">
          {(["female", "male"] as const).map((gender) => {
            const card = HERO_CARDS[gender];
            const active = selectedGender === gender;
            return (
              <button
                key={gender}
                type="button"
                role="tab"
                aria-selected={active}
                className={`sv2-hero-toggle-btn ${active ? "is-active" : ""}`}
                onClick={() => handleSelectGender(gender)}
              >
                {card.name}
              </button>
            );
          })}
        </div>

        {errorMsg ? <p className="sv2-hero-select-error">{errorMsg}</p> : null}

        <div className="sv2-hero-select-actions">
          <button
            type="button"
            className="sv2-btn sv2-btn-secondary"
            onClick={() => void handlePreviewVoice()}
          >
            <Volume2 size={15} />
            {voicePlaying ? "停止试听" : previewingVoice ? "加载中…" : "试听声音"}
          </button>

          <button
            type="button"
            className="sv2-btn sv2-btn-primary"
            disabled={entering}
            onClick={() => void handleEnter()}
          >
            <span>{entering ? "推门进入中…" : `和${activeHero.name}接通`}</span>
            <ArrowRight size={15} />
          </button>
        </div>
      </div>
    </div>
  );
}
