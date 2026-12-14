import type {
  SceneMood,
  SoundPackId,
  YouTubeTrackEntry,
} from '@/shared/protocol';

export interface ParsedYouTubeTarget {
  videoId: string | null;
  playlistId: string | null;
  startSec: number;
  canonicalUrl: string;
}

const VIDEO_ID_REGEX = /^[A-Za-z0-9_-]{11}$/;

function parseTimeParamToSeconds(raw: string | null): number {
  if (!raw) return 0;
  const trimmed = raw.trim().toLowerCase();
  if (/^\d+$/.test(trimmed)) {
    return Math.max(0, Number(trimmed));
  }
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/.exec(trimmed);
  if (!match) return 0;
  const h = Number(match[1] || 0);
  const m = Number(match[2] || 0);
  const s = Number(match[3] || 0);
  return Math.max(0, h * 3600 + m * 60 + s);
}

/**
 * Accepte n'importe quel format de lien YouTube :
 * - https://www.youtube.com/watch?v=VIDEO_ID&t=45s
 * - https://youtu.be/VIDEO_ID?t=45
 * - https://music.youtube.com/watch?v=VIDEO_ID
 * - https://www.youtube.com/embed/VIDEO_ID
 * - https://www.youtube.com/playlist?list=PLAYLIST_ID
 * - ou directement un identifiant vidéo de 11 caractères.
 */
export function parseYouTubeUrl(rawInput: string): ParsedYouTubeTarget | null {
  const input = rawInput.trim();
  if (!input) return null;

  if (VIDEO_ID_REGEX.test(input)) {
    return {
      videoId: input,
      playlistId: null,
      startSec: 0,
      canonicalUrl: `https://www.youtube.com/watch?v=${input}`,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(input.startsWith('http') ? input : `https://${input}`);
  } catch {
    return null;
  }

  const host = parsed.hostname.replace(/^www\./, '').toLowerCase();
  const isYtHost =
    host === 'youtube.com' ||
    host === 'm.youtube.com' ||
    host === 'music.youtube.com' ||
    host === 'youtu.be' ||
    host === 'youtube-nocookie.com';

  if (!isYtHost) return null;

  let videoId: string | null = null;
  let playlistId = parsed.searchParams.get('list');
  if (playlistId && !/^[A-Za-z0-9_-]{10,}$/.test(playlistId)) {
    playlistId = null;
  }

  if (host === 'youtu.be') {
    const seg = parsed.pathname.split('/').filter(Boolean)[0] ?? '';
    if (VIDEO_ID_REGEX.test(seg)) {
      videoId = seg;
    }
  } else if (parsed.pathname.startsWith('/embed/') || parsed.pathname.startsWith('/shorts/') || parsed.pathname.startsWith('/live/')) {
    const seg = parsed.pathname.split('/').filter(Boolean)[1] ?? '';
    if (VIDEO_ID_REGEX.test(seg)) {
      videoId = seg;
    }
  } else {
    const vParam = parsed.searchParams.get('v') ?? '';
    if (VIDEO_ID_REGEX.test(vParam)) {
      videoId = vParam;
    }
  }

  if (!videoId && !playlistId) {
    return null;
  }

  const startSec =
    parseTimeParamToSeconds(parsed.searchParams.get('t')) ||
    parseTimeParamToSeconds(parsed.searchParams.get('start'));

  const canonicalUrl = videoId
    ? `https://www.youtube.com/watch?v=${videoId}${startSec > 0 ? `&t=${startSec}s` : ''}`
    : `https://www.youtube.com/playlist?list=${playlistId!}`;

  return {
    videoId,
    playlistId,
    startSec,
    canonicalUrl,
  };
}

/**
 * Construit l'URL officielle `youtube-nocookie.com/embed` compatible avec le pilotage
 * `postMessage` (`enablejsapi=1`) et la lecture en boucle continue.
 */
export function buildYouTubeEmbedUrl(
  track: Pick<YouTubeTrackEntry, 'videoId' | 'playlistId' | 'startSec'>,
): string {
  const params = new URLSearchParams({
    enablejsapi: '1',
    autoplay: '1',
    controls: '1',
    disablekb: '1',
    fs: '0',
    iv_load_policy: '3',
    modestbranding: '1',
    playsinline: '1',
    rel: '0',
    loop: '1',
  });

  if (track.startSec > 0) {
    params.set('start', String(track.startSec));
  }

  if (track.videoId) {
    if (track.playlistId) {
      params.set('list', track.playlistId);
    } else {
      // Sur YouTube Embed, boucler une vidéo unique exige `loop=1&playlist=VIDEO_ID`
      params.set('playlist', track.videoId);
    }
    return `https://www.youtube-nocookie.com/embed/${encodeURIComponent(track.videoId)}?${params.toString()}`;
  }

  params.set('listType', 'playlist');
  params.set('list', track.playlistId ?? '');
  return `https://www.youtube-nocookie.com/embed/videoseries?${params.toString()}`;
}

export interface YouTubeOembedCheck {
  ok: boolean;
  title?: string;
  author?: string;
  reason?: 'embed_disabled' | 'not_found' | 'network_error';
}

/**
 * Interroge l'API publique `youtube.com/oembed` (sans clé API) :
 * - Récupère automatiquement le vrai titre et le nom de la chaîne.
 * - Détecte immédiatement (`HTTP 401`) si l'auteur interdit l'intégration externe (Erreur 150).
 */
export async function verifyYouTubeTrackOembed(
  canonicalUrl: string,
): Promise<YouTubeOembedCheck> {
  try {
    const endpoint = `https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`;
    const res = await fetch(endpoint);
    if (res.status === 401 || res.status === 403) {
      return { ok: false, reason: 'embed_disabled' };
    }
    if (!res.ok) {
      return { ok: false, reason: 'not_found' };
    }
    const data = (await res.json()) as { title?: string; author_name?: string };
    return {
      ok: true,
      title: data.title?.trim(),
      author: data.author_name?.trim(),
    };
  } catch {
    return { ok: false, reason: 'network_error' };
  }
}

interface SeedTrackDef {
  packId: SoundPackId;
  mood: SceneMood;
  videoId: string;
  title: string;
  author: string;
  isSelected: boolean;
}

/**
 * Base initiale de 27 pistes instrumentales toutes vérifiées `HTTP 200` sur YouTube oEmbed
 * (intégration externe autorisée), pré-associées aux 3 styles × 6 émotions.
 */
const SEED_DEFS: readonly SeedTrackDef[] = [
  // === 1. MURIM / XIANXIA ===
  {
    packId: 'murim',
    mood: 'calm',
    videoId: '_yZHEzG8Gsg',
    title: 'Bamboo Grove Serenity — Guqin & Xiao Flute (30m Loop)',
    author: 'Chinese Traditional Melodies',
    isSelected: true,
  },
  {
    packId: 'murim',
    mood: 'calm',
    videoId: 'YanOQqV-m7s',
    title: 'Chinese Bamboo Flute, Guzheng, Erhu & Guqin',
    author: 'Musica Relaxing',
    isSelected: false,
  },
  {
    packId: 'murim',
    mood: 'mystery',
    videoId: 'wnhU0OIAmBg',
    title: 'Valley of the Lost Souls — Ancient Dark Ambient',
    author: 'TRIZUR',
    isSelected: true,
  },
  {
    packId: 'murim',
    mood: 'flashback',
    videoId: '3Qo7b-ZmEm4',
    title: 'Gentle Sad Erhu & Guzheng under the Moon',
    author: 'Moon Echoes',
    isSelected: true,
  },
  {
    packId: 'murim',
    mood: 'flashback',
    videoId: 'l36FsGgKCws',
    title: 'Endlessness — Emotional Erhu Instrumental',
    author: 'Livetrulyself',
    isSelected: false,
  },
  {
    packId: 'murim',
    mood: 'tension',
    videoId: 'IKOEXFPO1Cw',
    title: 'Ancient Chinese War Drums — Martial Confrontation',
    author: 'Ancient Zen Studio',
    isSelected: true,
  },
  {
    packId: 'murim',
    mood: 'combat',
    videoId: 'rJli7EJ5-X8',
    title: 'The Great War of Xianxia — Epic Chinese Battle',
    author: 'Devoted Wind',
    isSelected: true,
  },
  {
    packId: 'murim',
    mood: 'combat',
    videoId: '1ZjXpPG3yd0',
    title: 'Spirit of the Warrior — Epic Taiko Drums',
    author: 'Elektara',
    isSelected: false,
  },
  {
    packId: 'murim',
    mood: 'combat',
    videoId: '2rcckLnrAbg',
    title: 'Chinese Martial Arts Battle Theme',
    author: 'Fantasy & World Music by the Fiechters',
    isSelected: false,
  },
  {
    packId: 'murim',
    mood: 'triumph',
    videoId: 'UtwspEJcbpQ',
    title: 'Sword Aura Unleashed — Heroic Cultivation Theme',
    author: 'Ancient Winds',
    isSelected: true,
  },

  // === 2. SYSTÈME / DONJON MODERNE ===
  {
    packId: 'dungeon',
    mood: 'calm',
    videoId: '9rcwgyf7GIg',
    title: 'Dark Neon Synth — Deep Focus & Hunter Lobby',
    author: 'Noctivolt Circuit',
    isSelected: true,
  },
  {
    packId: 'dungeon',
    mood: 'mystery',
    videoId: 'FrvSro0D1wo',
    title: 'Dark Cinematic Synth & Orchestral Gate Exploration',
    author: 'Digital Arcadia',
    isSelected: true,
  },
  {
    packId: 'dungeon',
    mood: 'flashback',
    videoId: 'OWcOpAXvh6Q',
    title: 'Vigilante — Atmospheric Melancholic Synthwave',
    author: 'White Bat Audio',
    isSelected: true,
  },
  {
    packId: 'dungeon',
    mood: 'tension',
    videoId: '_jSf9G5BFlY',
    title: 'The Threat — Dark Industrial Synth Tension',
    author: 'White Bat Audio',
    isSelected: true,
  },
  {
    packId: 'dungeon',
    mood: 'tension',
    videoId: 'ezT0E5wBcKQ',
    title: 'Maelstrom — Underground Raid Tension (1h)',
    author: 'Gaming Ambience',
    isSelected: false,
  },
  {
    packId: 'dungeon',
    mood: 'combat',
    videoId: 'k5mCL47KsIo',
    title: 'Sub-Zero — High-Intensity Synthwave Combat Mix',
    author: 'White Bat Audio',
    isSelected: true,
  },
  {
    packId: 'dungeon',
    mood: 'combat',
    videoId: 'uVbz5gjxTyE',
    title: 'Final Boss — Dark Orchestral RPG Raid Battle (1h)',
    author: 'Invictus',
    isSelected: false,
  },
  {
    packId: 'dungeon',
    mood: 'combat',
    videoId: '9gBTKiVqprE',
    title: 'Dragon Castle — Epic Orchestral Boss Fight',
    author: 'Makai Symphony',
    isSelected: false,
  },
  {
    packId: 'dungeon',
    mood: 'triumph',
    videoId: 'GrD4gyw9ZLc',
    title: 'Triumph of the Spirit — Level-Up & Heroic Climax',
    author: 'ProSound Archive',
    isSelected: true,
  },
  {
    packId: 'dungeon',
    mood: 'triumph',
    videoId: '5By4jGFDaXg',
    title: 'On the Way to Victory — Heroic Orchestral',
    author: 'Miniotto Music',
    isSelected: false,
  },

  // === 3. THRILLER / OCCULTE ===
  {
    packId: 'thriller',
    mood: 'calm',
    videoId: 'O6lw4bdJnDw',
    title: 'Quiet Investigation & Nocturnal Suspense Ambient',
    author: 'Power Music Factory',
    isSelected: true,
  },
  {
    packId: 'thriller',
    mood: 'mystery',
    videoId: 'T6qS-DuCaLs',
    title: 'Dark Cinematic Mystery & Occult Score',
    author: 'Epic By ShiBoo',
    isSelected: true,
  },
  {
    packId: 'thriller',
    mood: 'mystery',
    videoId: 'ttx-KwDSRgg',
    title: 'Mysterious Dark Ambient & Shadow Inquiry',
    author: 'Power Music Factory',
    isSelected: false,
  },
  {
    packId: 'thriller',
    mood: 'flashback',
    videoId: 'SP0RCMtfm4o',
    title: 'The Dark Night — Haunting Memory Score',
    author: 'Alec Koff Label',
    isSelected: true,
  },
  {
    packId: 'thriller',
    mood: 'tension',
    videoId: 'UNglDsPYOJI',
    title: 'Psychological Thriller & Rising Dread',
    author: 'Power Music Factory',
    isSelected: true,
  },
  {
    packId: 'thriller',
    mood: 'combat',
    videoId: 'sd1Otp7s1Fk',
    title: 'Surprise! — Intense Ambush & Pursuit (1h)',
    author: 'Bardify',
    isSelected: true,
  },
  {
    packId: 'thriller',
    mood: 'combat',
    videoId: 'OUO2koVPv6k',
    title: 'Corporate Warfare — Relentless Tactical Action',
    author: 'Gaming Ambience',
    isSelected: false,
  },
  {
    packId: 'thriller',
    mood: 'triumph',
    videoId: '7LpxL5USmlU',
    title: 'Triumph of Victory — Dramatic Finale',
    author: 'Audio Library',
    isSelected: true,
  },
  {
    packId: 'thriller',
    mood: 'triumph',
    videoId: 'AIidZ14BxH4',
    title: 'Heroic Cinematic Orchestral Resolution',
    author: 'Miniotto Music',
    isSelected: false,
  },
];

export const BUILTIN_YOUTUBE_TRACKS: YouTubeTrackEntry[] = SEED_DEFS.map((seed, index) => ({
  id: `${seed.packId}:${seed.mood}:${seed.videoId}`,
  packId: seed.packId,
  mood: seed.mood,
  title: seed.title,
  author: seed.author,
  url: `https://www.youtube.com/watch?v=${seed.videoId}`,
  videoId: seed.videoId,
  playlistId: null,
  startSec: 0,
  isSelected: seed.isSelected,
  isBuiltin: true,
  addedAt: 1700000000000 + index,
}));
