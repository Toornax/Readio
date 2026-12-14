import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_VLM_SETTINGS, type ChapterScore } from '@/shared/protocol';
import { ManhuaScoreDatabase, normalizeChapterKey } from '@/storage/score-db';
import { ChapterVisionPipeline, type SlicerLike } from '@/vision/analysis-pipeline';
import {
  computeVirtualStripSlices,
  type EncodedStripSlice,
} from '@/vision/strip-layout';
import {
  GeminiFlashProvider,
  OllamaLocalProvider,
  parseVlmBatchResponse,
  slicesToMergedScoreCues,
  type VlmProvider,
} from '@/vision/vlm-providers';

function makeFakeSlice(
  sliceIndex: number,
  startImage: number,
  endImage: number,
): EncodedStripSlice {
  return {
    sliceIndex,
    width: 512,
    height: 2000,
    startImage,
    startRatio: 0,
    endImage,
    endRatio: 1,
    mimeType: 'image/webp',
    base64Data: 'UklGRhIAAABXRUJQVlA4TAYAAAAvAAAAAAfQ//73v/+BiOh/AAA=',
    byteLength: 38,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Découpage virtuel OffscreenCanvas — computeVirtualStripSlices (512 x 2000 px)', () => {
  it('découpe une planche géante de 15 000 px en tranches de 2 000 px avec ratios continus', () => {
    // 800 x 15000 -> redimensionnée à 512 x 9600 => 4 tranches de 2000 px + 1 tranche de 1600 px
    const slices = computeVirtualStripSlices(
      [{ imageIndex: 4, width: 800, height: 15000 }],
      { targetWidth: 512, maxSliceHeight: 2000 },
    );

    expect(slices).toHaveLength(5);
    expect(slices[0]?.height).toBe(2000);
    expect(slices[4]?.height).toBe(1600);
    expect(slices[0]?.startImage).toBe(4);
    expect(slices[0]?.startRatio).toBe(0);
    expect(slices[0]?.endRatio).toBeCloseTo(2000 / 9600, 3);
    expect(slices[4]?.endImage).toBe(4);
    expect(slices[4]?.endRatio).toBe(1);
  });

  it('assemble plusieurs petites planches consécutives dans une seule tranche <= 2000 px', () => {
    const slices = computeVirtualStripSlices(
      [
        { imageIndex: 0, width: 512, height: 600 },
        { imageIndex: 1, width: 512, height: 600 },
        { imageIndex: 2, width: 512, height: 600 },
      ],
      { targetWidth: 512, maxSliceHeight: 2000 },
    );

    expect(slices).toHaveLength(1);
    expect(slices[0]?.height).toBe(1800);
    expect(slices[0]?.startImage).toBe(0);
    expect(slices[0]?.endImage).toBe(2);
    expect(slices[0]?.draws).toHaveLength(3);
  });
});

describe('Adaptateurs VLM — Parsing JSON tolérant, Gemini 2.5 Flash & Ollama Local', () => {
  it('extrait le JSON entouré de Markdown, normalise les synonymes et fusionne les cues adjacents', () => {
    const inputSlices = [
      makeFakeSlice(0, 0, 1),
      makeFakeSlice(1, 2, 3),
      makeFakeSlice(2, 4, 5),
    ];

    const rawOllamaReply = `\`\`\`json
    {
      "recommendedPack": "murim",
      "slices": [
        { "sliceIndex": 0, "mood": "battle", "intensity": 0.9, "label": "Attaque surprise" },
        { "sliceIndex": 1, "mood": "combat", "intensity": 1.0, "label": "Choc des épées" },
        { "sliceIndex": 2, "mood": "memory", "intensity": 0.75, "label": "Souvenir du maître" }
      ]
    }
    \`\`\``;

    const parsed = parseVlmBatchResponse(rawOllamaReply, inputSlices);
    expect(parsed.recommendedPack).toBe('murim');
    expect(parsed.predictions[0]?.mood).toBe('combat');
    expect(parsed.predictions[2]?.mood).toBe('flashback');

    // Les tranches 0 et 1 sont toutes deux 'combat' -> fusionnées en un seul ScoreCue [0..3] !
    const mergedCues = slicesToMergedScoreCues(inputSlices, parsed.predictions, true);
    expect(mergedCues).toHaveLength(2);
    expect(mergedCues[0]?.mood).toBe('combat');
    expect(mergedCues[0]?.startImage).toBe(0);
    expect(mergedCues[0]?.endImage).toBe(3);
    expect(mergedCues[0]?.intensity).toBe(1);
    expect(mergedCues[1]?.mood).toBe('flashback');
    expect(mergedCues[1]?.endImage).toBe(9999);
  });

  it('migre automatiquement vers Gemini 4 Hydrogen (thinkingLevel LOW, filtrage thought) et interroge Ollama Local', async () => {
    const slice = makeFakeSlice(0, 0, 1);
    let capturedGeminiUrl = '';
    let capturedGeminiBody: Record<string, unknown> | null = null;

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(url);
      if (urlStr.includes('generativelanguage.googleapis.com')) {
        capturedGeminiUrl = urlStr;
        capturedGeminiBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      thought: true,
                      text: 'Analyse interne du portail et de la posture...',
                    },
                    {
                      text: JSON.stringify({
                        recommendedPack: 'dungeon',
                        slices: [
                          {
                            sliceIndex: 0,
                            mood: 'tension',
                            intensity: 0.88,
                            label: 'Portail de rang S',
                          },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }

      if (urlStr.endsWith('/api/tags')) {
        return new Response(
          JSON.stringify({ models: [{ name: 'qwen2.5vl:7b' }, { name: 'gemma3:4b' }] }),
          { status: 200 },
        );
      }

      return new Response(
        JSON.stringify({
          message: {
            content: JSON.stringify({
              recommendedPack: 'thriller',
              slices: [
                {
                  sliceIndex: 0,
                  mood: 'mystery',
                  intensity: 0.8,
                  label: 'Couloir silencieux',
                },
              ],
            }),
          },
        }),
        { status: 200 },
      );
    });

    vi.stubGlobal('fetch', fetchMock);

    expect(DEFAULT_VLM_SETTINGS.geminiModel).toBe('gemini-4-hydrogen');

    // Même si un ancien profil stockait 'gemini-2.5-flash' (déprécié), il migre vers 'gemini-4-hydrogen'
    const gemini = new GeminiFlashProvider({
      geminiApiKey: 'test-key-123',
      geminiModel: 'gemini-2.5-flash',
    });
    expect(gemini.modelName).toBe('gemini-4-hydrogen');

    const geminiRes = await gemini.analyzeSlices([slice]);
    expect(capturedGeminiUrl).toContain('/models/gemini-4-hydrogen:generateContent');
    const genCfg = (capturedGeminiBody as { generationConfig?: Record<string, unknown> } | null)
      ?.generationConfig;
    expect(genCfg?.temperature).toBeUndefined();
    expect(genCfg?.thinkingConfig).toEqual({ thinkingLevel: 'LOW' });
    expect(geminiRes.recommendedPack).toBe('dungeon');
    expect(geminiRes.predictions[0]?.mood).toBe('tension');

    const ollama = new OllamaLocalProvider({
      ollamaBaseUrl: 'http://127.0.0.1:11434',
      ollamaModel: 'qwen2.5vl:7b',
      ollamaFormat: 'ollama-native',
    });
    const check = await ollama.testConnection();
    expect(check.ok).toBe(true);
    expect(check.models).toContain('qwen2.5vl:7b');

    const ollamaRes = await ollama.analyzeSlices([slice]);
    expect(ollamaRes.recommendedPack).toBe('thriller');
    expect(ollamaRes.predictions[0]?.mood).toBe('mystery');
  });
});

describe('Pipeline Fast-Start, Cache Dexie IndexedDB & Pré-chargement à 80 %', () => {
  it('émet le Fast-Start immédiatement, complète en tâche de fond puis sert depuis IndexedDB à 0 token', async () => {
    const db = new ManhuaScoreDatabase(`TestManhuaDB_${Date.now()}`);
    expect(
      normalizeChapterKey('https://scan.example/ch-12/?utm_source=discord#page-4'),
    ).toBe('https://scan.example/ch-12');

    // Simule un chapitre de 9 planches générant 1 tranche par planche
    const fakeSlicer: SlicerLike = {
      fetchAndSlicePanels: vi.fn(
        async (
          panels: readonly { index: number; url: string }[],
          opts: { sliceIndexOffset?: number },
        ) => {
          const offset = opts.sliceIndexOffset ?? 0;
          return panels.map((p, idx) => makeFakeSlice(offset + idx, p.index, p.index));
        },
      ),
    };

    const analyzeSpy = vi.fn(async (slices: readonly EncodedStripSlice[]) => ({
      recommendedPack: 'murim' as const,
      predictions: slices.map((s) => ({
        sliceIndex: s.sliceIndex,
        mood: s.sliceIndex < 5 ? ('calm' as const) : ('combat' as const),
        intensity: 0.9,
        label: `Scène #${s.sliceIndex}`,
      })),
    }));

    const fakeProvider: VlmProvider = {
      id: 'gemini',
      modelName: 'gemini-2.5-flash',
      fastStartSliceCount: 5,
      backgroundBatchSliceCount: 4,
      analyzeSlices: analyzeSpy,
      testConnection: async () => ({ ok: true, detail: 'OK' }),
    };

    const readyEvents: Array<{ score: ChapterScore; fromCache: boolean; isComplete: boolean }> = [];

    const pipeline = new ChapterVisionPipeline({
      initialSettings: {
        ...DEFAULT_VLM_SETTINGS,
        mode: 'gemini',
        geminiApiKey: 'demo-key',
      },
      db,
      slicer: fakeSlicer,
      providerFactory: () => fakeProvider,
      callbacks: {
        onStatusChanged: () => {},
        onScoreReady: (ev) => {
          readyEvents.push({
            score: ev.score,
            fromCache: ev.fromCache,
            isComplete: ev.isComplete,
          });
        },
      },
    });

    const chapterUrl = 'https://manhua.example/series/chapitre-42';
    const panels = Array.from({ length: 9 }, (_, i) => ({
      index: i,
      url: `https://cdn.manhua.example/ch42/${i}.jpg`,
    }));

    // 1er passage : Fast-Start (5 tranches) -> puis lot de fond (4 tranches)
    await pipeline.onChapterPanelsManifest({
      url: chapterUrl,
      title: 'Chapitre 42',
      refererUrl: chapterUrl,
      panels,
    });

    expect(analyzeSpy).toHaveBeenCalledTimes(2);
    expect(readyEvents).toHaveLength(2);
    expect(readyEvents[0]?.isComplete).toBe(false); // Fast-Start livré en premier !
    expect(readyEvents[1]?.isComplete).toBe(true); // Partition complète fusionnée !
    expect(readyEvents[1]?.score.cues).toHaveLength(2); // [0..4 calm] + [5..9999 combat]

    // 2e visite du même chapitre (avec un hash d'ancre) : 100% servi par IndexedDB (0 appel VLM supplémentaire !)
    await pipeline.onChapterPanelsManifest({
      url: `${chapterUrl}#top`,
      title: 'Chapitre 42',
      refererUrl: chapterUrl,
      panels,
    });

    expect(analyzeSpy).toHaveBeenCalledTimes(2); // Aucun appel API de plus !
    expect(readyEvents[2]?.fromCache).toBe(true);
    expect(pipeline.getStatus().phase).toBe('cache-hit');

    // Test de la pré-analyse du chapitre suivant à 80 % du scroll
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        return new Response(
          `<html><body><main data-manhua-reader>
            <img data-src="https://cdn.manhua.example/ch43/0.jpg" />
            <img data-src="https://cdn.manhua.example/ch43/1.jpg" />
            <img data-src="https://cdn.manhua.example/ch43/2.jpg" />
          </main></body></html>`,
          { status: 200 },
        );
      }),
    );

    const nextUrl = 'https://manhua.example/series/chapitre-43';
    await pipeline.prefetchNextChapter(nextUrl, chapterUrl);

    const prefetched = await db.getCachedScore(nextUrl);
    expect(prefetched).toBeDefined();
    expect(prefetched?.score.cues.length).toBeGreaterThan(0);

    await db.delete();
  });
});
