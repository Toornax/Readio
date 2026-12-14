import Dexie, { type Table } from 'dexie';
import type {
  ChapterScore,
  CustomStemSummary,
  LyriaTrackMeta,
  SceneMood,
  SoundPackId,
  StemChannel,
  VlmProviderMode,
  YouTubeTrackEntry,
} from '@/shared/protocol';
import { BUILTIN_YOUTUBE_TRACKS, parseYouTubeUrl } from '@/youtube/youtube-presets';

export interface LyriaTrackRecord extends LyriaTrackMeta {
  audioData: ArrayBuffer;
}

export interface CachedChapterScoreRecord {
  /** Clé primaire : URL normalisée du chapitre (sans hash ni paramètres de tracking) */
  chapterKey: string;
  rawUrl: string;
  title: string;
  provider: VlmProviderMode;
  model: string;
  isComplete: boolean;
  analyzedSlices: number;
  totalSlices: number;
  /** Nombre de planches distinctes effectivement analysées (détecte les chapitres lazy-load incomplets) */
  coveredPanelCount?: number;
  /** Plus grand index de planche analysé */
  maxPanelIndex?: number;
  score: ChapterScore;
  updatedAt: number;
}

export interface CustomAudioStemRecord {
  /** Clé primaire : `${packId}:${stemKey}` */
  id: string;
  packId: SoundPackId;
  stemKey: StemChannel;
  fileName: string;
  mimeType: string;
  audioData: ArrayBuffer;
  updatedAt: number;
}

export interface YouTubeLibraryExportPayload {
  schemaVersion: 1;
  exportedAt: string;
  tracks: YouTubeTrackEntry[];
}

const TRACKING_PARAMS = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'fbclid',
  'gclid',
  'ref',
];

const ALL_MOODS: readonly SceneMood[] = [
  'calm',
  'mystery',
  'flashback',
  'tension',
  'combat',
  'triumph',
];

export function normalizeChapterKey(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.hash = '';
    for (const param of TRACKING_PARAMS) {
      parsed.searchParams.delete(param);
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '') || '/';
    const search = parsed.searchParams.toString();
    return `${parsed.origin}${cleanPath}${search ? `?${search}` : ''}`;
  } catch {
    return rawUrl.split('#')[0] ?? rawUrl;
  }
}

export class ManhuaScoreDatabase extends Dexie {
  public chapterScores!: Table<CachedChapterScoreRecord, string>;
  public customStems!: Table<CustomAudioStemRecord, string>;
  public youtubeTracks!: Table<YouTubeTrackEntry, string>;
  public lyriaTracks!: Table<LyriaTrackRecord, string>;

  constructor(dbName = 'ManhuaAdaptiveOstDB') {
    super(dbName);
    this.version(1).stores({
      chapterScores: 'chapterKey, provider, isComplete, updatedAt',
    });
    this.version(2).stores({
      chapterScores: 'chapterKey, provider, isComplete, updatedAt',
      customStems: 'id, packId, stemKey, updatedAt',
    });
    this.version(3).stores({
      chapterScores: 'chapterKey, provider, isComplete, updatedAt',
      customStems: 'id, packId, stemKey, updatedAt',
      youtubeTracks: 'id, packId, [packId+mood], isSelected, addedAt',
    });
    this.version(4).stores({
      chapterScores: 'chapterKey, provider, isComplete, updatedAt',
      customStems: 'id, packId, stemKey, updatedAt',
      youtubeTracks: 'id, packId, [packId+mood], isSelected, addedAt',
      lyriaTracks: 'id, packId, [packId+mood], isSelected, createdAt',
    });
  }

  public async getCachedScore(rawUrl: string): Promise<CachedChapterScoreRecord | undefined> {
    const key = normalizeChapterKey(rawUrl);
    return this.chapterScores.get(key);
  }

  public async saveCachedScore(record: Omit<CachedChapterScoreRecord, 'chapterKey'>): Promise<void> {
    const chapterKey = normalizeChapterKey(record.rawUrl);
    await this.chapterScores.put({
      ...record,
      chapterKey,
    });
  }

  public async deleteCachedScore(rawUrl: string): Promise<void> {
    const key = normalizeChapterKey(rawUrl);
    await this.chapterScores.delete(key);
  }

  public async clearAllScores(): Promise<void> {
    await this.chapterScores.clear();
  }

  public async countScores(): Promise<number> {
    return this.chapterScores.count();
  }

  public async saveCustomStem(params: {
    packId: SoundPackId;
    stemKey: StemChannel;
    fileName: string;
    mimeType: string;
    audioData: ArrayBuffer;
  }): Promise<void> {
    const id = `${params.packId}:${params.stemKey}`;
    await this.customStems.put({
      id,
      ...params,
      updatedAt: Date.now(),
    });
  }

  public async getCustomStemsForPack(
    packId: SoundPackId,
  ): Promise<Partial<Record<StemChannel, CustomAudioStemRecord>>> {
    const rows = await this.customStems.where('packId').equals(packId).toArray();
    const out: Partial<Record<StemChannel, CustomAudioStemRecord>> = {};
    for (const row of rows) {
      out[row.stemKey] = row;
    }
    return out;
  }

  public async deleteCustomStem(packId: SoundPackId, stemKey: StemChannel): Promise<void> {
    await this.customStems.delete(`${packId}:${stemKey}`);
  }

  public async resetPackCustomStems(packId: SoundPackId): Promise<void> {
    await this.customStems.where('packId').equals(packId).delete();
  }

  public async getCustomStemSummary(): Promise<CustomStemSummary> {
    const summary: CustomStemSummary = {
      murim: {},
      dungeon: {},
      thriller: {},
    };
    const rows = await this.customStems.toArray();
    for (const row of rows) {
      summary[row.packId][row.stemKey] = row.fileName;
    }
    return summary;
  }

  // === Bibliothèque persistante d'URLs YouTube par style & émotion ===

  public async ensureBuiltinYouTubeTracks(): Promise<void> {
    const count = await this.youtubeTracks.count();
    if (count > 0) return;
    await this.youtubeTracks.bulkPut(BUILTIN_YOUTUBE_TRACKS);
  }

  public async resetBuiltinYouTubeTracks(): Promise<void> {
    await this.youtubeTracks.clear();
    await this.youtubeTracks.bulkPut(BUILTIN_YOUTUBE_TRACKS);
  }

  public async getYouTubeTracksForPack(
    packId: SoundPackId,
  ): Promise<Record<SceneMood, YouTubeTrackEntry[]>> {
    await this.ensureBuiltinYouTubeTracks();
    const rows = await this.youtubeTracks.where('packId').equals(packId).toArray();
    rows.sort((a, b) => a.addedAt - b.addedAt);

    const grouped: Record<SceneMood, YouTubeTrackEntry[]> = {
      calm: [],
      mystery: [],
      flashback: [],
      tension: [],
      combat: [],
      triumph: [],
    };
    for (const row of rows) {
      grouped[row.mood].push(row);
    }
    return grouped;
  }

  public async getSelectedYouTubeTrack(
    packId: SoundPackId,
    mood: SceneMood,
    excludeIds?: ReadonlySet<string>,
  ): Promise<YouTubeTrackEntry | null> {
    await this.ensureBuiltinYouTubeTracks();
    const candidates = await this.youtubeTracks
      .where('[packId+mood]')
      .equals([packId, mood])
      .toArray();

    const available = excludeIds
      ? candidates.filter((c) => !excludeIds.has(c.id))
      : candidates;

    if (available.length === 0) return null;
    return available.find((c) => c.isSelected) ?? available[0]!;
  }

  public async addAndSelectYouTubeTrack(params: {
    packId: SoundPackId;
    mood: SceneMood;
    rawUrl: string;
    title?: string;
    author?: string;
  }): Promise<YouTubeTrackEntry> {
    const parsed = parseYouTubeUrl(params.rawUrl);
    if (!parsed) {
      throw new Error('URL YouTube non reconnue');
    }

    await this.ensureBuiltinYouTubeTracks();
    const keyPart = parsed.videoId ?? parsed.playlistId ?? String(Date.now());
    const id = `${params.packId}:${params.mood}:${keyPart}`;

    const entry: YouTubeTrackEntry = {
      id,
      packId: params.packId,
      mood: params.mood,
      title:
        params.title?.trim() ||
        (parsed.videoId ? `YouTube (${parsed.videoId})` : `Playlist (${parsed.playlistId})`),
      author: params.author?.trim() || 'Personnalisé',
      url: parsed.canonicalUrl,
      videoId: parsed.videoId,
      playlistId: parsed.playlistId,
      startSec: parsed.startSec,
      isSelected: true,
      isBuiltin: false,
      addedAt: Date.now(),
    };

    await this.transaction('rw', this.youtubeTracks, async () => {
      const siblings = await this.youtubeTracks
        .where('[packId+mood]')
        .equals([params.packId, params.mood])
        .toArray();
      for (const sib of siblings) {
        if (sib.isSelected && sib.id !== id) {
          await this.youtubeTracks.update(sib.id, { isSelected: false });
        }
      }
      await this.youtubeTracks.put(entry);
    });

    return entry;
  }

  public async selectYouTubeTrack(trackId: string): Promise<void> {
    const target = await this.youtubeTracks.get(trackId);
    if (!target) return;

    await this.transaction('rw', this.youtubeTracks, async () => {
      const siblings = await this.youtubeTracks
        .where('[packId+mood]')
        .equals([target.packId, target.mood])
        .toArray();
      for (const sib of siblings) {
        await this.youtubeTracks.update(sib.id, { isSelected: sib.id === trackId });
      }
    });
  }

  public async deleteYouTubeTrack(trackId: string): Promise<void> {
    const target = await this.youtubeTracks.get(trackId);
    if (!target) return;

    await this.transaction('rw', this.youtubeTracks, async () => {
      await this.youtubeTracks.delete(trackId);
      if (target.isSelected) {
        const remaining = await this.youtubeTracks
          .where('[packId+mood]')
          .equals([target.packId, target.mood])
          .toArray();
        if (remaining.length > 0) {
          await this.youtubeTracks.update(remaining[0]!.id, { isSelected: true });
        }
      }
    });
  }

  public async exportYouTubeLibraryJson(): Promise<string> {
    await this.ensureBuiltinYouTubeTracks();
    const tracks = await this.youtubeTracks.toArray();
    tracks.sort((a, b) => a.id.localeCompare(b.id));
    const payload: YouTubeLibraryExportPayload = {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      tracks,
    };
    return JSON.stringify(payload, null, 2);
  }

  public async importYouTubeLibraryJson(rawJson: string): Promise<number> {
    const parsed = JSON.parse(rawJson) as Partial<YouTubeLibraryExportPayload>;
    if (!Array.isArray(parsed.tracks)) {
      throw new Error('Fichier JSON invalide : propriété "tracks" manquante');
    }

    const validPacks = new Set<SoundPackId>(['murim', 'dungeon', 'thriller']);
    const validMoods = new Set<SceneMood>(ALL_MOODS);
    const sanitized: YouTubeTrackEntry[] = [];

    for (const item of parsed.tracks) {
      if (!item || typeof item !== 'object') continue;
      if (!validPacks.has(item.packId) || !validMoods.has(item.mood)) continue;
      const yt = parseYouTubeUrl(item.url || item.videoId || '');
      if (!yt) continue;

      const keyPart = yt.videoId ?? yt.playlistId!;
      sanitized.push({
        id: `${item.packId}:${item.mood}:${keyPart}`,
        packId: item.packId,
        mood: item.mood,
        title: String(item.title || `YouTube (${keyPart})`).slice(0, 120),
        author: String(item.author || 'Importé').slice(0, 80),
        url: yt.canonicalUrl,
        videoId: yt.videoId,
        playlistId: yt.playlistId,
        startSec: typeof item.startSec === 'number' ? Math.max(0, item.startSec) : yt.startSec,
        isSelected: Boolean(item.isSelected),
        isBuiltin: Boolean(item.isBuiltin),
        addedAt: typeof item.addedAt === 'number' ? item.addedAt : Date.now(),
      });
    }

    if (sanitized.length === 0) {
      throw new Error('Aucune piste YouTube valide trouvée dans le JSON');
    }

    await this.transaction('rw', this.youtubeTracks, async () => {
      await this.youtubeTracks.bulkPut(sanitized);
    });

    return sanitized.length;
  }

  // === Bibliothèque persistante de pistes générées par Lyria 3.5 / Lyria 3 Clip ===

  public async saveAndSelectLyriaTrack(params: {
    id?: string;
    packId: SoundPackId;
    mood: SceneMood;
    title: string;
    prompt: string;
    model: string;
    mimeType: string;
    audioData: ArrayBuffer;
    usedSceneImage: boolean;
  }): Promise<LyriaTrackRecord> {
    const now = Date.now();
    const id =
      params.id ??
      `lyria:${params.packId}:${params.mood}:${now}:${Math.random().toString(36).slice(2, 6)}`;

    const record: LyriaTrackRecord = {
      id,
      packId: params.packId,
      mood: params.mood,
      title: params.title.trim().slice(0, 120) || `Lyria — ${params.packId} (${params.mood})`,
      prompt: params.prompt,
      model: params.model,
      mimeType: params.mimeType || 'audio/mpeg',
      byteLength: params.audioData.byteLength,
      audioData: params.audioData,
      usedSceneImage: params.usedSceneImage,
      isSelected: true,
      createdAt: now,
    };

    await this.transaction('rw', this.lyriaTracks, async () => {
      const siblings = await this.lyriaTracks
        .where('[packId+mood]')
        .equals([params.packId, params.mood])
        .toArray();
      for (const sib of siblings) {
        if (sib.isSelected && sib.id !== id) {
          await this.lyriaTracks.update(sib.id, { isSelected: false });
        }
      }
      await this.lyriaTracks.put(record);
    });

    return record;
  }

  public async getSelectedLyriaTrack(
    packId: SoundPackId,
    mood: SceneMood,
  ): Promise<LyriaTrackRecord | null> {
    const candidates = await this.lyriaTracks
      .where('[packId+mood]')
      .equals([packId, mood])
      .toArray();
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => b.createdAt - a.createdAt);
    return candidates.find((c) => c.isSelected) ?? candidates[0]!;
  }

  public async getLyriaTrackById(trackId: string): Promise<LyriaTrackRecord | undefined> {
    return this.lyriaTracks.get(trackId);
  }

  public async getLyriaTrackMetasForPack(
    packId: SoundPackId,
  ): Promise<Record<SceneMood, LyriaTrackMeta[]>> {
    const rows = await this.lyriaTracks.where('packId').equals(packId).toArray();
    rows.sort((a, b) => b.createdAt - a.createdAt);

    const grouped: Record<SceneMood, LyriaTrackMeta[]> = {
      calm: [],
      mystery: [],
      flashback: [],
      tension: [],
      combat: [],
      triumph: [],
    };
    for (const row of rows) {
      const { audioData: _omitted, ...meta } = row;
      grouped[row.mood].push(meta);
    }
    return grouped;
  }

  public async selectLyriaTrack(trackId: string): Promise<void> {
    const target = await this.lyriaTracks.get(trackId);
    if (!target) return;

    await this.transaction('rw', this.lyriaTracks, async () => {
      const siblings = await this.lyriaTracks
        .where('[packId+mood]')
        .equals([target.packId, target.mood])
        .toArray();
      for (const sib of siblings) {
        await this.lyriaTracks.update(sib.id, { isSelected: sib.id === trackId });
      }
    });
  }

  public async deleteLyriaTrack(trackId: string): Promise<void> {
    const target = await this.lyriaTracks.get(trackId);
    if (!target) return;

    await this.transaction('rw', this.lyriaTracks, async () => {
      await this.lyriaTracks.delete(trackId);
      if (target.isSelected) {
        const remaining = await this.lyriaTracks
          .where('[packId+mood]')
          .equals([target.packId, target.mood])
          .toArray();
        if (remaining.length > 0) {
          remaining.sort((a, b) => b.createdAt - a.createdAt);
          await this.lyriaTracks.update(remaining[0]!.id, { isSelected: true });
        }
      }
    });
  }

  public async getLyriaCacheStats(
    packId: SoundPackId,
  ): Promise<{ cachedMoodsForPack: number; totalTracks: number }> {
    const [totalTracks, packRows] = await Promise.all([
      this.lyriaTracks.count(),
      this.lyriaTracks.where('packId').equals(packId).toArray(),
    ]);
    const moods = new Set<SceneMood>(packRows.map((r) => r.mood));
    return {
      cachedMoodsForPack: moods.size,
      totalTracks,
    };
  }
}

export const scoreDb = new ManhuaScoreDatabase();
