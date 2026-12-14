import {
  migrateDeprecatedGeminiModel,
  type AmbientLoopId,
  type SceneMood,
  type ScoreCue,
  type SfxEventId,
  type SoundPackId,
  type VlmSettings,
} from '@/shared/protocol';
import { ensureLocalVlmOriginRules } from './network-rules';
import type { EncodedStripSlice } from './strip-layout';

export interface VlmSlicePrediction {
  sliceIndex: number;
  mood: SceneMood;
  intensity: number;
  label: string;
  ambient?: AmbientLoopId;
  sfx?: SfxEventId;
}

export interface VlmBatchResult {
  recommendedPack?: SoundPackId;
  predictions: VlmSlicePrediction[];
}

export interface VlmConnectionCheckResult {
  ok: boolean;
  detail: string;
  models?: string[];
}

export interface VlmProvider {
  readonly id: 'gemini' | 'ollama';
  readonly modelName: string;
  readonly fastStartSliceCount: number;
  readonly backgroundBatchSliceCount: number;
  analyzeSlices(
    slices: readonly EncodedStripSlice[],
    signal?: AbortSignal,
  ): Promise<VlmBatchResult>;
  testConnection(): Promise<VlmConnectionCheckResult>;
}

const VALID_MOODS = new Set<SceneMood>([
  'calm',
  'mystery',
  'tension',
  'combat',
  'flashback',
  'triumph',
]);

const MOOD_SYNONYMS: Record<string, SceneMood> = {
  peaceful: 'calm',
  dialogue: 'calm',
  serene: 'calm',
  neutral: 'calm',
  intrigue: 'mystery',
  exploration: 'mystery',
  eerie: 'mystery',
  suspense: 'tension',
  danger: 'tension',
  threat: 'tension',
  action: 'combat',
  battle: 'combat',
  fight: 'combat',
  memory: 'flashback',
  past: 'flashback',
  sad: 'flashback',
  victory: 'triumph',
  epic: 'triumph',
  breakthrough: 'triumph',
};

const VALID_PACKS = new Set<SoundPackId>(['murim', 'dungeon', 'thriller']);
const VALID_AMBIENTS = new Set<AmbientLoopId>(['none', 'rain', 'wind', 'crowd']);
const VALID_SFX = new Set<SfxEventId>([
  'sword_clash',
  'qi_surge',
  'system_chime',
  'heartbeat_thud',
]);

const SYSTEM_PROMPT = `Tu es un réalisateur musical de bande-son adaptative pour Manhua / Webtoon.
Pour chaque tranche verticale fournie dans l'ordre, identifie :
1. "mood" (ambiance musicale) :
- "calm" : dialogue calme, vie quotidienne, paysage paisible, humour léger
- "mystery" : découverte, lieu ancien/secret, enquête, magie occulte calme
- "tension" : confrontation verbale, menace imminente, embuscade, suspense
- "combat" : action intense, duel, explosions, attaques martiales ou magiques
- "flashback" : souvenir du passé (bords sombres/sépia/flous), mélancolie, introspection
- "triumph" : percée spirituelle, montée de niveau (level up), victoire héroïque, révélation grandiose

2. "ambient" (environnement sonore continu visible à l'image) :
- "rain" (pluie/orage), "wind" (montagne/extérieur venteux), "crowd" (ville/foule/taverne), ou "none"

3. "sfx" (bruitage ponctuel marquant s'il y a un événement visuel fort, sinon "none") :
- "sword_clash" (choc d'armes/épées), "qi_surge" (explosion d'aura/magie), "system_chime" (fenêtre système RPG/notification), "heartbeat_thud" (choc psychologique/menace), ou "none"

Choisis également l'univers global ("recommendedPack") : "murim", "dungeon" ou "thriller".
Réponds UNIQUEMENT avec un objet JSON valide respectant le schéma demandé.`;

const OLLAMA_JSON_SCHEMA = {
  type: 'object',
  properties: {
    recommendedPack: {
      type: 'string',
      enum: ['murim', 'dungeon', 'thriller'],
    },
    slices: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          sliceIndex: { type: 'integer' },
          mood: {
            type: 'string',
            enum: ['calm', 'mystery', 'tension', 'combat', 'flashback', 'triumph'],
          },
          intensity: { type: 'number' },
          label: { type: 'string' },
          ambient: {
            type: 'string',
            enum: ['none', 'rain', 'wind', 'crowd'],
          },
          sfx: {
            type: 'string',
            enum: ['none', 'sword_clash', 'qi_surge', 'system_chime', 'heartbeat_thud'],
          },
        },
        required: ['sliceIndex', 'mood', 'intensity', 'label'],
      },
    },
  },
  required: ['slices'],
};

const GEMINI_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    recommendedPack: {
      type: 'STRING',
      enum: ['murim', 'dungeon', 'thriller'],
    },
    slices: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          sliceIndex: { type: 'INTEGER' },
          mood: {
            type: 'STRING',
            enum: ['calm', 'mystery', 'tension', 'combat', 'flashback', 'triumph'],
          },
          intensity: { type: 'NUMBER' },
          label: { type: 'STRING' },
          ambient: {
            type: 'STRING',
            enum: ['none', 'rain', 'wind', 'crowd'],
          },
          sfx: {
            type: 'STRING',
            enum: ['none', 'sword_clash', 'qi_surge', 'system_chime', 'heartbeat_thud'],
          },
        },
        required: ['sliceIndex', 'mood', 'intensity', 'label'],
      },
    },
  },
  required: ['slices'],
};

export function normalizeMood(raw: unknown, fallback: SceneMood = 'calm'): SceneMood {
  if (typeof raw !== 'string') return fallback;
  const key = raw.trim().toLowerCase();
  if (VALID_MOODS.has(key as SceneMood)) {
    return key as SceneMood;
  }
  return MOOD_SYNONYMS[key] ?? fallback;
}

function normalizeAmbient(raw: unknown): AmbientLoopId | undefined {
  if (typeof raw !== 'string') return undefined;
  const key = raw.trim().toLowerCase();
  return VALID_AMBIENTS.has(key as AmbientLoopId) ? (key as AmbientLoopId) : undefined;
}

function normalizeSfx(raw: unknown): SfxEventId | undefined {
  if (typeof raw !== 'string') return undefined;
  const key = raw.trim().toLowerCase();
  if (key === 'none' || !key) return undefined;
  return VALID_SFX.has(key as SfxEventId) ? (key as SfxEventId) : undefined;
}

export function parseVlmBatchResponse(
  rawText: string,
  inputSlices: readonly EncodedStripSlice[],
): VlmBatchResult {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(cleaned) as Record<string, unknown>;
  } catch {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1)) as Record<string, unknown>;
    } else {
      throw new Error('Réponse VLM non JSON valide');
    }
  }

  const rawPack = typeof parsed.recommendedPack === 'string' ? parsed.recommendedPack.toLowerCase() : '';
  const recommendedPack = VALID_PACKS.has(rawPack as SoundPackId)
    ? (rawPack as SoundPackId)
    : undefined;

  const rawList = Array.isArray(parsed.slices) ? parsed.slices : [];
  const byIndex = new Map<number, VlmSlicePrediction>();

  rawList.forEach((item, idx) => {
    if (!item || typeof item !== 'object') return;
    const obj = item as Record<string, unknown>;
    const fallbackSlice = inputSlices[idx];
    const sliceIndex =
      typeof obj.sliceIndex === 'number' && Number.isFinite(obj.sliceIndex)
        ? Math.round(obj.sliceIndex)
        : (fallbackSlice?.sliceIndex ?? idx);

    const mood = normalizeMood(obj.mood, 'calm');
    const rawIntensity = typeof obj.intensity === 'number' ? obj.intensity : 0.8;
    const intensity = Number(Math.max(0.35, Math.min(1.0, rawIntensity)).toFixed(2));
    const label =
      typeof obj.label === 'string' && obj.label.trim().length > 0
        ? obj.label.trim().slice(0, 72)
        : `Scène ${mood} (tranche #${sliceIndex + 1})`;
    const ambient = normalizeAmbient(obj.ambient);
    const sfx = normalizeSfx(obj.sfx);

    byIndex.set(sliceIndex, {
      sliceIndex,
      mood,
      intensity,
      label,
      ambient,
      sfx,
    });
  });

  let carryMood: SceneMood = 'calm';
  let carryAmbient: AmbientLoopId | undefined;
  const predictions: VlmSlicePrediction[] = inputSlices.map((slice) => {
    const found = byIndex.get(slice.sliceIndex);
    if (found) {
      carryMood = found.mood;
      carryAmbient = found.ambient;
      return found;
    }
    return {
      sliceIndex: slice.sliceIndex,
      mood: carryMood,
      intensity: 0.75,
      label: `Continuité (${carryMood})`,
      ambient: carryAmbient,
    };
  });

  return {
    recommendedPack,
    predictions,
  };
}

export function slicesToMergedScoreCues(
  slices: readonly EncodedStripSlice[],
  predictions: readonly VlmSlicePrediction[],
  extendLastCueToEnd = false,
): ScoreCue[] {
  if (slices.length === 0) return [];
  const predMap = new Map(predictions.map((p) => [p.sliceIndex, p]));
  const sortedSlices = [...slices].sort(
    (a, b) =>
      a.startImage - b.startImage ||
      a.startRatio - b.startRatio ||
      a.sliceIndex - b.sliceIndex,
  );

  const merged: ScoreCue[] = [];

  for (const slice of sortedSlices) {
    const pred = predMap.get(slice.sliceIndex) ?? {
      sliceIndex: slice.sliceIndex,
      mood: 'calm' as SceneMood,
      intensity: 0.75,
      label: `Tranche #${slice.sliceIndex + 1}`,
    };

    const prev = merged[merged.length - 1];
    const isContiguous = prev !== undefined && slice.startImage <= prev.endImage + 1;

    if (prev && isContiguous && prev.mood === pred.mood) {
      if (
        slice.endImage > prev.endImage ||
        (slice.endImage === prev.endImage && slice.endRatio > prev.endRatio)
      ) {
        prev.endImage = slice.endImage;
        prev.endRatio = slice.endRatio;
      }
      prev.intensity = Number(Math.max(prev.intensity, pred.intensity).toFixed(2));
      if ((!prev.ambient || prev.ambient === 'none') && pred.ambient && pred.ambient !== 'none') {
        prev.ambient = pred.ambient;
      }
      if (!prev.sfx && pred.sfx) {
        prev.sfx = pred.sfx;
      }
    } else {
      merged.push({
        id: `vlm-cue-${slice.sliceIndex}`,
        label: pred.label,
        mood: pred.mood,
        startImage: slice.startImage,
        startRatio: slice.startRatio,
        endImage: slice.endImage,
        endRatio: slice.endRatio,
        intensity: pred.intensity,
        ambient: pred.ambient,
        sfx: pred.sfx,
      });
    }
  }

  if (extendLastCueToEnd && merged.length > 0) {
    const last = merged[merged.length - 1]!;
    last.endImage = Math.max(last.endImage, 9999);
    last.endRatio = 1.0;
  }

  return merged;
}

/**
 * Connecteur Cloud : Google Gemini 4 Hydrogen / Gemini 3.5 Flash-Lite
 * (API REST generateContent avec sortie JSON structurée et thinkingLevel LOW sur Gemini 4).
 */
export class GeminiFlashProvider implements VlmProvider {
  public readonly id = 'gemini' as const;
  public readonly fastStartSliceCount = 5;
  public readonly backgroundBatchSliceCount = 6;

  private readonly apiKey: string;
  public readonly modelName: string;

  constructor(settings: Pick<VlmSettings, 'geminiApiKey' | 'geminiModel'>) {
    this.apiKey = settings.geminiApiKey.trim();
    this.modelName = migrateDeprecatedGeminiModel(settings.geminiModel);
  }

  public async analyzeSlices(
    slices: readonly EncodedStripSlice[],
    signal?: AbortSignal,
  ): Promise<VlmBatchResult> {
    if (!this.apiKey) {
      throw new Error('Clé API Gemini manquante dans la configuration Vision IA');
    }

    const parts: Array<Record<string, unknown>> = [
      {
        text: `${SYSTEM_PROMPT}\nAnalyse ces ${slices.length} tranches dans l'ordre :`,
      },
    ];

    for (const slice of slices) {
      parts.push({
        text: `Tranche sliceIndex=${slice.sliceIndex} (planches #${slice.startImage + 1} à #${slice.endImage + 1}) :`,
      });
      parts.push({
        inlineData: {
          mimeType: slice.mimeType,
          data: slice.base64Data,
        },
      });
    }

    const isGemini4 = /^gemini-4\b/i.test(this.modelName);
    const generationConfig: Record<string, unknown> = {
      responseMimeType: 'application/json',
      responseSchema: GEMINI_RESPONSE_SCHEMA,
    };
    if (isGemini4) {
      // Gemini 4 Hydrogen : pas de temperature personnalisée + thinkingLevel LOW pour un Fast-Start < 3 s
      generationConfig.thinkingConfig = {
        thinkingLevel: 'LOW',
      };
    } else {
      generationConfig.temperature = 0.2;
    }

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.modelName)}:generateContent`;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': this.apiKey,
      },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig,
      }),
      signal,
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`Gemini API HTTP ${res.status}: ${errBody.slice(0, 140) || res.statusText}`);
    }

    const payload = (await res.json()) as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string; thought?: boolean }> };
      }>;
    };

    const partsList = payload.candidates?.[0]?.content?.parts ?? [];
    const answerPart =
      partsList.find(
        (part) => !part.thought && typeof part.text === 'string' && part.text.trim().length > 0,
      ) ?? partsList[partsList.length - 1];
    const text = answerPart?.text;
    if (!text) {
      throw new Error('Gemini API a renvoyé une réponse vide');
    }

    return parseVlmBatchResponse(text, slices);
  }

  public async testConnection(): Promise<VlmConnectionCheckResult> {
    if (!this.apiKey) {
      return {
        ok: false,
        detail: 'Saisissez votre clé API Google AI Studio (Gemini).',
      };
    }

    try {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.modelName)}`;
      const res = await fetch(endpoint, {
        method: 'GET',
        headers: { 'x-goog-api-key': this.apiKey },
      });
      if (!res.ok) {
        return {
          ok: false,
          detail: `Échec Gemini HTTP ${res.status} — Vérifiez la clé API ou le nom du modèle (${this.modelName}).`,
        };
      }
      const info = (await res.json()) as { displayName?: string; name?: string };
      return {
        ok: true,
        detail: `Connecté : ${info.displayName || info.name || this.modelName}`,
      };
    } catch (err) {
      return {
        ok: false,
        detail: `Erreur réseau Gemini : ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}

/**
 * Connecteur Local : Ollama (`/api/chat` avec schéma JSON) ou serveur compatible OpenAI (`/v1/chat/completions`).
 */
export class OllamaLocalProvider implements VlmProvider {
  public readonly id = 'ollama' as const;
  public readonly fastStartSliceCount = 3; // Lots courts en local pour démarrer rapidement sur GPU
  public readonly backgroundBatchSliceCount = 3;

  private readonly baseUrl: string;
  public readonly modelName: string;
  private readonly format: VlmSettings['ollamaFormat'];

  constructor(
    settings: Pick<VlmSettings, 'ollamaBaseUrl' | 'ollamaModel' | 'ollamaFormat'>,
  ) {
    this.baseUrl = (settings.ollamaBaseUrl.trim() || 'http://127.0.0.1:11434').replace(/\/+$/, '');
    this.modelName = settings.ollamaModel.trim() || 'qwen2.5vl:7b';
    this.format = settings.ollamaFormat;
  }

  public async analyzeSlices(
    slices: readonly EncodedStripSlice[],
    signal?: AbortSignal,
  ): Promise<VlmBatchResult> {
    await ensureLocalVlmOriginRules(this.baseUrl);

    if (this.format === 'openai-compat') {
      return this.analyzeViaOpenAiCompat(slices, signal);
    }
    return this.analyzeViaOllamaNative(slices, signal);
  }

  public async testConnection(): Promise<VlmConnectionCheckResult> {
    await ensureLocalVlmOriginRules(this.baseUrl);

    try {
      if (this.format === 'openai-compat') {
        const res = await fetch(`${this.baseUrl}/v1/models`);
        if (!res.ok) {
          return {
            ok: false,
            detail: `Serveur local HTTP ${res.status} sur ${this.baseUrl}/v1/models`,
          };
        }
        const data = (await res.json()) as { data?: Array<{ id?: string }> };
        const models = (data.data ?? [])
          .map((m) => m.id)
          .filter((id): id is string => Boolean(id));
        return {
          ok: true,
          detail: `Serveur OpenAI-compatible actif (${models.length} modèle(s))`,
          models,
        };
      }

      const res = await fetch(`${this.baseUrl}/api/tags`);
      if (!res.ok) {
        return {
          ok: false,
          detail: `Ollama HTTP ${res.status} sur ${this.baseUrl}/api/tags`,
        };
      }

      const data = (await res.json()) as { models?: Array<{ name?: string }> };
      const models = (data.models ?? [])
        .map((m) => m.name)
        .filter((name): name is string => Boolean(name));

      const hasConfiguredModel = models.some(
        (m) => m === this.modelName || m.startsWith(`${this.modelName}:`),
      );

      return {
        ok: true,
        detail: hasConfiguredModel
          ? `Ollama connecté — Modèle ${this.modelName} prêt ✓`
          : models.length > 0
            ? `Ollama actif, mais "${this.modelName}" absent. Modèles trouvés : ${models.slice(0, 4).join(', ')}`
            : `Ollama actif (aucun modèle téléchargé — ex: ollama pull ${this.modelName})`,
        models,
      };
    } catch {
      return {
        ok: false,
        detail: `Impossible de joindre ${this.baseUrl} — Vérifiez qu'Ollama est lancé.`,
      };
    }
  }

  private async analyzeViaOllamaNative(
    slices: readonly EncodedStripSlice[],
    signal?: AbortSignal,
  ): Promise<VlmBatchResult> {
    const indexListing = slices
      .map(
        (s, pos) =>
          `- Image #${pos + 1} correspond à sliceIndex=${s.sliceIndex} (planches ${s.startImage + 1}..${s.endImage + 1})`,
      )
      .join('\n');

    const res = await fetch(`${this.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: this.modelName,
        stream: false,
        format: OLLAMA_JSON_SCHEMA,
        options: { temperature: 0.2 },
        messages: [
          {
            role: 'user',
            content: `${SYSTEM_PROMPT}\nVoici ${slices.length} tranches séquentielles :\n${indexListing}`,
            images: slices.map((s) => s.base64Data),
          },
        ],
      }),
      signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Ollama HTTP ${res.status}: ${errText.slice(0, 140) || res.statusText}`);
    }

    const payload = (await res.json()) as {
      message?: { content?: string };
    };
    const content = payload.message?.content;
    if (!content) {
      throw new Error('Ollama a renvoyé une réponse vide');
    }

    return parseVlmBatchResponse(content, slices);
  }

  private async analyzeViaOpenAiCompat(
    slices: readonly EncodedStripSlice[],
    signal?: AbortSignal,
  ): Promise<VlmBatchResult> {
    const contentParts: Array<Record<string, unknown>> = [
      {
        type: 'text',
        text: `${SYSTEM_PROMPT}\nFormat attendu : {"recommendedPack":"murim","slices":[{"sliceIndex":0,"mood":"calm","intensity":0.8,"label":"..."}]}`,
      },
    ];

    for (const slice of slices) {
      contentParts.push({
        type: 'text',
        text: `Tranche sliceIndex=${slice.sliceIndex} :`,
      });
      contentParts.push({
        type: 'image_url',
        image_url: {
          url: `data:${slice.mimeType};base64,${slice.base64Data}`,
        },
      });
    }

    const res = await fetch(`${this.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: this.modelName,
        temperature: 0.2,
        response_format: { type: 'json_object' },
        messages: [{ role: 'user', content: contentParts }],
      }),
      signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`VLM Local HTTP ${res.status}: ${errText.slice(0, 140) || res.statusText}`);
    }

    const payload = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = payload.choices?.[0]?.message?.content;
    if (!content) {
      throw new Error('Serveur OpenAI-compatible a renvoyé une réponse vide');
    }

    return parseVlmBatchResponse(content, slices);
  }
}

export function createVlmProvider(settings: VlmSettings): VlmProvider | null {
  if (settings.mode === 'gemini') {
    return new GeminiFlashProvider(settings);
  }
  if (settings.mode === 'ollama') {
    return new OllamaLocalProvider(settings);
  }
  return null;
}
