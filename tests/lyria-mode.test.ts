import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DualDeckMixer } from '@/audio/dual-deck-mixer';
import { smoothDecodedLoopEdges } from '@/audio/lyria-deck-controller';
import {
  extractAudioFromLyriaResponse,
  generateLyriaMusicTrack,
} from '@/lyria/lyria-client';
import { LyriaMusicService } from '@/lyria/lyria-orchestrator';
import {
  buildLyriaCompositionRequestPrompt,
  DEFAULT_LYRIA_PROMPTS,
} from '@/lyria/lyria-prompts';
import { ManhuaScoreDatabase } from '@/storage/score-db';

class FakeAudioParam {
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

class FakeAudioContext {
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
    const data = Array.from({ length: channels }, () => {
      const arr = new Float32Array(length);
      arr.fill(0.5);
      return arr;
    });
    return {
      numberOfChannels: channels,
      length,
      sampleRate,
      duration: length / sampleRate,
      getChannelData: (c: number) => data[c]!,
    } as unknown as AudioBuffer;
  }

  public decodeAudioData = vi.fn(async (_buf: ArrayBuffer) => {
    return this.createBuffer(2, this.sampleRate * 30, this.sampleRate);
  });

  public createGain(): GainNode {
    return {
      gain: new FakeAudioParam(),
      connect: vi.fn(),
      disconnect: vi.fn(),
    } as unknown as GainNode;
  }

  public createBiquadFilter(): BiquadFilterNode {
    const f = new FakeAudioParam();
    f.value = 18000;
    return {
      type: 'lowpass',
      frequency: f,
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

function makeFakeMp3Base64(): string {
  const bytes = new Uint8Array(96);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = (i * 37) & 0xff;
  }
  let binary = '';
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Mode Lyria 3.5 / Lyria 3 Clip — Prompts, API Interactions & Double Platine', () => {
  it('couvre les 18 combinaisons (3 Univers × 6 Émotions) et injecte la consigne instrumentale + contexte de scène', () => {
    for (const pack of ['murim', 'dungeon', 'thriller'] as const) {
      for (const mood of [
        'calm',
        'mystery',
        'flashback',
        'tension',
        'combat',
        'triumph',
      ] as const) {
        const entry = DEFAULT_LYRIA_PROMPTS[pack][mood];
        expect(entry.title.length).toBeGreaterThan(4);
        expect(entry.prompt.length).toBeGreaterThan(20);
      }
    }

    const built = buildLyriaCompositionRequestPrompt({
      packId: 'murim',
      mood: 'combat',
      model: 'lyria-3-clip-preview',
      instrumentalOnly: true,
      basePrompt: DEFAULT_LYRIA_PROMPTS.murim.combat.prompt,
      sceneCueLabel: 'Duel au sommet du Pic Céleste',
      hasReferenceImage: true,
    });

    expect(built.finalPrompt).toContain('Strictly instrumental');
    expect(built.finalPrompt).toContain('Duel au sommet du Pic Céleste');
    expect(built.finalPrompt).toContain('30-second');
    expect(built.suggestedTitle).toContain('Duel au sommet');
  });

  it('extrait le flux audio Base64 depuis steps[].content[] et bascule en texte-seul si HTTP 400 sur image', async () => {
    const fakeB64 = makeFakeMp3Base64();

    const parsed = extractAudioFromLyriaResponse({
      id: 'inter_123',
      status: 'completed',
      steps: [
        {
          type: 'model_output',
          content: [
            { type: 'text', text: '[Intro] Taiko drums and guzheng' },
            { type: 'audio', mime_type: 'audio/mp3', data: fakeB64 },
          ],
        },
      ],
    });
    expect(parsed.mimeType).toBe('audio/mpeg');
    expect(parsed.base64Audio).toBe(fakeB64);
    expect(parsed.structureNotes).toContain('Taiko drums');

    // Simule un premier rejet HTTP 400 sur l'image multimodale suivi d'un succès en repli texte-seul
    const calls: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        calls.push(body);
        if (Array.isArray(body.input)) {
          return new Response('Image modality not enabled', { status: 400 });
        }
        return new Response(
          JSON.stringify({
            steps: [
              {
                type: 'model_output',
                content: [{ type: 'audio', mime_type: 'audio/mpeg', data: fakeB64 }],
              },
            ],
          }),
          { status: 200 },
        );
      }),
    );

    const result = await generateLyriaMusicTrack({
      apiKey: 'AIza-test-key',
      model: 'lyria-3-clip-preview',
      prompt: 'Instrumental wuxia battle soundtrack',
      referenceImage: {
        mimeType: 'image/webp',
        base64Data: 'UklGRhIAAABXRUJQVlA4TAYAAAAvAAAAAAfQ//73v/+BiOh/AAA=',
      },
    });

    expect(calls).toHaveLength(2);
    expect(Array.isArray(calls[0]?.input)).toBe(true);
    expect(typeof calls[1]?.input).toBe('string');
    expect(result.usedSceneImage).toBe(false);
    expect(result.audioData.byteLength).toBe(96);
  });

  it('adoucit les extrémités de boucle, active le pont zéro-silence puis enchaîne Lyria A <-> Lyria B depuis IndexedDB', async () => {
    const db = new ManhuaScoreDatabase(`TestLyriaDB_${Date.now()}`);
    const prevAudioCtx = globalThis.AudioContext;
    globalThis.AudioContext = FakeAudioContext as unknown as typeof AudioContext;

    try {
      const mixer = new DualDeckMixer();
      await mixer.unlockAndStart();

      // Vérifie l'adoucissement cosinus anti-clic aux bords d'un AudioBuffer
      const dummyCtx = new FakeAudioContext() as unknown as AudioContext;
      const testBuf = dummyCtx.createBuffer(2, 1000, 8000);
      smoothDecodedLoopEdges(testBuf);
      expect(testBuf.getChannelData(0)[0]).toBeCloseTo(0, 6);
      expect(testBuf.getChannelData(0)[999]).toBeCloseTo(0, 6);
      expect(testBuf.getChannelData(0)[500]).toBeCloseTo(0.5, 3);

      let resolveGen!: (val: {
        audioData: ArrayBuffer;
        mimeType: string;
        structureNotes: string;
        usedSceneImage: boolean;
      }) => void;

      const generatorSpy = vi.fn(
        () =>
          new Promise<{
            audioData: ArrayBuffer;
            mimeType: string;
            structureNotes: string;
            usedSceneImage: boolean;
          }>((res) => {
            resolveGen = res;
          }),
      );

      const service = new LyriaMusicService({
        db,
        mixer,
        onStateChanged: () => {},
        generatorFn: generatorSpy,
      });

      // 1. Entrée en (murim, combat) avec cache vide :
      //    retourne false (pont Web Audio actif sans silence) et lance la génération en tâche de fond !
      const tookOverInitially = await service.syncScene({
        audioSourceMode: 'lyria',
        packId: 'murim',
        mood: 'combat',
        apiKey: 'AIza-demo',
        activeCueLabel: 'Duel des Mille Épées',
      });
      expect(tookOverInitially).toBe(false);
      expect(service.getStatus().phase).toBe('generating');
      expect(generatorSpy).toHaveBeenCalledTimes(1);

      // 2. La génération Lyria aboutit -> sauvegarde dans IndexedDB + bascule immédiate sur Lyria A !
      resolveGen({
        audioData: new Uint8Array(128).buffer,
        mimeType: 'audio/mpeg',
        structureNotes: '',
        usedSceneImage: false,
      });
      await new Promise((r) => setTimeout(r, 25));

      expect(mixer.getLyriaPlaybackState().isActive).toBe(true);
      expect(mixer.getLyriaPlaybackState().activeDeck).toBe('A');
      expect(service.getStatus().phase).toBe('playing');
      expect(service.getStatus().cachedMoodsForActivePack).toBe(1);

      // 3. Pré-enregistrement d'une piste 'triumph' dans IndexedDB -> transition instantanée vers Lyria B (0 appel réseau !)
      await db.saveAndSelectLyriaTrack({
        packId: 'murim',
        mood: 'triumph',
        title: 'Percée Céleste',
        prompt: 'Epic xianxia breakthrough',
        model: 'lyria-3.5',
        mimeType: 'audio/mpeg',
        audioData: new Uint8Array(128).buffer,
        usedSceneImage: true,
      });

      const tookOverCached = await service.syncScene({
        audioSourceMode: 'lyria',
        packId: 'murim',
        mood: 'triumph',
        apiKey: 'AIza-demo',
      });

      expect(tookOverCached).toBe(true);
      expect(generatorSpy).toHaveBeenCalledTimes(1); // 0 appel API supplémentaire !
      expect(mixer.getLyriaPlaybackState().activeDeck).toBe('B');
      expect(service.getStatus().activeTrackTitle).toBe('Percée Céleste');
    } finally {
      globalThis.AudioContext = prevAudioCtx;
      await db.delete();
    }
  });
});
