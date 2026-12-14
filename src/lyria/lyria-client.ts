export interface LyriaReferenceImage {
  mimeType: string;
  base64Data: string;
}

export interface LyriaGeneratedAudio {
  audioData: ArrayBuffer;
  mimeType: string;
  structureNotes: string;
  usedSceneImage: boolean;
}

interface InteractionContentBlock {
  type?: string;
  data?: string;
  mime_type?: string;
  mimeType?: string;
  text?: string;
  inlineData?: {
    data?: string;
    mimeType?: string;
  };
}

interface InteractionResponseShape {
  id?: string;
  status?: string;
  output_audio?: {
    data?: string;
    mime_type?: string;
    mimeType?: string;
  };
  output_text?: string;
  outputs?: InteractionContentBlock[];
  steps?: Array<{
    type?: string;
    content?: InteractionContentBlock[];
  }>;
  candidates?: Array<{
    finishReason?: string;
    content?: {
      parts?: InteractionContentBlock[];
    };
  }>;
}

export function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const cleaned = base64.replace(/\s+/g, '');
  const binary = atob(cleaned);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

/**
 * Extrait le bloc audio Base64 (MP3 / WAV) et les éventuelles notes de structure
 * depuis une réponse `v1beta/interactions` (Lyria 3.5 / Lyria 3 Clip) ou `:generateContent`.
 */
export function extractAudioFromLyriaResponse(rawPayload: unknown): {
  base64Audio: string;
  mimeType: string;
  structureNotes: string;
} {
  if (!rawPayload || typeof rawPayload !== 'object') {
    throw new Error('Réponse Lyria invalide (payload non-objet)');
  }

  const payload = rawPayload as InteractionResponseShape;
  const notes: string[] = [];
  let base64Audio = '';
  let mimeType = 'audio/mpeg';

  // 1. Schéma officiel Interactions API : steps[] -> type === 'model_output' -> content[]
  if (Array.isArray(payload.steps)) {
    for (const step of payload.steps) {
      if (step?.type && step.type !== 'model_output') continue;
      for (const block of step?.content ?? []) {
        if (block?.type === 'audio' && typeof block.data === 'string' && block.data.length > 0) {
          base64Audio = block.data;
          mimeType = block.mime_type || block.mimeType || 'audio/mpeg';
        } else if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          notes.push(block.text.trim());
        }
      }
    }
  }

  // 2. Propriété raccourcie output_audio / outputs[]
  if (!base64Audio && payload.output_audio?.data) {
    base64Audio = payload.output_audio.data;
    mimeType = payload.output_audio.mime_type || payload.output_audio.mimeType || 'audio/mpeg';
  }

  if (!base64Audio && Array.isArray(payload.outputs)) {
    for (const block of payload.outputs) {
      if (block?.type === 'audio' && typeof block.data === 'string' && block.data.length > 0) {
        base64Audio = block.data;
        mimeType = block.mime_type || block.mimeType || 'audio/mpeg';
      } else if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        notes.push(block.text.trim());
      }
    }
  }

  // 3. Compatibilité :generateContent (candidates[].content.parts[].inlineData)
  if (!base64Audio && Array.isArray(payload.candidates)) {
    const parts = payload.candidates[0]?.content?.parts ?? [];
    for (const part of parts) {
      const inline = part?.inlineData;
      if (inline?.data && (!inline.mimeType || inline.mimeType.startsWith('audio/'))) {
        base64Audio = inline.data;
        mimeType = inline.mimeType || 'audio/mpeg';
      } else if (typeof part?.text === 'string' && part.text.trim()) {
        notes.push(part.text.trim());
      }
    }
  }

  if (notes.length === 0 && typeof payload.output_text === 'string' && payload.output_text.trim()) {
    notes.push(payload.output_text.trim());
  }

  if (!base64Audio) {
    const finishReason = payload.candidates?.[0]?.finishReason || payload.status || 'inconnu';
    throw new Error(
      `Lyria n'a renvoyé aucun flux audio (statut : ${finishReason}). Si un filtre de sécurité s'est déclenché, simplifiez le prompt.`,
    );
  }

  // Normalise 'audio/mp3' en 'audio/mpeg' pour un décodage Web Audio standard sur Firefox
  const normalizedMime =
    mimeType.toLowerCase() === 'audio/mp3' ? 'audio/mpeg' : mimeType;

  return {
    base64Audio,
    mimeType: normalizedMime,
    structureNotes: notes.join('\n').slice(0, 500),
  };
}

function formatLyriaHttpError(status: number, bodyText: string, model: string): string {
  const snippet = bodyText.slice(0, 160);
  if (status === 401 || status === 403) {
    return `Accès Lyria refusé (HTTP ${status}) — Vérifiez votre clé Google AI Studio et que votre projet dispose de l'accès à ${model} (forfait AI Pro / facturation activée).`;
  }
  if (status === 429) {
    return `Quota Lyria atteint (HTTP 429) — Patientez quelques instants avant de générer une nouvelle piste.`;
  }
  if (status === 404) {
    return `Modèle Lyria introuvable (${model}, HTTP 404) — Essayez "lyria-3-clip-preview" ou "lyria-3.5".`;
  }
  return `Erreur Lyria HTTP ${status} : ${snippet || 'Requête rejetée'}`;
}

/**
 * Génère une piste musicale MP3/WAV via l'API officielle Gemini Interactions (`v1beta/interactions`)
 * avec support multimodal optionnel (image WebP de la planche en cours + prompt musical).
 */
export async function generateLyriaMusicTrack(params: {
  apiKey: string;
  model: string;
  prompt: string;
  referenceImage?: LyriaReferenceImage | null;
  signal?: AbortSignal;
}): Promise<LyriaGeneratedAudio> {
  const apiKey = params.apiKey.trim();
  if (!apiKey) {
    throw new Error(
      'Clé API Google AI Studio manquante — Renseignez-la dans le Studio Lyria ou Vision IA.',
    );
  }

  const model = params.model.trim() || 'lyria-3-clip-preview';
  const endpoint = 'https://generativelanguage.googleapis.com/v1beta/interactions';

  const sendInteractionsRequest = async (withImage: boolean): Promise<Response> => {
    const inputPayload =
      withImage && params.referenceImage
        ? [
            { type: 'text', text: params.prompt },
            {
              type: 'image',
              mime_type: params.referenceImage.mimeType,
              data: params.referenceImage.base64Data,
            },
          ]
        : params.prompt;

    return fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        model,
        input: inputPayload,
      }),
      signal: params.signal,
    });
  };

  let usedSceneImage = Boolean(params.referenceImage);
  let res = await sendInteractionsRequest(usedSceneImage);

  // Repli automatique texte-seul si une variante de modèle rejette l'entrée image avec HTTP 400
  if (!res.ok && res.status === 400 && usedSceneImage) {
    usedSceneImage = false;
    res = await sendInteractionsRequest(false);
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(formatLyriaHttpError(res.status, errText, model));
  }

  const json = (await res.json()) as unknown;
  const extracted = extractAudioFromLyriaResponse(json);
  const audioData = base64ToArrayBuffer(extracted.base64Audio);

  if (audioData.byteLength < 64) {
    throw new Error('Flux audio Lyria vide ou tronqué');
  }

  return {
    audioData,
    mimeType: extracted.mimeType,
    structureNotes: extracted.structureNotes,
    usedSceneImage,
  };
}
