import type { PanelImageDescriptor, ReadingPosition } from '@/shared/protocol';

/**
 * Conteneurs dédiés aux lecteurs de manhuas/webtoons les plus répandus
 * (Madara, Mangastream, Webtoons, Asura/Flame/Reaper Next.js, MangaDex, Komga, etc.)
 */
const DEDICATED_READER_SELECTORS = [
  '[data-manhua-reader]',
  '.reading-content',
  '.chapter-content',
  '#readerarea',
  '#chapter-images',
  '#vungdoc',
  '.viewer-cnt',
  '.viewer_lst',
  '.container-chapter-reader',
  '.read-container',
  '.chapter-viewer',
  '.page-break',
];

const FALLBACK_READER_SELECTOR = 'main, article, #content, #main';

const LAZY_ATTRS = [
  'data-src',
  'data-lazy-src',
  'data-original',
  'data-cfsrc',
  'data-actualsrc',
  'data-url',
  'data-lazy',
  'data-echo',
  'data-img',
  'data-pagespeed-lazy-src',
];

const PLACEHOLDER_URL_REGEX =
  /(?:^|\/)(?:placeholder|loading|spinner|spacer|blank|empty|lazy|pixel|1x1)(?:[-_.]|$)|\.(?:svg)(?:[?#]|$)/i;

const UI_CHROME_URL_REGEX =
  /(?:^|\/|[-_])(logo|avatar|icon|favicon|banner|ads?|emoji|badge|button|discord|patreon|ko-fi)(?:[-_./?]|$)/i;

const NEXT_CHAPTER_REGEX =
  /\b(chapitre\s*suivant|next\s*chapter|next\s*ep(?:isode)?|chap\.\s*suivant)\b|suivant\s*[→»›>]/i;

export function isPlaceholderOrNonPanelUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('javascript:') || trimmed.startsWith('about:')) {
    return true;
  }
  if (trimmed.startsWith('data:')) {
    // Les vrais chapitres ne sont jamais encodés en minuscule GIF/SVG inline (< 2 Ko = placeholder 1x1)
    if (/^data:image\/(?:gif|svg)/i.test(trimmed) || trimmed.length < 2048) {
      return true;
    }
    return false;
  }
  return PLACEHOLDER_URL_REGEX.test(trimmed) || UI_CHROME_URL_REGEX.test(trimmed);
}

function isFixedOrHiddenAncestry(el: HTMLElement): boolean {
  // Exclut explicitement les barres de navigation, en-têtes, pieds de page et commentaires
  if (el.closest('header, nav, footer, aside, .comments, #comments, [role="navigation"]')) {
    return true;
  }
  if (el.hidden || el.getAttribute('aria-hidden') === 'true') {
    return true;
  }
  const inlineStyle = el.getAttribute('style') || '';
  if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test(inlineStyle)) {
    return true;
  }
  return false;
}

/**
 * Détermine si un élément DOM est une planche de manhua/webtoon valide
 * (y compris lorsqu'elle est en attente de lazy-loading plus bas dans la page).
 */
export function isCandidatePanel(
  el: HTMLElement,
  insideDedicatedContainer = false,
): boolean {
  if (el.hasAttribute('data-manhua-panel')) {
    return true;
  }

  if (isFixedOrHiddenAncestry(el)) {
    return false;
  }

  if (el instanceof HTMLCanvasElement) {
    return insideDedicatedContainer && (el.width >= 280 || el.clientWidth >= 240);
  }

  if (!(el instanceof HTMLImageElement)) {
    return false;
  }

  const attrWidth = Number(el.getAttribute('width') || 0);
  const attrHeight = Number(el.getAttribute('height') || 0);
  if ((attrWidth > 0 && attrWidth < 180) || (attrHeight > 0 && attrHeight < 140)) {
    return false;
  }

  const rawSrc = el.currentSrc || el.getAttribute('src') || '';
  if (rawSrc && UI_CHROME_URL_REGEX.test(rawSrc)) {
    return false;
  }

  const hasLazyAttr = LAZY_ATTRS.some((attr) => {
    const val = el.getAttribute(attr);
    return Boolean(val && !isPlaceholderOrNonPanelUrl(val));
  });

  // Image déjà décodée (et qui n'est pas un simple placeholder 1x1 en attendant son data-src !)
  if (el.complete && el.naturalWidth > 0 && el.naturalHeight > 0 && !hasLazyAttr) {
    if (el.naturalWidth < 260 || el.naturalHeight < 180) {
      return false;
    }
    return true;
  }

  // Image rendue à l'écran avec une boîte déjà dimensionnée par le CSS du lecteur
  const rect = el.getBoundingClientRect();
  if (rect.width >= 260 && rect.height >= 180) {
    return true;
  }

  // Image en attente de lazy-loading plus bas dans le chapitre
  if (hasLazyAttr || insideDedicatedContainer) {
    return true;
  }

  const hasLazyProp = el.loading === 'lazy' || el.hasAttribute('data-srcset');
  const insideFallback = el.closest(FALLBACK_READER_SELECTOR) !== null;
  return hasLazyProp && insideFallback;
}

export function collectChapterPanels(root: ParentNode = document): HTMLElement[] {
  const explicitPanels = Array.from(
    root.querySelectorAll<HTMLElement>('[data-manhua-panel]'),
  );
  if (explicitPanels.length > 0) {
    return explicitPanels;
  }

  // 1. Cherche d'abord dans un conteneur de lecture dédié pour éviter de capturer
  //    les miniatures/couvertures/bannières situées en haut ou en bas de la page !
  for (const selector of DEDICATED_READER_SELECTORS) {
    const containers = Array.from(root.querySelectorAll<HTMLElement>(selector));
    if (containers.length === 0) continue;

    const candidates: HTMLElement[] = [];
    const seen = new Set<HTMLElement>();
    for (const container of containers) {
      const nodes = container.querySelectorAll<HTMLElement>('img, canvas');
      for (const node of nodes) {
        if (!seen.has(node) && isCandidatePanel(node, true)) {
          seen.add(node);
          candidates.push(node);
        }
      }
    }
    if (candidates.length >= 3) {
      return candidates;
    }
  }

  // 2. Repli universel (SPA / Next.js / Tailwind sans classes de thème connues) :
  //    regroupe les images par parent commun ou colonne principale de lecture.
  const allImgs = Array.from(root.querySelectorAll<HTMLImageElement>('img')).filter((img) =>
    isCandidatePanel(img, false),
  );

  if (allImgs.length <= 4) {
    return allImgs;
  }

  // Si un conteneur parent (section/div) regroupe la majorité des planches (>= 60%),
  // on isole ce conteneur afin d'éliminer les miniatures parasites en haut de page !
  const parentCounts = new Map<HTMLElement, HTMLImageElement[]>();
  for (const img of allImgs) {
    // Remonte de 1 à 2 niveaux (ex: <div class="panel-wrap"><img/></div> -> <div class="chapter-list">)
    const groupParent =
      img.parentElement?.parentElement ?? img.parentElement;
    if (!groupParent) continue;
    const list = parentCounts.get(groupParent) ?? [];
    list.push(img);
    parentCounts.set(groupParent, list);
  }

  let dominantList: HTMLImageElement[] | null = null;
  for (const list of parentCounts.values()) {
    if (
      list.length >= 3 &&
      list.length >= allImgs.length * 0.55 &&
      (!dominantList || list.length > dominantList.length)
    ) {
      dominantList = list;
    }
  }

  return dominantList ?? allImgs;
}

export function countLoadedPanels(panels: readonly HTMLElement[]): number {
  let loaded = 0;
  for (const panel of panels) {
    if (panel instanceof HTMLImageElement) {
      if (panel.complete && panel.naturalHeight >= 120 && panel.naturalWidth >= 180) {
        loaded += 1;
      }
    } else if (
      panel.getAttribute('data-loaded') !== 'false' &&
      panel.getBoundingClientRect().height > 40
    ) {
      loaded += 1;
    }
  }
  return loaded;
}

export interface PanelRectLike {
  top: number;
  height: number;
  width?: number;
}

/**
 * Calcule le couple { imageIndex, heightRatio } pour la ligne de regard `focalY`
 * (par défaut à 38 % de la hauteur de la fenêtre).
 * Ignore systématiquement toute planche non rendue (`height < 24 px` ou `width < 100 px`),
 * qu'elle soit au-dessus ou au-dessous de `focalY`, afin de ne JAMAIS rester bloqué sur index 0 !
 */
export function computeReadingCoordinates(
  rects: readonly PanelRectLike[],
  focalY: number,
): { imageIndex: number; heightRatio: number; progressRatio: number } {
  if (rects.length === 0) {
    return { imageIndex: 0, heightRatio: 0, progressRatio: 0 };
  }

  let bestIndex = -1;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (let i = 0; i < rects.length; i++) {
    const rect = rects[i]!;
    // Une planche de hauteur quasi-nulle (lazy-load non hydraté, placeholder 1x1, display:none)
    // ne peut JAMAIS être la planche actuellement lue à l'écran, même si son `top` vaut 0 !
    if (rect.height < 24 || (rect.width !== undefined && rect.width > 0 && rect.width < 100)) {
      continue;
    }

    const bottom = rect.top + rect.height;

    // La ligne focale traverse directement cette planche (intervalle semi-ouvert [top, bottom))
    if (focalY >= rect.top && focalY < bottom) {
      const ratio = Math.max(0, Math.min(1, (focalY - rect.top) / rect.height));
      const progress = Math.max(0, Math.min(1, (i + ratio) / rects.length));
      return {
        imageIndex: i,
        heightRatio: Number(ratio.toFixed(3)),
        progressRatio: Number(progress.toFixed(3)),
      };
    }

    const distance = focalY < rect.top ? rect.top - focalY : focalY - bottom;
    if (distance < bestDistance) {
      bestDistance = distance;
      bestIndex = i;
    }
  }

  if (bestIndex < 0) {
    return { imageIndex: 0, heightRatio: 0, progressRatio: 0 };
  }

  const closest = rects[bestIndex]!;
  const h = Math.max(1, closest.height);
  const clampedRatio =
    focalY < closest.top ? 0 : focalY > closest.top + h ? 1 : (focalY - closest.top) / h;
  const progress = Math.max(0, Math.min(1, (bestIndex + clampedRatio) / rects.length));

  return {
    imageIndex: bestIndex,
    heightRatio: Number(clampedRatio.toFixed(3)),
    progressRatio: Number(progress.toFixed(3)),
  };
}

/**
 * Détecte le lien HTML du bouton « Chapitre suivant » à partir de 80 % de lecture
 * afin d'anticiper le pré-chargement VLM.
 */
export function detectNextChapterLink(doc: Document = document): {
  url: string;
  title: string;
} | null {
  const explicit = doc.querySelector<HTMLAnchorElement>(
    'a[data-next-chapter], a[rel="next"], link[rel="next"]',
  );
  if (explicit && 'href' in explicit && explicit.href) {
    return {
      url: explicit.href,
      title: explicit.textContent?.trim() || 'Chapitre suivant',
    };
  }

  const anchors = Array.from(doc.querySelectorAll<HTMLAnchorElement>('a[href]'));
  for (const a of anchors) {
    const label = `${a.textContent ?? ''} ${a.getAttribute('aria-label') ?? ''} ${a.title ?? ''}`.trim();
    if (NEXT_CHAPTER_REGEX.test(label) && !a.href.startsWith('javascript:')) {
      return {
        url: a.href,
        title: a.textContent?.trim() || 'Chapitre suivant',
      };
    }
  }

  return null;
}

export function buildReadingPositionSample(params: {
  panels: readonly HTMLElement[];
  viewportHeight: number;
  scrollVelocityPxPerSec: number;
  now: number;
}): ReadingPosition {
  const focalY = params.viewportHeight * 0.38;
  const rects = params.panels.map((p) => p.getBoundingClientRect());
  const coords = computeReadingCoordinates(rects, focalY);

  return {
    imageIndex: coords.imageIndex,
    heightRatio: coords.heightRatio,
    totalImages: params.panels.length,
    loadedImages: countLoadedPanels(params.panels),
    scrollVelocityPxPerSec: Math.round(params.scrollVelocityPxPerSec),
    progressRatio: coords.progressRatio,
    timestamp: params.now,
  };
}

function resolveCandidateUrl(raw: string | null | undefined, baseUrl: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (isPlaceholderOrNonPanelUrl(trimmed)) {
    return null;
  }
  try {
    return new URL(trimmed, baseUrl).href;
  } catch {
    return null;
  }
}

function pickBestUrlFromSrcset(srcset: string | null, baseUrl: string): string | null {
  if (!srcset) return null;
  const entries = srcset
    .split(',')
    .map((part) => part.trim().split(/\s+/)[0])
    .filter((u): u is string => Boolean(u));
  // Prend la dernière entrée (souvent la meilleure résolution) ou la première valide
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const resolved = resolveCandidateUrl(entries[i], baseUrl);
    if (resolved) return resolved;
  }
  return null;
}

export function extractPanelImageUrl(panel: HTMLElement, baseUrl: string): string | null {
  const explicitAttr = panel.getAttribute('data-panel-image');
  if (explicitAttr) {
    return resolveCandidateUrl(explicitAttr, baseUrl);
  }

  const img =
    panel instanceof HTMLImageElement ? panel : panel.querySelector<HTMLImageElement>('img');

  if (img) {
    // 1. Si l'image est déjà chargée avec de vraies dimensions de planche (>= 260x180),
    //    `currentSrc` est garanti d'être la vraie planche affichée à l'écran !
    if (img.complete && img.naturalWidth >= 260 && img.naturalHeight >= 180) {
      const liveLoaded = resolveCandidateUrl(img.currentSrc || img.getAttribute('src'), baseUrl);
      if (liveLoaded) return liveLoaded;
    }

    // 2. Sinon, inspecte tous les attributs lazy-load connus avant `src` (qui peut être un placeholder 1x1)
    for (const attr of LAZY_ATTRS) {
      const val = img.getAttribute(attr);
      const resolved = resolveCandidateUrl(val, baseUrl);
      if (resolved) return resolved;
    }

    const lazySrcset =
      pickBestUrlFromSrcset(img.getAttribute('data-srcset'), baseUrl) ??
      pickBestUrlFromSrcset(img.getAttribute('srcset'), baseUrl);
    if (lazySrcset) return lazySrcset;

    if (img.parentElement?.tagName === 'PICTURE') {
      const sources = Array.from(img.parentElement.querySelectorAll('source'));
      for (const source of sources) {
        const picUrl =
          pickBestUrlFromSrcset(source.getAttribute('data-srcset'), baseUrl) ??
          pickBestUrlFromSrcset(source.getAttribute('srcset'), baseUrl);
        if (picUrl) return picUrl;
      }
    }

    const direct = resolveCandidateUrl(img.currentSrc || img.getAttribute('src'), baseUrl);
    if (direct) return direct;
  }

  return null;
}

export function extractPanelImageDescriptors(
  panels: readonly HTMLElement[],
  baseUrl: string,
): PanelImageDescriptor[] {
  const descriptors: PanelImageDescriptor[] = [];
  panels.forEach((panel, index) => {
    const url = extractPanelImageUrl(panel, baseUrl);
    if (url) {
      descriptors.push({ index, url });
    }
  });
  return descriptors;
}

/**
 * Extrait les URLs de planches depuis le HTML brut du chapitre suivant (pré-analyse à 80%).
 */
export function extractPanelUrlsFromHtml(html: string, pageUrl: string): string[] {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const panels = collectChapterPanels(doc);
  const descriptors = extractPanelImageDescriptors(panels, pageUrl);
  return descriptors.map((d) => d.url);
}
