import {
  arrayBufferToBase64,
  computeVirtualStripSlices,
  type EncodedStripSlice,
  type SourcePanelDimension,
} from './strip-layout';

export interface WorkerPanelBlobInput {
  imageIndex: number;
  blob: Blob;
}

export interface SlicerWorkerRequest {
  requestId: number;
  panels: WorkerPanelBlobInput[];
  targetWidth: number;
  maxSliceHeight: number;
  webpQuality: number;
  sliceIndexOffset: number;
}

export type SlicerWorkerResponse =
  | {
      requestId: number;
      ok: true;
      slices: EncodedStripSlice[];
    }
  | {
      requestId: number;
      ok: false;
      error: string;
    };

async function processPanelsToWebpSlices(req: SlicerWorkerRequest): Promise<EncodedStripSlice[]> {
  const bitmaps = new Map<number, ImageBitmap>();
  const dimensions: SourcePanelDimension[] = [];

  try {
    for (const item of req.panels) {
      try {
        const bmp = await createImageBitmap(item.blob);
        // Ignore les placeholders lazy-load 1x1 ou mini-spinners (< 160x120)
        if (bmp.width < 160 || bmp.height < 120) {
          bmp.close();
          continue;
        }
        bitmaps.set(item.imageIndex, bmp);
        dimensions.push({
          imageIndex: item.imageIndex,
          width: bmp.width,
          height: bmp.height,
        });
      } catch {
        // Ignore une image corrompue sans faire échouer tout le lot
      }
    }

    const plans = computeVirtualStripSlices(dimensions, {
      targetWidth: req.targetWidth,
      maxSliceHeight: req.maxSliceHeight,
      sliceIndexOffset: req.sliceIndexOffset,
    });

    const encodedSlices: EncodedStripSlice[] = [];

    for (const plan of plans) {
      const canvas = new OffscreenCanvas(plan.width, plan.height);
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error('Impossible d’initialiser OffscreenCanvas 2D dans le Worker');
      }

      // Fond sombre neutre pour éviter artefacts alpha en WebP
      ctx.fillStyle = '#0b0d14';
      ctx.fillRect(0, 0, plan.width, plan.height);

      for (const cmd of plan.draws) {
        const bmp = bitmaps.get(cmd.imageIndex);
        if (!bmp) continue;
        ctx.drawImage(
          bmp,
          0,
          cmd.srcY,
          cmd.srcWidth,
          cmd.srcHeight,
          0,
          cmd.destY,
          cmd.destWidth,
          cmd.destHeight,
        );
      }

      let outBlob: Blob;
      try {
        outBlob = await canvas.convertToBlob({
          type: 'image/webp',
          quality: req.webpQuality,
        });
      } catch {
        outBlob = await canvas.convertToBlob({
          type: 'image/jpeg',
          quality: req.webpQuality,
        });
      }

      const buf = await outBlob.arrayBuffer();
      encodedSlices.push({
        sliceIndex: plan.sliceIndex,
        width: plan.width,
        height: plan.height,
        startImage: plan.startImage,
        startRatio: plan.startRatio,
        endImage: plan.endImage,
        endRatio: plan.endRatio,
        mimeType: outBlob.type || 'image/webp',
        base64Data: arrayBufferToBase64(buf),
        byteLength: buf.byteLength,
      });
    }

    return encodedSlices;
  } finally {
    for (const bmp of bitmaps.values()) {
      bmp.close();
    }
  }
}

self.addEventListener('message', (event: MessageEvent<SlicerWorkerRequest>) => {
  const req = event.data;
  void processPanelsToWebpSlices(req)
    .then((slices) => {
      const res: SlicerWorkerResponse = {
        requestId: req.requestId,
        ok: true,
        slices,
      };
      self.postMessage(res);
    })
    .catch((err: unknown) => {
      const res: SlicerWorkerResponse = {
        requestId: req.requestId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
      self.postMessage(res);
    });
});
