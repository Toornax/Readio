import type { PanelImageDescriptor, ReadingPosition } from '@/shared/protocol';

const READER_CONTAINER_SELECTOR =
  '[data-manhua-reader], .reading-content, .chapter-content, #readerarea, .viewer-cnt, .container-chapter-reader, main, article';

const LAZY_ATTRS = ['data-src', 'data-original', 'data-lazy-src', 'data-cfsrc'];

const NEXT_CHAPTER_REGEX =
  /\b(chapitre\s*suivant|next\s*chapter|next\s*ep(?:isode)?|chap\.\s*suivant)\b|suivant\s*[→»›>]/i;

/**
 * Détermine si un élément DOM est une planche de manhua/webtoon valide
 * (y compris lorsqu'elle n'est pas encore chargée et que sa hauteur vaut 0 px).
 */
export function isCandidatePanel(el: HTMLElement): boolean {
  if (el.hasAttribute('data-manhua-panel')) {
    return true;
  }

  if (!(el instanceof HTMLImageElement)) {
    return false;
  }

  // Exclut les icônes/avatars explicitement petits
  const attrWidth = Number(el.getAttribute('width') || 0);
  const attrHeight = Number(el.getAttribute('height') || 0);
  if ((attrWidth > 0 && attrWidth < 160) || (attrHeight > 0 && attrHeight < 140)) {
    return false;
  }

  const src = el.currentSrc || el.getAttribute('src') || '';
  if (/logo|avatar|icon|banner|ads?|emoji/i.test(src)) {
    return false;
  }

  // Image déjà décodée : filtre sur les dimensions réelles
  if (el.complete && el.naturalWidth > 0 && el.naturalHeight > 0) {
    return el.naturalWidth >= 280 && el.naturalHeight >= 200;
  }

  // Image en attente de lazy-loading (hauteur potentiellement nulle)
  const hasLazyHint =
    el.loading === 'lazy' || LAZY_ATTRS.some((attr) => el.hasAttribute(attr));
  const insideReaderContainer = el.closest(READER_CONTAINER_SELECTOR) !== null;

  return hasLazyHint || insideReaderContainer;
}

export function collectChapterPanels(root: ParentNode = document): HTMLElement[] {
  const explicitPanels = Array.from(
    root.querySelectorAll<HTMLElement>('[data-manhua-panel]'),
  );
  if (explicitPanels.length > 0) {
    return explicitPanels;
  }

  const images = Array.from(root.querySelectorAll<HTMLImageElement>('img'));
  return images.filter((img) => isCandidatePanel(img));
}

export function countLoadedPanels(panels: readonly HTMLElement[]): number {
  let loaded = 0;
  for (const panel of panels) {
    if (panel instanceof HTMLImageElement) {
      if (panel.complete && panel.naturalHeight > 0) loaded += 1;
    } else if (panel.getAttribute('data-loaded') !== 'false' && panel.getBoundingClientRect().height > 20) {
      loaded += 1;
    }
  }
  return loaded;
}

export interface PanelRectLike {
  top: number;
  height: number;
}

/**
 * Calcule le couple { imageIndex, heightRatio } pour la ligne de regard `focalY`
 * (par défaut à 38 % de la hauteur de la fenêtre).
 * Insensible aux planches non chargées (height === 0) plus bas dans le DOM.
 */
export function computeReadingCoordinates(
  rects: readonly PanelRectLike[],
  focalY: number,
): { imageIndex: number; heightRatio: number; progressRatio: number } {
  if (rects.length === 0) {
    return { imageIndex: 0, heightRatio: 0, progressRatio: 0 };
  }

  let bestIndex = 0;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (let i = 0; i < rects.length; i++) {
    const rect = rects[i]!;
    // Ignore les planches non encore chargées (hauteur nulle) hors de la zone visible
    if (rect.height <= 1 && rect.top > focalY + 8) {
      continue;
    }

    const effectiveHeight = Math.max(1, rect.height);
    const bottom = rect.top + effectiveHeight;

    // La ligne focale traverse directement cette planche (intervalle semi-ouvert [top, bottom))
    if (focalY >= rect.top && focalY < bottom) {
      const ratio = Math.max(0, Math.min(1, (focalY - rect.top) / effectiveHeight));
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
 * afin d'anticiper le pré-chargement VLM (Phase 2/4).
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
  if (!trimmed || trimmed.startsWith('javascript:') || trimmed.startsWith('about:')) {
    return null;
  }
  try {
    return new URL(trimmed, baseUrl).href;
  } catch {
    return null;
  }
}

export function extractPanelImageUrl(panel: HTMLElement, baseUrl: string): string | null {
  const explicitAttr = panel.getAttribute('data-panel-image');
  if (explicitAttr) {
    return resolveCandidateUrl(explicitAttr, baseUrl);
  }

  const img =
    panel instanceof HTMLImageElement ? panel : panel.querySelector<HTMLImageElement>('img');

  if (img) {
    // Priorité aux attributs lazy-load réels avant un éventuel placeholder 1x1 en `src`
    for (const attr of LAZY_ATTRS) {
      const val = img.getAttribute(attr);
      const resolved = resolveCandidateUrl(val, baseUrl);
      if (resolved) return resolved;
    }

    const srcset = img.getAttribute('srcset');
    if (srcset) {
      const firstEntry = srcset.split(',')[0]?.trim().split(/\s+/)[0];
      const resolved = resolveCandidateUrl(firstEntry, baseUrl);
      if (resolved) return resolved;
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

