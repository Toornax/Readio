import type { ChapterScore, ReadingPosition, ScoreCue } from './protocol';

/**
 * Partitions JSON statiques enrichies d'ambiances environnementales (vent, pluie, foule)
 * et de bruitages ponctuels (épées, pulsation cardiaque, explosion Qi).
 */
export const STATIC_CHAPTER_SCORES: ChapterScore[] = [
  {
    id: 'demo-murim-ch1',
    title: 'Chapitre 1 — Le Serment du Pic Céleste',
    urlPattern: 'chapter-1',
    recommendedPack: 'murim',
    cues: [
      {
        id: 'ch1-intro',
        label: 'Aube brumeuse sur le pavillon du Lotus',
        mood: 'calm',
        startImage: 0,
        startRatio: 0.0,
        endImage: 2,
        endRatio: 0.5,
        intensity: 0.75,
        crossfadeSec: 2.2,
        ambient: 'wind',
      },
      {
        id: 'ch1-scroll-secret',
        label: 'Découverte de la stèle interdite',
        mood: 'mystery',
        startImage: 2,
        startRatio: 0.5,
        endImage: 4,
        endRatio: 0.8,
        intensity: 0.85,
        crossfadeSec: 2.0,
        ambient: 'none',
      },
      {
        id: 'ch1-memory',
        label: 'Flashback : La chute de l’ancien maître sous l’averse',
        mood: 'flashback',
        startImage: 4,
        startRatio: 0.8,
        endImage: 6,
        endRatio: 0.7,
        intensity: 0.8,
        crossfadeSec: 2.4,
        ambient: 'rain',
      },
      {
        id: 'ch1-ambush',
        label: 'Encerclement par la Secte du Sang',
        mood: 'tension',
        startImage: 6,
        startRatio: 0.7,
        endImage: 8,
        endRatio: 0.6,
        intensity: 0.9,
        crossfadeSec: 1.5,
        ambient: 'wind',
        sfx: 'heartbeat_thud',
      },
      {
        id: 'ch1-clash',
        label: 'Duel des Mille Épées (Cliffhanger)',
        mood: 'combat',
        startImage: 8,
        startRatio: 0.6,
        endImage: 99,
        endRatio: 1.0,
        intensity: 1.0,
        crossfadeSec: 1.0,
        ambient: 'wind',
        sfx: 'sword_clash',
      },
    ],
  },
  {
    id: 'demo-murim-ch2',
    title: 'Chapitre 2 — L’Éveil du Qi Écarlate',
    urlPattern: 'chapter-2',
    recommendedPack: 'murim',
    cues: [
      {
        id: 'ch2-clash-cont',
        label: 'Suite directe du duel — Continuité inter-chapitres',
        mood: 'combat',
        startImage: 0,
        startRatio: 0.0,
        endImage: 3,
        endRatio: 0.5,
        intensity: 1.0,
        crossfadeSec: 1.0,
        ambient: 'wind',
      },
      {
        id: 'ch2-breakthrough',
        label: 'Percée spirituelle du protagoniste',
        mood: 'triumph',
        startImage: 3,
        startRatio: 0.5,
        endImage: 6,
        endRatio: 0.5,
        intensity: 0.95,
        crossfadeSec: 1.8,
        ambient: 'none',
        sfx: 'qi_surge',
      },
      {
        id: 'ch2-aftermath',
        label: 'Calme après la tempête & départ',
        mood: 'calm',
        startImage: 6,
        startRatio: 0.5,
        endImage: 99,
        endRatio: 1.0,
        intensity: 0.7,
        crossfadeSec: 2.6,
        ambient: 'wind',
      },
    ],
  },
];

/**
 * Indique si l'URL correspond au lecteur de démonstration local (`test-reader/chapter-1.html` ou `localhost:4173`).
 * Empêche un vrai site de manhua (ex: `.../chapter-14` ou `.../chapter-102`) de déclencher la partition de démo !
 */
export function isLocalDemoReaderUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const isLocalHost =
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.protocol === 'file:';
    if (!isLocalHost && !parsed.pathname.includes('/test-reader/')) {
      return false;
    }
    return /\/(?:test-reader\/)?chapter-[12](?:\.html)?$/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

/**
 * Partition neutre utilisée sur les vrais sites tant que la Vision IA est sur « Statique »
 * (ou pendant les premières millisecondes avant le Fast-Start VLM).
 * Ne force aucun faux combat ni bruitage artificiel.
 */
export function buildFallbackAdaptiveScore(_totalImages: number, url: string): ChapterScore {
  return {
    id: 'static-neutral-score',
    title: 'Mode Statique (sans IA)',
    urlPattern: url,
    recommendedPack: 'murim',
    cues: [
      {
        id: 'static-calm-default',
        label: 'Lecture calme — Activez Vision IA (Gemini Hydrogen / Ollama) pour détecter les scènes',
        mood: 'calm',
        startImage: 0,
        startRatio: 0,
        endImage: 99999,
        endRatio: 1,
        intensity: 0.75,
        ambient: 'none',
      },
    ],
  };
}

export function resolveScoreForUrl(url: string, totalImages: number): ChapterScore {
  if (isLocalDemoReaderUrl(url)) {
    const pathname = (() => {
      try {
        return new URL(url).pathname.toLowerCase();
      } catch {
        return url.toLowerCase();
      }
    })();
    if (/chapter-1(?:\.html)?$/i.test(pathname)) {
      return STATIC_CHAPTER_SCORES[0]!;
    }
    if (/chapter-2(?:\.html)?$/i.test(pathname)) {
      return STATIC_CHAPTER_SCORES[1]!;
    }
  }
  return buildFallbackAdaptiveScore(totalImages, url);
}

export function toScalarPosition(imageIndex: number, heightRatio: number): number {
  const clampedRatio = Math.max(0, Math.min(1, heightRatio));
  return Math.max(0, imageIndex) + clampedRatio;
}

export function findCueAtPosition(score: ChapterScore, position: ReadingPosition): ScoreCue {
  const scalar = toScalarPosition(position.imageIndex, position.heightRatio);
  let lastPrecedingCue: ScoreCue | null = null;

  for (const cue of score.cues) {
    const start = toScalarPosition(cue.startImage, cue.startRatio);
    const end = toScalarPosition(cue.endImage, cue.endRatio);
    if (scalar >= start && scalar <= end) {
      return cue;
    }
    if (scalar >= start) {
      lastPrecedingCue = cue;
    }
  }

  return lastPrecedingCue ?? score.cues[0]!;
}
