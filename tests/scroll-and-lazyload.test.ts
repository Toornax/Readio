import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { HysteresisOrchestrator } from '@/orchestrator/hysteresis-engine';
import {
  computeReadingCoordinates,
  extractPanelImageDescriptors,
} from '@/reader/panel-tracker';
import {
  DEFAULT_VLM_SETTINGS,
  type ChapterScore,
  type PanelImageDescriptor,
} from '@/shared/protocol';
import { ManhuaScoreDatabase } from '@/storage/score-db';
import { ChapterVisionPipeline, type SlicerLike } from '@/vision/analysis-pipeline';
import type { EncodedStripSlice } from '@/vision/strip-layout';
import type { VlmBatchResult, VlmProvider } from '@/vision/vlm-providers';

function makeFakeSlice(sliceIndex: number, panelIndex: number): EncodedStripSlice {
  return {
    sliceIndex,
    width: 512,
    height: 1600,
    startImage: panelIndex,
    startRatio: 0,
    endImage: panelIndex,
    endRatio: 1,
    mimeType: 'image/webp',
    base64Data: 'UklGRhIAAABXRUJQVlA4TAYAAAAvAAAAAAfQ//73v/+BiOh/AAA=',
    byteLength: 38,
  };
}

describe('Anti-blocage en haut de chapitre — Scroll conteneurs, placeholders 1x1 & VLM incrémental', () => {
  it('ne reste jamais piégé sur index 0 lorsqu’une image cachée ou placeholder de hauteur 0 px a top=0', () => {
    const focalY = 340;
    const rects = [
      { top: 0, height: 0, width: 0 }, // Placeholder / élément caché en haut
      { top: -2400, height: 1200, width: 800 },
      { top: -1200, height: 1200, width: 800 },
      { top: 10, height: 1200, width: 800 }, // Planche #3 réellement sous les yeux du lecteur !
      { top: 1210, height: 0, width: 0 }, // Planche #4 pas encore hydratée
    ];

    const coords = computeReadingCoordinates(rects, focalY);
    expect(coords.imageIndex).toBe(3);
    expect(coords.heightRatio).toBeCloseTo((340 - 10) / 1200, 3);
  });

  it('ignore les placeholders 1x1 data:image/gif et récupère data-actualsrc / <picture><source>', () => {
    const doc = new DOMParser().parseFromString(
      `<div>
        <img id="p0" src="https://cdn.scan.example/ch10/01.webp" />
        <img id="p1" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" />
        <img id="p2" src="/assets/loading-spinner.svg" data-actualsrc="https://cdn.scan.example/ch10/03.webp" />
        <picture>
          <source data-srcset="https://cdn.scan.example/ch10/04.webp 1x, https://cdn.scan.example/ch10/04-hd.webp 2x" />
          <img id="p3" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" />
        </picture>
      </div>`,
      'text/html',
    );

    const imgs = Array.from(doc.querySelectorAll<HTMLElement>('img'));
    const descriptors = extractPanelImageDescriptors(imgs, 'https://scan.example/series/ch-10');

    // p1 (placeholder GIF sans vraie URL) est filtré en attendant son hydratation au scroll !
    expect(descriptors.map((d) => d.index)).toEqual([0, 2, 3]);
    expect(descriptors[0]?.url).toBe('https://cdn.scan.example/ch10/01.webp');
    expect(descriptors[1]?.url).toBe('https://cdn.scan.example/ch10/03.webp');
    expect(descriptors[2]?.url).toBe('https://cdn.scan.example/ch10/04-hd.webp');
  });

  it('étend dynamiquement la partition VLM quand de nouvelles planches lazy-load apparaissent au scroll (sans re-facturer le haut)', async () => {
    const db = new ManhuaScoreDatabase(`TestIncrementalLazy_${Date.now()}`);

    const fakeSlicer: SlicerLike = {
      fetchAndSlicePanels: vi.fn(
        async (
          panels: readonly PanelImageDescriptor[],
          opts: { sliceIndexOffset?: number },
        ) => {
          const offset = opts.sliceIndexOffset ?? 0;
          return panels.map((p, idx) => makeFakeSlice(offset + idx, p.index));
        },
      ),
    };

    const analyzedPanelBatches: number[][] = [];
    const fakeProvider: VlmProvider = {
      id: 'gemini',
      modelName: 'gemini-4-hydrogen',
      fastStartSliceCount: 4,
      backgroundBatchSliceCount: 4,
      analyzeSlices: vi.fn(
        async (slices: readonly EncodedStripSlice[]): Promise<VlmBatchResult> => {
          analyzedPanelBatches.push(slices.map((s) => s.startImage));
          return {
            recommendedPack: 'murim',
            predictions: slices.map((s) => ({
              sliceIndex: s.sliceIndex,
              mood: s.startImage < 3 ? 'calm' : 'combat',
              intensity: s.startImage < 3 ? 0.75 : 1.0,
              label: s.startImage < 3 ? 'Dialogue paisible' : 'Embuscade éclair',
            })),
          };
        },
      ),
      testConnection: async () => ({ ok: true, detail: 'OK' }),
    };

    const orch = new HysteresisOrchestrator({ requiredDwellMs: 2000 });
    const emittedScores: ChapterScore[] = [];
    const chapterUrl = 'https://lazy-manhua.example/read/ch-88';

    const pipeline = new ChapterVisionPipeline({
      initialSettings: {
        ...DEFAULT_VLM_SETTINGS,
        mode: 'gemini',
        geminiApiKey: 'AIza-demo',
      },
      db,
      slicer: fakeSlicer,
      providerFactory: () => fakeProvider,
      callbacks: {
        onStatusChanged: () => {},
        onScoreReady: ({ score }) => {
          emittedScores.push(score);
          orch.applyDynamicScore(chapterUrl, score);
        },
      },
    });

    // Étape 1 : À l'ouverture de la page, seules les 3 planches tout en haut ont une vraie URL !
    orch.onChapterHello({ url: chapterUrl, title: 'Chapitre 88', totalImages: 8 });
    await pipeline.onChapterPanelsManifest({
      url: chapterUrl,
      title: 'Chapitre 88',
      refererUrl: chapterUrl,
      panels: [
        { index: 0, url: 'https://cdn.example/0.webp' },
        { index: 1, url: 'https://cdn.example/1.webp' },
        { index: 2, url: 'https://cdn.example/2.webp' },
      ],
    });

    expect(analyzedPanelBatches).toEqual([[0, 1, 2]]);
    expect(orch.getState().currentMood).toBe('calm');

    // Étape 2 : L'utilisateur scrolle vers le bas -> les planches #3..#6 s'hydratent enfin dans le DOM !
    pipeline.notifyReadingPosition(chapterUrl, 4);
    await pipeline.onChapterPanelsManifest({
      url: chapterUrl,
      title: 'Chapitre 88',
      refererUrl: chapterUrl,
      panels: [
        { index: 0, url: 'https://cdn.example/0.webp' },
        { index: 1, url: 'https://cdn.example/1.webp' },
        { index: 2, url: 'https://cdn.example/2.webp' },
        { index: 3, url: 'https://cdn.example/3.webp' },
        { index: 4, url: 'https://cdn.example/4.webp' },
        { index: 5, url: 'https://cdn.example/5.webp' },
        { index: 6, url: 'https://cdn.example/6.webp' },
      ],
    });

    // Seules les nouvelles planches [3, 4, 5, 6] ont été envoyées au VLM (0 re-facturation de [0, 1, 2]) !
    expect(analyzedPanelBatches).toEqual([
      [0, 1, 2],
      [3, 4, 5, 6],
    ]);
    const latestScore = emittedScores[emittedScores.length - 1];
    expect(latestScore?.cues).toHaveLength(2);

    // Le lecteur lit la planche #5 pendant > 2 s -> le mixeur bascule bien en 'combat' !
    orch.onReadingPosition(chapterUrl, {
      imageIndex: 5,
      heightRatio: 0.3,
      totalImages: 8,
      loadedImages: 7,
      scrollVelocityPxPerSec: 60,
      progressRatio: 0.65,
      timestamp: 2000,
    });
    const trans = orch.onReadingPosition(chapterUrl, {
      imageIndex: 5,
      heightRatio: 0.5,
      totalImages: 8,
      loadedImages: 7,
      scrollVelocityPxPerSec: 0,
      progressRatio: 0.68,
      timestamp: 4100,
    });
    expect(trans?.mood).toBe('combat');
    expect(orch.getState().currentMood).toBe('combat');

    await db.delete();
  });

  it('priorise immédiatement les planches sous le regard lorsque l’utilisateur est déjà au milieu d’un long chapitre', async () => {
    const db = new ManhuaScoreDatabase(`TestViewportPriority_${Date.now()}`);
    const chapterUrl = 'https://manhua.example/read/ch-150';

    const fakeSlicer: SlicerLike = {
      fetchAndSlicePanels: vi.fn(
        async (
          panels: readonly PanelImageDescriptor[],
          opts: { sliceIndexOffset?: number },
        ) => {
          const offset = opts.sliceIndexOffset ?? 0;
          return panels.map((p, idx) => makeFakeSlice(offset + idx, p.index));
        },
      ),
    };

    const batchOrder: number[][] = [];
    const fakeProvider: VlmProvider = {
      id: 'gemini',
      modelName: 'gemini-4-hydrogen',
      fastStartSliceCount: 4,
      backgroundBatchSliceCount: 4,
      analyzeSlices: vi.fn(
        async (slices: readonly EncodedStripSlice[]): Promise<VlmBatchResult> => {
          batchOrder.push(slices.map((s) => s.startImage));
          return {
            recommendedPack: 'dungeon',
            predictions: slices.map((s) => ({
              sliceIndex: s.sliceIndex,
              mood: s.startImage >= 10 && s.startImage <= 14 ? 'triumph' : 'calm',
              intensity: 0.9,
              label: `Planche #${s.startImage}`,
            })),
          };
        },
      ),
      testConnection: async () => ({ ok: true, detail: 'OK' }),
    };

    const emittedScores: ChapterScore[] = [];
    const pipeline = new ChapterVisionPipeline({
      initialSettings: {
        ...DEFAULT_VLM_SETTINGS,
        mode: 'gemini',
        geminiApiKey: 'AIza-demo',
      },
      db,
      slicer: fakeSlicer,
      providerFactory: () => fakeProvider,
      callbacks: {
        onStatusChanged: () => {},
        onScoreReady: ({ score }) => {
          emittedScores.push(score);
        },
      },
    });

    // L'utilisateur a déjà scrollé jusqu'à la planche #11 avant l'analyse d'un chapitre de 16 planches
    pipeline.notifyReadingPosition(chapterUrl, 11);

    const panels = Array.from({ length: 16 }, (_, index) => ({
      index,
      url: `https://cdn.example/ch150/${index}.webp`,
    }));

    await pipeline.onChapterPanelsManifest({
      url: chapterUrl,
      title: 'Chapitre 150',
      refererUrl: chapterUrl,
      panels,
    });

    // Le TOUT PREMIER lot analysé est [10, 11, 12, 13] (directement autour de la planche #11 lue !)
    expect(batchOrder[0]).toEqual([10, 11, 12, 13]);
    // Et la partition finale réordonne toutes les tranches proprement de 0 à 9999 :
    const finalScore = emittedScores[emittedScores.length - 1];
    expect(finalScore?.cues.map((c) => c.mood)).toEqual(['calm', 'triumph', 'calm']);
    expect(finalScore?.cues[0]?.startImage).toBe(0);
    expect(finalScore?.cues[1]?.startImage).toBe(10);

    await db.delete();
  });
});
