import {
  buildReadingPositionSample,
  collectChapterPanels,
  countLoadedPanels,
  detectNextChapterLink,
  extractPanelImageDescriptors,
} from '@/reader/panel-tracker';
import { PORT_READER, type ReaderToBgMessage } from '@/shared/protocol';

const TICK_INTERVAL_MS = 100; // 10 Hz
const ACTIVE_DWELL_WINDOW_MS = 4000; // Maintient l'échantillonnage 10 Hz après l'arrêt du scroll pour valider l'hystérésis 2 s
const MIN_PANELS_FOR_AUTO_ACTIVATION = 3;

export default defineContentScript({
  matches: ['<all_urls>'],
  runAt: 'document_idle',
  main(ctx) {
    let panels: HTMLElement[] = [];
    let trackedUrl = window.location.href;
    let lastManifestSignature = '';
    let refreshScheduled = false;
    let port: Browser.runtime.Port | null = null;

    let lastWindowScrollY = window.scrollY;
    let lastAnchorPanel: HTMLElement | null = null;
    let lastAnchorTop = 0;
    let lastSampleTime = performance.now();
    let lastScrollActivityTime = performance.now();
    let lastIdleHeartbeatTime = 0;
    let smoothedVelocity = 0;
    let sentNextChapterHint = false;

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

      const sig = `${panels.length}::${descriptors.map((d) => `${d.index}:${d.url}`).join('|')}`;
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
      refreshScheduled = false;

      // Détecte les changements de chapitre en SPA (Next.js / React pushState sans rechargement complet)
      if (window.location.href !== trackedUrl) {
        trackedUrl = window.location.href;
        lastManifestSignature = '';
        sentNextChapterHint = false;
        lastAnchorPanel = null;
        lastScrollActivityTime = performance.now();
      }

      const discovered = collectChapterPanels(document);
      const sameElements =
        discovered.length === panels.length && discovered.every((el, i) => el === panels[i]);

      if (!sameElements) {
        panels = discovered;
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

    const scheduleRefreshPanels = (): void => {
      if (refreshScheduled) return;
      refreshScheduled = true;
      window.setTimeout(refreshPanels, 60);
    };

    // 1. Surveillance DOM complète (y compris srcset, data-lazy-src, style, etc.)
    const mutationObserver = new MutationObserver(() => {
      scheduleRefreshPanels();
    });

    if (document.body) {
      mutationObserver.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: [
          'src',
          'srcset',
          'data-src',
          'data-lazy-src',
          'data-original',
          'data-srcset',
          'data-loaded',
          'data-manhua-panel',
          'data-panel-image',
        ],
      });
    }

    // 2. Capture tout événement `load` d'une balise `<img>` hydratée au fil du scroll !
    //    (L'événement `load` d'une image ne remonte pas en bubbling, d'où `capture: true`)
    const onCapturedImageLoad = (ev: Event): void => {
      if (ev.target instanceof HTMLImageElement) {
        lastScrollActivityTime = performance.now();
        scheduleRefreshPanels();
      }
    };
    document.addEventListener('load', onCapturedImageLoad, true);

    // 3. Capture le scroll sur `window` MAIS AUSSI sur tout conteneur interne (`overflow-y: auto`) !
    //    (`scroll` ne remonte pas en bubbling : `capture: true` sur `document` intercepte 100 % des lecteurs SPA)
    const onScrollActivity = (): void => {
      lastScrollActivityTime = performance.now();
    };

    document.addEventListener('scroll', onScrollActivity, { capture: true, passive: true });
    window.addEventListener('wheel', onScrollActivity, { passive: true });
    window.addEventListener('touchmove', onScrollActivity, { passive: true });
    window.addEventListener('resize', onScrollActivity, { passive: true });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        lastScrollActivityTime = performance.now();
        refreshPanels();
        if (isReaderPage()) {
          sendToBackground({
            type: 'CHAPTER_HELLO',
            url: window.location.href,
            title: document.title || 'Chapitre Manhua',
            totalImages: panels.length,
            loadedImages: countLoadedPanels(panels),
          });
          emitPanelsManifestIfChanged(true);
        }
      }
    });

    refreshPanels();

    /**
     * Mesure la vitesse réelle de défilement en pixels/s :
     * fonctionne aussi bien avec `window.scrollY` qu'avec un conteneur interne `<div style="overflow-y:auto">`
     * en mesurant le déplacement vertical à l'écran (`getBoundingClientRect().top`) d'une planche de référence !
     */
    const measureScrollDeltaPx = (): number => {
      const winY = window.scrollY;
      const winDelta = winY - lastWindowScrollY;
      lastWindowScrollY = winY;

      let panelDelta = 0;
      if (lastAnchorPanel && lastAnchorPanel.isConnected) {
        const rect = lastAnchorPanel.getBoundingClientRect();
        if (rect.height >= 24) {
          // Quand l'utilisateur scrolle vers le bas, `rect.top` diminue -> déplacement positif =lastAnchorTop - rect.top
          panelDelta = lastAnchorTop - rect.top;
          lastAnchorTop = rect.top;
        } else {
          lastAnchorPanel = null;
        }
      }

      if (!lastAnchorPanel || !lastAnchorPanel.isConnected) {
        for (const p of panels) {
          const r = p.getBoundingClientRect();
          if (r.height >= 24 && r.bottom > 0 && r.top < window.innerHeight) {
            lastAnchorPanel = p;
            lastAnchorTop = r.top;
            break;
          }
        }
      }

      return Math.abs(panelDelta) > Math.abs(winDelta) ? panelDelta : winDelta;
    };

    // Boucle d'échantillonnage 10 Hz
    const timerId = window.setInterval(() => {
      if (ctx.isInvalid) {
        window.clearInterval(timerId);
        return;
      }

      if (window.location.href !== trackedUrl) {
        refreshPanels();
      }

      if (document.visibilityState !== 'visible') {
        return;
      }

      if (!isReaderPage()) {
        // Sur les SPA où les planches arrivent après hydratation JS
        refreshPanels();
        if (!isReaderPage()) return;
      }

      const perfNow = performance.now();
      const dtSec = Math.max(0.016, (perfNow - lastSampleTime) / 1000);
      const deltaPx = measureScrollDeltaPx();
      if (Math.abs(deltaPx) >= 1) {
        lastScrollActivityTime = perfNow;
      }

      const instantVelocity = deltaPx / dtSec;
      smoothedVelocity = smoothedVelocity * 0.55 + instantVelocity * 0.45;
      if (Math.abs(smoothedVelocity) < 4) smoothedVelocity = 0;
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

      // Met à jour l'ancre de vitesse sur la planche actuellement traversée par le regard
      const activeEl = panels[sample.imageIndex];
      if (activeEl) {
        const r = activeEl.getBoundingClientRect();
        if (r.height >= 24) {
          lastAnchorPanel = activeEl;
          lastAnchorTop = r.top;
        }
      }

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
      document.removeEventListener('load', onCapturedImageLoad, true);
      document.removeEventListener('scroll', onScrollActivity, true);
      window.removeEventListener('wheel', onScrollActivity);
      window.removeEventListener('touchmove', onScrollActivity);
      window.removeEventListener('resize', onScrollActivity);
      try {
        port?.disconnect();
      } catch {
        // Ignoré
      }
    });
  },
});
