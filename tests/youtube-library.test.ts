import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LYRIA_SETTINGS,
  DEFAULT_VLM_SETTINGS,
  type OrchestratorSnapshot,
  type SceneMood,
  type SoundPackId,
} from '@/shared/protocol';
import { ManhuaScoreDatabase } from '@/storage/score-db';
import { YouTubeDualDeckPlayer } from '@/youtube/youtube-dual-player';
import {
  BUILTIN_YOUTUBE_TRACKS,
  buildYouTubeEmbedUrl,
  parseYouTubeUrl,
  verifyYouTubeTrackOembed,
} from '@/youtube/youtube-presets';

afterEach(() => {
  vi.restoreAllMocks();
});

function makeSnapshot(overrides: Partial<OrchestratorSnapshot>): OrchestratorSnapshot {
  return {
    audioState: 'running',
    audioSourceMode: 'youtube',
    youtubeSidebarReady: true,
    youtubeLibraryVersion: 0,
    lyriaSettings: DEFAULT_LYRIA_SETTINGS,
    lyriaStatus: {
      phase: 'idle',
      activeTrackId: null,
      activeTrackTitle: null,
      activeDeck: 'A',
      generatingKey: null,
      batchProgress: null,
      cachedMoodsForActivePack: 0,
      totalCachedTracks: 0,
      message: 'OK',
    },
    lyriaLibraryVersion: 0,
    isPlaying: true,
    masterVolume: 0.8,
    sfxVolume: 0.65,
    soundPack: 'murim',
    activeDeck: 'A',
    decks: {
      A: { id: 'A', packId: 'murim', mood: 'calm', gain: 1, stems: { base: 0.8, tension: 0.1, percussion: 0, melody: 0.6 } },
      B: { id: 'B', packId: 'murim', mood: 'calm', gain: 0, stems: { base: 0.8, tension: 0.1, percussion: 0, melody: 0.6 } },
    },
    currentMood: 'calm',
    candidateMood: null,
    candidateDwellMs: 0,
    requiredDwellMs: 2000,
    isFastScrolling: false,
    isContemplativeReading: false,
    manualMoodOverride: null,
    activeAmbient: 'wind',
    manualAmbientOverride: null,
    lastTriggeredSfx: null,
    muffleOverride: false,
    lowpassHz: 18000,
    cachedPackCountInMemory: 1,
    customStemSummary: { murim: {}, dungeon: {}, thriller: {} },
    activeChapter: null,
    position: null,
    connectedReaderTabs: 1,
    vlmSettings: DEFAULT_VLM_SETTINGS,
    visionStatus: {
      mode: 'static',
      phase: 'idle',
      message: 'OK',
      analyzedSlices: 0,
      totalSlices: 0,
      cachedScoresCount: 0,
      lastConnectionCheck: null,
    },
    ...overrides,
  };
}

describe('Streaming YouTube — Parsing URLs, oEmbed, Bibliothèque Dexie par Style & Double Platine', () => {
  it('analyse tous les formats de liens YouTube (watch, youtu.be, music, timestamps, playlists, IDs)', () => {
    const shortWithTime = parseYouTubeUrl('https://youtu.be/rJli7EJ5-X8?t=1m30s');
    expect(shortWithTime?.videoId).toBe('rJli7EJ5-X8');
    expect(shortWithTime?.startSec).toBe(90);

    const embedUrl = buildYouTubeEmbedUrl({
      videoId: 'rJli7EJ5-X8',
      playlistId: null,
      startSec: 90,
    });
    expect(embedUrl).toContain('https://www.youtube-nocookie.com/embed/rJli7EJ5-X8?');
    expect(embedUrl).toContain('enablejsapi=1');
    expect(embedUrl).toContain('playlist=rJli7EJ5-X8');
    expect(embedUrl).toContain('start=90');

    const playlist = parseYouTubeUrl('https://www.youtube.com/playlist?list=PL1234567890ABCDEF');
    expect(playlist?.videoId).toBeNull();
    expect(playlist?.playlistId).toBe('PL1234567890ABCDEF');

    expect(parseYouTubeUrl('https://evil.example.com/watch?v=rJli7EJ5-X8')).toBeNull();
  });

  it('détecte via oEmbed les vidéos non intégrables (HTTP 401 -> embed_disabled)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request) => {
        if (String(url).includes('BLOCKED1234')) {
          return new Response('Unauthorized', { status: 401 });
        }
        return new Response(
          JSON.stringify({ title: 'Guqin Serenity', author_name: 'Murim Studio' }),
          { status: 200 },
        );
      }),
    );

    const blocked = await verifyYouTubeTrackOembed('https://www.youtube.com/watch?v=BLOCKED1234');
    expect(blocked.ok).toBe(false);
    expect(blocked.reason).toBe('embed_disabled');

    const valid = await verifyYouTubeTrackOembed('https://www.youtube.com/watch?v=_yZHEzG8Gsg');
    expect(valid.ok).toBe(true);
    expect(valid.title).toBe('Guqin Serenity');
  });

  it('couvre les 3 styles × 6 émotions par défaut et supporte ajout, sélection, repli et export/import JSON', async () => {
    const db = new ManhuaScoreDatabase(`TestYtLib_${Date.now()}`);
    expect(BUILTIN_YOUTUBE_TRACKS.length).toBeGreaterThanOrEqual(27);

    const packs: SoundPackId[] = ['murim', 'dungeon', 'thriller'];
    const moods: SceneMood[] = ['calm', 'mystery', 'flashback', 'tension', 'combat', 'triumph'];

    for (const pack of packs) {
      for (const mood of moods) {
        const active = await db.getSelectedYouTubeTrack(pack, mood);
        expect(active).not.toBeNull();
      }
    }

    // Ajout d'une nouvelle URL personnalisée sur Murim / Combat
    const added = await db.addAndSelectYouTubeTrack({
      packId: 'murim',
      mood: 'combat',
      rawUrl: 'https://youtu.be/dQw4w9WgXcQ?t=15',
      title: 'Mon OST Murim Boss',
      author: 'Ma Chaîne',
    });
    expect(added.isSelected).toBe(true);
    expect(added.startSec).toBe(15);

    const currentSelected = await db.getSelectedYouTubeTrack('murim', 'combat');
    expect(currentSelected?.id).toBe(added.id);

    // Repli automatique si la piste personnalisée échoue à l'intégration
    const fallback = await db.getSelectedYouTubeTrack(
      'murim',
      'combat',
      new Set([added.id]),
    );
    expect(fallback).not.toBeNull();
    expect(fallback?.id).not.toBe(added.id);

    // Export puis ré-import JSON dans une nouvelle base vierge
    const exportedJson = await db.exportYouTubeLibraryJson();
    const db2 = new ManhuaScoreDatabase(`TestYtLibImport_${Date.now()}`);
    const importedCount = await db2.importYouTubeLibraryJson(exportedJson);
    expect(importedCount).toBeGreaterThanOrEqual(28);

    const importedSelected = await db2.getSelectedYouTubeTrack('murim', 'combat');
    expect(importedSelected?.title).toBe('Mon OST Murim Boss');

    await db.delete();
    await db2.delete();
  });

  it('alterne les iframes YT Deck A <-> YT Deck B lors d’un changement d’émotion', async () => {
    const db = new ManhuaScoreDatabase(`TestYtPlayer_${Date.now()}`);
    const stage = document.createElement('div');
    document.body.appendChild(stage);

    const activeChanges: Array<{ id: string | undefined; deck: string }> = [];
    const player = new YouTubeDualDeckPlayer({
      container: stage,
      db,
      callbacks: {
        onStatusText: () => {},
        onActiveTrackChanged: (track, deck) => {
          activeChanges.push({ id: track?.id, deck });
        },
      },
    });

    // 1. Démarrage en Murim / Calm -> charge Platine YT A
    await player.syncWithSnapshot(makeSnapshot({ soundPack: 'murim', currentMood: 'calm' }));
    const frames = stage.querySelectorAll('iframe');
    expect(frames).toHaveLength(2);
    expect(activeChanges[0]?.deck).toBe('A');
    expect(frames[0]?.src).toContain('youtube-nocookie.com/embed/_yZHEzG8Gsg');

    // 2. Transition vers Murim / Combat -> bascule sur Platine YT B en fondu croisé
    await player.syncWithSnapshot(makeSnapshot({ soundPack: 'murim', currentMood: 'combat' }));
    expect(activeChanges[1]?.deck).toBe('B');
    expect(frames[1]?.src).toContain('youtube-nocookie.com/embed/rJli7EJ5-X8');

    // 3. Retour en mode Web Audio -> décharge les iframes YouTube (about:blank)
    await player.syncWithSnapshot(makeSnapshot({ audioSourceMode: 'webaudio' }));
    expect(frames[0]?.src).toBe('about:blank');
    expect(frames[1]?.src).toBe('about:blank');

    player.dispose();
    await db.delete();
  });
});
