import type { AmbientLoopId, SfxEventId } from '@/shared/protocol';

const TWO_PI = Math.PI * 2;
const EPSILON_GAIN = 0.0001;
const AUTO_SFX_COOLDOWN_MS = 4000;

function smoothCircularLoop(left: Float32Array, right: Float32Array, fadeSamples = 1024): void {
  const len = left.length;
  const count = Math.min(fadeSamples, Math.floor(len / 6));
  for (let i = 0; i < count; i++) {
    const alpha = i / count;
    left[i] = (left[i] ?? 0) * alpha;
    right[i] = (right[i] ?? 0) * alpha;
    const end = len - 1 - i;
    left[end] = (left[end] ?? 0) * alpha;
    right[end] = (right[end] ?? 0) * alpha;
  }
}

function makePrng(seedInit: number): () => number {
  let seed = seedInit >>> 0;
  return () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return ((seed >>> 0) / 0xffffffff) * 2 - 1;
  };
}

export function synthesizeAmbientBuffer(
  audioCtx: BaseAudioContext,
  ambient: Exclude<AmbientLoopId, 'none'>,
): AudioBuffer {
  const sampleRate = audioCtx.sampleRate;
  const durationSec = 4.0;
  const length = Math.floor(sampleRate * durationSec);
  const buffer = audioCtx.createBuffer(2, length, sampleRate);
  const left = buffer.getChannelData(0);
  const right = buffer.getChannelData(1);
  const rand = makePrng(ambient === 'rain' ? 0x1234abcd : ambient === 'wind' ? 0x778899aa : 0x55cc33ff);

  if (ambient === 'rain') {
    // Tapis de pluie rose filtré + gouttelettes stéréo localisées
    let lpL = 0;
    let lpR = 0;
    for (let i = 0; i < length; i++) {
      const nL = rand();
      const nR = rand();
      lpL = lpL * 0.78 + nL * 0.22;
      lpR = lpR * 0.78 + nR * 0.22;
      // Composante haute douce (averse)
      left[i] = (nL * 0.08 + lpL * 0.16);
      right[i] = (nR * 0.08 + lpR * 0.16);
    }

    const droplets = 44;
    for (let d = 0; d < droplets; d++) {
      const start = Math.floor(((rand() + 1) * 0.5) * (length - Math.floor(sampleRate * 0.05)));
      const freq = 1400 + ((rand() + 1) * 0.5) * 2100;
      const pan = rand() * 0.7;
      const dropSamples = Math.floor(sampleRate * 0.028);
      for (let k = 0; k < dropSamples && start + k < length; k++) {
        const dt = k / sampleRate;
        const env = Math.exp(-dt * 140);
        const ping = Math.sin(TWO_PI * freq * dt) * env * 0.14;
        left[start + k] = (left[start + k] ?? 0) + ping * (1 - pan);
        right[start + k] = (right[start + k] ?? 0) + ping * (1 + pan);
      }
    }
  } else if (ambient === 'wind') {
    // Résonateur passe-bande modulé lentement (souffle des sommets)
    let bpL = 0;
    let lpL = 0;
    let bpR = 0;
    let lpR = 0;

    for (let i = 0; i < length; i++) {
      const t = i / sampleRate;
      const sweepL = 290 + 180 * Math.sin(TWO_PI * (t / durationSec));
      const sweepR = 320 + 170 * Math.cos(TWO_PI * (t / durationSec));
      const fL = 2 * Math.sin((Math.PI * sweepL) / sampleRate);
      const fR = 2 * Math.sin((Math.PI * sweepR) / sampleRate);
      const q = 0.22;

      const hpL = rand() * 0.25 - lpL - q * bpL;
      bpL += fL * hpL;
      lpL += fL * bpL;

      const hpR = rand() * 0.25 - lpR - q * bpR;
      bpR += fR * hpR;
      lpR += fR * bpR;

      const gust = 0.65 + 0.35 * Math.sin(TWO_PI * (2 * t / durationSec));
      left[i] = Math.tanh(bpL * 0.9 * gust) * 0.32;
      right[i] = Math.tanh(bpR * 0.9 * gust) * 0.32;
    }
  } else {
    // 'crowd' : Murmure organique de foule / cour de secte (3 bandes formantes syllabiques)
    let f1L = 0;
    let f2R = 0;
    for (let i = 0; i < length; i++) {
      const t = i / sampleRate;
      f1L = f1L * 0.91 + rand() * 0.09;
      f2R = f2R * 0.89 + rand() * 0.11;
      const murmurL =
        (0.55 + 0.45 * Math.sin(TWO_PI * 3.0 * t)) *
        (Math.sin(TWO_PI * 340 * t) * 0.04 + f1L * 0.48);
      const murmurR =
        (0.55 + 0.45 * Math.sin(TWO_PI * 2.5 * t + 1.1)) *
        (Math.sin(TWO_PI * 510 * t) * 0.03 + f2R * 0.48);
      left[i] = murmurL * 0.38;
      right[i] = murmurR * 0.38;
    }
  }

  smoothCircularLoop(left, right, 1024);
  return buffer;
}

export function synthesizeSfxBuffer(
  audioCtx: BaseAudioContext,
  sfx: SfxEventId,
): AudioBuffer {
  const sampleRate = audioCtx.sampleRate;
  const durationSec = sfx === 'qi_surge' ? 1.25 : 0.95;
  const length = Math.floor(sampleRate * durationSec);
  const buffer = audioCtx.createBuffer(2, length, sampleRate);
  const left = buffer.getChannelData(0);
  const right = buffer.getChannelData(1);
  const rand = makePrng(0xabcdef01);

  if (sfx === 'sword_clash') {
    // Partiels métalliques inharmoniques d'acier + transitoire de garde
    const partials = [1870, 2645, 3915, 5280, 6835];
    for (let i = 0; i < length; i++) {
      const t = i / sampleRate;
      const scrape = rand() * Math.exp(-t * 65) * 0.42;
      let ringL = 0;
      let ringR = 0;
      for (let p = 0; p < partials.length; p++) {
        const freq = partials[p]!;
        const fm = Math.sin(TWO_PI * (freq * 1.41) * t) * Math.exp(-t * 28) * 1.6;
        const decay = Math.exp(-t * (4.2 + p * 1.7));
        const sig = Math.sin(TWO_PI * freq * t + fm) * decay * (0.2 / (1 + p * 0.25));
        ringL += sig * (p % 2 === 0 ? 1.1 : 0.85);
        ringR += sig * (p % 2 === 0 ? 0.85 : 1.1);
      }
      left[i] = Math.tanh(scrape + ringL);
      right[i] = Math.tanh(scrape + ringR);
    }
  } else if (sfx === 'qi_surge') {
    // Onde de choc spirituelle / explosion d'aura grave + souffle montant
    for (let i = 0; i < length; i++) {
      const t = i / sampleRate;
      const subPitch = 36 + 75 * Math.exp(-t * 8);
      const sub = Math.sin(TWO_PI * subPitch * t) * Math.exp(-t * 2.8) * 0.68;
      const shimmerFreq = 220 + t * 340;
      const shimmer =
        Math.sin(TWO_PI * shimmerFreq * t) *
        Math.min(1, t / 0.12) *
        Math.exp(-t * 3.1) *
        0.24;
      const whoosh = rand() * Math.min(1, t / 0.08) * Math.exp(-t * 4.2) * 0.25;
      left[i] = Math.tanh(sub + shimmer + whoosh * 1.1);
      right[i] = Math.tanh(sub + shimmer * 0.95 + whoosh * 0.9);
    }
  } else if (sfx === 'system_chime') {
    // Notification cristalline de fenêtre Système RPG (arpège Do6 -> Sol6 -> Ré7)
    const notes = [
      { start: 0.0, hz: 1046.5 },
      { start: 0.085, hz: 1567.98 },
      { start: 0.17, hz: 2349.32 },
    ];
    for (const note of notes) {
      const startIdx = Math.floor(note.start * sampleRate);
      for (let k = 0; startIdx + k < length; k++) {
        const dt = k / sampleRate;
        const env = Math.min(1, dt / 0.005) * Math.exp(-dt * 5.2);
        const bell =
          (Math.sin(TWO_PI * note.hz * dt) +
            0.35 * Math.sin(TWO_PI * note.hz * 2 * dt) * Math.exp(-dt * 9)) *
          env *
          0.26;
        left[startIdx + k] = (left[startIdx + k] ?? 0) + bell;
        right[startIdx + k] = (right[startIdx + k] ?? 0) + bell * 0.92;
      }
    }
  } else {
    // 'heartbeat_thud' : Double battement cardiaque dramatique (lub-dub)
    const pulses = [
      { start: 0.0, amp: 0.72, pitch: 64 },
      { start: 0.25, amp: 0.54, pitch: 52 },
    ];
    for (const pulse of pulses) {
      const startIdx = Math.floor(pulse.start * sampleRate);
      for (let k = 0; startIdx + k < length; k++) {
        const dt = k / sampleRate;
        const hz = 32 + pulse.pitch * Math.exp(-dt * 24);
        const env = Math.min(1, dt / 0.008) * Math.exp(-dt * 9.5);
        const thud = Math.tanh(Math.sin(TWO_PI * hz * dt) * 1.4) * env * pulse.amp;
        left[startIdx + k] = (left[startIdx + k] ?? 0) + thud;
        right[startIdx + k] = (right[startIdx + k] ?? 0) + thud;
      }
    }
  }

  return buffer;
}

/**
 * Sous-moteur Web Audio gérant la piste d'ambiance environnementale continue
 * (pluie, vent, foule) et les bruitages ponctuels d'action (épées, Qi, Système, pulsation).
 */
export class AmbientSfxEngine {
  private audioCtx: AudioContext | null = null;
  private outputBus: GainNode | null = null;
  private sfxVolume = 0.65;

  private activeAmbient: AmbientLoopId = 'none';
  private ambientSource: AudioBufferSourceNode | null = null;
  private ambientGain: GainNode | null = null;

  private ambientCache = new Map<Exclude<AmbientLoopId, 'none'>, AudioBuffer>();
  private sfxCache = new Map<SfxEventId, AudioBuffer>();
  private lastAutoSfxTimeMs = 0;
  private lastTriggeredSfx: { id: SfxEventId; atMs: number } | null = null;

  public attach(audioCtx: AudioContext, destination: AudioNode): void {
    if (this.audioCtx === audioCtx) return;
    this.audioCtx = audioCtx;
    const bus = audioCtx.createGain();
    bus.gain.value = this.sfxVolume;
    bus.connect(destination);
    this.outputBus = bus;

    // Relance une ambiance si elle avait été configurée avant le déverrouillage audio
    if (this.activeAmbient !== 'none') {
      const target = this.activeAmbient;
      this.activeAmbient = 'none';
      this.setAmbientLoop(target);
    }
  }

  public setVolume(volume: number): void {
    this.sfxVolume = Math.max(0, Math.min(1, volume));
    if (this.audioCtx && this.outputBus) {
      const now = this.audioCtx.currentTime;
      this.outputBus.gain.cancelScheduledValues(now);
      this.outputBus.gain.setValueAtTime(this.outputBus.gain.value, now);
      this.outputBus.gain.linearRampToValueAtTime(this.sfxVolume, now + 0.15);
    }
  }

  public getVolume(): number {
    return this.sfxVolume;
  }

  public getActiveAmbient(): AmbientLoopId {
    return this.activeAmbient;
  }

  public getLastTriggeredSfx(): { id: SfxEventId; atMs: number } | null {
    return this.lastTriggeredSfx;
  }

  public setAmbientLoop(target: AmbientLoopId, fadeSec = 1.6): void {
    if (target === this.activeAmbient) return;
    this.activeAmbient = target;

    if (!this.audioCtx || !this.outputBus) return;
    const now = this.audioCtx.currentTime;

    // Fondu de sortie propre sur l'ambiance précédente
    if (this.ambientSource && this.ambientGain) {
      const oldSource = this.ambientSource;
      const oldGain = this.ambientGain;
      this.ambientSource = null;
      this.ambientGain = null;

      oldGain.gain.cancelScheduledValues(now);
      oldGain.gain.setValueAtTime(Math.max(EPSILON_GAIN, oldGain.gain.value), now);
      oldGain.gain.exponentialRampToValueAtTime(EPSILON_GAIN, now + fadeSec);
      try {
        oldSource.stop(now + fadeSec + 0.05);
      } catch {
        // Ignoré
      }
    }

    if (target === 'none') {
      // Libère les tampons d'ambiance inutilisés pour économiser la RAM
      this.ambientCache.clear();
      return;
    }

    let buffer = this.ambientCache.get(target);
    if (!buffer) {
      buffer = synthesizeAmbientBuffer(this.audioCtx, target);
      this.ambientCache.set(target, buffer);
    }

    const gain = this.audioCtx.createGain();
    gain.gain.setValueAtTime(EPSILON_GAIN, now);
    gain.gain.exponentialRampToValueAtTime(0.55, now + fadeSec);
    gain.connect(this.outputBus);

    const source = this.audioCtx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    source.connect(gain);
    source.start(now);

    this.ambientSource = source;
    this.ambientGain = gain;
  }

  public triggerSfx(sfx: SfxEventId, options: { force?: boolean; nowMs?: number } = {}): boolean {
    const nowMs = options.nowMs ?? Date.now();
    if (!options.force && nowMs - this.lastAutoSfxTimeMs < AUTO_SFX_COOLDOWN_MS) {
      return false;
    }

    if (!options.force) {
      this.lastAutoSfxTimeMs = nowMs;
    }
    this.lastTriggeredSfx = { id: sfx, atMs: nowMs };

    if (!this.audioCtx || !this.outputBus || this.audioCtx.state !== 'running') {
      return false;
    }

    let buffer = this.sfxCache.get(sfx);
    if (!buffer) {
      buffer = synthesizeSfxBuffer(this.audioCtx, sfx);
      this.sfxCache.set(sfx, buffer);
    }

    const source = this.audioCtx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.outputBus);
    source.start(this.audioCtx.currentTime);
    return true;
  }

  public trimMemoryCache(): void {
    for (const key of this.ambientCache.keys()) {
      if (key !== this.activeAmbient) {
        this.ambientCache.delete(key);
      }
    }
    this.sfxCache.clear();
  }
}
