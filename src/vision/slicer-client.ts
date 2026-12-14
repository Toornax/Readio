import type { PanelImageDescriptor } from '@/shared/protocol';
import type {
  SlicerWorkerRequest,
  SlicerWorkerResponse,
  WorkerPanelBlobInput,
} from './image-slicer.worker';
import { withImageRefererRules } from './network-rules';
import type { EncodedStripSlice } from './strip-layout';

export interface FetchAndSliceOptions {
  refererUrl: string;
  targetWidth?: number;
  maxSliceHeight?: number;
  webpQuality?: number;
  sliceIndexOffset?: number;
}

/**
 * Client côté Event Page :
 * 1. Télécharge les images en contournant la protection `Referer` via declarativeNetRequest.
 * 2. Délègue le décodage `ImageBitmap`, l'assemblage virtuel et l'encodage WebP (512 px, q=0.5)
 *    à un `Web Worker` dédié pour ne jamais bloquer le thread Web Audio.
 */
export class ImageSlicerClient {
  private worker: Worker | null = null;
  private nextRequestId = 1;
  private pending = new Map<
    number,
    {
      resolve: (slices: EncodedStripSlice[]) => void;
      reject: (err: Error) => void;
    }
  >();

  public async fetchAndSlicePanels(
    panels: readonly PanelImageDescriptor[],
    options: FetchAndSliceOptions,
  ): Promise<EncodedStripSlice[]> {
    if (panels.length === 0) return [];

    const blobs = await this.downloadPanelBlobs(panels, options.refererUrl);
    if (blobs.length === 0) return [];

    return this.sliceBlobsInWorker(blobs, {
      targetWidth: options.targetWidth ?? 512,
      maxSliceHeight: options.maxSliceHeight ?? 2000,
      webpQuality: options.webpQuality ?? 0.5,
      sliceIndexOffset: options.sliceIndexOffset ?? 0,
    });
  }

  public dispose(): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    for (const entry of this.pending.values()) {
      entry.reject(new Error('ImageSlicerClient arrêté'));
    }
    this.pending.clear();
  }

  private async downloadPanelBlobs(
    panels: readonly PanelImageDescriptor[],
    refererUrl: string,
  ): Promise<WorkerPanelBlobInput[]> {
    const urls = panels.map((p) => p.url);

    return withImageRefererRules(urls, refererUrl, async () => {
      const results = await Promise.all(
        panels.map(async (panel): Promise<WorkerPanelBlobInput | null> => {
          try {
            const response = await fetch(panel.url, {
              credentials: 'omit',
              cache: 'force-cache',
            });
            if (!response.ok) return null;
            const blob = await response.blob();
            // SVG non supporté directement par createImageBitmap sur certains moteurs :
            // on convertit uniquement les blobs image non vides
            if (blob.size === 0) return null;
            return {
              imageIndex: panel.index,
              blob,
            };
          } catch {
            return null;
          }
        }),
      );

      return results.filter((item): item is WorkerPanelBlobInput => item !== null);
    });
  }

  private sliceBlobsInWorker(
    panels: WorkerPanelBlobInput[],
    params: {
      targetWidth: number;
      maxSliceHeight: number;
      webpQuality: number;
      sliceIndexOffset: number;
    },
  ): Promise<EncodedStripSlice[]> {
    const worker = this.ensureWorker();
    const requestId = this.nextRequestId++;

    return new Promise<EncodedStripSlice[]>((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject });
      const msg: SlicerWorkerRequest = {
        requestId,
        panels,
        ...params,
      };
      worker.postMessage(msg);
    });
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;

    const worker = new Worker(
      new URL('./image-slicer.worker.ts', import.meta.url),
      { type: 'module' },
    );

    worker.addEventListener('message', (event: MessageEvent<SlicerWorkerResponse>) => {
      const res = event.data;
      const entry = this.pending.get(res.requestId);
      if (!entry) return;
      this.pending.delete(res.requestId);

      if (res.ok) {
        entry.resolve(res.slices);
      } else {
        entry.reject(new Error(res.error));
      }
    });

    worker.addEventListener('error', (err) => {
      for (const entry of this.pending.values()) {
        entry.reject(new Error(err.message || 'Erreur Web Worker OffscreenCanvas'));
      }
      this.pending.clear();
      this.worker = null;
    });

    this.worker = worker;
    return worker;
  }
}
