import { SOUND_PACKS, type SoundPackId } from '@/shared/protocol';

export interface StemBufferSet {
  packId: SoundPackId;
  loopDurationSec: number;
  base: AudioBuffer;
  tension: AudioBuffer;
  percussion: AudioBuffer;
  melody: AudioBuffer;
}

const TWO_PI = Math.PI * 2;

function midiToHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/**
 * Applique un micro-fondu circulaire aux extrémités de la boucle
 * pour garantir zéro clic lors du bouclage sample-accurate.
 */
function smoothLoopEdges(left: Float32Array, right: Float32Array, fadeSamples = 512): void {
  const len = left.length;
  const count = Math.min(fadeSamples, Math.floor(len / 8));
  for (let i = 0; i < count; i++) {
    const alpha = i / count;
    // Fondu d'entrée très court + adoucissement de fin vers 0
    left[i] = (left[i] ?? 0) * alpha;
    right[i] = (right[i] ?? 0) * alpha;
    const endIdx = len - 1 - i;
    left[endIdx] = (left[endIdx] ?? 0) * alpha;
    right[endIdx] = (right[endIdx] ?? 0) * alpha;
  }
}

interface PackPalette {
  chordMidi: number[];
  bassMidi: number;
  arpMidi: number[];
  padDetune: number;
  percStyle: 'taiko' | 'industrial' | 'heartbeat';
  pluckBright: number;
}

const PACK_PALETTES: Record<SoundPackId, PackPalette> = {
  // Ré mineur pentatonique (D, F, A, C, G) — ambiance Guqin / Bambou / Taiko
  murim: {
    chordMidi: [50, 57, 62, 65, 69],
    bassMidi: 38,
    arpMidi: [62, 65, 67, 69, 72, 69, 67, 65, 62, 57, 60, 62, 65, 69, 74, 69],
    padDetune: 1.003,
    percStyle: 'taiko',
    pluckBright: 0.55,
  },
  // Do mineur sombre — ambiance Système / Donjon moderne
  dungeon: {
    chordMidi: [48, 55, 60, 63, 67],
    bassMidi: 36,
    arpMidi: [60, 63, 67, 72, 67, 63, 68, 67, 60, 63, 67, 74, 72, 67, 63, 62],
    padDetune: 1.006,
    percStyle: 'industrial',
    pluckBright: 0.85,
  },
  // Si mineur / diminué tendu — ambiance Thriller / Occulte
  thriller: {
    chordMidi: [47, 54, 58, 62, 65],
    bassMidi: 35,
    arpMidi: [71, 70, 65, 62, 59, 62, 65, 70, 71, 74, 73, 70, 65, 62, 58, 59],
    padDetune: 1.008,
    percStyle: 'heartbeat',
    pluckBright: 0.35,
  },
};

/**
 * Génère en mémoire 4 vrais AudioBuffers stéréo synchronisés au tempo du pack.
 * En Phase 4, ces AudioBuffers peuvent être remplacés de manière transparente
 * par `audioCtx.decodeAudioData(...)` sur des fichiers .ogg / .opus sans toucher au mixeur.
 */
export function synthesizePackStems(
  audioCtx: BaseAudioContext,
  packId: SoundPackId,
): StemBufferSet {
  const pack = SOUND_PACKS[packId];
  const palette = PACK_PALETTES[packId];
  const sampleRate = audioCtx.sampleRate;

  // Boucle de 16 temps (4 mesures à 4/4) parfaitement calée sur le BPM
  const beatSec = 60 / pack.bpm;
  const totalBeats = 16;
  const loopDurationSec = beatSec * totalBeats;
  const totalSamples = Math.floor(sampleRate * loopDurationSec);

  const base = createBasePadBuffer(audioCtx, palette, totalSamples, sampleRate, loopDurationSec);
  const tension = createTensionDroneBuffer(audioCtx, palette, totalSamples, sampleRate, beatSec);
  const percussion = createPercussionBuffer(audioCtx, palette, totalSamples, sampleRate, beatSec);
  const melody = createMelodyBuffer(audioCtx, palette, totalSamples, sampleRate, beatSec);

  return {
    packId,
    loopDurationSec,
    base,
    tension,
    percussion,
    melody,
  };
}

function createBasePadBuffer(
  audioCtx: BaseAudioContext,
  palette: PackPalette,
  totalSamples: number,
  sampleRate: number,
  loopDurationSec: number,
): AudioBuffer {
  const buffer = audioCtx.createBuffer(2, totalSamples, sampleRate);
  const left = buffer.getChannelData(0);
  const right = buffer.getChannelData(1);

  const freqs = palette.chordMidi.map(midiToHz);
  const lfoHz = 2 / loopDurationSec; // 2 cycles exacts par boucle

  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    const breath = 0.72 + 0.28 * Math.sin(TWO_PI * lfoHz * t);
    let sumL = 0;
    let sumR = 0;

    for (let n = 0; n < freqs.length; n++) {
      const f = freqs[n]!;
      const weight = 1 / (1 + n * 0.45);
      const pan = (n % 2 === 0 ? -1 : 1) * 0.25;
      const sig1 = Math.sin(TWO_PI * f * t);
      const sig2 = Math.sin(TWO_PI * f * palette.padDetune * t + n * 0.7);
      const voice = (sig1 * 0.65 + sig2 * 0.35) * weight;
      sumL += voice * (1 - pan);
      sumR += voice * (1 + pan);
    }

    left[i] = Math.tanh(sumL * 0.26 * breath);
    right[i] = Math.tanh(sumR * 0.26 * breath);
  }

  smoothLoopEdges(left, right, 1024);
  return buffer;
}

function createTensionDroneBuffer(
  audioCtx: BaseAudioContext,
  palette: PackPalette,
  totalSamples: number,
  sampleRate: number,
  beatSec: number,
): AudioBuffer {
  const buffer = audioCtx.createBuffer(2, totalSamples, sampleRate);
  const left = buffer.getChannelData(0);
  const right = buffer.getChannelData(1);

  const rootHz = midiToHz(palette.bassMidi);
  const fifthHz = midiToHz(palette.bassMidi + 7);
  const halfBeat = beatSec / 2;

  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    const stepPos = (t % halfBeat) / halfBeat;
    const pulseEnv = Math.exp(-stepPos * 3.8) * 0.75 + 0.25;

    // Basse riche en harmoniques impaires douces (saturation tanh)
    const sub = Math.sin(TWO_PI * rootHz * t);
    const harm = Math.sin(TWO_PI * rootHz * 2 * t) * 0.4 + Math.sin(TWO_PI * fifthHz * t) * 0.25;
    const stereoDrift = Math.sin(TWO_PI * 0.25 * t) * 0.15;
    const sample = Math.tanh((sub + harm) * 0.55) * pulseEnv * 0.48;

    left[i] = sample * (1 - stereoDrift);
    right[i] = sample * (1 + stereoDrift);
  }

  smoothLoopEdges(left, right, 768);
  return buffer;
}

function createPercussionBuffer(
  audioCtx: BaseAudioContext,
  palette: PackPalette,
  totalSamples: number,
  sampleRate: number,
  beatSec: number,
): AudioBuffer {
  const buffer = audioCtx.createBuffer(2, totalSamples, sampleRate);
  const left = buffer.getChannelData(0);
  const right = buffer.getChannelData(1);

  // Grille de 32 demi-temps (croches) sur 16 temps
  const stepSec = beatSec / 2;
  const totalSteps = 32;

  // PRNG déterministe pour les transitoires percussifs
  let seed = 0x9e3779b9;
  const nextNoise = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return ((seed >>> 0) / 0xffffffff) * 2 - 1;
  };

  for (let step = 0; step < totalSteps; step++) {
    const startSample = Math.floor(step * stepSec * sampleRate);
    const inBar = step % 8;

    const isHeavyHit =
      palette.percStyle === 'heartbeat'
        ? inBar === 0 || inBar === 1
        : inBar === 0 || inBar === 3 || inBar === 6;
    const isRimOrSnare =
      palette.percStyle === 'heartbeat'
        ? inBar === 4
        : inBar === 2 || inBar === 4 || inBar === 7;
    const isShaker = step % 2 === 1 && palette.percStyle !== 'heartbeat';

    const hitLen = Math.min(Math.floor(sampleRate * 0.38), totalSamples - startSample);

    for (let k = 0; k < hitLen; k++) {
      const idx = startSample + k;
      const dt = k / sampleRate;
      let sigL = 0;
      let sigR = 0;
      const noise = nextNoise();

      if (isHeavyHit) {
        // Tambour Taiko / Kick profond avec chute de pitch exponentielle
        const basePitch = palette.percStyle === 'taiko' ? 62 : 52;
        const pitchDrop = basePitch + 95 * Math.exp(-dt * 34);
        const bodyEnv = Math.exp(-dt * (palette.percStyle === 'taiko' ? 7.5 : 11));
        const thump = Math.sin(TWO_PI * pitchDrop * dt) * bodyEnv * 0.65;
        const attack = noise * Math.exp(-dt * 70) * 0.22;
        sigL += thump + attack;
        sigR += thump + attack;
      }

      if (isRimOrSnare) {
        const snapEnv = Math.exp(-dt * (palette.percStyle === 'industrial' ? 18 : 28));
        const woodHz = palette.percStyle === 'taiko' ? 390 : 240;
        const tone = Math.sin(TWO_PI * woodHz * dt) * Math.exp(-dt * 40) * 0.3;
        const burst = noise * snapEnv * 0.28;
        sigL += (tone + burst) * 1.1;
        sigR += (tone + burst) * 0.9;
      }

      if (isShaker) {
        const hatEnv = Math.exp(-dt * 55);
        sigL += noise * hatEnv * 0.08;
        sigR += noise * hatEnv * 0.11;
      }

      left[idx] = Math.max(-0.95, Math.min(0.95, (left[idx] ?? 0) + sigL));
      right[idx] = Math.max(-0.95, Math.min(0.95, (right[idx] ?? 0) + sigR));
    }
  }

  smoothLoopEdges(left, right, 512);
  return buffer;
}

function createMelodyBuffer(
  audioCtx: BaseAudioContext,
  palette: PackPalette,
  totalSamples: number,
  sampleRate: number,
  beatSec: number,
): AudioBuffer {
  const buffer = audioCtx.createBuffer(2, totalSamples, sampleRate);
  const left = buffer.getChannelData(0);
  const right = buffer.getChannelData(1);

  const notes = palette.arpMidi;
  const noteStepSec = beatSec; // 1 note par temps sur 16 temps
  const delaySamples = Math.floor(beatSec * 0.75 * sampleRate); // Écho pointé stéréo

  for (let n = 0; n < notes.length; n++) {
    const midi = notes[n]!;
    const freq = midiToHz(midi);
    const startSample = Math.floor(n * noteStepSec * sampleRate);
    const noteLen = Math.min(Math.floor(sampleRate * beatSec * 1.8), totalSamples - startSample);
    const pan = Math.sin(n * 1.1) * 0.35;

    for (let k = 0; k < noteLen; k++) {
      const idx = startSample + k;
      const dt = k / sampleRate;
      const attack = Math.min(1, dt / 0.008);
      const decay = Math.exp(-dt * 2.6);
      const env = attack * decay;

      // Pincement type Guqin / Harpe / Synthé cristallin
      const fundamental = Math.sin(TWO_PI * freq * dt);
      const overtone2 = Math.sin(TWO_PI * freq * 2 * dt) * palette.pluckBright * Math.exp(-dt * 5);
      const overtone3 =
        Math.sin(TWO_PI * freq * 3 * dt) * (palette.pluckBright * 0.45) * Math.exp(-dt * 8);

      const sample = (fundamental + overtone2 + overtone3) * env * 0.24;
      const dryL = sample * (1 - pan);
      const dryR = sample * (1 + pan);

      left[idx] = (left[idx] ?? 0) + dryL;
      right[idx] = (right[idx] ?? 0) + dryR;

      // Écho croisé stéréo rebouclé modulo totalSamples pour une continuité parfaite
      const echoIdx = (idx + delaySamples) % totalSamples;
      left[echoIdx] = (left[echoIdx] ?? 0) + dryR * 0.32;
      right[echoIdx] = (right[echoIdx] ?? 0) + dryL * 0.32;
    }
  }

  smoothLoopEdges(left, right, 512);
  return buffer;
}
