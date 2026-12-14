import type {
  DeckId,
  OrchestratorSnapshot,
  SceneMood,
  SoundPackId,
  YouTubeTrackEntry,
} from '@/shared/protocol';
import type { ManhuaScoreDatabase } from '@/storage/score-db';
import { buildYouTubeEmbedUrl } from './youtube-presets';

const YT_ORIGIN = 'https://www.youtube-nocookie.com';

interface YouTubeDeckSlot {
  id: DeckId;
  iframe: HTMLIFrameElement;
  track: YouTubeTrackEntry | null;
  ready: boolean;
  volume100: number;
  handshakeTimer: number | null;
}

export interface YouTubePlayerCallbacks {
  onStatusText: (text: string, isError?: boolean) => void;
  onActiveTrackChanged: (track: YouTubeTrackEntry | null, deck: DeckId) => void;
}

/**
 * Mixeur YouTube à double platine (`Deck A` / `Deck B`) hébergé dans la `Sidebar` Firefox :
 * - Respecte la CSP Manifest V3 (`script-src 'self'`) en pilotant les `<iframe>` officielles
 *   `youtube-nocookie.com/embed?enablejsapi=1` exclusivement par `postMessage` JSON.
 * - Respecte les CGU YouTube avec une scène visible de `≥ 200 px` de haut.
 * - Enchaîne les pistes en fondu croisé de volume (`0 ↔ 100`) sans coupure lors du changement de chapitre
 *   et bascule automatiquement sur la piste de secours en cas d'erreur d'embed (`101 / 150`).
 */
export class YouTubeDualDeckPlayer {
  private readonly container: HTMLElement;
  private readonly db: ManhuaScoreDatabase;
  private readonly callbacks: YouTubePlayerCallbacks;

  private readonly decks: Record<DeckId, YouTubeDeckSlot>;
  private activeDeckId: DeckId = 'A';
  private activeTrack: YouTubeTrackEntry | null = null;
  private desiredKey = '';
  private lastLibraryVersion = -1;
  private isPlaying = false;
  private targetVolume100 = 75;
  private crossfadeTimer: number | null = null;
  private failedTrackIds = new Set<string>();

  constructor(params: {
    container: HTMLElement;
    db: ManhuaScoreDatabase;
    callbacks: YouTubePlayerCallbacks;
  }) {
    this.container = params.container;
    this.db = params.db;
    this.callbacks = params.callbacks;

    this.decks = {
      A: this.createDeckIframe('A', true),
      B: this.createDeckIframe('B', false),
    };

    window.addEventListener('message', this.handleWindowMessage);
  }

  public async syncWithSnapshot(state: OrchestratorSnapshot): Promise<void> {
    if (state.audioSourceMode !== 'youtube') {
      this.teardownDecksIfLoaded();
      return;
    }

    const duckFactor = state.muffleOverride
      ? 0.32
      : state.currentMood === 'flashback'
        ? 0.72
        : state.isContemplativeReading
          ? 0.85
          : 1.0;
    const nextVol100 = Math.round(
      Math.max(0, Math.min(100, state.masterVolume * 100 * duckFactor)),
    );
    const volumeChanged = Math.abs(nextVol100 - this.targetVolume100) >= 2;
    this.targetVolume100 = nextVol100;

    const libraryChanged = state.youtubeLibraryVersion !== this.lastLibraryVersion;
    this.lastLibraryVersion = state.youtubeLibraryVersion;

    const targetKey = `${state.soundPack}:${state.currentMood}`;
    const needTrackCheck = targetKey !== this.desiredKey || libraryChanged || !this.activeTrack;

    if (!state.isPlaying) {
      if (this.isPlaying) {
        this.isPlaying = false;
        this.sendDeckCommand('A', 'pauseVideo');
        this.sendDeckCommand('B', 'pauseVideo');
        this.callbacks.onStatusText('Streaming YouTube en pause');
      }
      this.desiredKey = targetKey;
      return;
    }

    const resumedPlayback = !this.isPlaying && state.isPlaying;
    this.isPlaying = true;

    if (!needTrackCheck) {
      if (resumedPlayback) {
        const active = this.decks[this.activeDeckId];
        if (active.track) {
          this.sendDeckCommand(this.activeDeckId, 'unMute');
          this.sendDeckCommand(this.activeDeckId, 'setVolume', [this.targetVolume100]);
          this.sendDeckCommand(this.activeDeckId, 'playVideo');
          this.callbacks.onStatusText(`▶ ${active.track.title}`);
        }
      } else if (volumeChanged && !this.crossfadeTimer) {
        this.sendDeckCommand(this.activeDeckId, 'setVolume', [this.targetVolume100]);
      }
      return;
    }

    this.desiredKey = targetKey;
    await this.transitionToMoodTrack(state.soundPack, state.currentMood);
  }

  public dispose(): void {
    window.removeEventListener('message', this.handleWindowMessage);
    this.teardownDecksIfLoaded();
  }

  private async transitionToMoodTrack(
    packId: SoundPackId,
    mood: SceneMood,
  ): Promise<void> {
    const track = await this.db.getSelectedYouTubeTrack(
      packId,
      mood,
      this.failedTrackIds,
    );

    if (!track) {
      this.callbacks.onStatusText(
        `Aucune URL YouTube disponible pour ${packId} / ${mood} — Ajoutez un lien ci-dessous.`,
        true,
      );
      this.callbacks.onActiveTrackChanged(null, this.activeDeckId);
      return;
    }

    // Même vidéo déjà en cours de lecture sur la platine active : inutile de recharger l'iframe !
    if (this.activeTrack && this.activeTrack.id === track.id) {
      const slot = this.decks[this.activeDeckId];
      if (slot.track?.id === track.id) {
        this.sendDeckCommand(this.activeDeckId, 'unMute');
        this.sendDeckCommand(this.activeDeckId, 'setVolume', [this.targetVolume100]);
        this.sendDeckCommand(this.activeDeckId, 'playVideo');
        this.callbacks.onStatusText(`▶ ${track.title}`);
        return;
      }
    }

    const isFirstLoad = this.activeTrack === null;
    const outgoingId: DeckId = this.activeDeckId;
    const incomingId: DeckId = isFirstLoad ? 'A' : outgoingId === 'A' ? 'B' : 'A';
    this.activeDeckId = incomingId;
    this.activeTrack = track;

    this.callbacks.onActiveTrackChanged(track, incomingId);
    this.callbacks.onStatusText(`Chargement Platine YT ${incomingId} : ${track.title}…`);

    this.loadTrackIntoDeck(incomingId, track, isFirstLoad ? this.targetVolume100 : 0);
    this.setVisualFrontDeck(incomingId);

    if (!isFirstLoad) {
      this.startCrossfadeRamp(outgoingId, incomingId);
    }
  }

  private createDeckIframe(id: DeckId, isFront: boolean): YouTubeDeckSlot {
    const iframe = document.createElement('iframe');
    iframe.className = `yt-deck-frame ${isFront ? 'front' : 'back'}`;
    iframe.title = `Platine YouTube ${id}`;
    iframe.allow = 'autoplay; encrypted-media';
    iframe.referrerPolicy = 'strict-origin-when-cross-origin';
    iframe.src = 'about:blank';

    const slot: YouTubeDeckSlot = {
      id,
      iframe,
      track: null,
      ready: false,
      volume100: 0,
      handshakeTimer: null,
    };

    iframe.addEventListener('load', () => {
      if (!slot.track || iframe.src === 'about:blank') return;
      this.beginListeningHandshake(slot);
    });

    this.container.appendChild(iframe);
    return slot;
  }

  private loadTrackIntoDeck(
    deckId: DeckId,
    track: YouTubeTrackEntry,
    initialVolume100: number,
  ): void {
    const slot = this.decks[deckId];
    this.clearHandshake(slot);
    slot.track = track;
    slot.ready = false;
    slot.volume100 = initialVolume100;
    slot.iframe.src = buildYouTubeEmbedUrl(track);
  }

  private beginListeningHandshake(slot: YouTubeDeckSlot): void {
    this.clearHandshake(slot);
    let attempts = 0;

    const ping = () => {
      attempts += 1;
      if (slot.ready || attempts > 20 || !slot.iframe.contentWindow) {
        this.clearHandshake(slot);
        return;
      }

      try {
        slot.iframe.contentWindow.postMessage(
          JSON.stringify({
            event: 'listening',
            id: `yt-deck-${slot.id}`,
            channel: 'widget',
          }),
          '*',
        );
      } catch {
        // Ignoré pendant l'initialisation cross-origin
      }

      // Envoie également les commandes de volume/lecture dès les premières secondes
      this.sendDeckCommand(slot.id, 'unMute');
      this.sendDeckCommand(slot.id, 'setVolume', [slot.volume100]);
      if (this.isPlaying && (slot.id === this.activeDeckId || this.crossfadeTimer !== null)) {
        this.sendDeckCommand(slot.id, 'playVideo');
      }
    };

    ping();
    slot.handshakeTimer = window.setInterval(ping, 350);
  }

  private startCrossfadeRamp(outgoingId: DeckId, incomingId: DeckId): void {
    if (this.crossfadeTimer !== null) {
      window.clearInterval(this.crossfadeTimer);
      this.crossfadeTimer = null;
    }

    const outgoing = this.decks[outgoingId];
    const incoming = this.decks[incomingId];
    const startOutVol = outgoing.volume100 || this.targetVolume100;
    const totalSteps = 18; // ~1.8 s de fondu croisé progressif
    let step = 0;

    this.crossfadeTimer = window.setInterval(() => {
      step += 1;
      const t = Math.min(1, step / totalSteps);
      // Courbe en puissance égale (sin / cos) pour éviter tout creux sonore à mi-fondu
      const inGain = Math.sin((t * Math.PI) / 2);
      const outGain = Math.cos((t * Math.PI) / 2);

      incoming.volume100 = Math.round(this.targetVolume100 * inGain);
      outgoing.volume100 = Math.round(startOutVol * outGain);

      this.sendDeckCommand(incomingId, 'unMute');
      this.sendDeckCommand(incomingId, 'setVolume', [incoming.volume100]);
      if (this.isPlaying) {
        this.sendDeckCommand(incomingId, 'playVideo');
      }
      this.sendDeckCommand(outgoingId, 'setVolume', [outgoing.volume100]);

      if (step >= totalSteps) {
        if (this.crossfadeTimer !== null) {
          window.clearInterval(this.crossfadeTimer);
          this.crossfadeTimer = null;
        }
        outgoing.volume100 = 0;
        this.sendDeckCommand(outgoingId, 'pauseVideo');
        if (incoming.track) {
          this.callbacks.onStatusText(`▶ ${incoming.track.title}`);
        }
      }
    }, 100);
  }

  private setVisualFrontDeck(frontId: DeckId): void {
    for (const id of ['A', 'B'] as const) {
      const frame = this.decks[id].iframe;
      frame.classList.toggle('front', id === frontId);
      frame.classList.toggle('back', id !== frontId);
    }
  }

  private sendDeckCommand(deckId: DeckId, func: string, args: unknown[] = []): void {
    const slot = this.decks[deckId];
    if (!slot.track || !slot.iframe.contentWindow) return;
    try {
      slot.iframe.contentWindow.postMessage(
        JSON.stringify({
          event: 'command',
          func,
          args,
        }),
        '*',
      );
    } catch {
      // Ignoré si l'iframe n'est pas encore prête
    }
  }

  private handleWindowMessage = (event: MessageEvent): void => {
    if (
      event.origin !== YT_ORIGIN &&
      event.origin !== 'https://www.youtube.com'
    ) {
      return;
    }
    if (typeof event.data !== 'string') return;

    let data: {
      event?: string;
      id?: string;
      info?: unknown;
    };
    try {
      data = JSON.parse(event.data) as { event?: string; id?: string; info?: unknown };
    } catch {
      return;
    }

    const deckId: DeckId | null =
      data.id === 'yt-deck-A'
        ? 'A'
        : data.id === 'yt-deck-B'
          ? 'B'
          : event.source === this.decks.A.iframe.contentWindow
            ? 'A'
            : event.source === this.decks.B.iframe.contentWindow
              ? 'B'
              : null;

    if (!deckId) return;
    const slot = this.decks[deckId];

    if (
      data.event === 'onReady' ||
      data.event === 'initialDelivery' ||
      data.event === 'infoDelivery'
    ) {
      if (!slot.ready) {
        slot.ready = true;
        this.clearHandshake(slot);
        this.sendDeckCommand(deckId, 'unMute');
        this.sendDeckCommand(deckId, 'setVolume', [slot.volume100]);
        if (this.isPlaying && deckId === this.activeDeckId) {
          this.sendDeckCommand(deckId, 'playVideo');
          if (slot.track) {
            this.callbacks.onStatusText(`▶ ${slot.track.title}`);
          }
        }
      }
    }

    // Repli automatique si une vidéo bloque l'intégration externe (codes YouTube 101 / 150 / 153)
    if (data.event === 'onError' && typeof data.info === 'number') {
      const failedTrack = slot.track;
      if (failedTrack && deckId === this.activeDeckId) {
        this.failedTrackIds.add(failedTrack.id);
        this.activeTrack = null;
        this.callbacks.onStatusText(
          `Vidéo bloquée à l'intégration (code ${data.info}) — Passage à la piste suivante…`,
          true,
        );
        const [packId, mood] = this.desiredKey.split(':') as [SoundPackId, SceneMood];
        if (packId && mood) {
          void this.transitionToMoodTrack(packId, mood);
        }
      }
    }
  };

  private teardownDecksIfLoaded(): void {
    if (this.crossfadeTimer !== null) {
      window.clearInterval(this.crossfadeTimer);
      this.crossfadeTimer = null;
    }
    this.activeTrack = null;
    this.desiredKey = '';
    this.isPlaying = false;

    for (const id of ['A', 'B'] as const) {
      const slot = this.decks[id];
      this.clearHandshake(slot);
      if (slot.track !== null || slot.iframe.src !== 'about:blank') {
        slot.track = null;
        slot.ready = false;
        slot.iframe.src = 'about:blank';
      }
    }
  }

  private clearHandshake(slot: YouTubeDeckSlot): void {
    if (slot.handshakeTimer !== null) {
      window.clearInterval(slot.handshakeTimer);
      slot.handshakeTimer = null;
    }
  }
}
