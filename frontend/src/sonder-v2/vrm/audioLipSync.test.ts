import { describe, expect, it, vi } from "vitest";

import {
  computeSpeechSampleFromBuffers,
  MAX_MOUTH_SUM,
  vrmSpeechBus,
} from "./audioLipSync";

describe("audioLipSync (RMS gating & additive morph clamp)", () => {
  it("closes mouth completely during silence or very low noise floor", () => {
    const time = new Uint8Array(512).fill(128);
    // Tiny noise below RMS_SILENCE_GATE
    for (let i = 0; i < time.length; i += 1) {
      time[i] = i % 2 === 0 ? 129 : 127;
    }
    const freq = new Uint8Array(256).fill(10);
    const sample = computeSpeechSampleFromBuffers(time, freq, 0);
    expect(sample.level).toBe(0);
    expect(sample.aa + sample.oh + sample.ou + sample.ih + sample.ee).toBe(0);
  });

  it("hard-clamps additive vowel sum <= MAX_MOUTH_SUM even at max full-scale loudness", () => {
    const time = new Uint8Array(512);
    for (let i = 0; i < time.length; i += 1) {
      time[i] = i % 2 === 0 ? 255 : 0;
    }
    const freq = new Uint8Array(256).fill(255);
    const sample = computeSpeechSampleFromBuffers(time, freq, 0);
    const sum = sample.aa + sample.oh + sample.ou + sample.ih + sample.ee;
    expect(sum).toBeGreaterThan(0.4);
    expect(sum).toBeLessThanOrEqual(MAX_MOUTH_SUM + 1e-6);
  });

  it("distinguishes dominant vowel energy instead of firing all 5 vowels equally", () => {
    const time = new Uint8Array(512);
    for (let i = 0; i < time.length; i += 1) {
      time[i] = Math.round(128 + Math.sin(i * 0.4) * 55);
    }
    const midFreq = new Uint8Array(256).fill(10);
    for (let i = 8; i < 28; i += 1) midFreq[i] = 220;

    const sample = computeSpeechSampleFromBuffers(time, midFreq, 0);
    expect(sample.aa).toBeGreaterThan(sample.oh);
    expect(sample.aa).toBeGreaterThan(sample.ih);
    expect(sample.aa + sample.oh + sample.ou + sample.ih + sample.ee).toBeLessThanOrEqual(
      MAX_MOUTH_SUM + 1e-6,
    );
  });
});

describe("vrmSpeechBus.playPhoneNotification", () => {
  it("safely no-ops when window.AudioContext is unavailable and keeps lip-sync at zero", () => {
    expect(() => vrmSpeechBus.playPhoneNotification()).not.toThrow();
    const sample = vrmSpeechBus.sampleSpeech(1.0);
    expect(sample.level).toBe(0);
    expect(sample.aa + sample.oh + sample.ou + sample.ih + sample.ee).toBe(0);
  });

  it("schedules chime + vibration oscillators, enforces 220ms cooldown, and never triggers lip-sync", () => {
    let oscCount = 0;
    const mockCtx = {
      state: "running",
      currentTime: 0,
      destination: {},
      resume: vi.fn().mockResolvedValue(undefined),
      createOscillator: vi.fn(() => {
        oscCount += 1;
        return {
          type: "sine",
          frequency: { setValueAtTime: vi.fn() },
          connect: vi.fn(),
          start: vi.fn(),
          stop: vi.fn(),
        };
      }),
      createGain: vi.fn(() => ({
        gain: {
          setValueAtTime: vi.fn(),
          linearRampToValueAtTime: vi.fn(),
          exponentialRampToValueAtTime: vi.fn(),
        },
        connect: vi.fn(),
      })),
      createBiquadFilter: vi.fn(() => ({
        type: "lowpass",
        frequency: { setValueAtTime: vi.fn() },
        connect: vi.fn(),
      })),
    };

    const nowSpy = vi.spyOn(Date, "now");
    vi.stubGlobal("window", {
      AudioContext: vi.fn(() => mockCtx),
    });

    try {
      nowSpy.mockReturnValue(10_000);
      vrmSpeechBus.playPhoneNotification();
      // 4 chime oscillators + 2 desk-vibration buzz oscillators = 6
      expect(oscCount).toBe(6);

      // Inside 220ms cooldown: no extra oscillators scheduled
      nowSpy.mockReturnValue(10_100);
      vrmSpeechBus.playPhoneNotification();
      expect(oscCount).toBe(6);

      // After cooldown: schedules another ring
      nowSpy.mockReturnValue(10_300);
      vrmSpeechBus.playPhoneNotification();
      expect(oscCount).toBe(12);

      // Notification sound must never affect lip-sync output
      const sample = vrmSpeechBus.sampleSpeech(2.0);
      expect(sample.level).toBe(0);
      expect(sample.aa + sample.oh + sample.ou + sample.ih + sample.ee).toBe(0);
    } finally {
      nowSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
