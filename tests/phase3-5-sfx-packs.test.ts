import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import {
  AmbientSfxEngine,
  synthesizeAmbientBuffer,
  synthesizeSfxBuffer,
} from '@/audio/ambient-sfx-engine';
import { DualDeckMixer, scaleStemWeights } from '@/audio/dual-deck-mixer';
import { HysteresisOrchestrator } from '@/orchestrator/hysteresis-engine';
import { ManhuaScoreDatabase } from '@/storage/score-db';
import { parseVlmBatchResponse, slicesToMergedScoreCues } from '@/vision/vlm-providers';

class MockAudioParam {
  public value = 0;
  public setValueAtTime = vi.fn((v: number) => {
    this.value = v;
  });
  public linearRampToValueAtTime = vi.fn((v: number) => {
    this.value = v;
  });
  public exponentialRampToValueAtTime = vi.fn((v: number) => {
    if (v <= 0) throw new RangeError('Must be > 0');
    this.value = v;
  });
  public cancelScheduledValues = vi.fn();
}

class MockAudioContext {
  public state: 'suspended' | 'running' = 'suspended';
  public sampleRate = 8000;
  public currentTime = 0;
  public destination = {};

  public resume = vi.fn(async () => {
    this.state = 'running';
  });
  public suspend = vi.fn(async () => {
    this.state = 'suspended';
  });

  public createBuffer(channels: number, length: number, sampleRate: number): AudioBuffer {
    const data = Array.from({ length: channels }, () => new Float32Array(length));
    return {
      numberOfChannels: channels,
      length,
      sampleRate,
      duration: length / sampleRate,
      getChannelData: (c: number) => data[c]!,
    } as unknown as AudioBuffer;
  }

  public decodeAudioData = vi.fn(async (buf: ArrayBuffer) => {
    // Simule un stem personnalisé décodé de 24 secondes
    const length = this.sampleRate * 24 + (buf.byteLength % 10);
    return this.createBuffer(2, length, this.sampleRate);
  });

  public createGain(): GainNode {
    return {
      gain: new MockAudioParam(),
      connect: vi.fn(),
      disconnect: vi.fn(),
    } as unknown as GainNode;
  }

  public createBiquadFilter(): BiquadFilterNode {
    const f = new MockAudioParam();
    f.value = 18000;
    return {
      type: 'lowpass',
      frequency: f,
      Q: new MockAudioParam(),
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

describe('Phases 3 à 5 — Bruitages contextuels, Mode contemplatif & Packs personnalisés', () => {
  it('synthétise les boucles pluie/vent/foule et applique le cooldown anti-spam sur les SFX', async () => {
    const ctx = new MockAudioContext() as unknown as AudioContext;
    await ctx.resume();

    for (const amb of ['rain', 'wind', 'crowd'] as const) {
      const buf = synthesizeAmbientBuffer(ctx, amb);
      expect(buf.duration).toBe(4);
      expect(Number.isNaN(buf.getChannelData(0)[500]!)).toBe(false);
    }

    for (const sfx of ['sword_clash', 'qi_surge', 'system_chime', 'heartbeat_thud'] as const) {
      const buf = synthesizeSfxBuffer(ctx, sfx);
      expect(buf.length).toBeGreaterThan(1000);
      expect(Number.isNaN(buf.getChannelData(0)[200]!)).toBe(false);
    }

    const engine = new AmbientSfxEngine();
    engine.attach(ctx, ctx.createGain());
    engine.setAmbientLoop('rain');
    expect(engine.getActiveAmbient()).toBe('rain');

    // Premier impact automatique accepté, second impact 500 ms plus tard filtré par anti-spam
    expect(engine.triggerSfx('sword_clash', { nowMs: 10000 })).toBe(true);
    expect(engine.triggerSfx('sword_clash', { nowMs: 10500 })).toBe(false);
    // Aperçu manuel (force: true) toujours autorisé immédiatement
    expect(engine.triggerSfx('system_chime', { force: true, nowMs: 10600 })).toBe(true);
    expect(engine.getLastTriggeredSfx()?.id).toBe('system_chime');
  });

  it('adoucit les percussions en lecture contemplative (> 12 s immobile) puis les restaure au scroll', () => {
    const orch = new HysteresisOrchestrator({
      requiredDwellMs: 2000,
      contemplativeIdleMs: 12000,
    });

    const url = 'http://localhost:4173/chapter-1.html';
    orch.onChapterHello({ url, title: 'Ch1', totalImages: 12 });

    orch.onReadingPosition(url, {
      imageIndex: 9,
      heightRatio: 0.4,
      totalImages: 12,
      loadedImages: 12,
      scrollVelocityPxPerSec: 0,
      progressRatio: 0.8,
      timestamp: 1000,
    });
    expect(orch.getState().isContemplativeReading).toBe(false);

    // Immobile pendant 13 secondes sur une planche dense en dialogues
    orch.onReadingPosition(url, {
      imageIndex: 9,
      heightRatio: 0.4,
      totalImages: 12,
      loadedImages: 12,
      scrollVelocityPxPerSec: 0,
      progressRatio: 0.8,
      timestamp: 14000,
    });
    expect(orch.getState().isContemplativeReading).toBe(true);

    const normalWeights = scaleStemWeights({ base: 1, tension: 1, percussion: 1, melody: 1 }, 1, false);
    const contempWeights = scaleStemWeights({ base: 1, tension: 1, percussion: 1, melody: 1 }, 1, true);
    expect(contempWeights.percussion).toBeLessThan(normalWeights.percussion);

    // Reprise du scroll -> sortie immédiate du mode contemplatif
    orch.onReadingPosition(url, {
      imageIndex: 9,
      heightRatio: 0.65,
      totalImages: 12,
      loadedImages: 12,
      scrollVelocityPxPerSec: 260,
      progressRatio: 0.82,
      timestamp: 14200,
    });
    expect(orch.getState().isContemplativeReading).toBe(false);
  });

  it('stocke des stems personnalisés dans Dexie, les décode dans DualDeckMixer et évince la RAM des packs inactifs', async () => {
    const db = new ManhuaScoreDatabase(`TestCustomStems_${Date.now()}`);
    const fakeOgg = new Uint8Array([79, 103, 103, 83, 1, 2, 3, 4]).buffer;

    await db.saveCustomStem({
      packId: 'murim',
      stemKey: 'base',
      fileName: 'guqin-master.ogg',
      mimeType: 'audio/ogg',
      audioData: fakeOgg,
    });

    const summary = await db.getCustomStemSummary();
    expect(summary.murim.base).toBe('guqin-master.ogg');

    const prevAudioCtx = globalThis.AudioContext;
    globalThis.AudioContext = MockAudioContext as unknown as typeof AudioContext;

    try {
      const mixer = new DualDeckMixer({
        customStemLoader: async (packId) => {
          const rows = await db.getCustomStemsForPack(packId);
          return rows.base ? { base: rows.base.audioData } : {};
        },
      });

      await mixer.unlockAndStart();
      expect(mixer.getSnapshot().cachedPackCountInMemory).toBe(1);

      // Bascule vers 'dungeon' puis 'thriller' et purge les tampons inactifs
      mixer.crossfadeTo('combat', { packId: 'dungeon', crossfadeSec: 0.3, ambient: 'rain' });
      mixer.crossfadeTo('tension', { packId: 'thriller', crossfadeSec: 0.3 });
      expect(mixer.getSnapshot().cachedPackCountInMemory).toBeGreaterThanOrEqual(2);

      const evicted = mixer.evictInactivePackBuffers();
      expect(evicted).toBeGreaterThanOrEqual(1);
      expect(mixer.getSnapshot().cachedPackCountInMemory).toBe(1);
      expect(mixer.getSnapshot().activeAmbient).toBe('rain');
    } finally {
      globalThis.AudioContext = prevAudioCtx;
      await db.delete();
    }
  });

  it('propage les champs ambient et sfx depuis la réponse VLM vers les ScoreCues fusionnés', () => {
    const slices = [
      {
        sliceIndex: 0,
        width: 512,
        height: 2000,
        startImage: 0,
        startRatio: 0,
        endImage: 1,
        endRatio: 1,
        mimeType: 'image/webp',
        base64Data: 'AAAA',
        byteLength: 3,
      },
    ];

    const parsed = parseVlmBatchResponse(
      JSON.stringify({
        recommendedPack: 'dungeon',
        slices: [
          {
            sliceIndex: 0,
            mood: 'triumph',
            intensity: 0.95,
            label: 'Quête accomplie : Rang S',
            ambient: 'crowd',
            sfx: 'system_chime',
          },
        ],
      }),
      slices,
    );

    const cues = slicesToMergedScoreCues(slices, parsed.predictions, true);
    expect(cues[0]?.ambient).toBe('crowd');
    expect(cues[0]?.sfx).toBe('system_chime');
  });
});
