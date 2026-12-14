import {
  migrateDeprecatedGeminiModel,
  type ChapterScore,
  type PanelImageDescriptor,
  type SoundPackId,
  type VisionStatusSnapshot,
  type VlmSettings,
} from '@/shared/protocol';
import { normalizeChapterKey, type ManhuaScoreDatabase } from '@/storage/score-db';
import { extractPanelUrlsFromHtml } from '@/reader/panel-tracker';
import type { EncodedStripSlice } from './strip-layout';
import {
  createVlmProvider,
  slicesToMergedScoreCues,
  type VlmProvider,
  type VlmSlicePrediction,
} from './vlm-providers';

export interface SlicerLike {
  fetchAndSlicePanels(
    panels: readonly PanelImageDescriptor[],
    options: {
      refererUrl: string;
      targetWidth?: number;
      maxSliceHeight?: number;
      webpQuality?: number;
      sliceIndexOffset?: number;
    },
  ): Promise<EncodedStripSlice[]>;
}

export interface VisionPipelineCallbacks {
  onStatusChanged: (status: VisionStatusSnapshot) => void;
  onScoreReady: (params: {
    chapterUrl: string;
    score: ChapterScore;
    recommendedPack?: SoundPackId;
    fromCache: boolean;
    isComplete: boolean;
  }) => void;
}

const FAST_START_PANEL_BATCH = 6;

export class ChapterVisionPipeline {
  private settings: VlmSettings;
  private readonly db: ManhuaScoreDatabase;
  private readonly slicer: SlicerLike;
  private readonly callbacks: VisionPipelineCallbacks;
  private readonly providerFactory: (settings: VlmSettings) => VlmProvider | null;

  private activeAbort: AbortController | null = null;
  private activeChapterKey: string | null = null;
  private prefetchedKeys = new Set<string>();
  private lastManifest: {
    url: string;
    title: string;
    refererUrl: string;
    panels: PanelImageDescriptor[];
  } | null = null;

  private status: VisionStatusSnapshot;

  constructor(params: {
    initialSettings: VlmSettings;
    db: ManhuaScoreDatabase;
    slicer: SlicerLike;
    callbacks: VisionPipelineCallbacks;
    providerFactory?: (settings: VlmSettings) => VlmProvider | null;
  }) {
    this.settings = {
      ...params.initialSettings,
      geminiModel: migrateDeprecatedGeminiModel(params.initialSettings.geminiModel),
    };
    this.db = params.db;
    this.slicer = params.slicer;
    this.callbacks = params.callbacks;
    this.providerFactory = params.providerFactory ?? createVlmProvider;

    this.status = {
      mode: this.settings.mode,
      phase: 'idle',
      message: 'Mode Statique (sans IA) — Choisissez Gemini AI ou Ollama pour analyser le chapitre',
      analyzedSlices: 0,
      totalSlices: 0,
      cachedScoresCount: 0,
      lastConnectionCheck: null,
    };

    void this.refreshCacheCount();
  }

  public getSettings(): VlmSettings {
    return { ...this.settings };
  }

  public getStatus(): VisionStatusSnapshot {
    return { ...this.status };
  }

  public async updateSettings(patch: Partial<VlmSettings>): Promise<void> {
    const prevMode = this.settings.mode;
    const merged: VlmSettings = {
      ...this.settings,
      ...patch,
    };
    merged.geminiModel = migrateDeprecatedGeminiModel(merged.geminiModel);
    this.settings = merged;

    const statusMsg =
      this.settings.mode === 'static'
        ? 'Mode Statique (sans IA) — Choisissez Gemini AI ou Ollama pour analyser le chapitre'
        : this.settings.mode === 'gemini'
          ? this.settings.geminiApiKey.trim()
            ? `Gemini (${this.settings.geminiModel}) prêt`
            : `Gemini (${this.settings.geminiModel}) — Saisissez votre clé API AI Studio puis cliquez sur Enregistrer`
          : `Ollama Local (${this.settings.ollamaModel}) sélectionné`;

    this.updateStatus({
      mode: this.settings.mode,
      lastConnectionCheck:
        patch.mode && patch.mode !== prevMode ? null : this.status.lastConnectionCheck,
      phase:
        this.settings.mode === 'static' ||
        (this.settings.mode === 'gemini' && !this.settings.geminiApiKey.trim())
          ? 'idle'
          : this.status.phase,
      message: statusMsg,
    });
  }

  public async testConnection(): Promise<void> {
    const provider = this.providerFactory(this.settings);
    if (!provider) {
      this.updateStatus({
        lastConnectionCheck: {
          ok: true,
          detail: 'Mode statique actif (aucun serveur VLM requis).',
        },
      });
      return;
    }

    this.updateStatus({
      lastConnectionCheck: {
        ok: true,
        detail: 'Vérification de la connexion VLM en cours…',
      },
    });

    const result = await provider.testConnection();
    this.updateStatus({
      lastConnectionCheck: result,
    });
  }

  public async clearCache(): Promise<void> {
    await this.db.clearAllScores();
    this.prefetchedKeys.clear();
    const count = await this.db.countScores();
    this.updateStatus({
      cachedScoresCount: count,
      phase: 'idle',
      analyzedSlices: 0,
      totalSlices: 0,
      message: 'Cache IndexedDB vidé',
    });
  }

  public async reanalyzeActiveChapter(): Promise<void> {
    if (!this.lastManifest) return;
    await this.db.deleteCachedScore(this.lastManifest.url);
    this.activeChapterKey = null;
    await this.onChapterPanelsManifest(this.lastManifest, true);
  }

  /**
   * Point d'entrée principal à la réception des URLs de planches d'un chapitre :
   * 1. Vérifie d'abord le cache IndexedDB (Dexie.js).
   * 2. Sinon, lance l'analyse priorisée Fast-Start (premières tranches < 3 s),
   *    puis analyse le reste du chapitre en tâche de fond.
   */
  public async onChapterPanelsManifest(
    manifest: {
      url: string;
      title: string;
      refererUrl: string;
      panels: PanelImageDescriptor[];
    },
    force = false,
  ): Promise<void> {
    this.lastManifest = manifest;
    const chapterKey = normalizeChapterKey(manifest.url);

    // 1. Consultation immédiate du cache IndexedDB (même si l'utilisateur bascule entre chapitres)
    if (!force) {
      const cached = await this.db.getCachedScore(manifest.url);
      if (cached && cached.isComplete) {
        this.activeChapterKey = chapterKey;
        this.updateStatus({
          phase: 'cache-hit',
          analyzedSlices: cached.analyzedSlices,
          totalSlices: cached.totalSlices,
          message: `Cache IndexedDB (${cached.provider} · ${cached.analyzedSlices} tranches)`,
        });
        this.callbacks.onScoreReady({
          chapterUrl: manifest.url,
          score: cached.score,
          recommendedPack: cached.score.recommendedPack,
          fromCache: true,
          isComplete: true,
        });
        return;
      }

      // Si une pré-analyse Fast-Start (partielle) existe déjà grâce au seuil 80% du chapitre précédent,
      // on l'applique immédiatement avant de compléter le reste du chapitre !
      if (cached && !cached.isComplete) {
        this.callbacks.onScoreReady({
          chapterUrl: manifest.url,
          score: cached.score,
          recommendedPack: cached.score.recommendedPack,
          fromCache: true,
          isComplete: false,
        });
      }
    }

    if (this.settings.mode === 'static') {
      return;
    }

    if (!force && this.activeChapterKey === chapterKey) {
      return;
    }

    const provider = this.providerFactory(this.settings);
    if (!provider || manifest.panels.length === 0) {
      return;
    }

    // Annule toute analyse précédente devenue obsolète
    this.activeAbort?.abort();
    const abortController = new AbortController();
    this.activeAbort = abortController;
    this.activeChapterKey = chapterKey;

    try {
      await this.runProgressiveAnalysis(manifest, provider, abortController.signal);
    } catch (err) {
      if (abortController.signal.aborted) return;
      this.updateStatus({
        phase: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Pré-analyse anticipée déclenchée à 80 % de lecture du chapitre courant :
   * télécharge la page HTML du chapitre suivant, extrait ses premières planches
   * et stocke la partition Fast-Start dans IndexedDB avant même le clic utilisateur.
   */
  public async prefetchNextChapter(
    nextChapterUrl: string,
    currentRefererUrl: string,
  ): Promise<void> {
    if (!this.settings.prefetchNextChapter || this.settings.mode === 'static') {
      return;
    }

    const nextKey = normalizeChapterKey(nextChapterUrl);
    if (this.prefetchedKeys.has(nextKey)) return;

    const existing = await this.db.getCachedScore(nextChapterUrl);
    if (existing) {
      this.prefetchedKeys.add(nextKey);
      return;
    }

    const provider = this.providerFactory(this.settings);
    if (!provider) return;

    this.prefetchedKeys.add(nextKey);

    try {
      const res = await fetch(nextChapterUrl, { credentials: 'include' });
      if (!res.ok) return;
      const html = await res.text();
      const panelUrls = extractPanelUrlsFromHtml(html, nextChapterUrl);
      if (panelUrls.length === 0) return;

      const fastPanels: PanelImageDescriptor[] = panelUrls
        .slice(0, FAST_START_PANEL_BATCH)
        .map((url, index) => ({ index, url }));

      const slices = await this.slicer.fetchAndSlicePanels(fastPanels, {
        refererUrl: nextChapterUrl || currentRefererUrl,
      });
      if (slices.length === 0) return;

      const fastBatch = slices.slice(0, provider.fastStartSliceCount);
      const vlmResult = await provider.analyzeSlices(fastBatch);
      const cues = slicesToMergedScoreCues(fastBatch, vlmResult.predictions, true);
      if (cues.length === 0) return;

      const partialScore: ChapterScore = {
        id: `vlm-prefetch-${nextKey}`,
        title: 'Chapitre suivant (Pré-analysé à 80%)',
        urlPattern: nextChapterUrl,
        recommendedPack: vlmResult.recommendedPack ?? 'murim',
        cues,
      };

      await this.db.saveCachedScore({
        rawUrl: nextChapterUrl,
        title: partialScore.title,
        provider: provider.id,
        model: provider.modelName,
        isComplete: panelUrls.length <= FAST_START_PANEL_BATCH && slices.length <= fastBatch.length,
        analyzedSlices: fastBatch.length,
        totalSlices: slices.length,
        score: partialScore,
        updatedAt: Date.now(),
      });

      await this.refreshCacheCount();
    } catch {
      // Pré-chargement silencieux en best-effort
      this.prefetchedKeys.delete(nextKey);
    }
  }

  private async runProgressiveAnalysis(
    manifest: {
      url: string;
      title: string;
      refererUrl: string;
      panels: PanelImageDescriptor[];
    },
    provider: VlmProvider,
    signal: AbortSignal,
  ): Promise<void> {
    const firstPanelGroup = manifest.panels.slice(0, FAST_START_PANEL_BATCH);
    const remainingPanels = manifest.panels.slice(FAST_START_PANEL_BATCH);

    this.updateStatus({
      phase: 'slicing',
      analyzedSlices: 0,
      totalSlices: 0,
      message: `Compression WebP 512px (Fast-Start ${firstPanelGroup.length} planches)…`,
    });

    const initialSlices = await this.slicer.fetchAndSlicePanels(firstPanelGroup, {
      refererUrl: manifest.refererUrl,
      sliceIndexOffset: 0,
    });
    if (signal.aborted) return;

    if (initialSlices.length === 0) {
      this.updateStatus({
        phase: 'error',
        message: 'Aucune planche image décodable trouvée sur ce chapitre',
      });
      return;
    }

    const fastBatch = initialSlices.slice(0, provider.fastStartSliceCount);
    const leftoverInitialSlices = initialSlices.slice(provider.fastStartSliceCount);

    this.updateStatus({
      phase: 'fast-start',
      analyzedSlices: 0,
      totalSlices: initialSlices.length,
      message: `Fast-Start ${provider.modelName} (${fastBatch.length} tranches)…`,
    });

    const fastResult = await provider.analyzeSlices(fastBatch, signal);
    if (signal.aborted) return;

    const allSlices: EncodedStripSlice[] = [...fastBatch];
    const allPredictions: VlmSlicePrediction[] = [...fastResult.predictions];
    let recommendedPack: SoundPackId = fastResult.recommendedPack ?? 'murim';

    const hasMoreWork = leftoverInitialSlices.length > 0 || remainingPanels.length > 0;
    const fastCues = slicesToMergedScoreCues(allSlices, allPredictions, true);

    const emitAndPersist = async (isComplete: boolean, totalKnownSlices: number) => {
      const cues = slicesToMergedScoreCues(allSlices, allPredictions, true);
      const score: ChapterScore = {
        id: `vlm-${provider.id}-${Date.now()}`,
        title: `${manifest.title} (${provider.modelName})`,
        urlPattern: manifest.url,
        recommendedPack,
        cues: cues.length > 0 ? cues : fastCues,
      };

      await this.db.saveCachedScore({
        rawUrl: manifest.url,
        title: manifest.title,
        provider: provider.id,
        model: provider.modelName,
        isComplete,
        analyzedSlices: allSlices.length,
        totalSlices: totalKnownSlices,
        score,
        updatedAt: Date.now(),
      });

      const count = await this.db.countScores();
      this.callbacks.onScoreReady({
        chapterUrl: manifest.url,
        score,
        recommendedPack,
        fromCache: false,
        isComplete,
      });

      this.updateStatus({
        cachedScoresCount: count,
        analyzedSlices: allSlices.length,
        totalSlices: totalKnownSlices,
        phase: isComplete ? 'ready' : 'background-batches',
        message: isComplete
          ? `Partition VLM complète (${allSlices.length} tranches en cache IndexedDB)`
          : `Fast-Start actif — Analyse de fond (${allSlices.length}/${totalKnownSlices} tranches)…`,
      });
    };

    // Dès la fin du Fast-Start (< 3 s), la musique bascule sur la vraie partition VLM !
    await emitAndPersist(!hasMoreWork, initialSlices.length);
    if (!hasMoreWork || signal.aborted) return;

    // Découpage WebP du reste du chapitre en tâche de fond
    const tailSlices =
      remainingPanels.length > 0
        ? await this.slicer.fetchAndSlicePanels(remainingPanels, {
            refererUrl: manifest.refererUrl,
            sliceIndexOffset: initialSlices.length,
          })
        : [];
    if (signal.aborted) return;

    const pendingSlices = [...leftoverInitialSlices, ...tailSlices];
    const totalSlices = fastBatch.length + pendingSlices.length;

    if (pendingSlices.length === 0) {
      await emitAndPersist(true, totalSlices);
      return;
    }

    const batchSize = provider.backgroundBatchSliceCount;
    for (let offset = 0; offset < pendingSlices.length; offset += batchSize) {
      if (signal.aborted) return;
      const batch = pendingSlices.slice(offset, offset + batchSize);
      this.updateStatus({
        phase: 'background-batches',
        analyzedSlices: allSlices.length,
        totalSlices,
        message: `Analyse tâche de fond (${allSlices.length}/${totalSlices} tranches)…`,
      });

      const batchRes = await provider.analyzeSlices(batch, signal);
      if (signal.aborted) return;

      if (batchRes.recommendedPack && offset === 0 && !fastResult.recommendedPack) {
        recommendedPack = batchRes.recommendedPack;
      }

      allSlices.push(...batch);
      allPredictions.push(...batchRes.predictions);

      const isFinal = offset + batchSize >= pendingSlices.length;
      await emitAndPersist(isFinal, totalSlices);
    }
  }

  private async refreshCacheCount(): Promise<void> {
    try {
      const count = await this.db.countScores();
      this.updateStatus({ cachedScoresCount: count });
    } catch {
      // Ignoré
    }
  }

  private updateStatus(patch: Partial<VisionStatusSnapshot>): void {
    this.status = {
      ...this.status,
      ...patch,
    };
    this.callbacks.onStatusChanged(this.getStatus());
  }
}
