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

export function buildFallbackAdaptiveScore(totalImages: number, url: string): ChapterScore {
  const count = Math.max(5, totalImages);
  const idx = (fraction: number) => Math.min(count - 1, Math.floor(count * fraction));

  return {
    id: 'fallback-adaptive-score',
    title: 'Partition démo adaptative (auto-indexée)',
    urlPattern: url,
    recommendedPack: 'murim',
    cues: [
      {
        id: 'fb-calm',
        label: 'Ouverture & mise en place',
        mood: 'calm',
        startImage: 0,
        startRatio: 0,
        endImage: idx(0.22),
        endRatio: 1,
        intensity: 0.75,
        ambient: 'wind',
      },
      {
        id: 'fb-mystery',
        label: 'Intrigue & exploration',
        mood: 'mystery',
        startImage: idx(0.22) + 1,
        startRatio: 0,
        endImage: idx(0.45),
        endRatio: 1,
        intensity: 0.85,
        ambient: 'none',
      },
      {
        id: 'fb-tension',
        label: 'Montée dramatique',
        mood: 'tension',
        startImage: idx(0.45) + 1,
        startRatio: 0,
        endImage: idx(0.68),
        endRatio: 1,
        intensity: 0.9,
        sfx: 'heartbeat_thud',
      },
      {
        id: 'fb-combat',
        label: 'Climax & affrontement',
        mood: 'combat',
        startImage: idx(0.68) + 1,
        startRatio: 0,
        endImage: idx(0.88),
        endRatio: 1,
        intensity: 1.0,
        sfx: 'sword_clash',
      },
      {
        id: 'fb-triumph',
        label: 'Résolution / Cliffhanger',
        mood: 'triumph',
        startImage: idx(0.88) + 1,
        startRatio: 0,
        endImage: 9999,
        endRatio: 1,
        intensity: 0.85,
        sfx: 'qi_surge',
      },
    ],
  };
}

export function resolveScoreForUrl(url: string, totalImages: number): ChapterScore {
  const matched = STATIC_CHAPTER_SCORES.find((score) => url.includes(score.urlPattern));
  if (matched) {
    return matched;
  }
  return buildFallbackAdaptiveScore(totalImages, url);
}

export function toScalarPosition(imageIndex: number, heightRatio: number): number {
  const clampedRatio = Math.max(0, Math.min(1, heightRatio));
  return Math.max(0, imageIndex) + clampedRatio;
}

export function findCueAtPosition(score: ChapterScore, position: ReadingPosition): ScoreCue {
  const scalar = toScalarPosition(position.imageIndex, position.heightRatio);

  for (const cue of score.cues) {
    const start = toScalarPosition(cue.startImage, cue.startRatio);
    const end = toScalarPosition(cue.endImage, cue.endRatio);
    if (scalar >= start && scalar <= end) {
      return cue;
    }
  }

  return score.cues[score.cues.length - 1]!;
}
