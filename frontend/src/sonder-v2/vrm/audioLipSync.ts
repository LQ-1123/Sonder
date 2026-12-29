/**
 * Shared imperative speech amplitude & vowel band bus for VRM lip-sync.
 * Zero React re-renders per animation frame; sampled directly inside Three.js rAF.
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
const connectedElements = new WeakMap<
  HTMLAudioElement,
  { source: MediaElementAudioSourceNode; analyser: AnalyserNode }
>();

class VrmSpeechBus {
  private activeAnalyser: AnalyserNode | null = null;
  private activeElement: HTMLAudioElement | null = null;
  private freqBuf: Uint8Array<ArrayBuffer> | null = null;
  private simulatedSpeaking = false;
  private userMicLevel = 0;

  private ensureContext(): AudioContext | null {
    if (typeof window === "undefined") return null;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    if (!sharedCtx || sharedCtx.state === "closed") {
      sharedCtx = new AudioCtx();
    }
    if (sharedCtx.state === "suspended") {
      void sharedCtx.resume().catch(() => undefined);
    }
    return sharedCtx;
  }

  attachHtmlAudio(audio: HTMLAudioElement): () => void {
    this.activeElement = audio;
    try {
      const ctx = this.ensureContext();
      if (ctx) {
        let entry = connectedElements.get(audio);
        if (!entry) {
          const source = ctx.createMediaElementSource(audio);
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 256;
          analyser.smoothingTimeConstant = 0.55;
          source.connect(analyser);
          analyser.connect(ctx.destination);
          entry = { source, analyser };
          connectedElements.set(audio, entry);
        }
        this.activeAnalyser = entry.analyser;
        this.freqBuf = new Uint8Array(new ArrayBuffer(entry.analyser.frequencyBinCount));
      }
    } catch {
      // Fallback: synthetic cadence while activeElement is playing
      this.activeAnalyser = null;
    }

    return () => {
      if (this.activeElement === audio) {
        this.activeElement = null;
        this.activeAnalyser = null;
      }
    };
  }

  attachAnalyserNode(analyser: AnalyserNode): () => void {
    this.activeAnalyser = analyser;
    this.freqBuf = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
    return () => {
      if (this.activeAnalyser === analyser) {
        this.activeAnalyser = null;
      }
    };
  }

  setMicLevel(rms: number): void {
    this.userMicLevel = Math.max(0, Math.min(1, rms * 6));
  }

  setSimulatedSpeaking(active: boolean): void {
    this.simulatedSpeaking = active;
  }

  sampleSpeech(nowSec = performance.now() * 0.001): SpeechSample {
    const mic = this.userMicLevel;

    // 1. Live Web Audio Analyser path
    if (this.activeAnalyser && this.freqBuf) {
      this.activeAnalyser.getByteFrequencyData(this.freqBuf);
      const bins = this.freqBuf;
      const len = bins.length;
      // Approximate bands at 44.1kHz-48kHz / 256 fftSize (~180Hz/bin) or 16kHz (~62Hz/bin)
      let low = 0;
      let mid = 0;
      let high = 0;
      const lowEnd = Math.min(len, 5);
      const midEnd = Math.min(len, 16);
      const highEnd = Math.min(len, 34);
      for (let i = 1; i < lowEnd; i += 1) low += bins[i];
      for (let i = lowEnd; i < midEnd; i += 1) mid += bins[i];
      for (let i = midEnd; i < highEnd; i += 1) high += bins[i];

      const lowAvg = low / Math.max(1, (lowEnd - 1) * 255);
      const midAvg = mid / Math.max(1, (midEnd - lowEnd) * 255);
      const highAvg = high / Math.max(1, (highEnd - midEnd) * 255);
      const overall = Math.min(1, (lowAvg * 0.35 + midAvg * 0.5 + highAvg * 0.15) * 2.4);

      if (overall > 0.03) {
        return {
          level: overall,
          aa: Math.min(1, midAvg * 2.4),
          oh: Math.min(1, lowAvg * 1.9),
          ou: Math.min(1, lowAvg * 1.4),
          ih: Math.min(1, highAvg * 1.8),
          ee: Math.min(1, (midAvg * 0.4 + highAvg * 0.6) * 1.6),
          userMicLevel: mic,
        };
      }
    }

    // 2. Fallback synthetic cadence while an attached HTMLAudioElement is playing or preview simulation is enabled
    const elPlaying =
      this.activeElement !== null &&
      !this.activeElement.paused &&
      !this.activeElement.ended;
    if (elPlaying || this.simulatedSpeaking) {
      const wave1 = Math.max(0, Math.sin(nowSec * 9.5) * 0.5 + 0.5);
      const wave2 = Math.max(0, Math.sin(nowSec * 14.3 + 1.1) * 0.5 + 0.5);
      const env = Math.max(0, Math.sin(nowSec * 3.1) * 0.35 + 0.65);
      const level = Math.min(0.85, (0.22 + wave1 * 0.48 + wave2 * 0.2) * env);
      return {
        level,
        aa: level * (0.65 + 0.35 * wave1),
        oh: level * (0.45 * (1 - wave1) + 0.15),
        ou: level * (0.3 * wave2),
        ih: level * (0.35 * wave2),
        ee: level * (0.25 * (1 - wave2)),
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
