import {
  buildReadingPositionSample,
  collectChapterPanels,
  countLoadedPanels,
  detectNextChapterLink,
  extractPanelImageDescriptors,
} from '@/reader/panel-tracker';
import { PORT_READER, type ReaderToBgMessage } from '@/shared/protocol';

const TICK_INTERVAL_MS = 100; // 10 Hz
const ACTIVE_DWELL_WINDOW_MS = 3500; // Continue à échantillonner à 10 Hz après l'arrêt du scroll pour valider l'hystérésis 2s
const MIN_PANELS_FOR_AUTO_ACTIVATION = 3;

export default defineContentScript({
  matches: ['<all_urls>'],
  runAt: 'document_idle',
  main(ctx) {
    let panels: HTMLElement[] = [];
    let lastManifestSignature = '';
    const nearViewportSet = new Set<HTMLElement>();
    let port: Browser.runtime.Port | null = null;

    let lastScrollY = window.scrollY;
    let lastSampleTime = performance.now();
    let lastScrollActivityTime = performance.now();
    let lastIdleHeartbeatTime = 0;
    let smoothedVelocity = 0;
    let sentNextChapterHint = false;

    const intersectionObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.target instanceof HTMLElement) {
            if (entry.isIntersecting) {
              nearViewportSet.add(entry.target);
            } else {
              nearViewportSet.delete(entry.target);
            }
          }
        }
      },
      { rootMargin: '500px 0px 500px 0px', threshold: [0, 0.25, 0.5, 0.75, 1] },
    );

    const isReaderPage = (): boolean => {
      return (
        document.querySelector('[data-manhua-reader]') !== null ||
        panels.length >= MIN_PANELS_FOR_AUTO_ACTIVATION
      );
    };

    const emitPanelsManifestIfChanged = (force = false): void => {
      if (!isReaderPage() || document.visibilityState !== 'visible') return;
      const descriptors = extractPanelImageDescriptors(panels, window.location.href);
      if (descriptors.length === 0) return;

      const sig = descriptors.map((d) => `${d.index}:${d.url}`).join('|');
      if (!force && sig === lastManifestSignature) return;
      lastManifestSignature = sig;

      sendToBackground({
        type: 'CHAPTER_PANELS_MANIFEST',
        url: window.location.href,
        title: document.title || 'Chapitre Manhua',
        refererUrl: window.location.href,
        panels: descriptors,
      });
    };

    const ensurePort = (): Browser.runtime.Port | null => {
      if (port) return port;
      if (!isReaderPage()) return null;

      try {
        const connected = browser.runtime.connect({ name: PORT_READER });
        connected.onDisconnect.addListener(() => {
          port = null;
          lastManifestSignature = '';
        });
        port = connected;

        sendToBackground({
          type: 'CHAPTER_HELLO',
          url: window.location.href,
          title: document.title || 'Chapitre Manhua',
          totalImages: panels.length,
          loadedImages: countLoadedPanels(panels),
        });
        emitPanelsManifestIfChanged(true);
        return port;
      } catch {
        port = null;
        return null;
      }
    };

    const sendToBackground = (message: ReaderToBgMessage): void => {
      const activePort = port ?? ensurePort();
      if (!activePort) return;
      try {
        activePort.postMessage(message);
      } catch {
        port = null;
      }
    };

    const refreshPanels = (): void => {
      const discovered = collectChapterPanels(document);
      const sameElements =
        discovered.length === panels.length && discovered.every((el, i) => el === panels[i]);

      if (!sameElements) {
        panels = discovered;
        intersectionObserver.disconnect();
        nearViewportSet.clear();
        for (const panel of panels) {
          intersectionObserver.observe(panel);
        }

        if (isReaderPage() && document.visibilityState === 'visible') {
          sendToBackground({
            type: 'CHAPTER_HELLO',
            url: window.location.href,
            title: document.title || 'Chapitre Manhua',
            totalImages: panels.length,
            loadedImages: countLoadedPanels(panels),
          });
        }
      }

      emitPanelsManifestIfChanged(false);
    };

    // Surveillance dynamique des planches injectées en lazy-loading ou infinite scroll
    const mutationObserver = new MutationObserver(() => {
      refreshPanels();
    });

    if (document.body) {
      mutationObserver.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['src', 'data-src', 'data-loaded', 'data-manhua-panel', 'data-panel-image'],
      });
    }

    const onScrollOrResize = (): void => {
      lastScrollActivityTime = performance.now();
    };

    window.addEventListener('scroll', onScrollOrResize, { passive: true });
    window.addEventListener('resize', onScrollOrResize, { passive: true });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && isReaderPage()) {
        lastScrollActivityTime = performance.now();
        sendToBackground({
          type: 'CHAPTER_HELLO',
          url: window.location.href,
          title: document.title || 'Chapitre Manhua',
          totalImages: panels.length,
          loadedImages: countLoadedPanels(panels),
        });
        emitPanelsManifestIfChanged(true);
      }
    });

    refreshPanels();

    // Boucle d'échantillonnage 10 Hz
    const timerId = window.setInterval(() => {
      if (ctx.isInvalid) {
        window.clearInterval(timerId);
        return;
      }

      if (document.visibilityState !== 'visible' || !isReaderPage()) {
        return;
      }

      const perfNow = performance.now();
      const dtSec = Math.max(0.016, (perfNow - lastSampleTime) / 1000);
      const currentY = window.scrollY;
      const instantVelocity = (currentY - lastScrollY) / dtSec;

      // Lissage exponentiel léger de la vitesse de défilement
      smoothedVelocity = smoothedVelocity * 0.55 + instantVelocity * 0.45;
      if (Math.abs(smoothedVelocity) < 4) smoothedVelocity = 0;

      lastScrollY = currentY;
      lastSampleTime = perfNow;

      const withinActiveWindow = perfNow - lastScrollActivityTime <= ACTIVE_DWELL_WINDOW_MS;
      const dueForHeartbeat = perfNow - lastIdleHeartbeatTime >= 1000;

      if (!withinActiveWindow && !dueForHeartbeat) {
        return;
      }
      if (!withinActiveWindow) {
        lastIdleHeartbeatTime = perfNow;
      }

      const sample = buildReadingPositionSample({
        panels,
        viewportHeight: window.innerHeight,
        scrollVelocityPxPerSec: smoothedVelocity,
        now: Date.now(),
      });

      sendToBackground({
        type: 'READING_POSITION',
        url: window.location.href,
        position: sample,
      });

      // À 80 % du chapitre, repère automatiquement l'URL du « Chapitre suivant »
      if (!sentNextChapterHint && sample.progressRatio >= 0.8) {
        const nextLink = detectNextChapterLink(document);
        if (nextLink) {
          sentNextChapterHint = true;
          sendToBackground({
            type: 'NEXT_CHAPTER_PREFETCH_HINT',
            currentUrl: window.location.href,
            nextChapterUrl: nextLink.url,
            nextChapterTitle: nextLink.title,
          });
        }
      }
    }, TICK_INTERVAL_MS);

    ctx.onInvalidated(() => {
      window.clearInterval(timerId);
      mutationObserver.disconnect();
      intersectionObserver.disconnect();
      window.removeEventListener('scroll', onScrollOrResize);
      window.removeEventListener('resize', onScrollOrResize);
      try {
        port?.disconnect();
      } catch {
        // Ignoré
      }
    });
  },
});
