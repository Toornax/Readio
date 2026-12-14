export interface SourcePanelDimension {
  /** Index global de la planche dans le chapitre (0-based) */
  imageIndex: number;
  width: number;
  height: number;
}

export interface SliceDrawCommand {
  imageIndex: number;
  /** Ordonnée source Y dans l'image originale (px) */
  srcY: number;
  /** Hauteur source à prélever dans l'image originale (px) */
  srcHeight: number;
  /** Largeur source complète (px) */
  srcWidth: number;
  /** Ordonnée destination Y dans l'OffscreenCanvas de la tranche (px) */
  destY: number;
  /** Hauteur destination redimensionnée dans la tranche (px) */
  destHeight: number;
  /** Largeur destination dans la tranche (px) */
  destWidth: number;
}

export interface VirtualStripSlicePlan {
  sliceIndex: number;
  width: number;
  height: number;
  startImage: number;
  startRatio: number;
  endImage: number;
  endRatio: number;
  draws: SliceDrawCommand[];
}

export interface EncodedStripSlice {
  sliceIndex: number;
  width: number;
  height: number;
  startImage: number;
  startRatio: number;
  endImage: number;
  endRatio: number;
  mimeType: string;
  base64Data: string;
  byteLength: number;
}

export interface StripLayoutOptions {
  targetWidth?: number;
  maxSliceHeight?: number;
  sliceIndexOffset?: number;
}

/**
 * Assemble virtuellement une séquence de planches redimensionnées à `targetWidth` (512 px)
 * en un ruban vertical continu, puis le découpe en tranches de `maxSliceHeight` (2000 px)
 * tout en conservant la correspondance exacte `{ startImage, startRatio, endImage, endRatio }`.
 */
export function computeVirtualStripSlices(
  panels: readonly SourcePanelDimension[],
  options: StripLayoutOptions = {},
): VirtualStripSlicePlan[] {
  const targetWidth = options.targetWidth ?? 512;
  const maxSliceHeight = options.maxSliceHeight ?? 2000;
  const sliceIndexOffset = options.sliceIndexOffset ?? 0;

  const validPanels = panels.filter((p) => p.width > 0 && p.height > 0);
  if (validPanels.length === 0) {
    return [];
  }

  interface ScaledSegment {
    imageIndex: number;
    origW: number;
    origH: number;
    scaledW: number;
    scaledH: number;
    ribbonTop: number;
    ribbonBottom: number;
  }

  const segments: ScaledSegment[] = [];
  let cursorY = 0;

  for (const p of validPanels) {
    const scale = targetWidth / p.width;
    const scaledH = Math.max(1, Math.round(p.height * scale));
    segments.push({
      imageIndex: p.imageIndex,
      origW: p.width,
      origH: p.height,
      scaledW: targetWidth,
      scaledH,
      ribbonTop: cursorY,
      ribbonBottom: cursorY + scaledH,
    });
    cursorY += scaledH;
  }

  const totalRibbonHeight = cursorY;
  const slices: VirtualStripSlicePlan[] = [];
  let sliceTop = 0;
  let localSliceIdx = 0;

  while (sliceTop < totalRibbonHeight) {
    const sliceBottom = Math.min(totalRibbonHeight, sliceTop + maxSliceHeight);
    const sliceHeight = sliceBottom - sliceTop;

    const draws: SliceDrawCommand[] = [];
    let firstSeg: ScaledSegment | null = null;
    let firstRatio = 0;
    let lastSeg: ScaledSegment | null = null;
    let lastRatio = 1;

    for (const seg of segments) {
      if (seg.ribbonBottom <= sliceTop || seg.ribbonTop >= sliceBottom) {
        continue;
      }

      const overlapTop = Math.max(sliceTop, seg.ribbonTop);
      const overlapBottom = Math.min(sliceBottom, seg.ribbonBottom);
      const overlapH = overlapBottom - overlapTop;
      if (overlapH <= 0) continue;

      const ratioStart = (overlapTop - seg.ribbonTop) / seg.scaledH;
      const ratioEnd = (overlapBottom - seg.ribbonTop) / seg.scaledH;

      if (!firstSeg) {
        firstSeg = seg;
        firstRatio = ratioStart;
      }
      lastSeg = seg;
      lastRatio = ratioEnd;

      const srcY = ratioStart * seg.origH;
      const srcHeight = Math.max(1, (ratioEnd - ratioStart) * seg.origH);
      const destY = overlapTop - sliceTop;

      draws.push({
        imageIndex: seg.imageIndex,
        srcY,
        srcHeight,
        srcWidth: seg.origW,
        destY,
        destHeight: overlapH,
        destWidth: targetWidth,
      });
    }

    if (draws.length > 0 && firstSeg && lastSeg) {
      slices.push({
        sliceIndex: sliceIndexOffset + localSliceIdx,
        width: targetWidth,
        height: sliceHeight,
        startImage: firstSeg.imageIndex,
        startRatio: Number(Math.max(0, Math.min(1, firstRatio)).toFixed(3)),
        endImage: lastSeg.imageIndex,
        endRatio: Number(Math.max(0, Math.min(1, lastRatio)).toFixed(3)),
        draws,
      });
      localSliceIdx += 1;
    }

    sliceTop = sliceBottom;
  }

  return slices;
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}
