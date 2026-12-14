export const PORT_READER = 'manhua-ost:reader';
export const PORT_CONTROL = 'manhua-ost:control';

export type SoundPackId = 'murim' | 'dungeon' | 'thriller';

export type SceneMood =
  | 'calm'
  | 'mystery'
  | 'tension'
  | 'combat'
  | 'flashback'
  | 'triumph';

export type DeckId = 'A' | 'B';

export interface StemWeights {
  /** Nappe harmonique de fond (toujours présente à divers niveaux) */
  base: number;
  /** Basse pulsée / drone de tension */
  tension: number;
  /** Percussions synchronisées (Taiko / industriel / battements) */
  percussion: number;
  /** Mélodie / harmoniques cristallines ou mystérieuses */
  melody: number;
}

export interface MoodPreset {
  id: SceneMood;
  label: string;
  color: string;
  stems: StemWeights;
  /** Fréquence de coupure du BiquadFilterNode passe-bas (Hz) */
  lowpassHz: number;
  /** Durée par défaut du fondu exponentiel (secondes) */
  defaultCrossfadeSec: number;
}

export const MOOD_PRESETS: Record<SceneMood, MoodPreset> = {
  calm: {
    id: 'calm',
    label: 'Sérénité / Dialogue',
    color: '#34d399',
    stems: { base: 0.85, tension: 0.05, percussion: 0.0, melody: 0.65 },
    lowpassHz: 18000,
    defaultCrossfadeSec: 2.4,
  },
  mystery: {
    id: 'mystery',
    label: 'Mystère / Exploration',
    color: '#818cf8',
    stems: { base: 0.7, tension: 0.4, percussion: 0.08, melody: 0.85 },
    lowpassHz: 14000,
    defaultCrossfadeSec: 2.2,
  },
  tension: {
    id: 'tension',
    label: 'Tension / Menace',
    color: '#fb923c',
    stems: { base: 0.55, tension: 0.95, percussion: 0.35, melody: 0.25 },
    lowpassHz: 16000,
    defaultCrossfadeSec: 1.6,
  },
  combat: {
    id: 'combat',
    label: 'Combat / Action',
    color: '#f43f5e',
    stems: { base: 0.75, tension: 0.9, percussion: 1.0, melody: 0.7 },
    lowpassHz: 20000,
    defaultCrossfadeSec: 1.1,
  },
  flashback: {
    id: 'flashback',
    label: 'Flashback / Souvenir',
    color: '#c084fc',
    stems: { base: 0.8, tension: 0.15, percussion: 0.0, melody: 0.75 },
    lowpassHz: 920,
    defaultCrossfadeSec: 2.5,
  },
  triumph: {
    id: 'triumph',
    label: 'Percée / Triomphe',
    color: '#fbbf24',
    stems: { base: 0.95, tension: 0.3, percussion: 0.65, melody: 1.0 },
    lowpassHz: 20000,
    defaultCrossfadeSec: 1.8,
  },
};

export interface SoundPackMeta {
  id: SoundPackId;
  name: string;
  subtitle: string;
  bpm: number;
}

export const SOUND_PACKS: Record<SoundPackId, SoundPackMeta> = {
  murim: {
    id: 'murim',
    name: 'Murim / Xianxia',
    subtitle: 'Guqin pentatonique, drone bambou & tambours Taiko',
    bpm: 96,
  },
  dungeon: {
    id: 'dungeon',
    name: 'Système / Donjon',
    subtitle: 'Arpèges synthé sombres, sub-bass & percussions',
    bpm: 112,
  },
  thriller: {
    id: 'thriller',
    name: 'Thriller / Occulte',
    subtitle: 'Cordes dissonantes, pulsation cardiaque & métal',
    bpm: 84,
  },
};

/**
 * Position exacte insensible au lazy-loading :
 * { imageIndex, heightRatio } représente la planche N à X% de sa hauteur.
 */
export interface ReadingPosition {
  imageIndex: number;
  heightRatio: number;
  totalImages: number;
  loadedImages: number;
  scrollVelocityPxPerSec: number;
  progressRatio: number;
  timestamp: number;
}

export type StemChannel = 'base' | 'tension' | 'percussion' | 'melody';

export type AmbientLoopId = 'none' | 'rain' | 'wind' | 'crowd';

export type SfxEventId =
  | 'sword_clash'
  | 'qi_surge'
  | 'system_chime'
  | 'heartbeat_thud';

export const AMBIENT_LABELS: Record<AmbientLoopId, string> = {
  none: 'Aucune',
  rain: '🌧 Pluie',
  wind: '🍃 Vent des cimes',
  crowd: '👥 Foule / Secte',
};

export const SFX_LABELS: Record<SfxEventId, string> = {
  sword_clash: '⚔ Épées',
  qi_surge: '⚡ Explosion Qi',
  system_chime: '💠 Système RPG',
  heartbeat_thud: '💓 Pulsation',
};

export interface ScoreCue {
  id: string;
  label: string;
  mood: SceneMood;
  /** Index de planche de début (inclusif) */
  startImage: number;
  /** Ratio [0..1] dans la planche de début */
  startRatio: number;
  /** Index de planche de fin (inclusif) */
  endImage: number;
  /** Ratio [0..1] dans la planche de fin */
  endRatio: number;
  /** Intensité [0.3..1.0] modulant la dynamique des stems */
  intensity: number;
  /** Durée personnalisée du fondu exponentiel */
  crossfadeSec?: number;
  /** Boucle d'ambiance environnementale contextuelle */
  ambient?: AmbientLoopId;
  /** Bruitage ponctuel à l'entrée de la scène */
  sfx?: SfxEventId;
}

export interface ChapterScore {
  id: string;
  title: string;
  urlPattern: string;
  recommendedPack: SoundPackId;
  cues: ScoreCue[];
}

export type VlmProviderMode = 'static' | 'gemini' | 'ollama';

export type OllamaApiFormat = 'ollama-native' | 'openai-compat';

export interface VlmSettings {
  mode: VlmProviderMode;
  geminiApiKey: string;
  geminiModel: string;
  ollamaBaseUrl: string;
  ollamaModel: string;
  ollamaFormat: OllamaApiFormat;
  prefetchNextChapter: boolean;
}

export const GEMINI_RECOMMENDED_MODELS = [
  {
    id: 'gemini-4-hydrogen',
    shortLabel: 'Hydrogen (Recommandé)',
    description: 'Gemini 4 Hydrogen — Rapide, multimodal 1M, niveau gratuit & payant AI Studio',
  },
  {
    id: 'gemini-3.5-flash-lite',
    shortLabel: '3.5 Flash-Lite',
    description: 'Gemini 3.5 Flash-Lite — Ultra-économique pour gros volumes de chapitres',
  },
  {
    id: 'gemini-3.8-flash',
    shortLabel: '3.8 Flash',
    description: 'Gemini 3.8 Flash — Génération précédente Flash',
  },
] as const;

const DEPRECATED_GEMINI_MODELS = new Set([
  'gemini-2.5-flash',
  'gemini-2.5-flash-preview',
  'gemini-2.0-flash',
  'gemini-1.5-flash',
]);

export function migrateDeprecatedGeminiModel(rawModel: string | undefined | null): string {
  const trimmed = (rawModel ?? '').trim();
  if (!trimmed || DEPRECATED_GEMINI_MODELS.has(trimmed.toLowerCase())) {
    return 'gemini-4-hydrogen';
  }
  return trimmed;
}

export const DEFAULT_VLM_SETTINGS: VlmSettings = {
  mode: 'static',
  geminiApiKey: '',
  geminiModel: 'gemini-4-hydrogen',
  ollamaBaseUrl: 'http://127.0.0.1:11434',
  ollamaModel: 'qwen2.5vl:7b',
  ollamaFormat: 'ollama-native',
  prefetchNextChapter: true,
};

export interface PanelImageDescriptor {
  index: number;
  url: string;
}

export interface VisionStatusSnapshot {
  mode: VlmProviderMode;
  phase:
    | 'idle'
    | 'cache-hit'
    | 'slicing'
    | 'fast-start'
    | 'background-batches'
    | 'prefetching-next'
    | 'ready'
    | 'error';
  message: string;
  analyzedSlices: number;
  totalSlices: number;
  cachedScoresCount: number;
  lastConnectionCheck: {
    ok: boolean;
    detail: string;
    models?: string[];
  } | null;
}

export type ReaderToBgMessage =
  | {
      type: 'CHAPTER_HELLO';
      url: string;
      title: string;
      totalImages: number;
      loadedImages: number;
    }
  | {
      type: 'CHAPTER_PANELS_MANIFEST';
      url: string;
      title: string;
      refererUrl: string;
      panels: PanelImageDescriptor[];
    }
  | {
      type: 'READING_POSITION';
      url: string;
      position: ReadingPosition;
    }
  | {
      type: 'NEXT_CHAPTER_PREFETCH_HINT';
      currentUrl: string;
      nextChapterUrl: string;
      nextChapterTitle: string;
    };

export type AudioSourceMode = 'webaudio' | 'youtube' | 'lyria';

export const LYRIA_RECOMMENDED_MODELS = [
  {
    id: 'lyria-3-clip-preview',
    shortLabel: 'Lyria 3 Clip (30 s)',
    description: 'Lyria 3 Clip — Boucle OST 30 s rapide (48 kHz stéréo, idéal pour transitions)',
  },
  {
    id: 'lyria-3.5',
    shortLabel: 'Lyria 3.5 (Complet)',
    description: 'Lyria 3.5 — Morceau complet ~2 min studio (44.1 kHz stéréo)',
  },
] as const;

export type LyriaPromptKey = `${SoundPackId}:${SceneMood}`;

export interface LyriaSettings {
  model: string;
  autoGenerateMissing: boolean;
  useSceneImage: boolean;
  instrumentalOnly: boolean;
  customPrompts: Partial<Record<LyriaPromptKey, string>>;
}

export const DEFAULT_LYRIA_SETTINGS: LyriaSettings = {
  model: 'lyria-3-clip-preview',
  autoGenerateMissing: true,
  useSceneImage: true,
  instrumentalOnly: true,
  customPrompts: {},
};

export interface LyriaTrackMeta {
  id: string;
  packId: SoundPackId;
  mood: SceneMood;
  title: string;
  prompt: string;
  model: string;
  mimeType: string;
  byteLength: number;
  usedSceneImage: boolean;
  isSelected: boolean;
  createdAt: number;
}

export interface LyriaStatusSnapshot {
  phase: 'idle' | 'generating' | 'playing' | 'fallback-bridge' | 'error';
  activeTrackId: string | null;
  activeTrackTitle: string | null;
  activeDeck: DeckId;
  generatingKey: LyriaPromptKey | null;
  batchProgress: { done: number; total: number } | null;
  cachedMoodsForActivePack: number;
  totalCachedTracks: number;
  message: string;
}

export interface YouTubeTrackEntry {
  id: string;
  packId: SoundPackId;
  mood: SceneMood;
  title: string;
  author: string;
  url: string;
  videoId: string | null;
  playlistId: string | null;
  startSec: number;
  isSelected: boolean;
  isBuiltin: boolean;
  addedAt: number;
}

export type ControlToBgMessage =
  | { type: 'GET_STATE' }
  | { type: 'UNLOCK_AND_START' }
  | { type: 'TOGGLE_PLAYBACK' }
  | { type: 'SET_AUDIO_SOURCE_MODE'; mode: AudioSourceMode }
  | { type: 'YOUTUBE_HOST_ACTIVE'; active: boolean }
  | { type: 'NOTIFY_YOUTUBE_LIBRARY_CHANGED' }
  | { type: 'UPDATE_LYRIA_SETTINGS'; settings: Partial<LyriaSettings> }
  | {
      type: 'LYRIA_GENERATE_MOOD';
      packId?: SoundPackId;
      mood?: SceneMood;
      customPrompt?: string;
    }
  | { type: 'LYRIA_PREGENERATE_PACK'; packId?: SoundPackId }
  | { type: 'LYRIA_CANCEL_GENERATION' }
  | { type: 'NOTIFY_LYRIA_LIBRARY_CHANGED' }
  | { type: 'SET_MASTER_VOLUME'; volume: number }
  | { type: 'SET_SFX_VOLUME'; volume: number }
  | { type: 'SET_SOUND_PACK'; packId: SoundPackId }
  | { type: 'SET_MANUAL_MOOD'; mood: SceneMood | null }
  | { type: 'SET_MANUAL_AMBIENT'; ambient: AmbientLoopId | null }
  | { type: 'TRIGGER_SFX_PREVIEW'; sfx: SfxEventId }
  | { type: 'SET_MUFFLE_OVERRIDE'; muffled: boolean }
  | { type: 'UPDATE_VLM_SETTINGS'; settings: Partial<VlmSettings> }
  | { type: 'TEST_VLM_CONNECTION' }
  | { type: 'REANALYZE_ACTIVE_CHAPTER' }
  | { type: 'CLEAR_SCORE_CACHE' }
  | { type: 'NOTIFY_CUSTOM_STEM_CHANGED'; packId: SoundPackId };

export interface DeckSnapshot {
  id: DeckId;
  packId: SoundPackId;
  mood: SceneMood;
  gain: number;
  stems: StemWeights;
}

export type CustomStemSummary = Record<
  SoundPackId,
  Partial<Record<StemChannel, string>>
>;

export interface OrchestratorSnapshot {
  audioState: 'uninitialized' | 'suspended' | 'running';
  audioSourceMode: AudioSourceMode;
  youtubeSidebarReady: boolean;
  youtubeLibraryVersion: number;
  lyriaSettings: LyriaSettings;
  lyriaStatus: LyriaStatusSnapshot;
  lyriaLibraryVersion: number;
  isPlaying: boolean;
  masterVolume: number;
  sfxVolume: number;
  soundPack: SoundPackId;
  activeDeck: DeckId;
  decks: {
    A: DeckSnapshot;
    B: DeckSnapshot;
  };
  currentMood: SceneMood;
  candidateMood: SceneMood | null;
  candidateDwellMs: number;
  requiredDwellMs: number;
  isFastScrolling: boolean;
  isContemplativeReading: boolean;
  manualMoodOverride: SceneMood | null;
  activeAmbient: AmbientLoopId;
  manualAmbientOverride: AmbientLoopId | null;
  lastTriggeredSfx: { id: SfxEventId; atMs: number } | null;
  muffleOverride: boolean;
  lowpassHz: number;
  cachedPackCountInMemory: number;
  customStemSummary: CustomStemSummary;
  activeChapter: {
    url: string;
    title: string;
    scoreId: string;
    scoreTitle: string;
    activeCueLabel: string;
    nextChapterHintUrl: string | null;
    chapterTransitionsCount: number;
  } | null;
  position: ReadingPosition | null;
  connectedReaderTabs: number;
  vlmSettings: VlmSettings;
  visionStatus: VisionStatusSnapshot;
}

export type BgToControlMessage = {
  type: 'STATE_SNAPSHOT';
  state: OrchestratorSnapshot;
};

declare global {
  interface Window {
    __manhuaOstUnlockAudio?: () => Promise<boolean>;
  }
}
