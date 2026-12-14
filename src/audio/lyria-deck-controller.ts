import type { DeckId } from '@/shared/protocol';

const EPSILON_GAIN = 0.0001;
const MAX_DECODED_LYRIA_BUFFERS = 6;

interface LyriaLiveDeck {
  id: DeckId;
  gainNode: GainNode;
  source: AudioBufferSourceNode | null;
  trackId: string | null;
}

/**
 * Applique un micro-fondu de 45 ms aux deux extrémités d'un AudioBuffer décodé
 * pour garantir un bouclage `loop = true` sans aucun clic ni discontinuité.
 */
export function smoothDecodedLoopEdges(buffer: AudioBuffer): void {
  const fadeSamples = Math.min(
    Math.floor(buffer.sampleRate * 0.045),
    Math.floor(buffer.length / 8),
  );
  if (fadeSamples <= 1) return;

  for (let ch = 0; ch < buffer.numberOfChannels; ch += 1) {
    const data = buffer.getChannelData(ch);
    const len = data.length;
    for (let i = 0; i < fadeSamples; i += 1) {
      const env = 0.5 * (1 - Math.cos((Math.PI * i) / fadeSamples));
      data[i] = (data[i] ?? 0) * env;
      const tailIdx = len - 1 - i;
      data[tailIdx] = (data[tailIdx] ?? 0) * env;
    }
  }
}

/**
 * Contrôleur Web Audio à double platine (`Lyria A ↔ Lyria B`) exécuté directement
 * dans l'Event Page Firefox : survit aux rechargements de chapitres même Sidebar fermée
 * et traverse le `BiquadFilterNode` passe-bas (920 Hz Flashback / 780 Hz Sourdine).
 */
export class LyriaDeckController {
  private audioCtx: AudioContext | null = null;
  private busGain: GainNode | null = null;
  private decks: Record<DeckId, LyriaLiveDeck> | null = null;
  private decodedCache = new Map<string, AudioBuffer>();

  private activeDeckId: DeckId = 'A';
  private activeTrackId: string | null = null;
  private isLayerActive = false;
  private cleanupTimer: ReturnType<typeof setTimeout> | null = null;
  private stopTimer: ReturnType<typeof setTimeout> | null = null;

  public attach(ctx: AudioContext, destination: AudioNode): void {
    this.audioCtx = ctx;
    const bus = ctx.createGain();
    bus.gain.value = 0;
    bus.connect(destination);
    this.busGain = bus;

    const gainA = ctx.createGain();
    gainA.gain.value = 0;
    gainA.connect(bus);

    const gainB = ctx.createGain();
    gainB.gain.value = 0;
    gainB.connect(bus);

    this.decks = {
      A: { id: 'A', gainNode: gainA, source: null, trackId: null },
      B: { id: 'B', gainNode: gainB, source: null, trackId: null },
    };
  }

  public getState(): {
    activeDeck: DeckId;
    activeTrackId: string | null;
    isActive: boolean;
    decodedCount: number;
  } {
    return {
      activeDeck: this.activeDeckId,
      activeTrackId: this.activeTrackId,
      isActive: this.isLayerActive,
      decodedCount: this.decodedCache.size,
    };
  }

  public async playOrCrossfadeTrack(
    trackId: string,
    audioData: ArrayBuffer,
    crossfadeSec = 1.6,
  ): Promise<DeckId> {
    if (!this.audioCtx || !this.busGain || !this.decks) {
      this.activeTrackId = trackId;
      return this.activeDeckId;
    }

    if (this.stopTimer) {
      clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }

    // Si la même piste Lyria tourne déjà sur la platine active, on la maintient sans coupure
    const currentDeck = this.decks[this.activeDeckId];
    if (
      this.isLayerActive &&
      this.activeTrackId === trackId &&
      currentDeck.source !== null
    ) {
      this.rampBusGain(1.0, 0.35);
      return this.activeDeckId;
    }

    const buffer = await this.decodeOrGetCached(trackId, audioData);
    if (!this.audioCtx || !this.decks) return this.activeDeckId;

    const fadeSec = Math.max(0.25, crossfadeSec);
    const outgoingId: DeckId = this.activeDeckId;
    const incomingId: DeckId = this.isLayerActive ? (outgoingId === 'A' ? 'B' : 'A') : this.activeDeckId;

    this.activeDeckId = incomingId;
    this.activeTrackId = trackId;
    this.isLayerActive = true;

    const incoming = this.decks[incomingId];
    const outgoing = this.decks[outgoingId];
    this.stopDeckSource(incoming);

    const now = this.audioCtx.currentTime;
    const endTime = now + fadeSec;

    const source = this.audioCtx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    source.loopStart = 0;
    source.loopEnd = buffer.duration;
    source.connect(incoming.gainNode);

    incoming.source = source;
    incoming.trackId = trackId;

    incoming.gainNode.gain.cancelScheduledValues(now);
    incoming.gainNode.gain.setValueAtTime(EPSILON_GAIN, now);
    incoming.gainNode.gain.exponentialRampToValueAtTime(1.0, endTime);
    source.start(now, 0);

    if (incomingId !== outgoingId && outgoing.source) {
      outgoing.gainNode.gain.cancelScheduledValues(now);
      outgoing.gainNode.gain.setValueAtTime(
        Math.max(EPSILON_GAIN, outgoing.gainNode.gain.value),
        now,
      );
      outgoing.gainNode.gain.exponentialRampToValueAtTime(EPSILON_GAIN, endTime);
      outgoing.gainNode.gain.setValueAtTime(0, endTime + 0.02);

      if (this.cleanupTimer) {
        clearTimeout(this.cleanupTimer);
      }
      this.cleanupTimer = setTimeout(() => {
        if (this.activeDeckId !== outgoingId && this.decks) {
          this.stopDeckSource(this.decks[outgoingId]);
        }
        this.trimCache();
        this.cleanupTimer = null;
      }, Math.ceil((fadeSec + 0.12) * 1000));
    }

    this.rampBusGain(1.0, Math.min(0.8, fadeSec));
    return incomingId;
  }

  public fadeOutAndStop(fadeSec = 0.45): void {
    this.isLayerActive = false;
    this.activeTrackId = null;

    if (!this.audioCtx || !this.busGain || !this.decks) return;

    this.rampBusGain(0, fadeSec);
    if (this.stopTimer) {
      clearTimeout(this.stopTimer);
    }
    this.stopTimer = setTimeout(() => {
      if (!this.isLayerActive && this.decks) {
        this.stopDeckSource(this.decks.A);
        this.stopDeckSource(this.decks.B);
      }
      this.stopTimer = null;
    }, Math.ceil((fadeSec + 0.1) * 1000));
  }

  public invalidateCachedTrack(trackId: string): void {
    this.decodedCache.delete(trackId);
  }

  public trimCache(): void {
    while (this.decodedCache.size > MAX_DECODED_LYRIA_BUFFERS) {
      const oldestKey = this.decodedCache.keys().next().value;
      if (!oldestKey) break;
      if (oldestKey === this.activeTrackId && this.decodedCache.size === 1) break;
      if (oldestKey === this.activeTrackId) {
        // Réinsère la piste active en fin de Map LRU
        const buf = this.decodedCache.get(oldestKey)!;
        this.decodedCache.delete(oldestKey);
        this.decodedCache.set(oldestKey, buf);
        continue;
      }
      this.decodedCache.delete(oldestKey);
    }
  }

  private async decodeOrGetCached(trackId: string, audioData: ArrayBuffer): Promise<AudioBuffer> {
    const existing = this.decodedCache.get(trackId);
    if (existing) {
      // Rafraîchit l'ordre LRU
      this.decodedCache.delete(trackId);
      this.decodedCache.set(trackId, existing);
      return existing;
    }

    if (!this.audioCtx || typeof this.audioCtx.decodeAudioData !== 'function') {
      throw new Error('AudioContext non initialisé pour décoder la piste Lyria');
    }

    const decoded = await this.audioCtx.decodeAudioData(audioData.slice(0));
    smoothDecodedLoopEdges(decoded);
    this.decodedCache.set(trackId, decoded);
    this.trimCache();
    return decoded;
  }

  private rampBusGain(target: number, durationSec: number): void {
    if (!this.audioCtx || !this.busGain) return;
    const now = this.audioCtx.currentTime;
    const safeTarget = Math.max(EPSILON_GAIN, target);

    this.busGain.gain.cancelScheduledValues(now);
    this.busGain.gain.setValueAtTime(
      Math.max(EPSILON_GAIN, this.busGain.gain.value),
      now,
    );
    this.busGain.gain.exponentialRampToValueAtTime(safeTarget, now + Math.max(0.1, durationSec));
    if (target <= 0) {
      this.busGain.gain.setValueAtTime(0, now + Math.max(0.1, durationSec) + 0.02);
    }
  }

  private stopDeckSource(deck: LyriaLiveDeck): void {
    if (!deck.source) return;
    try {
      deck.source.stop();
      deck.source.disconnect();
    } catch {
      // Déjà arrêté
    }
    deck.source = null;
    deck.trackId = null;
  }
}
