import {
  MOOD_PRESETS,
  type AmbientLoopId,
  type DeckId,
  type DeckSnapshot,
  type SceneMood,
  type SfxEventId,
  type SoundPackId,
  type StemChannel,
  type StemWeights,
} from '@/shared/protocol';
import { AmbientSfxEngine } from './ambient-sfx-engine';
import { LyriaDeckController } from './lyria-deck-controller';
import { synthesizePackStems, type StemBufferSet } from './stem-synthesizer';

const EPSILON_GAIN = 0.0001;
const STEM_KEYS: readonly StemChannel[] = ['base', 'tension', 'percussion', 'melody'];

interface LiveDeck {
  id: DeckId;
  packId: SoundPackId;
  mood: SceneMood;
  targetBusGain: number;
  stemsWeights: StemWeights;
  busGain: GainNode;
  stemGains: Record<StemChannel, GainNode>;
  sources: Partial<Record<StemChannel, AudioBufferSourceNode>>;
}

export type CustomStemLoader = (
  packId: SoundPackId,
) => Promise<Partial<Record<StemChannel, ArrayBuffer>>>;

export function scaleStemWeights(
  weights: StemWeights,
  intensity: number,
  contemplative = false,
): StemWeights {
  const clamped = Math.max(0.35, Math.min(1.0, intensity));
  const percFactor = contemplative ? 0.68 : 1.0;
  const tensionFactor = contemplative ? 0.85 : 1.0;

  return {
    base: Number((weights.base * (0.75 + 0.25 * clamped)).toFixed(3)),
    tension: Number((weights.tension * clamped * tensionFactor).toFixed(3)),
    percussion: Number((weights.percussion * clamped * percFactor).toFixed(3)),
    melody: Number((weights.melody * (0.65 + 0.35 * clamped)).toFixed(3)),
  };
}

/**
 * Mixeur Web Audio natif à double platine (Deck A / Deck B) + 4 Stems synchronisés par platine
 * + couche d'ambiances & bruitages contextuels (`AmbientSfxEngine`)
 * + filtre passe-bas temps réel (`BiquadFilterNode`) et éviction mémoire LRU des `AudioBuffer`.
 */
export class DualDeckMixer {
  private audioCtx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private musicBusGain: GainNode | null = null;
  private lowpassFilter: BiquadFilterNode | null = null;
  private decks: Record<DeckId, LiveDeck> | null = null;
  private stemCache = new Map<SoundPackId, StemBufferSet>();
  private readonly sfxEngine = new AmbientSfxEngine();
  private readonly lyriaDecks = new LyriaDeckController();
  private customStemLoader: CustomStemLoader | null = null;

  private activeDeckId: DeckId = 'A';
  private soundPack: SoundPackId = 'murim';
  private currentMood: SceneMood = 'calm';
  private currentIntensity = 0.8;
  private contemplativeMode = false;
  private externalMusicMuted = false;
  private masterVolume = 0.75;
  private isPlaying = false;
  private muffleOverride = false;
  private currentLowpassHz = MOOD_PRESETS.calm.lowpassHz;
  private transportAnchorTime = 0;
  private cleanupTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: { customStemLoader?: CustomStemLoader } = {}) {
    this.customStemLoader = options.customStemLoader ?? null;
  }

  public async unlockAndStart(): Promise<boolean> {
    this.ensureAudioGraph();
    if (!this.audioCtx) return false;

    if (this.audioCtx.state === 'suspended') {
      try {
        await this.audioCtx.resume();
      } catch {
        // L'état restera 'suspended' si Firefox exige un nouveau geste utilisateur
      }
    }

    // Pré-charge les éventuels stems personnalisés IndexedDB du pack courant
    await this.hydrateCustomStemsIfAvailable(this.soundPack);

    if (!this.isPlaying) {
      this.isPlaying = true;
      this.startDeckSources('A', this.soundPack, this.currentMood, this.currentIntensity, 1.0);
      this.applyMasterEnvelope(true);
    } else {
      this.applyMasterEnvelope(true);
    }

    return this.audioCtx.state === 'running';
  }

  public async setPlaying(playing: boolean): Promise<void> {
    if (playing) {
      await this.unlockAndStart();
      return;
    }
    this.isPlaying = false;
    this.applyMasterEnvelope(false);

    // Suspend l'AudioContext après le fondu de sortie (280 ms) pour tomber à 0% CPU au repos
    const ctx = this.audioCtx;
    if (ctx && typeof ctx.suspend === 'function') {
      setTimeout(() => {
        if (!this.isPlaying && ctx.state === 'running') {
          void ctx.suspend().catch(() => {});
        }
      }, 300);
    }
  }

  public setMasterVolume(volume: number): void {
    this.masterVolume = Math.max(0, Math.min(1, volume));
    if (this.isPlaying) {
      this.applyMasterEnvelope(true);
    }
  }

  public setSfxVolume(volume: number): void {
    this.sfxEngine.setVolume(volume);
  }

  public setAmbientLoop(ambient: AmbientLoopId, fadeSec = 1.6): void {
    this.sfxEngine.setAmbientLoop(ambient, fadeSec);
  }

  public triggerSfx(sfx: SfxEventId, options: { force?: boolean; nowMs?: number } = {}): boolean {
    return this.sfxEngine.triggerSfx(sfx, options);
  }

  public setContemplativeReading(contemplative: boolean): void {
    if (this.contemplativeMode === contemplative) return;
    this.contemplativeMode = contemplative;

    if (!this.audioCtx || !this.decks) return;
    const activeDeck = this.decks[this.activeDeckId];
    const preset = MOOD_PRESETS[this.currentMood];
    const targetWeights = scaleStemWeights(
      preset.stems,
      this.currentIntensity,
      this.contemplativeMode,
    );
    this.rampDeckStems(activeDeck, targetWeights, 1.5);
  }

  public setMuffleOverride(muffled: boolean): void {
    this.muffleOverride = muffled;
    this.updateLowpassFilter(0.45);
  }

  /**
   * Recharge à chaud un pack depuis IndexedDB lorsque l'utilisateur importe ou réinitialise
   * un fichier audio personnalisé (.ogg / .opus / .mp3 / .wav) dans la Sidebar.
   */
  public async reloadPackStems(packId: SoundPackId): Promise<void> {
    this.stemCache.delete(packId);
    if (!this.audioCtx) return;

    await this.hydrateCustomStemsIfAvailable(packId);
    if (this.isPlaying && this.soundPack === packId) {
      // Fondu croisé transparent vers les nouveaux tampons du pack
      this.forceCrossfadeCurrentState(0.9);
    }
  }

  /**
   * Bascule vers une nouvelle ambiance et/ou un nouveau pack sonore via un fondu exponentiel
   * entre la platine active (Deck A ou B) et la platine entrante, calée en phase rythmique.
   */
  public crossfadeTo(
    targetMood: SceneMood,
    options: {
      packId?: SoundPackId;
      intensity?: number;
      crossfadeSec?: number;
      ambient?: AmbientLoopId;
      sfx?: SfxEventId;
    } = {},
  ): void {
    const nextPack = options.packId ?? this.soundPack;
    const nextIntensity = options.intensity ?? this.currentIntensity;
    const preset = MOOD_PRESETS[targetMood];
    const durationSec = Math.max(0.25, options.crossfadeSec ?? preset.defaultCrossfadeSec);

    if (options.ambient !== undefined) {
      this.sfxEngine.setAmbientLoop(options.ambient, Math.min(2.2, durationSec));
    }
    if (options.sfx !== undefined) {
      this.sfxEngine.triggerSfx(options.sfx);
    }

    const packChanged = nextPack !== this.soundPack;
    const sameMoodAndPack = !packChanged && targetMood === this.currentMood;
    this.soundPack = nextPack;
    this.currentMood = targetMood;
    this.currentIntensity = nextIntensity;

    if (!this.audioCtx || !this.decks) {
      this.currentLowpassHz = this.muffleOverride ? 780 : preset.lowpassHz;
      return;
    }

    if (packChanged && this.customStemLoader && !this.stemCache.has(nextPack)) {
      // Charge de façon asynchrone d'éventuels stems personnalisés puis relance le fondu si trouvé
      void this.hydrateCustomStemsIfAvailable(nextPack).then((hadCustom) => {
        if (hadCustom && this.isPlaying && this.soundPack === nextPack) {
          this.forceCrossfadeCurrentState(0.8);
        }
      });
    }

    // Si seule l'intensité évolue dans la même scène, on ajuste les stems de la platine active
    if (sameMoodAndPack) {
      const activeDeck = this.decks[this.activeDeckId];
      const scaled = scaleStemWeights(
        preset.stems,
        nextIntensity,
        this.contemplativeMode,
      );
      this.rampDeckStems(activeDeck, scaled, 0.5);
      this.updateLowpassFilter(durationSec * 0.6);
      return;
    }

    this.executeDeckCrossfade(nextPack, targetMood, nextIntensity, durationSec);
  }

  /**
   * Libère explicitement les AudioBuffers des packs non actifs pour minimiser l'empreinte RAM.
   */
  public evictInactivePackBuffers(): number {
    let evicted = 0;
    for (const key of this.stemCache.keys()) {
      if (key !== this.soundPack) {
        this.stemCache.delete(key);
        evicted += 1;
      }
    }
    this.sfxEngine.trimMemoryCache();
    this.lyriaDecks.trimCache();
    return evicted;
  }

  /**
   * Joue ou enchaîne en fondu exponentiel une piste MP3/WAV générée par Lyria 3.5 / Lyria 3 Clip
   * tout en coupant les stems procéduraux internes et en conservant le filtre passe-bas + SFX !
   */
  public async playLyriaTrack(
    trackId: string,
    audioData: ArrayBuffer,
    crossfadeSec = 1.6,
  ): Promise<DeckId> {
    this.ensureAudioGraph();
    this.setExternalMusicMuted(true);
    return this.lyriaDecks.playOrCrossfadeTrack(trackId, audioData, crossfadeSec);
  }

  public stopLyriaPlayback(fadeSec = 0.45): void {
    this.lyriaDecks.fadeOutAndStop(fadeSec);
  }

  public getLyriaPlaybackState(): {
    activeDeck: DeckId;
    activeTrackId: string | null;
    isActive: boolean;
  } {
    const st = this.lyriaDecks.getState();
    return {
      activeDeck: st.activeDeck,
      activeTrackId: st.activeTrackId,
      isActive: st.isActive,
    };
  }

  public getAudioState(): 'uninitialized' | 'suspended' | 'running' {
    if (!this.audioCtx) return 'uninitialized';
    return this.audioCtx.state === 'running' ? 'running' : 'suspended';
  }

  public getSnapshot(): {
    audioState: 'uninitialized' | 'suspended' | 'running';
    isPlaying: boolean;
    masterVolume: number;
    sfxVolume: number;
    soundPack: SoundPackId;
    activeDeck: DeckId;
    currentMood: SceneMood;
    activeAmbient: AmbientLoopId;
    lastTriggeredSfx: { id: SfxEventId; atMs: number } | null;
    isContemplativeReading: boolean;
    muffleOverride: boolean;
    lowpassHz: number;
    cachedPackCountInMemory: number;
    decks: { A: DeckSnapshot; B: DeckSnapshot };
  } {
    const defaultWeights = scaleStemWeights(
      MOOD_PRESETS[this.currentMood].stems,
      this.currentIntensity,
      this.contemplativeMode,
    );

    const snapDeck = (id: DeckId): DeckSnapshot => {
      const live = this.decks?.[id];
      if (!live) {
        return {
          id,
          packId: this.soundPack,
          mood: this.currentMood,
          gain: id === this.activeDeckId && this.isPlaying ? 1 : 0,
          stems: defaultWeights,
        };
      }
      return {
        id,
        packId: live.packId,
        mood: live.mood,
        gain: Number(live.busGain.gain.value.toFixed(3)),
        stems: { ...live.stemsWeights },
      };
    };

    return {
      audioState: this.getAudioState(),
      isPlaying: this.isPlaying,
      masterVolume: this.masterVolume,
      sfxVolume: this.sfxEngine.getVolume(),
      soundPack: this.soundPack,
      activeDeck: this.activeDeckId,
      currentMood: this.currentMood,
      activeAmbient: this.sfxEngine.getActiveAmbient(),
      lastTriggeredSfx: this.sfxEngine.getLastTriggeredSfx(),
      isContemplativeReading: this.contemplativeMode,
      muffleOverride: this.muffleOverride,
      lowpassHz: Math.round(this.lowpassFilter?.frequency.value ?? this.currentLowpassHz),
      cachedPackCountInMemory: this.stemCache.size,
      decks: {
        A: snapDeck('A'),
        B: snapDeck('B'),
      },
    };
  }

  private forceCrossfadeCurrentState(durationSec: number): void {
    if (!this.audioCtx || !this.decks) return;
    this.executeDeckCrossfade(
      this.soundPack,
      this.currentMood,
      this.currentIntensity,
      durationSec,
    );
  }

  private executeDeckCrossfade(
    nextPack: SoundPackId,
    targetMood: SceneMood,
    nextIntensity: number,
    durationSec: number,
  ): void {
    if (!this.audioCtx || !this.decks) return;

    const outgoingId: DeckId = this.activeDeckId;
    const incomingId: DeckId = outgoingId === 'A' ? 'B' : 'A';
    this.activeDeckId = incomingId;

    const outgoing = this.decks[outgoingId];
    const incoming = this.decks[incomingId];

    this.startDeckSources(incomingId, nextPack, targetMood, nextIntensity, EPSILON_GAIN);

    const now = this.audioCtx.currentTime;
    const endTime = now + durationSec;

    incoming.targetBusGain = 1.0;
    incoming.busGain.gain.cancelScheduledValues(now);
    incoming.busGain.gain.setValueAtTime(
      Math.max(EPSILON_GAIN, incoming.busGain.gain.value),
      now,
    );
    incoming.busGain.gain.exponentialRampToValueAtTime(1.0, endTime);

    outgoing.targetBusGain = 0.0;
    outgoing.busGain.gain.cancelScheduledValues(now);
    outgoing.busGain.gain.setValueAtTime(
      Math.max(EPSILON_GAIN, outgoing.busGain.gain.value),
      now,
    );
    outgoing.busGain.gain.exponentialRampToValueAtTime(EPSILON_GAIN, endTime);
    outgoing.busGain.gain.setValueAtTime(0, endTime + 0.02);

    this.updateLowpassFilter(durationSec);

    // À la fin du fondu, stoppe les oscillateurs/sources muets de la platine sortante
    // et purge de la RAM les AudioBuffers des packs qui ne sont plus joués.
    if (this.cleanupTimer) {
      clearTimeout(this.cleanupTimer);
    }
    this.cleanupTimer = setTimeout(() => {
      this.stopDeckSources(outgoingId);
      this.evictInactivePackBuffers();
      this.cleanupTimer = null;
    }, Math.ceil((durationSec + 0.12) * 1000));
  }

  /**
   * Coupe uniquement les stems musicaux internes lorsque la Sidebar joue en mode Streaming YouTube,
   * tout en maintenant `AmbientSfxEngine` (pluie, vent, foule, épées, Qi) actif !
   */
  public setExternalMusicMuted(muted: boolean): void {
    if (this.externalMusicMuted === muted) return;
    this.externalMusicMuted = muted;

    if (!this.audioCtx || !this.musicBusGain) return;
    const now = this.audioCtx.currentTime;
    const target = muted ? EPSILON_GAIN : 1.0;
    this.musicBusGain.gain.cancelScheduledValues(now);
    this.musicBusGain.gain.setValueAtTime(
      Math.max(EPSILON_GAIN, this.musicBusGain.gain.value),
      now,
    );
    this.musicBusGain.gain.exponentialRampToValueAtTime(target, now + 0.35);
    if (muted) {
      this.musicBusGain.gain.setValueAtTime(0, now + 0.37);
    }
  }

  private ensureAudioGraph(): void {
    if (this.audioCtx) return;
    const AudioCtx = globalThis.AudioContext;
    if (!AudioCtx) return;

    const ctx = new AudioCtx();
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = MOOD_PRESETS[this.currentMood].lowpassHz;
    filter.Q.value = 0.85;

    const musicBus = ctx.createGain();
    musicBus.gain.value = this.externalMusicMuted ? 0 : 1.0;
    musicBus.connect(filter);

    const master = ctx.createGain();
    master.gain.value = 0;

    filter.connect(master);
    master.connect(ctx.destination);

    this.audioCtx = ctx;
    this.lowpassFilter = filter;
    this.musicBusGain = musicBus;
    this.masterGain = master;
    this.transportAnchorTime = ctx.currentTime;

    this.sfxEngine.attach(ctx, filter);
    this.lyriaDecks.attach(ctx, filter);

    this.decks = {
      A: this.createEmptyDeck(ctx, musicBus, 'A'),
      B: this.createEmptyDeck(ctx, musicBus, 'B'),
    };
  }

  private createEmptyDeck(
    ctx: AudioContext,
    destination: AudioNode,
    id: DeckId,
  ): LiveDeck {
    const busGain = ctx.createGain();
    busGain.gain.value = 0;
    busGain.connect(destination);

    const initialStems = scaleStemWeights(
      MOOD_PRESETS[this.currentMood].stems,
      this.currentIntensity,
      this.contemplativeMode,
    );

    const stemGains: Record<StemChannel, GainNode> = {
      base: ctx.createGain(),
      tension: ctx.createGain(),
      percussion: ctx.createGain(),
      melody: ctx.createGain(),
    };

    for (const key of STEM_KEYS) {
      stemGains[key].gain.value = initialStems[key];
      stemGains[key].connect(busGain);
    }

    return {
      id,
      packId: this.soundPack,
      mood: this.currentMood,
      targetBusGain: 0,
      stemsWeights: initialStems,
      busGain,
      stemGains,
      sources: {},
    };
  }

  private async hydrateCustomStemsIfAvailable(packId: SoundPackId): Promise<boolean> {
    if (!this.audioCtx || !this.customStemLoader) return false;

    try {
      const customRaw = await this.customStemLoader(packId);
      const customEntries = STEM_KEYS.filter((k) => customRaw[k] !== undefined);
      if (customEntries.length === 0) return false;

      const baseSet = this.stemCache.get(packId) ?? synthesizePackStems(this.audioCtx, packId);
      const updatedSet: StemBufferSet = { ...baseSet };
      let maxCustomDuration = 0;

      for (const key of customEntries) {
        const rawBuf = customRaw[key]!;
        if (typeof this.audioCtx.decodeAudioData === 'function') {
          const decoded = await this.audioCtx.decodeAudioData(rawBuf.slice(0));
          updatedSet[key] = decoded;
          maxCustomDuration = Math.max(maxCustomDuration, decoded.duration);
        }
      }

      if (maxCustomDuration > 0.5) {
        updatedSet.loopDurationSec =
          customRaw.base !== undefined ? updatedSet.base.duration : maxCustomDuration;
      }

      this.stemCache.set(packId, updatedSet);
      return true;
    } catch {
      return false;
    }
  }

  private getOrSynthesizeStems(packId: SoundPackId): StemBufferSet {
    const cached = this.stemCache.get(packId);
    if (cached) return cached;

    const generated = synthesizePackStems(this.audioCtx!, packId);
    this.stemCache.set(packId, generated);
    return generated;
  }

  private stopDeckSources(deckId: DeckId): void {
    const deck = this.decks?.[deckId];
    if (!deck || deckId === this.activeDeckId) return;

    for (const key of STEM_KEYS) {
      const oldSource = deck.sources[key];
      if (oldSource) {
        try {
          oldSource.stop();
          oldSource.disconnect();
        } catch {
          // Déjà arrêté
        }
        delete deck.sources[key];
      }
    }
  }

  private startDeckSources(
    deckId: DeckId,
    packId: SoundPackId,
    mood: SceneMood,
    intensity: number,
    initialBusGain: number,
  ): void {
    if (!this.audioCtx || !this.decks) return;

    const deck = this.decks[deckId];
    const stems = this.getOrSynthesizeStems(packId);
    const now = this.audioCtx.currentTime;

    for (const key of STEM_KEYS) {
      const oldSource = deck.sources[key];
      if (oldSource) {
        try {
          oldSource.stop();
          oldSource.disconnect();
        } catch {
          // Déjà arrêté
        }
      }
    }

    const weights = scaleStemWeights(
      MOOD_PRESETS[mood].stems,
      intensity,
      this.contemplativeMode,
    );
    deck.packId = packId;
    deck.mood = mood;
    deck.stemsWeights = weights;
    deck.targetBusGain = initialBusGain;

    deck.busGain.gain.cancelScheduledValues(now);
    deck.busGain.gain.setValueAtTime(initialBusGain, now);

    const phaseOffset =
      ((now - this.transportAnchorTime) % stems.loopDurationSec + stems.loopDurationSec) %
      stems.loopDurationSec;

    for (const key of STEM_KEYS) {
      deck.stemGains[key].gain.cancelScheduledValues(now);
      deck.stemGains[key].gain.setValueAtTime(weights[key], now);

      const buf = stems[key];
      const source = this.audioCtx.createBufferSource();
      source.buffer = buf;
      source.loop = true;
      source.loopStart = 0;
      source.loopEnd = buf.duration;
      source.connect(deck.stemGains[key]);
      source.start(now, phaseOffset % Math.max(0.1, buf.duration));
      deck.sources[key] = source;
    }
  }

  private rampDeckStems(deck: LiveDeck, targetWeights: StemWeights, durationSec: number): void {
    if (!this.audioCtx) return;
    const now = this.audioCtx.currentTime;
    deck.stemsWeights = targetWeights;

    for (const key of STEM_KEYS) {
      const param = deck.stemGains[key].gain;
      param.cancelScheduledValues(now);
      param.setValueAtTime(param.value, now);
      param.linearRampToValueAtTime(targetWeights[key], now + durationSec);
    }
  }

  private updateLowpassFilter(durationSec: number): void {
    const preset = MOOD_PRESETS[this.currentMood];
    const targetHz = this.muffleOverride ? 780 : preset.lowpassHz;
    this.currentLowpassHz = targetHz;

    if (!this.audioCtx || !this.lowpassFilter) return;
    const now = this.audioCtx.currentTime;
    const freqParam = this.lowpassFilter.frequency;

    freqParam.cancelScheduledValues(now);
    freqParam.setValueAtTime(Math.max(120, freqParam.value), now);
    freqParam.exponentialRampToValueAtTime(Math.max(120, targetHz), now + durationSec);
  }

  private applyMasterEnvelope(active: boolean): void {
    if (!this.audioCtx || !this.masterGain) return;
    const now = this.audioCtx.currentTime;
    const target = active ? Math.max(EPSILON_GAIN, this.masterVolume) : EPSILON_GAIN;

    this.masterGain.gain.cancelScheduledValues(now);
    this.masterGain.gain.setValueAtTime(
      Math.max(EPSILON_GAIN, this.masterGain.gain.value),
      now,
    );
    this.masterGain.gain.exponentialRampToValueAtTime(target, now + 0.25);
    if (!active || this.masterVolume === 0) {
      this.masterGain.gain.setValueAtTime(0, now + 0.27);
    }
  }
}
