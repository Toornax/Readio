const OLLAMA_BASE_RULE_IDS = [1001, 1002, 1003] as const;
const YOUTUBE_EMBED_RULE_IDS = [1005, 1006] as const;
let dynamicRefererCounter = 2000;

function getDnrApi(): typeof browser.declarativeNetRequest | null {
  if (
    typeof browser !== 'undefined' &&
    typeof browser.declarativeNetRequest?.updateSessionRules === 'function'
  ) {
    return browser.declarativeNetRequest;
  }
  return null;
}

/**
 * Injecte un en-tête `Referer` HTTPS propre uniquement pour les `<iframe>` YouTube
 * chargées depuis les vues de l'extension (`tabIds: [-1]` = Sidebar / Popup / Event Page),
 * évitant l'Erreur 153 de YouTube sans jamais altérer la navigation web classique.
 */
export async function ensureYouTubeEmbedRefererRules(): Promise<void> {
  const dnr = getDnrApi();
  if (!dnr) return;

  const targets = [
    { id: YOUTUBE_EMBED_RULE_IDS[0], domain: 'youtube-nocookie.com', ref: 'https://www.youtube-nocookie.com/' },
    { id: YOUTUBE_EMBED_RULE_IDS[1], domain: 'youtube.com', ref: 'https://www.youtube.com/' },
  ];

  const buildRules = (useTabIdFilter: boolean): Browser.declarativeNetRequest.Rule[] =>
    targets.map((t) => ({
      id: t.id,
      priority: 2,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          {
            header: 'Referer',
            operation: 'set',
            value: t.ref,
          },
        ],
      },
      condition: {
        urlFilter: `||${t.domain}/embed/`,
        resourceTypes: ['sub_frame', 'xmlhttprequest', 'other'],
        ...(useTabIdFilter ? { tabIds: [-1] } : {}),
      },
    }));

  try {
    await dnr.updateSessionRules({
      removeRuleIds: [...YOUTUBE_EMBED_RULE_IDS],
      addRules: buildRules(true),
    });
  } catch {
    try {
      await dnr.updateSessionRules({
        removeRuleIds: [...YOUTUBE_EMBED_RULE_IDS],
        addRules: buildRules(false),
      });
    } catch {
      // Non bloquant en environnement de test
    }
  }
}

/**
 * Supprime l'en-tête `Origin: moz-extension://...` vers Ollama / serveur VLM local
 * afin d'éviter l'erreur `403 Forbidden` par défaut d'Ollama sans exiger `OLLAMA_ORIGINS`.
 */
export async function ensureLocalVlmOriginRules(customBaseUrl?: string): Promise<void> {
  const dnr = getDnrApi();
  if (!dnr) return;

  const hosts = new Set<string>(['127.0.0.1:11434', 'localhost:11434']);
  if (customBaseUrl) {
    try {
      const parsed = new URL(customBaseUrl);
      if (parsed.host) {
        hosts.add(parsed.host);
      }
    } catch {
      // URL invalide ignorée
    }
  }

  const hostList = Array.from(hosts).slice(0, OLLAMA_BASE_RULE_IDS.length);
  const addRules: Browser.declarativeNetRequest.Rule[] = hostList.map((host, idx) => ({
    id: OLLAMA_BASE_RULE_IDS[idx]!,
    priority: 2,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [
        {
          header: 'Origin',
          operation: 'remove',
        },
      ],
    },
    condition: {
      urlFilter: `||${host}/`,
      resourceTypes: ['xmlhttprequest', 'other'],
    },
  }));

  try {
    await dnr.updateSessionRules({
      removeRuleIds: [...OLLAMA_BASE_RULE_IDS],
      addRules,
    });
  } catch {
    // Non bloquant si l'environnement restreint certaines règles de session
  }
}

/**
 * Injecte temporairement l'en-tête `Referer` du chapitre sur les domaines CDN des planches
 * pendant leur téléchargement par l'arrière-plan, puis nettoie les règles de session.
 */
export async function withImageRefererRules<T>(
  imageUrls: readonly string[],
  refererUrl: string,
  task: () => Promise<T>,
): Promise<T> {
  const dnr = getDnrApi();
  if (!dnr || !refererUrl.startsWith('http')) {
    return task();
  }

  let refererOrigin = refererUrl;
  try {
    refererOrigin = new URL(refererUrl).origin;
  } catch {
    // Garde refererUrl tel quel
  }

  const cdnHosts = new Set<string>();
  for (const raw of imageUrls) {
    if (!raw.startsWith('http://') && !raw.startsWith('https://')) continue;
    try {
      const u = new URL(raw);
      if (u.host) cdnHosts.add(u.host);
    } catch {
      // Ignoré
    }
  }

  if (cdnHosts.size === 0) {
    return task();
  }

  const allocatedIds: number[] = [];
  const addRules: Browser.declarativeNetRequest.Rule[] = [];

  for (const host of cdnHosts) {
    dynamicRefererCounter = 2000 + ((dynamicRefererCounter - 1999) % 800);
    const ruleId = dynamicRefererCounter;
    allocatedIds.push(ruleId);

    addRules.push({
      id: ruleId,
      priority: 3,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          {
            header: 'Referer',
            operation: 'set',
            value: refererUrl,
          },
          {
            header: 'Origin',
            operation: 'set',
            value: refererOrigin,
          },
        ],
      },
      condition: {
        urlFilter: `||${host}/`,
        resourceTypes: ['xmlhttprequest', 'image', 'other'],
      },
    });
  }

  try {
    await dnr.updateSessionRules({
      removeRuleIds: allocatedIds,
      addRules,
    });
  } catch {
    // Poursuit même si une règle échoue
  }

  try {
    return await task();
  } finally {
    try {
      await dnr.updateSessionRules({
        removeRuleIds: allocatedIds,
      });
    } catch {
      // Nettoyage best-effort
    }
  }
}
