import {
  migrateDeprecatedGeminiModel,
  type ChapterScore,
  type PanelImageDescriptor,
  type ScoreCue,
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

interface LiveChapterAnalysisSession {
  chapterKey: string;
  url: string;
  title: string;
  refererUrl: string;
  knownPanels: Map<number, PanelImageDescriptor>;
  processedPanelUrls: Map<number, string>;
  seedCues: ScoreCue[];
  allSlices: EncodedStripSlice[];
  allPredictions: VlmSlicePrediction[];
  nextSliceIndexOffset: number;
  recommendedPack: SoundPackId;
  hasExplicitPack: boolean;
  focalPanelIndex: number;
  isPumping: boolean;
  abortController: AbortController;
}

function mergeSeedAndDynamicCues(
  seedCues: readonly ScoreCue[],
  dynamicCues: readonly ScoreCue[],
  extendLastToEnd: boolean,
): ScoreCue[] {
  const combined = [...seedCues, ...dynamicCues]
    .map((c) => ({ ...c }))
    .sort((a, b) => a.startImage - b.startImage || a.startRatio - b.startRatio);

  if (combined.length === 0) return [];

  const merged: ScoreCue[] = [];
  for (const cue of combined) {
    const prev = merged[merged.length - 1];
    if (prev && prev.mood === cue.mood && cue.startImage <= prev.endImage + 1) {
      if (
        cue.endImage > prev.endImage ||
        (cue.endImage === prev.endImage && cue.endRatio > prev.endRatio)
      ) {
        prev.endImage = cue.endImage;
        prev.endRatio = cue.endRatio;
      }
      prev.intensity = Number(Math.max(prev.intensity, cue.intensity).toFixed(2));
      if ((!prev.ambient || prev.ambient === 'none') && cue.ambient && cue.ambient !== 'none') {
        prev.ambient = cue.ambient;
      }
      if (!prev.sfx && cue.sfx) {
        prev.sfx = cue.sfx;
      }
    } else {
      merged.push(cue);
    }
  }

  if (extendLastToEnd && merged.length > 0) {
    const last = merged[merged.length - 1]!;
    last.endImage = Math.max(last.endImage, 9999);
    last.endRatio = 1.0;
  }

  return merged;
}

export class ChapterVisionPipeline {
  private settings: VlmSettings;
  private readonly db: ManhuaScoreDatabase;
  private readonly slicer: SlicerLike;
  private readonly callbacks: VisionPipelineCallbacks;
  private readonly providerFactory: (settings: VlmSettings) => VlmProvider | null;

  private activeSession: LiveChapterAnalysisSession | null = null;
  private prefetchedKeys = new Set<string>();
  private latestFocalByChapter = new Map<string, number>();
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

  /**
   * Informe le pipeline VLM de la planche actuellement sous les yeux du lecteur :
   * mémorise la position même avant l'activation de l'IA et priorise le lot entourant le regard !
   */
  public notifyReadingPosition(chapterUrl: string, imageIndex: number): void {
    const key = normalizeChapterKey(chapterUrl);
    const clamped = Math.max(0, imageIndex);
    this.latestFocalByChapter.set(key, clamped);
    if (this.activeSession && this.activeSession.chapterKey === key) {
      this.activeSession.focalPanelIndex = clamped;
    }
  }

  public async updateSettings(patch: Partial<VlmSettings>): Promise<void> {
    const prevMode = this.settings.mode;
    const merged: VlmSettings = {
      ...this.settings,
      ...patch,
    };
    merged.geminiModel = migrateDeprecatedGeminiModel(merged.geminiModel);
    this.settings = merged;

    if (this.settings.mode === 'static' && this.activeSession) {
      this.activeSession.abortController.abort();
      this.activeSession = null;
    }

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
    this.activeSession?.abortController.abort();
    this.activeSession = null;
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
    this.activeSession?.abortController.abort();
    this.activeSession = null;
    await this.db.deleteCachedScore(this.lastManifest.url);
    await this.onChapterPanelsManifest(this.lastManifest, true);
  }

  /**
   * Point d'entrée réentrant appelé à l'ouverture du chapitre ET à chaque fois que
   * de nouvelles planches en lazy-loading révèlent leur véritable URL au fil du scroll !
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
    // Fusionne toujours le dernier manifest avec les planches déjà connues sur ce même chapitre
    // (utile sur les lecteurs virtualisés qui démontent les images du haut en scrollant)
    const chapterKey = normalizeChapterKey(manifest.url);
    if (this.lastManifest && normalizeChapterKey(this.lastManifest.url) === chapterKey && !force) {
      const mergedMap = new Map<number, PanelImageDescriptor>();
      for (const p of this.lastManifest.panels) mergedMap.set(p.index, p);
      for (const p of manifest.panels) mergedMap.set(p.index, p);
      this.lastManifest = {
        ...manifest,
        panels: Array.from(mergedMap.values()).sort((a, b) => a.index - b.index),
      };
    } else {
      this.lastManifest = manifest;
    }

    const effectivePanels = this.lastManifest.panels;
    const manifestMaxIndex =
      effectivePanels.length > 0
        ? Math.max(...effectivePanels.map((p) => p.index))
        : -1;

    // Si une session live est déjà ouverte pour ce chapitre (même terminée sur les 4 premières planches !),
    // on y injecte simplement les nouvelles planches découvertes au scroll et on relance la pompe !
    if (!force && this.activeSession && this.activeSession.chapterKey === chapterKey) {
      let addedNewPanels = false;
      for (const p of effectivePanels) {
        const prevUrl = this.activeSession.processedPanelUrls.get(p.index);
        const known = this.activeSession.knownPanels.get(p.index);
        if (!known || known.url !== p.url) {
          this.activeSession.knownPanels.set(p.index, p);
          if (prevUrl !== p.url) {
            this.activeSession.processedPanelUrls.delete(p.index);
            addedNewPanels = true;
          }
        }
      }

      if (addedNewPanels && this.settings.mode !== 'static') {
        const provider = this.providerFactory(this.settings);
        if (provider) {
          await this.pumpSession(this.activeSession, provider);
        }
        return;
      }

      if (!this.activeSession.isPumping) {
        const cached = await this.db.getCachedScore(manifest.url);
        if (cached) {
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
            isComplete: cached.isComplete,
          });
        }
      }
      return;
    }

    let seedCuesFromPartialCache: ScoreCue[] = [];
    let alreadyCoveredMaxIndex = -1;
    let seedRecommendedPack: SoundPackId = 'murim';

    // 1. Consultation du cache IndexedDB (avec détection automatique des caches lazy-load incomplets !)
    if (!force) {
      const cached = await this.db.getCachedScore(manifest.url);
      if (cached) {
        const isLegacyTruncated =
          cached.coveredPanelCount === undefined &&
          cached.analyzedSlices <= 5 &&
          effectivePanels.length > cached.analyzedSlices + 2;

        const cachedMaxIdx = cached.maxPanelIndex ?? -1;
        const coversAllKnownPanels =
          !isLegacyTruncated &&
          cached.isComplete &&
          (cachedMaxIdx >= manifestMaxIndex || effectivePanels.length <= (cached.coveredPanelCount ?? 0));

        if (coversAllKnownPanels) {
          // Hydrate également une session passive prête à s'étendre si d'autres planches lazy-load apparaissent plus bas !
          const passiveAbort = new AbortController();
          const processedMap = new Map<number, string>();
          for (const p of effectivePanels) {
            if (p.index <= cachedMaxIdx) {
              processedMap.set(p.index, p.url);
            }
          }
          const clampedSeed = cached.score.cues.map((c, idx, arr) =>
            idx === arr.length - 1 && cachedMaxIdx >= 0
              ? { ...c, endImage: Math.max(c.startImage, cachedMaxIdx), endRatio: 1 }
              : { ...c },
          );

          this.activeSession = {
            chapterKey,
            url: manifest.url,
            title: manifest.title,
            refererUrl: manifest.refererUrl,
            knownPanels: new Map(effectivePanels.map((p) => [p.index, p])),
            processedPanelUrls: processedMap,
            seedCues: clampedSeed,
            allSlices: [],
            allPredictions: [],
            nextSliceIndexOffset: cached.analyzedSlices,
            recommendedPack: cached.score.recommendedPack,
            hasExplicitPack: true,
            focalPanelIndex: this.latestFocalByChapter.get(chapterKey) ?? 0,
            isPumping: false,
            abortController: passiveAbort,
          };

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

        // Cache partiel (pré-chargé à 80% ou ancien scroll partiel) :
        // on l'applique immédiatement pour le haut du chapitre puis on complète les planches suivantes !
        if (!isLegacyTruncated && cached.score.cues.length > 0) {
          this.callbacks.onScoreReady({
            chapterUrl: manifest.url,
            score: cached.score,
            recommendedPack: cached.score.recommendedPack,
            fromCache: true,
            isComplete: false,
          });
          if (cachedMaxIdx >= 0) {
            alreadyCoveredMaxIndex = cachedMaxIdx;
            seedRecommendedPack = cached.score.recommendedPack;
            seedCuesFromPartialCache = cached.score.cues.map((c, idx, arr) =>
              idx === arr.length - 1
                ? { ...c, endImage: Math.max(c.startImage, cachedMaxIdx), endRatio: 1 }
                : { ...c },
            );
          }
        }
      }
    }

    if (this.settings.mode === 'static') {
      return;
    }

    const provider = this.providerFactory(this.settings);
    if (!provider || effectivePanels.length === 0) {
      return;
    }

    // Annule toute session d'un chapitre précédent devenue obsolète
    this.activeSession?.abortController.abort();
    const abortController = new AbortController();

    const knownPanels = new Map<number, PanelImageDescriptor>();
    const processedPanelUrls = new Map<number, string>();
    for (const p of effectivePanels) {
      knownPanels.set(p.index, p);
      if (p.index <= alreadyCoveredMaxIndex) {
        processedPanelUrls.set(p.index, p.url);
      }
    }

    const session: LiveChapterAnalysisSession = {
      chapterKey,
      url: manifest.url,
      title: manifest.title,
      refererUrl: manifest.refererUrl,
      knownPanels,
      processedPanelUrls,
      seedCues: seedCuesFromPartialCache,
      allSlices: [],
      allPredictions: [],
      nextSliceIndexOffset: 0,
      recommendedPack: seedRecommendedPack,
      hasExplicitPack: seedCuesFromPartialCache.length > 0,
      focalPanelIndex: this.latestFocalByChapter.get(chapterKey) ?? 0,
      isPumping: false,
      abortController,
    };
    this.activeSession = session;

    await this.pumpSession(session, provider);
  }

  /**
   * Pré-analyse anticipée déclenchée à 80 % de lecture du chapitre courant.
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

      const fastCount = provider.fastStartSliceCount;
      const fastPanels: PanelImageDescriptor[] = panelUrls
        .slice(0, fastCount)
        .map((url, index) => ({ index, url }));

      const slices = await this.slicer.fetchAndSlicePanels(fastPanels, {
        refererUrl: nextChapterUrl || currentRefererUrl,
      });
      if (slices.length === 0) return;

      const fastBatch = slices.slice(0, provider.fastStartSliceCount);
      const vlmResult = await provider.analyzeSlices(fastBatch);
      const cues = slicesToMergedScoreCues(fastBatch, vlmResult.predictions, true);
      if (cues.length === 0) return;

      const maxIdx = Math.max(...fastBatch.map((s) => s.endImage));
      const partialScore: ChapterScore = {
        id: `vlm-prefetch-${nextKey}`,
        title: 'Chapitre suivant (Pré-analysé à 80%)',
        urlPattern: nextChapterUrl,
        recommendedPack: vlmResult.recommendedPack ?? 'murim',
        cues,
      };

      const allCovered = panelUrls.length <= fastPanels.length && slices.length <= fastBatch.length;
      await this.db.saveCachedScore({
        rawUrl: nextChapterUrl,
        title: partialScore.title,
        provider: provider.id,
        model: provider.modelName,
        isComplete: allCovered,
        analyzedSlices: fastBatch.length,
        totalSlices: Math.max(panelUrls.length, slices.length),
        coveredPanelCount: fastPanels.length,
        maxPanelIndex: maxIdx,
        score: partialScore,
        updatedAt: Date.now(),
      });

      await this.refreshCacheCount();
    } catch {
      this.prefetchedKeys.delete(nextKey);
    }
  }

  /**
   * Boucle d'analyse incrémentale par petits lots de planches (évite tout OOM Worker / blocage CDN)
   * avec saut de priorité vers la planche actuellement lue (`session.focalPanelIndex`) !
   */
  private async pumpSession(
    session: LiveChapterAnalysisSession,
    provider: VlmProvider,
  ): Promise<void> {
    if (session.isPumping) return;
    session.isPumping = true;
    const signal = session.abortController.signal;

    try {
      while (!signal.aborted) {
        const pendingPanels = Array.from(session.knownPanels.values())
          .filter((p) => session.processedPanelUrls.get(p.index) !== p.url)
          .sort((a, b) => a.index - b.index);

        if (pendingPanels.length === 0) {
          break;
        }

        const isFirstWave =
          session.allSlices.length === 0 && session.seedCues.length === 0;
        const targetChunkPanels = isFirstWave
          ? provider.fastStartSliceCount
          : provider.backgroundBatchSliceCount;

        // Sélection priorisée sur la position de lecture courante (`focalPanelIndex`) :
        // même au tout premier lot, si l'utilisateur a déjà scrollé au milieu du chapitre,
        // on analyse immédiatement les planches sous son regard avant de compléter le haut !
        const nearFocalIdx =
          session.focalPanelIndex >= 2
            ? pendingPanels.findIndex(
                (p) => p.index >= Math.max(0, session.focalPanelIndex - 1),
              )
            : 0;
        const startOffset = nearFocalIdx > 0 ? nearFocalIdx : 0;
        const panelChunk = pendingPanels.slice(startOffset, startOffset + targetChunkPanels);

        for (const p of panelChunk) {
          session.processedPanelUrls.set(p.index, p.url);
        }

        this.updateStatus({
          phase: isFirstWave ? 'slicing' : 'background-batches',
          analyzedSlices: session.allSlices.length,
          totalSlices: Math.max(session.knownPanels.size, session.allSlices.length + pendingPanels.length),
          message: isFirstWave
            ? `Compression WebP 512px (Fast-Start ${panelChunk.length} planches)…`
            : `Analyse planches #${panelChunk[0]!.index + 1}..#${panelChunk[panelChunk.length - 1]!.index + 1} (${session.processedPanelUrls.size}/${session.knownPanels.size})…`,
        });

        const chunkSlices = await this.slicer.fetchAndSlicePanels(panelChunk, {
          refererUrl: session.refererUrl,
          sliceIndexOffset: session.nextSliceIndexOffset,
        });
        if (signal.aborted) return;

        session.nextSliceIndexOffset += chunkSlices.length;

        if (chunkSlices.length === 0) {
          if (isFirstWave && pendingPanels.length <= panelChunk.length) {
            this.updateStatus({
              phase: 'error',
              message: 'Aucune planche image décodable trouvée (attendez le chargement ou scrollez)',
            });
          }
          continue;
        }

        // Découpe les tranches obtenues selon la taille de lot du VLM
        const maxVlmBatch = isFirstWave
          ? provider.fastStartSliceCount
          : provider.backgroundBatchSliceCount;

        for (let sOffset = 0; sOffset < chunkSlices.length; sOffset += maxVlmBatch) {
          if (signal.aborted) return;
          const vlmBatch = chunkSlices.slice(sOffset, sOffset + maxVlmBatch);

          if (isFirstWave && sOffset === 0) {
            this.updateStatus({
              phase: 'fast-start',
              analyzedSlices: 0,
              totalSlices: Math.max(session.knownPanels.size, chunkSlices.length),
              message: `Fast-Start ${provider.modelName} (${vlmBatch.length} tranches)…`,
            });
          }

          const batchResult = await provider.analyzeSlices(vlmBatch, signal);
          if (signal.aborted) return;

          if (batchResult.recommendedPack && !session.hasExplicitPack) {
            session.recommendedPack = batchResult.recommendedPack;
            session.hasExplicitPack = true;
          }

          session.allSlices.push(...vlmBatch);
          session.allPredictions.push(...batchResult.predictions);

          const remainingPanelsNow = Array.from(session.knownPanels.values()).filter(
            (p) => session.processedPanelUrls.get(p.index) !== p.url,
          ).length;
          const remainingSubSlices = chunkSlices.length - (sOffset + vlmBatch.length);
          const isCompleteNow = remainingPanelsNow === 0 && remainingSubSlices <= 0;

          await this.emitAndPersistSession(session, provider, isCompleteNow);
        }
      }
    } catch (err) {
      if (signal.aborted) return;
      this.updateStatus({
        phase: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      session.isPumping = false;
    }
  }

  private async emitAndPersistSession(
    session: LiveChapterAnalysisSession,
    provider: VlmProvider,
    isComplete: boolean,
  ): Promise<void> {
    const dynamicCues = slicesToMergedScoreCues(
      session.allSlices,
      session.allPredictions,
      false,
    );
    const mergedCues = mergeSeedAndDynamicCues(session.seedCues, dynamicCues, true);
    if (mergedCues.length === 0) return;

    const score: ChapterScore = {
      id: `vlm-${provider.id}-${session.chapterKey}`,
      title: `${session.title} (${provider.modelName})`,
      urlPattern: session.url,
      recommendedPack: session.recommendedPack,
      cues: mergedCues,
    };

    const coveredIndices = Array.from(session.processedPanelUrls.keys());
    const maxPanelIndex = coveredIndices.length > 0 ? Math.max(...coveredIndices) : 0;
    const totalEstimatedSlices = Math.max(
      session.allSlices.length,
      session.knownPanels.size,
    );

    await this.db.saveCachedScore({
      rawUrl: session.url,
      title: session.title,
      provider: provider.id,
      model: provider.modelName,
      isComplete,
      analyzedSlices: session.allSlices.length,
      totalSlices: isComplete ? session.allSlices.length : totalEstimatedSlices,
      coveredPanelCount: session.processedPanelUrls.size,
      maxPanelIndex,
      score,
      updatedAt: Date.now(),
    });

    const count = await this.db.countScores();
    this.callbacks.onScoreReady({
      chapterUrl: session.url,
      score,
      recommendedPack: session.recommendedPack,
      fromCache: false,
      isComplete,
    });

    this.updateStatus({
      cachedScoresCount: count,
      analyzedSlices: session.allSlices.length,
      totalSlices: isComplete ? session.allSlices.length : totalEstimatedSlices,
      phase: isComplete ? 'ready' : 'background-batches',
      message: isComplete
        ? `Partition VLM prête (${session.processedPanelUrls.size} planches · ${session.allSlices.length} tranches)`
        : `Analyse en cours (${session.processedPanelUrls.size}/${session.knownPanels.size} planches)…`,
    });
  }

  private async refreshCacheCount(): Promise<void> {
    try {
      const count = await this.db.countScores();
      this.status = {
        ...this.status,
        cachedScoresCount: count,
      };
      this.callbacks.onStatusChanged(this.getStatus());
    } catch {
      // Ignoré hors contexte navigateur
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
