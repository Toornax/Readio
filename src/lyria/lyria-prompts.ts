import {
  MOOD_PRESETS,
  SOUND_PACKS,
  type LyriaPromptKey,
  type SceneMood,
  type SoundPackId,
} from '@/shared/protocol';

export interface LyriaPresetPrompt {
  title: string;
  prompt: string;
}

/**
 * Matrice de 18 directions artistiques (3 Univers × 6 Émotions) optimisées
 * selon le guide officiel Lyria 3.5 (instruments précis, tempo, texture et bouclage OST).
 */
export const DEFAULT_LYRIA_PROMPTS: Record<
  SoundPackId,
  Record<SceneMood, LyriaPresetPrompt>
> = {
  murim: {
    calm: {
      title: 'Pavillon des Brumes — Guqin & Xiao',
      prompt:
        ' serene East Asian wuxia ambient soundtrack, 76 BPM. Warm plucked guqin zither, gentle xiao bamboo flute melody, soft silk string pad, misty mountain pavilion at dawn, peaceful pentatonic harmony.',
    },
    mystery: {
      title: 'Stèle Interdite — Erhu & Cloche de Jade',
      prompt:
        'Mysterious ancient martial arts sanctuary underscore, 84 BPM. Eerie bowed erhu harmonics, deep resonant bronze temple bell, delicate pipa plucks in minor pentatonic scale, hidden scroll atmosphere.',
    },
    flashback: {
      title: 'Souvenir du Maître — Guzheng Mélancolique',
      prompt:
        'Nostalgic emotional wuxia flashback theme, 70 BPM. Intimate solo guzheng arpeggios, bittersweet distant dizi bamboo flute, warm muted chamber strings, poignant memory in the rain.',
    },
    tension: {
      title: 'Embuscade dans la Bambouseraie — Ostinato & Tambours',
      prompt:
        'Tense martial arts standoff soundtrack, 98 BPM. Taut rhythmic pipa and guqin ostinato, low ominous brass drone, stealthy wooden percussion and deep taiko heartbeat pulse, rising suspense.',
    },
    combat: {
      title: 'Duel des Mille Épées — Taiko & Pipa Virtuose',
      prompt:
        'High-energy epic wuxia battle soundtrack, 136 BPM. Thunderous taiko war drums, rapid virtuoso pipa and guzheng tremolos, fierce soaring dizi flute, powerful cinematic orchestral brass hits.',
    },
    triumph: {
      title: 'Percée Céleste — Orchestre & Guzheng Impérial',
      prompt:
        'Grandiose xianxia spiritual breakthrough anthem, 118 BPM. Soaring East Asian and symphonic string orchestra, radiant guzheng cascades, heroic brass fanfare and triumphant rolling timpani.',
    },
  },
  dungeon: {
    calm: {
      title: 'Hall des Chasseurs — Synthwave Nocturne',
      prompt:
        'Modern Korean webtoon urban fantasy chill ambient soundtrack, 88 BPM. Warm analog synth pads, clean Rhodes electric piano chords, subtle deep sub-bass pulse, calm neon night atmosphere.',
    },
    mystery: {
      title: 'Portail de Rang S — Arpèges Cristallins',
      prompt:
        'Dark sci-fi dungeon exploration underscore, 96 BPM. Crystalline modular synth arpeggios, echoing cavernous textures, mysterious low pulsing bass, eerie dimensional gate resonance.',
    },
    flashback: {
      title: 'Avant l’Éveil — Piano & Nappes Analogiques',
      prompt:
        'Emotional modern fantasy flashback score, 72 BPM. Intimate felt piano melody, warm tape-saturated analog synth strings, melancholic and reflective atmosphere.',
    },
    tension: {
      title: 'Chambre du Boss — Darksynth & Pulsation',
      prompt:
        'Cyberpunk darksynth dungeon suspense soundtrack, 114 BPM. Driving pulsing Moog sub-bass, metallic ticking percussion, rising dissonant brass swells, imminent boss encounter dread.',
    },
    combat: {
      title: 'Raid Monarque — Hybrid Darksynth & Orchestre',
      prompt:
        'Intense solo hunter boss fight soundtrack, 142 BPM. Aggressive industrial darksynth bassline, punchy hybrid orchestral war drums, sharp staccato strings and distorted guitar riffs.',
    },
    triumph: {
      title: 'Level Up Rang National — Hymne Héroïque',
      prompt:
        'Epic RPG level-up and dungeon clear victory soundtrack, 124 BPM. Soaring hybrid lead synthesizer, heroic symphonic brass choir, driving anthem drums and shimmering arpeggios.',
    },
  },
  thriller: {
    calm: {
      title: 'Pluie Nocturne — Piano Feutré & Contrebasse',
      prompt:
        'Moody psychological noir drama underscore, 72 BPM. Soft felt piano chords, warm plucked upright bass, subtle brush cymbals, calm late-night urban mystery ambiance.',
    },
    mystery: {
      title: 'Archives Occultes — Célesta & Cordes Sul Ponticello',
      prompt:
        'Eerie occult detective investigation soundtrack, 80 BPM. Haunting celesta notes, fragile sul ponticello chamber strings, subtle clockwork ticking percussion, shadowy intrigue.',
    },
    flashback: {
      title: 'Photographie Sépia — Violoncelle Solitaire',
      prompt:
        'Haunting psychological flashback soundtrack, 66 BPM. Delicate antique music box morphing into a mournful solo cello melody with soft distant piano chords.',
    },
    tension: {
      title: 'Couloir Sans Issue — Pulsation & Cordes Dissonantes',
      prompt:
        'Psychological horror-thriller suspense score, 94 BPM. Deep heartbeat sub-bass throb, trembling dissonant violins, metallic bowed textures, creeping claustrophobic dread.',
    },
    combat: {
      title: 'Traque Nocturne — Percussions & Cuivres Viscéraux',
      prompt:
        'Frantic survival thriller chase and confrontation soundtrack, 138 BPM. Relentless pounding industrial-tribal percussion, razor-sharp staccato strings, aggressive low brass blasts.',
    },
    triumph: {
      title: 'Révélation Gothique — Orgue & Orchestre Dramatique',
      prompt:
        'Dark gothic catharsis and grand revelation theme, 110 BPM. Majestic pipe organ swells, sweeping dramatic string orchestra, powerful timpani and triumphant dark harmony.',
    },
  },
};

export function makeLyriaPromptKey(packId: SoundPackId, mood: SceneMood): LyriaPromptKey {
  return `${packId}:${mood}`;
}

export function getEffectiveLyriaPrompt(
  packId: SoundPackId,
  mood: SceneMood,
  customPrompts?: Partial<Record<LyriaPromptKey, string>>,
): string {
  const key = makeLyriaPromptKey(packId, mood);
  const custom = customPrompts?.[key]?.trim();
  if (custom) return custom;
  return DEFAULT_LYRIA_PROMPTS[packId][mood].prompt.trim();
}

export function buildLyriaCompositionRequestPrompt(params: {
  packId: SoundPackId;
  mood: SceneMood;
  model: string;
  instrumentalOnly: boolean;
  basePrompt: string;
  sceneCueLabel?: string | null;
  hasReferenceImage?: boolean;
}): { finalPrompt: string; suggestedTitle: string } {
  const preset = DEFAULT_LYRIA_PROMPTS[params.packId][params.mood];
  const segments: string[] = [];

  if (params.instrumentalOnly) {
    segments.push(
      'Instrumental soundtrack only. Strictly instrumental background score with no vocals, no singing, and no lyrics.',
    );
  }

  segments.push(params.basePrompt.trim());

  const cleanCue = (params.sceneCueLabel ?? '').trim();
  const isGenericCue =
    !cleanCue ||
    cleanCue.includes('Mode Statique') ||
    cleanCue.includes('Ouvrez un chapitre');

  if (!isGenericCue) {
    segments.push(`Narrative scene context: "${cleanCue.slice(0, 110)}".`);
  }

  if (params.hasReferenceImage) {
    segments.push(
      'Let the visual atmosphere, lighting, and action of the attached webtoon panel inspire the musical texture.',
    );
  }

  const isClip = params.model.includes('clip');
  segments.push(
    isClip
      ? 'Compose a cohesive 30-second loop-friendly soundtrack cue with smooth entry and clean ending.'
      : 'Compose a rich, cohesive ~90-second soundtrack cue with smooth dynamics suitable for continuous reading.',
  );

  const packShort = SOUND_PACKS[params.packId].name.split(' / ')[0];
  const moodShort = MOOD_PRESETS[params.mood].label.split(' / ')[0];
  const suggestedTitle = !isGenericCue
    ? `${preset.title} (${cleanCue.slice(0, 34)})`
    : `${packShort} · ${moodShort} — ${preset.title}`;

  return {
    finalPrompt: segments.join(' '),
    suggestedTitle,
  };
}
