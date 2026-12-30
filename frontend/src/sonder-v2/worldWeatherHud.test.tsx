import React from "react";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { fetchLocalWeather } from "./api";
import { PanoramicHud } from "./PanoramicHud";
import type { LocalWeatherSnapshot, PenpalFriend } from "./types";
import { defaultAppearanceForFriend } from "./vrm/types";

const MOCK_FRIEND: PenpalFriend = {
  id: "f-hero-1",
  name: "桑妮薇娅",
  gender: "female",
  avatar: "",
  city: "雨声巷 · 暖灯公寓",
  country: "United Kingdom",
  flag: "🇬🇧",
  language: "zh",
  languageLabel: "英语",
  timezone: "Asia/Shanghai",
  localTime: "19:20",
  localPeriod: "夜晚",
  localActivity: "在桌边发呆",
  occupation: "插画与手作爱好者",
  age: 22,
  bio: "",
  quirks: [],
  turns: 0,
  online: true,
  voiceLabel: "",
};

describe("Task 5: PanoramicHud Beijing-time + weather & clean copy", () => {
  it("renders hero name, virtual neighborhood, and live weather without AI/English/flag/country", () => {
    const weather: LocalWeatherSnapshot = {
      condition: "rain",
      label_zh: "小雨",
      temp_c: 16,
      daylight_phase: "night",
      beijing_time: "19:20",
      source: "open_meteo",
    };

    const html = renderToStaticMarkup(
      <PanoramicHud
        friend={MOCK_FRIEND}
        appearance={defaultAppearanceForFriend(MOCK_FRIEND)}
        onChangeAppearance={vi.fn()}
        sleepState={null}
        personaProfile={null}
        chatHidden={false}
        onToggleChatHidden={vi.fn()}
        customizerOpen={false}
        onToggleCustomizer={vi.fn()}
        isOrbitOffCenter={false}
        onResetOrbit={vi.fn()}
        weather={weather}
      />,
    );

    expect(html).toContain("桑妮薇娅");
    expect(html).toContain("雨声巷 · 暖灯公寓");
    expect(html).toContain("小雨");
    expect(html).toContain("16°");
    expect(html).not.toContain("sv2-window-ai-pill");
    expect(html).not.toContain("英语");
    expect(html).not.toContain("United Kingdom");
    expect(html).not.toContain("🇬🇧");
  });

  it("fetchLocalWeather silently falls back on network failure", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockRejectedValue(new Error("offline"));
    try {
      const snap = await fetchLocalWeather();
      expect(snap.source).toBe("fallback");
      expect(snap.condition).toBe("cloudy");
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
