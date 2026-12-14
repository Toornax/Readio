import type { DualDeckMixer } from '@/audio/dual-deck-mixer';
import {
  DEFAULT_LYRIA_SETTINGS,
  MOOD_PRESETS,
  SOUND_PACKS,
  type AudioSourceMode,
  type LyriaPromptKey,
  type LyriaSettings,
  type LyriaStatusSnapshot,
  type PanelImageDescriptor,
  type SceneMood,
  type SoundPackId,
} from '@/shared/protocol';
import type { ManhuaScoreDatabase } from '@/storage/score-db';
import type { SlicerLike } from '@/vision/analysis-pipeline';
import { generateLyriaMusicTrack, type LyriaReferenceImage } from './lyria-client';
import {
  buildLyriaCompositionRequestPrompt,
  getEffectiveLyriaPrompt,
  makeLyriaPromptKey,
} from './lyria-prompts';

const ALL_MOODS: readonly SceneMood[] = [
  'calm',
  'mystery',
  'flashback',
  'tension',
  'combat',
  'triumph',
];

export interface LyriaSceneContext {
  audioSourceMode: AudioSourceMode;
  packId: SoundPackId;
  mood: SceneMood;
  crossfadeSec?: number;
  apiKey: string;
  activeCueLabel?: string | null;
  currentPanel?: {
    url: string;
    refererUrl: string;
  } | null;
}

export class LyriaMusicService {
  private settings: LyriaSettings;
  private readonly db: ManhuaScoreDatabase;
  private readonly mixer: DualDeckMixer;
  private readonly slicer: SlicerLike | null;
  private readonly onStateChanged: () => void;
  private readonly generatorFn: typeof generateLyriaMusicTrack;

  private inFlightKeys = new Set<LyriaPromptKey>();
  private activeAbort: AbortController | null = null;
  private libraryVersion = 0;
  private latestContext: LyriaSceneContext | null = null;

  private status: LyriaStatusSnapshot = {
    phase: 'idle',
    activeTrackId: null,
    activeTrackTitle: null,
    activeDeck: 'A',
    generatingKey: null,
    batchProgress: null,
    cachedMoodsForActivePack: 0,
    totalCachedTracks: 0,
    message: 'Studio Lyria 3.5 prêt — Sélectionnez « ✨ Lyria IA » pour composer',
  };

  constructor(params: {
    initialSettings?: LyriaSettings;
    db: ManhuaScoreDatabase;
    mixer: DualDeckMixer;
    slicer?: SlicerLike | null;
    onStateChanged: () => void;
    generatorFn?: typeof generateLyriaMusicTrack;
  }) {
    this.settings = {
      ...DEFAULT_LYRIA_SETTINGS,
      ...params.initialSettings,
      customPrompts: { ...(params.initialSettings?.customPrompts ?? {}) },
    };
    this.db = params.db;
    this.mixer = params.mixer;
    this.slicer = params.slicer ?? null;
    this.onStateChanged = params.onStateChanged;
    this.generatorFn = params.generatorFn ?? generateLyriaMusicTrack;

    void this.refreshCacheStats('murim');
  }

  public getSettings(): LyriaSettings {
    return {
      ...this.settings,
      customPrompts: { ...this.settings.customPrompts },
    };
  }

  public getStatus(): LyriaStatusSnapshot {
    const deckState = this.mixer.getLyriaPlaybackState();
    return {
      ...this.status,
      activeDeck: deckState.activeDeck,
    };
  }

  public getLibraryVersion(): number {
    return this.libraryVersion;
  }

  public bumpLibraryVersion(): void {
    this.libraryVersion += 1;
  }

  public async updateSettings(patch: Partial<LyriaSettings>): Promise<void> {
    this.settings = {
      ...this.settings,
      ...patch,
      customPrompts: {
        ...this.settings.customPrompts,
        ...(patch.customPrompts ?? {}),
      },
    };
    this.onStateChanged();
  }

  public cancelGeneration(): void {
    this.activeAbort?.abort();
    this.activeAbort = null;
    this.inFlightKeys.clear();
    this.updateStatus({
      phase: this.mixer.getLyriaPlaybackState().isActive ? 'playing' : 'idle',
      generatingKey: null,
      batchProgress: null,
      message: 'Génération Lyria interrompue',
    });
  }

  public async refreshCacheStats(packId: SoundPackId): Promise<void> {
    try {
      const stats = await this.db.getLyriaCacheStats(packId);
      this.status = {
        ...this.status,
        cachedMoodsForActivePack: stats.cachedMoodsForPack,
        totalCachedTracks: stats.totalTracks,
      };
      this.onStateChanged();
    } catch {
      // Ignoré
    }
  }

  /**
   * Synchronise la lecture Lyria avec l'état courant du chef d'orchestre :
   * - Si une piste Lyria existe déjà dans IndexedDB pour `(packId, mood)` -> lecture immédiate 0 latence !
   * - Sinon -> active le pont Web Audio sans silence et lance la génération Lyria en tâche de fond si configuré.
   * Retourne `true` lorsque Lyria prend le contrôle exclusif du bus musical (coupant les stems procéduraux).
   */
  public async syncScene(ctx: LyriaSceneContext): Promise<boolean> {
    this.latestContext = ctx;
    await this.refreshCacheStats(ctx.packId);

    if (ctx.audioSourceMode !== 'lyria') {
      this.mixer.stopLyriaPlayback(0.4);
      if (this.status.phase === 'playing' || this.status.phase === 'fallback-bridge') {
        this.updateStatus({
          phase: 'idle',
          activeTrackId: null,
          activeTrackTitle: null,
          message: 'Studio Lyria en veille',
        });
      }
      return false;
    }

    const cachedTrack = await this.db.getSelectedLyriaTrack(ctx.packId, ctx.mood);
    if (cachedTrack) {
      const activeDeck = await this.mixer.playLyriaTrack(
        cachedTrack.id,
        cachedTrack.audioData,
        ctx.crossfadeSec ?? MOOD_PRESETS[ctx.mood].defaultCrossfadeSec,
      );
      this.updateStatus({
        phase: this.inFlightKeys.size > 0 ? 'generating' : 'playing',
        activeTrackId: cachedTrack.id,
        activeTrackTitle: cachedTrack.title,
        activeDeck,
        message:
          this.inFlightKeys.size > 0
            ? this.status.message
            : `♪ ${cachedTrack.title} (${cachedTrack.model})`,
      });
      return true;
    }

    // Aucune piste Lyria en cache pour ce couple (packId, mood) :
    // Pont zéro-silence -> on coupe le bus Lyria et on laisse les stems Web Audio couvrir l'attente !
    this.mixer.stopLyriaPlayback(0.45);
    const key = makeLyriaPromptKey(ctx.packId, ctx.mood);

    if (!ctx.apiKey.trim()) {
      this.updateStatus({
        phase: 'fallback-bridge',
        activeTrackId: null,
        activeTrackTitle: null,
        message:
          'Renseignez votre clé API Google AI Studio pour composer avec Lyria (pont Web Audio actif)',
      });
      return false;
    }

    if (this.settings.autoGenerateMissing && !this.inFlightKeys.has(key)) {
      void this.generateTrackForMood({
        packId: ctx.packId,
        mood: ctx.mood,
        apiKey: ctx.apiKey,
        activeCueLabel: ctx.activeCueLabel,
        currentPanel: ctx.currentPanel,
      });
      return false;
    }

    if (!this.inFlightKeys.has(key)) {
      const moodLabel = MOOD_PRESETS[ctx.mood].label.split(' / ')[0];
      this.updateStatus({
        phase: 'fallback-bridge',
        activeTrackId: null,
        activeTrackTitle: null,
        message: `Aucune piste Lyria pour « ${moodLabel} » — Cliquez sur « ✨ Composer » (pont Web Audio actif)`,
      });
    }
    return false;
  }

  /**
   * Génère une nouvelle prise Lyria pour `(packId, mood)`, l'enregistre dans IndexedDB,
   * et enchaîne immédiatement en fondu exponentiel si l'utilisateur écoute toujours cette scène.
   */
  public async generateTrackForMood(params: {
    packId: SoundPackId;
    mood: SceneMood;
    apiKey: string;
    customPrompt?: string;
    activeCueLabel?: string | null;
    currentPanel?: { url: string; refererUrl: string } | null;
    forceNewTake?: boolean;
  }): Promise<boolean> {
    const key = makeLyriaPromptKey(params.packId, params.mood);
    if (this.inFlightKeys.has(key) && !params.forceNewTake) {
      return false;
    }

    if (!params.apiKey.trim()) {
      this.updateStatus({
        phase: 'error',
        message: 'Clé API Google AI Studio requise pour lancer Lyria.',
      });
      return false;
    }

    if (params.customPrompt !== undefined) {
      const trimmed = params.customPrompt.trim();
      if (trimmed) {
        this.settings.customPrompts[key] = trimmed;
      } else {
        delete this.settings.customPrompts[key];
      }
    }

    this.inFlightKeys.add(key);
    const abortController = new AbortController();
    this.activeAbort = abortController;

    const packLabel = SOUND_PACKS[params.packId].name.split(' / ')[0];
    const moodLabel = MOOD_PRESETS[params.mood].label.split(' / ')[0];

    this.updateStatus({
      phase: 'generating',
      generatingKey: key,
      message: `✨ Lyria compose « ${packLabel} · ${moodLabel} » (${this.settings.model})…`,
    });

    try {
      let referenceImage: LyriaReferenceImage | null = null;
      if (this.settings.useSceneImage && params.currentPanel && this.slicer) {
        referenceImage = await this.captureReferenceSlice(
          params.currentPanel.url,
          params.currentPanel.refererUrl,
        );
      }

      const basePrompt = getEffectiveLyriaPrompt(
        params.packId,
        params.mood,
        this.settings.customPrompts,
      );

      const { finalPrompt, suggestedTitle } = buildLyriaCompositionRequestPrompt({
        packId: params.packId,
        mood: params.mood,
        model: this.settings.model,
        instrumentalOnly: this.settings.instrumentalOnly,
        basePrompt,
        sceneCueLabel: params.activeCueLabel,
        hasReferenceImage: Boolean(referenceImage),
      });

      const generated = await this.generatorFn({
        apiKey: params.apiKey,
        model: this.settings.model,
        prompt: finalPrompt,
        referenceImage,
        signal: abortController.signal,
      });

      const saved = await this.db.saveAndSelectLyriaTrack({
        packId: params.packId,
        mood: params.mood,
        title: suggestedTitle,
        prompt: basePrompt,
        model: this.settings.model,
        mimeType: generated.mimeType,
        audioData: generated.audioData,
        usedSceneImage: generated.usedSceneImage,
      });

      this.inFlightKeys.delete(key);
      this.libraryVersion += 1;
      await this.refreshCacheStats(this.latestContext?.packId ?? params.packId);

      // Si l'utilisateur est toujours en mode Lyria sur ce style et cette émotion, bascule immédiatement !
      if (
        this.latestContext &&
        this.latestContext.audioSourceMode === 'lyria' &&
        this.latestContext.packId === params.packId &&
        this.latestContext.mood === params.mood
      ) {
        const activeDeck = await this.mixer.playLyriaTrack(saved.id, saved.audioData, 1.8);
        this.updateStatus({
          phase: this.inFlightKeys.size > 0 ? 'generating' : 'playing',
          activeTrackId: saved.id,
          activeTrackTitle: saved.title,
          activeDeck,
          generatingKey: null,
          message: `✓ Piste composée et mise en cache : ${saved.title}`,
        });
      } else {
        this.updateStatus({
          phase: this.mixer.getLyriaPlaybackState().isActive ? 'playing' : 'idle',
          generatingKey: null,
          message: `✓ Enregistré dans IndexedDB : ${saved.title}`,
        });
      }

      return true;
    } catch (err) {
      this.inFlightKeys.delete(key);
      if (abortController.signal.aborted) {
        return false;
      }
      this.updateStatus({
        phase: 'error',
        generatingKey: null,
        message: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  /**
   * Pré-génère séquentiellement toutes les émotions manquantes du style sélectionné
   * pour offrir ensuite des transitions 0 ms sur l'ensemble des chapitres.
   */
  public async pregenerateMissingMoodsForPack(params: {
    packId: SoundPackId;
    apiKey: string;
  }): Promise<void> {
    if (!params.apiKey.trim()) {
      this.updateStatus({
        phase: 'error',
        message: 'Clé API Google AI Studio requise pour pré-générer le pack Lyria.',
      });
      return;
    }

    const missing: SceneMood[] = [];
    for (const mood of ALL_MOODS) {
      const existing = await this.db.getSelectedLyriaTrack(params.packId, mood);
      if (!existing) {
        missing.push(mood);
      }
    }

    if (missing.length === 0) {
      this.updateStatus({
        message: `✓ Les 6 émotions de ${SOUND_PACKS[params.packId].name} sont déjà en cache IndexedDB !`,
      });
      return;
    }

    const batchAbort = new AbortController();
    this.activeAbort = batchAbort;

    for (let i = 0; i < missing.length; i += 1) {
      if (batchAbort.signal.aborted) break;
      const mood = missing[i]!;
      this.updateStatus({
        phase: 'generating',
        batchProgress: { done: i, total: missing.length },
      });

      const ok = await this.generateTrackForMood({
        packId: params.packId,
        mood,
        apiKey: params.apiKey,
      });
      if (!ok || batchAbort.signal.aborted) {
        break;
      }
    }

    this.updateStatus({
      batchProgress: null,
    });
  }

  private async captureReferenceSlice(
    panelUrl: string,
    refererUrl: string,
  ): Promise<LyriaReferenceImage | null> {
    if (!this.slicer) return null;
    try {
      const panel: PanelImageDescriptor = { index: 0, url: panelUrl };
      const slices = await this.slicer.fetchAndSlicePanels([panel], {
        refererUrl,
        targetWidth: 512,
        maxSliceHeight: 1400,
        webpQuality: 0.55,
      });
      const first = slices[0];
      if (!first) return null;
      return {
        mimeType: first.mimeType,
        base64Data: first.base64Data,
      };
    } catch {
      return null;
    }
  }

  private updateStatus(patch: Partial<LyriaStatusSnapshot>): void {
    this.status = {
      ...this.status,
      ...patch,
    };
    this.onStateChanged();
  }
}
