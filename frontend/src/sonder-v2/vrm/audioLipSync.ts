/**
 * Shared imperative speech amplitude & dominant-vowel bus for VRM lip-sync.
 * Zero React re-renders per animation frame; sampled directly inside Three.js rAF.
 *
 * Key invariants:
 * 1. Call `unlock()` synchronously inside the user's click handler (before any await)
 *    so Web Audio is never stuck in `suspended` state under autoplay policies.
 * 2. Playback uses `fetch -> decodeAudioData -> AudioBufferSourceNode -> AnalyserNode -> destination`
 *    instead of `createMediaElementSource` to avoid silent hijacked `<audio>` elements.
 * 3. Vowel weights are normalized so `aa + oh + ou + ih + ee <= MAX_MOUTH_SUM` (0.65),
 *    preventing VRoid additive mouth morph targets from clipping through the chin/neck.
 */

export interface SpeechSample {
  level: number;
  aa: number;
  ih: number;
  oh: number;
  ee: number;
  ou: number;
  userMicLevel: number;
}

export const MAX_MOUTH_SUM = 0.65;
export const RMS_SILENCE_GATE = 0.022;

const ZERO_SAMPLE: SpeechSample = {
  level: 0,
  aa: 0,
  ih: 0,
  oh: 0,
  ee: 0,
  ou: 0,
  userMicLevel: 0,
};

let sharedCtx: AudioContext | null = null;

/** Pure helper: compute normalized, dominant-vowel speech sample from raw analyser buffers. */
export function computeSpeechSampleFromBuffers(
  timeDomain: Uint8Array,
  freqBins: Uint8Array,
  userMicLevel = 0,
): SpeechSample {
  // 1. Time-domain RMS captures crisp syllable onsets & pauses
  let sumSq = 0;
  for (let i = 0; i < timeDomain.length; i += 1) {
    const centered = (timeDomain[i] - 128) / 128;
    sumSq += centered * centered;
  }
  const rms = Math.sqrt(sumSq / Math.max(1, timeDomain.length));
  if (rms < RMS_SILENCE_GATE) {
    return userMicLevel > 0.01 ? { ...ZERO_SAMPLE, userMicLevel } : ZERO_SAMPLE;
  }

  // Smooth loudness curve mapped into [0, MAX_MOUTH_SUM]
  const normRms = Math.min(1, (rms - RMS_SILENCE_GATE) / 0.19);
  const openness = Math.min(MAX_MOUTH_SUM, Math.pow(normRms, 0.8) * MAX_MOUTH_SUM);

  // 2. Coarse spectral bands for dominant vowel selection
  const len = freqBins.length;
  const lowEnd = Math.min(len, 8);
  const midEnd = Math.min(len, 28);
  const highEnd = Math.min(len, 64);

  let low = 0;
  let mid = 0;
  let high = 0;
  for (let i = 1; i < lowEnd; i += 1) low += freqBins[i];
  for (let i = lowEnd; i < midEnd; i += 1) mid += freqBins[i];
  for (let i = midEnd; i < highEnd; i += 1) high += freqBins[i];

  const lowAvg = low / Math.max(1, (lowEnd - 1) * 255);
  const midAvg = mid / Math.max(1, (midEnd - lowEnd) * 255);
  const highAvg = high / Math.max(1, (highEnd - midEnd) * 255);

  // Sharpen band ratios so one primary vowel dominates instead of all 5 firing equally
  const rawOh = Math.pow(lowAvg, 1.35) * 1.15;
  const rawOu = Math.pow(lowAvg, 1.55) * 0.65;
  const rawAa = Math.pow(midAvg, 1.25) * 1.35;
  const rawEe = Math.pow(midAvg * 0.45 + highAvg * 0.55, 1.35) * 0.9;
  const rawIh = Math.pow(highAvg, 1.35) * 1.0;

  const weightSum = rawAa + rawOh + rawOu + rawIh + rawEe;
  let aa = 0;
  let oh = 0;
  let ou = 0;
  let ih = 0;
  let ee = 0;

  if (weightSum > 0.0001) {
    aa = (rawAa / weightSum) * openness;
    oh = (rawOh / weightSum) * openness;
    ou = (rawOu / weightSum) * openness;
    ih = (rawIh / weightSum) * openness;
    ee = (rawEe / weightSum) * openness;
  } else {
    aa = openness;
  }

  // Final hard safety clamp so additive morph targets can never exceed MAX_MOUTH_SUM
  const total = aa + oh + ou + ih + ee;
  if (total > MAX_MOUTH_SUM && total > 0) {
    const scale = MAX_MOUTH_SUM / total;
    aa *= scale;
    oh *= scale;
    ou *= scale;
    ih *= scale;
    ee *= scale;
  }

  return {
    level: Math.min(1, normRms),
    aa,
    ih,
    oh,
    ee,
    ou,
    userMicLevel,
  };
}

class VrmSpeechBus {
  private activeAnalyser: AnalyserNode | null = null;
  private activeStop: (() => void) | null = null;
  private freqBuf: Uint8Array<ArrayBuffer> | null = null;
  private timeBuf: Uint8Array<ArrayBuffer> | null = null;
  private simulatedSpeaking = false;
  private userMicLevel = 0;
  private lastRingAtMs = 0;

  private ensureContext(): AudioContext | null {
    if (typeof window === "undefined") return null;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    if (!sharedCtx || sharedCtx.state === "closed") {
      sharedCtx = new AudioCtx();
    }
    return sharedCtx;
  }

  /**
   * Unlock/resume Web Audio synchronously inside a user click gesture (before any await).
   */
  unlock(): void {
    const ctx = this.ensureContext();
    if (ctx && ctx.state === "suspended") {
      void ctx.resume().catch(() => undefined);
    }
  }

  /**
   * Play a subtle, modern smartphone notification chime + dual wooden-desk vibration buzz.
   * Schedules directly to ctx.destination so it never touches activeAnalyser/activeStop (TTS/lip-sync stay untouched).
   */
  playPhoneNotification(): void {
    const nowMs = Date.now();
    if (nowMs - this.lastRingAtMs < 220) return;

    const ctx = this.ensureContext();
    if (!ctx) return;
    this.lastRingAtMs = nowMs;

    try {
      if (ctx.state === "suspended") {
        void ctx.resume().catch(() => undefined);
      }

      const t0 = ctx.currentTime + 0.008;

      const scheduleTone = (
        freq: number,
        type: OscillatorType,
        peak: number,
        startOffset: number,
        dur: number,
      ) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = type;
        osc.frequency.setValueAtTime(freq, t0 + startOffset);
        gain.gain.setValueAtTime(0.0001, t0 + startOffset);
        gain.gain.linearRampToValueAtTime(peak, t0 + startOffset + 0.012);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + startOffset + dur);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t0 + startOffset);
        osc.stop(t0 + startOffset + dur + 0.02);
      };

      // Two-note warm glass chime
      scheduleTone(880, "sine", 0.1, 0, 0.19);
      scheduleTone(1760, "triangle", 0.022, 0, 0.11);
      scheduleTone(1318.5, "sine", 0.095, 0.095, 0.27);
      scheduleTone(2637, "triangle", 0.018, 0.095, 0.14);

      // Two subtle wooden-desk vibration buzz pulses
      const scheduleBuzz = (startOffset: number, dur: number) => {
        const osc = ctx.createOscillator();
        const filter = ctx.createBiquadFilter();
        const gain = ctx.createGain();
        osc.type = "triangle";
        osc.frequency.setValueAtTime(155, t0 + startOffset);
        filter.type = "lowpass";
        filter.frequency.setValueAtTime(320, t0 + startOffset);
        gain.gain.setValueAtTime(0.0001, t0 + startOffset);
        gain.gain.linearRampToValueAtTime(0.036, t0 + startOffset + 0.01);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + startOffset + dur);
        osc.connect(filter);
        filter.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t0 + startOffset);
        osc.stop(t0 + startOffset + dur + 0.02);
      };

      scheduleBuzz(0.015, 0.11);
      scheduleBuzz(0.175, 0.11);
    } catch {
      /* ignore Web Audio scheduling errors in restricted environments */
    }
  }

  /** Stop any active audio playback managed by the speech bus. */
  stop(): void {
    const stopper = this.activeStop;
    this.activeStop = null;
    this.activeAnalyser = null;
    this.freqBuf = null;
    this.timeBuf = null;
    stopper?.();
  }

  /**
   * Reliable Web Audio playback for data: URLs and HTTP audio endpoints.
   * Falls back to plain HTMLAudioElement (without createMediaElementSource hijacking) if decode fails.
   */
  async playUrl(
    url: string,
    opts?: { onStarted?: () => void; onEnded?: () => void; onError?: (err: unknown) => void },
  ): Promise<() => void> {
    this.stop();

    let stopped = false;
    const ctx = this.ensureContext();

    if (ctx) {
      try {
        if (ctx.state === "suspended") {
          await ctx.resume();
        }
        const resp = await fetch(url);
        if (!resp.ok) {
          throw new Error(`Audio HTTP ${resp.status}`);
        }
        const arrayBuf = await resp.arrayBuffer();
        const audioBuf = await ctx.decodeAudioData(arrayBuf.slice(0));
        if (stopped) {
          return () => undefined;
        }

        const source = ctx.createBufferSource();
        source.buffer = audioBuf;
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 512;
        analyser.smoothingTimeConstant = 0.32;
        source.connect(analyser);
        analyser.connect(ctx.destination);

        this.activeAnalyser = analyser;
        this.freqBuf = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
        this.timeBuf = new Uint8Array(new ArrayBuffer(analyser.fftSize));

        const cleanup = () => {
          if (stopped) return;
          stopped = true;
          try {
            source.onended = null;
            source.stop();
          } catch {
            /* already stopped */
          }
          try {
            source.disconnect();
            analyser.disconnect();
          } catch {
            /* ignore */
          }
          if (this.activeAnalyser === analyser) {
            this.activeAnalyser = null;
            this.freqBuf = null;
            this.timeBuf = null;
          }
          if (this.activeStop === cleanup) {
            this.activeStop = null;
          }
        };

        this.activeStop = cleanup;
        source.onended = () => {
          if (stopped) return;
          cleanup();
          opts?.onEnded?.();
        };

        source.start(0);
        opts?.onStarted?.();
        return cleanup;
      } catch (err) {
        // Fall through to plain HTMLAudioElement playback (no MediaElementSource hijacking)
        if (stopped) return () => undefined;
        void err;
      }
    }

    // Fallback: direct HTMLAudioElement output (guaranteed unhijacked audio)
    const audio = new Audio(url);
    audio.crossOrigin = "anonymous";
    const cleanupEl = () => {
      if (stopped) return;
      stopped = true;
      audio.onended = null;
      audio.onerror = null;
      try {
        audio.pause();
        audio.currentTime = 0;
      } catch {
        /* ignore */
      }
      if (this.activeStop === cleanupEl) {
        this.activeStop = null;
      }
    };
    this.activeStop = cleanupEl;
    audio.onended = () => {
      cleanupEl();
      opts?.onEnded?.();
    };
    audio.onerror = (e) => {
      cleanupEl();
      opts?.onError?.(e);
    };
    try {
      await audio.play();
      opts?.onStarted?.();
    } catch (err) {
      cleanupEl();
      opts?.onError?.(err);
      throw err;
    }
    return cleanupEl;
  }

  /** Legacy helper kept for WebRTC/call analysers. */
  attachAnalyserNode(analyser: AnalyserNode): () => void {
    this.activeAnalyser = analyser;
    this.freqBuf = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
    this.timeBuf = new Uint8Array(new ArrayBuffer(analyser.fftSize));
    return () => {
      if (this.activeAnalyser === analyser) {
        this.activeAnalyser = null;
        this.freqBuf = null;
        this.timeBuf = null;
      }
    };
  }

  /** Kept for compatibility; prefers unhijacked direct playback. */
  attachHtmlAudio(_audio: HTMLAudioElement): () => void {
    return () => undefined;
  }

  setMicLevel(rms: number): void {
    this.userMicLevel = Math.max(0, Math.min(1, rms * 6));
  }

  setSimulatedSpeaking(active: boolean): void {
    this.simulatedSpeaking = active;
  }

  sampleSpeech(nowSec = performance.now() * 0.001): SpeechSample {
    const mic = this.userMicLevel;

    // 1. Live Web Audio time-domain + spectral analyser path
    if (this.activeAnalyser && this.freqBuf && this.timeBuf) {
      this.activeAnalyser.getByteTimeDomainData(this.timeBuf);
      this.activeAnalyser.getByteFrequencyData(this.freqBuf);
      return computeSpeechSampleFromBuffers(this.timeBuf, this.freqBuf, mic);
    }

    // 2. Only use synthetic cadence when explicitly requested by call preview simulation
    if (this.simulatedSpeaking) {
      const wave1 = Math.max(0, Math.sin(nowSec * 9.5) * 0.5 + 0.5);
      const env = Math.max(0, Math.sin(nowSec * 3.1) * 0.35 + 0.65);
      const openness = Math.min(MAX_MOUTH_SUM, (0.14 + wave1 * 0.34) * env);
      return {
        level: openness / MAX_MOUTH_SUM,
        aa: openness * 0.72,
        oh: openness * 0.28,
        ou: 0,
        ih: 0,
        ee: 0,
        userMicLevel: mic,
      };
    }

    if (mic > 0.01) {
      return { ...ZERO_SAMPLE, userMicLevel: mic };
    }
    return ZERO_SAMPLE;
  }
}

export const vrmSpeechBus = new VrmSpeechBus();
