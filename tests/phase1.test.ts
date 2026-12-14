import { describe, expect, it, vi } from 'vitest';
import { DualDeckMixer, scaleStemWeights } from '@/audio/dual-deck-mixer';
import { synthesizePackStems } from '@/audio/stem-synthesizer';
import { HysteresisOrchestrator } from '@/orchestrator/hysteresis-engine';
import {
  computeReadingCoordinates,
  detectNextChapterLink,
} from '@/reader/panel-tracker';
import type { ReadingPosition } from '@/shared/protocol';

function makePosition(overrides: Partial<ReadingPosition>): ReadingPosition {
  return {
    imageIndex: 0,
    heightRatio: 0.2,
    totalImages: 12,
    loadedImages: 6,
    scrollVelocityPxPerSec: 120,
    progressRatio: 0.05,
    timestamp: 1000,
    ...overrides,
  };
}

class FakeAudioParam {
  public value = 0;
  public setValueAtTime = vi.fn((v: number) => {
    this.value = v;
  });
  public linearRampToValueAtTime = vi.fn((v: number) => {
    this.value = v;
  });
  public exponentialRampToValueAtTime = vi.fn((v: number) => {
    if (v <= 0) {
      throw new RangeError('exponentialRampToValueAtTime requires positive value');
    }
    this.value = v;
  });
  public cancelScheduledValues = vi.fn();
}

class FakeAudioContext {
  public state: 'suspended' | 'running' = 'suspended';
  public sampleRate = 8000; // Échantillonnage léger pour accélérer les tests unitaires
  public currentTime = 0;
  public destination = {};

  public resume = vi.fn(async () => {
    this.state = 'running';
  });

  public createBuffer(channels: number, length: number, sampleRate: number): AudioBuffer {
    const channelArrays = Array.from({ length: channels }, () => new Float32Array(length));
    return {
      numberOfChannels: channels,
      length,
      sampleRate,
      duration: length / sampleRate,
      getChannelData: (ch: number) => channelArrays[ch]!,
      copyFromChannel: vi.fn(),
      copyToChannel: vi.fn(),
    } as unknown as AudioBuffer;
  }

  public createGain(): GainNode {
    return {
      gain: new FakeAudioParam(),
      connect: vi.fn(),
      disconnect: vi.fn(),
    } as unknown as GainNode;
  }

  public createBiquadFilter(): BiquadFilterNode {
    const freq = new FakeAudioParam();
    freq.value = 18000;
    return {
      type: 'lowpass',
      frequency: freq,
      Q: new FakeAudioParam(),
      connect: vi.fn(),
    } as unknown as BiquadFilterNode;
  }

  public createBufferSource(): AudioBufferSourceNode {
    return {
      buffer: null,
      loop: false,
      loopStart: 0,
      loopEnd: 0,
      connect: vi.fn(),
      disconnect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    } as unknown as AudioBufferSourceNode;
  }
}

describe('Capteur de lecture — Indexation { imageIndex, heightRatio } résistante au lazy-loading', () => {
  it('reste invariant lorsque les planches suivantes ont une hauteur nulle (0 px)', () => {
    const focalY = 380;
    // Planches 0, 1, 2 chargées (1000 px bout-à-bout), planches 3..5 non chargées (0 px)
    const beforeLazy = [
      { top: -2020, height: 1000 },
      { top: -1020, height: 1000 },
      { top: -20, height: 1000 }, // top = -20 => focalY=380 est à 40% de la planche #2 !
      { top: 980, height: 0 },
      { top: 980, height: 0 },
      { top: 980, height: 0 },
    ];

    // Une fois les planches 3..5 chargées à 1200 px chacune
    const afterLazy = [
      { top: -2020, height: 1000 },
      { top: -1020, height: 1000 },
      { top: -20, height: 1000 },
      { top: 980, height: 1200 },
      { top: 2180, height: 1200 },
      { top: 3380, height: 1200 },
    ];

    const coordsBefore = computeReadingCoordinates(beforeLazy, focalY);
    const coordsAfter = computeReadingCoordinates(afterLazy, focalY);

    expect(coordsBefore.imageIndex).toBe(2);
    expect(coordsBefore.heightRatio).toBeCloseTo(0.4, 3);
    expect(coordsAfter.imageIndex).toBe(coordsBefore.imageIndex);
    expect(coordsAfter.heightRatio).toBe(coordsBefore.heightRatio);
  });

  it('détecte le bouton HTML « Chapitre suivant » via attributs ou texte', () => {
    document.body.innerHTML = `
      <nav>
        <a href="https://manhua.example/ch-0">Précédent</a>
        <a href="https://manhua.example/ch-2">Chapitre suivant →</a>
      </nav>
    `;
    const detected = detectNextChapterLink(document);
    expect(detected).not.toBeNull();
    expect(detected?.url).toBe('https://manhua.example/ch-2');
  });
});

describe('Chef d’orchestre — Hystérésis 2s, anti-zapping et continuité inter-chapitres', () => {
  it('filtre les scrolls rapides puis déclenche la transition après 2 secondes de maintien', () => {
    const orch = new HysteresisOrchestrator({
      requiredDwellMs: 2000,
      fastScrollThresholdPxPerSec: 1800,
    });

    const urlCh1 = 'http://localhost:4173/chapter-1.html';
    orch.onChapterHello({ url: urlCh1, title: 'Chapitre 1', totalImages: 12 });

    // 1. Verrouillage immédiat de la scène initiale (Planche 0 -> calm)
    const initTrans = orch.onReadingPosition(
      urlCh1,
      makePosition({ imageIndex: 0, heightRatio: 0.2, timestamp: 1000 }),
    );
    expect(initTrans?.mood).toBe('calm');

    // 2. Scroll ultra-rapide (3200 px/s) à travers la zone de combat (Planche 10) -> ignoré !
    const fastTrans = orch.onReadingPosition(
      urlCh1,
      makePosition({
        imageIndex: 10,
        heightRatio: 0.3,
        scrollVelocityPxPerSec: 3200,
        timestamp: 1500,
      }),
    );
    expect(fastTrans).toBeNull();
    expect(orch.getState().isFastScrolling).toBe(true);
    expect(orch.getState().currentMood).toBe('calm');

    // 3. Le lecteur s'arrête sur la Planche 10 (combat) à t=2000 ms
    expect(
      orch.onReadingPosition(
        urlCh1,
        makePosition({
          imageIndex: 10,
          heightRatio: 0.3,
          scrollVelocityPxPerSec: 40,
          timestamp: 2000,
        }),
      ),
    ).toBeNull();

    // À t=3500 ms (1.5 s < 2.0 s), toujours en attente d'hystérésis
    expect(
      orch.onReadingPosition(
        urlCh1,
        makePosition({
          imageIndex: 10,
          heightRatio: 0.4,
          scrollVelocityPxPerSec: 0,
          timestamp: 3500,
        }),
      ),
    ).toBeNull();
    expect(orch.getState().candidateMood).toBe('combat');
    expect(orch.getState().candidateDwellMs).toBe(1500);

    // À t=4050 ms (2.05 s >= 2.0 s), validation de la transition vers 'combat' !
    const confirmed = orch.onReadingPosition(
      urlCh1,
      makePosition({
        imageIndex: 10,
        heightRatio: 0.45,
        scrollVelocityPxPerSec: 0,
        timestamp: 4050,
      }),
    );
    expect(confirmed?.mood).toBe('combat');

    // 4. Clic sur « Chapitre suivant » -> chapter-2.html s'ouvre également en 'combat'
    const urlCh2 = 'http://localhost:4173/chapter-2.html';
    orch.onChapterHello({ url: urlCh2, title: 'Chapitre 2', totalImages: 9 });
    const ch2FirstTick = orch.onReadingPosition(
      urlCh2,
      makePosition({ imageIndex: 0, heightRatio: 0.1, timestamp: 5000 }),
    );

    // Aucune coupure ni re-déclenchement parasite : le combat continue sans interruption !
    expect(ch2FirstTick).toBeNull();
    expect(orch.getState().currentMood).toBe('combat');
    expect(orch.getState().activeChapter?.chapterTransitionsCount).toBe(1);
  });

  it('ne déclenche aucun faux combat en mode Statique sur un vrai site externe contenant "chapter-1" dans son URL', () => {
    const orch = new HysteresisOrchestrator({ requiredDwellMs: 2000 });
    const externalUrl = 'https://real-manhua-reader.example/series/chapter-14';
    orch.onChapterHello({ url: externalUrl, title: 'Chapitre 14 — Dialogue paisible', totalImages: 65 });

    const firstTick = orch.onReadingPosition(
      externalUrl,
      makePosition({ imageIndex: 0, heightRatio: 0.2, totalImages: 65, timestamp: 1000 }),
    );
    expect(firstTick?.mood).toBe('calm');
    expect(orch.getState().activeChapter?.scoreId).toBe('static-neutral-score');

    // Même aux planches #25 et #50 (75% du chapitre), aucun faux combat n'est inventé sans Vision IA
    orch.onReadingPosition(
      externalUrl,
      makePosition({ imageIndex: 50, heightRatio: 0.5, totalImages: 65, timestamp: 5000 }),
    );
    expect(orch.getState().currentMood).toBe('calm');
    expect(orch.getState().candidateMood).toBeNull();
  });
});

describe('Moteur Web Audio — Synthèse de Stems & Mixeur Double Platine', () => {
  it('synthétise 4 AudioBuffers stéréo bouclables sans NaN et adoucis aux extrémités', () => {
    const fakeCtx = new FakeAudioContext() as unknown as BaseAudioContext;
    const stems = synthesizePackStems(fakeCtx, 'murim');

    expect(stems.loopDurationSec).toBeCloseTo(10, 1); // 16 temps à 96 BPM = 10.0s
    for (const key of ['base', 'tension', 'percussion', 'melody'] as const) {
      const buf = stems[key];
      const left = buf.getChannelData(0);
      expect(left.length).toBeGreaterThan(1000);
      expect(left[0]).toBeCloseTo(0, 6);
      expect(Number.isNaN(left[Math.floor(left.length / 2)]!)).toBe(false);
    }
  });

  it('alterne Platine A <-> Platine B en fondu exponentiel et abaisse le filtre passe-bas en flashback', async () => {
    const prevAudioCtx = globalThis.AudioContext;
    globalThis.AudioContext = FakeAudioContext as unknown as typeof AudioContext;

    try {
      const mixer = new DualDeckMixer();
      const started = await mixer.unlockAndStart();
      expect(started).toBe(true);
      expect(mixer.getSnapshot().activeDeck).toBe('A');

      // Transition vers 'flashback' -> bascule sur Platine B + filtre passe-bas à 920 Hz
      mixer.crossfadeTo('flashback', { intensity: 0.85, crossfadeSec: 2.0 });
      const snapFlashback = mixer.getSnapshot();
      expect(snapFlashback.activeDeck).toBe('B');
      expect(snapFlashback.currentMood).toBe('flashback');
      expect(snapFlashback.lowpassHz).toBe(920);

      // Transition vers 'combat' -> bascule sur Platine A + percussions actives + filtre ouvert à 20 kHz
      mixer.crossfadeTo('combat', { intensity: 1.0, crossfadeSec: 1.1 });
      const snapCombat = mixer.getSnapshot();
      expect(snapCombat.activeDeck).toBe('A');
      expect(snapCombat.decks.A.stems.percussion).toBe(1);
      expect(snapCombat.lowpassHz).toBe(20000);

      // Sourdine manuelle -> filtre passe-bas forcé à 780 Hz
      mixer.setMuffleOverride(true);
      expect(mixer.getSnapshot().lowpassHz).toBe(780);
    } finally {
      globalThis.AudioContext = prevAudioCtx;
    }

    expect(scaleStemWeights({ base: 1, tension: 1, percussion: 1, melody: 1 }, 0.5).percussion).toBe(0.5);
  });
});
