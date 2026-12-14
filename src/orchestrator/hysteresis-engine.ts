import {
  findCueAtPosition,
  resolveScoreForUrl,
  toScalarPosition,
} from '@/shared/mock-scores';
import type {
  AmbientLoopId,
  ChapterScore,
  ReadingPosition,
  SceneMood,
  ScoreCue,
  SfxEventId,
} from '@/shared/protocol';

export interface OrchestratorTransition {
  mood: SceneMood;
  intensity: number;
  crossfadeSec?: number;
  ambient?: AmbientLoopId;
  sfx?: SfxEventId;
  cue: ScoreCue;
}

export interface HysteresisConfig {
  /** Temps de maintien requis dans une nouvelle zone émotionnelle avant transition (ms) */
  requiredDwellMs?: number;
  /** Seuil de vitesse de défilement au-delà duquel on considère un "scroll rapide" (px/s) */
  fastScrollThresholdPxPerSec?: number;
  /** Durée d'immobilité sur une même planche déclenchant l'adoucissement contemplatif des percussions (ms) */
  contemplativeIdleMs?: number;
}

export class HysteresisOrchestrator {
  private readonly requiredDwellMs: number;
  private readonly fastScrollThresholdPxPerSec: number;
  private readonly contemplativeIdleMs: number;

  private activeScore: ChapterScore | null = null;
  private activeUrl: string | null = null;
  private activeTitle = '';
  private activeCue: ScoreCue | null = null;
  private nextChapterHintUrl: string | null = null;
  private chapterTransitionsCount = 0;

  private currentMood: SceneMood = 'calm';
  private hasLockedInitialCue = false;
  private manualMoodOverride: SceneMood | null = null;
  private manualAmbientOverride: AmbientLoopId | null = null;

  private candidateMood: SceneMood | null = null;
  private candidateCue: ScoreCue | null = null;
  private candidateEnteredAtMs: number | null = null;
  private candidateDwellMs = 0;
  private isFastScrolling = false;
  private isContemplativeReading = false;
  private lastMovementTimestampMs: number | null = null;
  private lastScalarPosition: number | null = null;
  private lastPosition: ReadingPosition | null = null;

  constructor(config: HysteresisConfig = {}) {
    this.requiredDwellMs = config.requiredDwellMs ?? 2000;
    this.fastScrollThresholdPxPerSec = config.fastScrollThresholdPxPerSec ?? 1800;
    this.contemplativeIdleMs = config.contemplativeIdleMs ?? 12000;
  }

  public onChapterHello(params: {
    url: string;
    title: string;
    totalImages: number;
  }): ChapterScore {
    const isNewChapterTransition =
      this.activeUrl !== null && this.normalizeUrl(this.activeUrl) !== this.normalizeUrl(params.url);

    if (isNewChapterTransition) {
      this.chapterTransitionsCount += 1;
      this.nextChapterHintUrl = null;
      this.isContemplativeReading = false;
      this.lastMovementTimestampMs = null;
    }

    const keepExistingVlmScore =
      !isNewChapterTransition &&
      this.activeUrl !== null &&
      this.normalizeUrl(this.activeUrl) === this.normalizeUrl(params.url) &&
      this.activeScore !== null &&
      this.activeScore.id.startsWith('vlm-');

    this.activeUrl = params.url;
    this.activeTitle = params.title || 'Chapitre en cours';
    if (!keepExistingVlmScore) {
      this.activeScore = resolveScoreForUrl(params.url, params.totalImages);
    }

    // Réinitialise uniquement le candidat en attente, sans couper l'ambiance active !
    this.resetCandidate();
    return this.activeScore!;
  }

  public applyDynamicScore(
    chapterUrl: string,
    score: ChapterScore,
  ): OrchestratorTransition | null {
    if (this.activeUrl && this.normalizeUrl(this.activeUrl) !== this.normalizeUrl(chapterUrl)) {
      return null;
    }

    this.activeUrl = this.activeUrl ?? chapterUrl;
    this.activeScore = score;
    this.resetCandidate();

    if (this.manualMoodOverride !== null) {
      return null;
    }

    const pos: ReadingPosition = this.lastPosition ?? {
      imageIndex: 0,
      heightRatio: 0,
      totalImages: 1,
      loadedImages: 1,
      scrollVelocityPxPerSec: 0,
      progressRatio: 0,
      timestamp: Date.now(),
    };

    const prevCue = this.activeCue;
    const cue = findCueAtPosition(score, pos);
    this.activeCue = cue;

    const moodChanged = cue.mood !== this.currentMood;
    const ambientChanged = (prevCue?.ambient ?? 'none') !== (cue.ambient ?? 'none');
    if (!this.hasLockedInitialCue || moodChanged || ambientChanged) {
      this.currentMood = cue.mood;
      this.hasLockedInitialCue = true;
      return this.buildTransitionFromCue(cue);
    }

    return null;
  }

  public onNextChapterHint(nextUrl: string): void {
    this.nextChapterHintUrl = nextUrl;
  }

  public setManualAmbientOverride(ambient: AmbientLoopId | null): AmbientLoopId {
    this.manualAmbientOverride = ambient;
    if (ambient !== null) {
      return ambient;
    }
    return this.activeCue?.ambient ?? 'none';
  }

  public getManualAmbientOverride(): AmbientLoopId | null {
    return this.manualAmbientOverride;
  }

  public setManualMoodOverride(mood: SceneMood | null): OrchestratorTransition | null {
    this.manualMoodOverride = mood;
    this.resetCandidate();

    if (mood !== null) {
      this.currentMood = mood;
      return {
        mood,
        intensity: 0.9,
        ambient: this.manualAmbientOverride ?? undefined,
        cue: {
          id: `manual-${mood}`,
          label: `Mode manuel : ${mood}`,
          mood,
          startImage: 0,
          startRatio: 0,
          endImage: 9999,
          endRatio: 1,
          intensity: 0.9,
        },
      };
    }

    if (this.activeScore && this.lastPosition) {
      const cue = findCueAtPosition(this.activeScore, this.lastPosition);
      this.activeCue = cue;
      this.currentMood = cue.mood;
      return this.buildTransitionFromCue(cue);
    }

    return null;
  }

  public onReadingPosition(
    url: string,
    position: ReadingPosition,
  ): OrchestratorTransition | null {
    this.lastPosition = position;
    this.updateContemplativeState(position);

    if (!this.activeScore || this.activeUrl !== url) {
      this.onChapterHello({
        url,
        title: this.activeTitle || 'Chapitre détecté',
        totalImages: position.totalImages,
      });
    } else if (
      this.activeScore.id === 'fallback-adaptive-score' &&
      position.totalImages > 0
    ) {
      this.activeScore = resolveScoreForUrl(url, position.totalImages);
    }

    const score = this.activeScore!;
    const targetCue = findCueAtPosition(score, position);
    this.isFastScrolling =
      Math.abs(position.scrollVelocityPxPerSec) > this.fastScrollThresholdPxPerSec;

    if (this.manualMoodOverride !== null) {
      this.activeCue = targetCue;
      return null;
    }

    // Verrouillage immédiat de la toute première scène à l'ouverture de session
    if (!this.hasLockedInitialCue) {
      this.hasLockedInitialCue = true;
      this.activeCue = targetCue;
      this.currentMood = targetCue.mood;
      this.resetCandidate();
      return this.buildTransitionFromCue(targetCue);
    }

    // Si le lecteur est dans l'ambiance déjà en cours de lecture
    if (targetCue.mood === this.currentMood) {
      const prevCue = this.activeCue;
      const intensityChanged =
        prevCue !== null &&
        Math.abs(prevCue.intensity - targetCue.intensity) >= 0.1;
      const cueSwitchedSameMood =
        prevCue !== null && prevCue.id !== targetCue.id;
      const ambientChanged =
        prevCue !== null &&
        (prevCue.ambient ?? 'none') !== (targetCue.ambient ?? 'none');
      const hasNewSfx = Boolean(targetCue.sfx);

      this.activeCue = targetCue;
      this.resetCandidate();

      if (intensityChanged || (cueSwitchedSameMood && (ambientChanged || hasNewSfx))) {
        return this.buildTransitionFromCue(targetCue);
      }
      return null;
    }

    // Anti-zapping : en cas de scroll rapide, on gèle le départ du chronomètre d'hystérésis
    if (this.isFastScrolling) {
      this.candidateMood = targetCue.mood;
      this.candidateCue = targetCue;
      this.candidateEnteredAtMs = null;
      this.candidateDwellMs = 0;
      return null;
    }

    // Nouvelle zone candidate détectée : démarrage du chronomètre d'hystérésis
    if (this.candidateMood !== targetCue.mood || this.candidateEnteredAtMs === null) {
      this.candidateMood = targetCue.mood;
      this.candidateCue = targetCue;
      this.candidateEnteredAtMs = position.timestamp;
      this.candidateDwellMs = 0;
      return null;
    }

    this.candidateDwellMs = Math.max(0, position.timestamp - this.candidateEnteredAtMs);

    if (this.candidateDwellMs >= this.requiredDwellMs) {
      this.currentMood = targetCue.mood;
      this.activeCue = targetCue;
      this.resetCandidate();
      return this.buildTransitionFromCue(targetCue);
    }

    return null;
  }

  public getState() {
    return {
      currentMood: this.currentMood,
      candidateMood: this.candidateMood,
      candidateDwellMs: Math.min(this.requiredDwellMs, Math.round(this.candidateDwellMs)),
      requiredDwellMs: this.requiredDwellMs,
      isFastScrolling: this.isFastScrolling,
      isContemplativeReading: this.isContemplativeReading,
      manualMoodOverride: this.manualMoodOverride,
      manualAmbientOverride: this.manualAmbientOverride,
      position: this.lastPosition,
      activeChapter: this.activeScore
        ? {
            url: this.activeUrl ?? '',
            title: this.activeTitle,
            scoreId: this.activeScore.id,
            scoreTitle: this.activeScore.title,
            activeCueLabel:
              this.activeCue?.label ??
              (this.candidateCue ? `En approche : ${this.candidateCue.label}` : 'En attente de lecture'),
            nextChapterHintUrl: this.nextChapterHintUrl,
            chapterTransitionsCount: this.chapterTransitionsCount,
          }
        : null,
    };
  }

  private buildTransitionFromCue(cue: ScoreCue): OrchestratorTransition {
    const resolvedAmbient =
      this.manualAmbientOverride !== null
        ? this.manualAmbientOverride
        : (cue.ambient ?? 'none');
    return {
      mood: cue.mood,
      intensity: cue.intensity,
      crossfadeSec: cue.crossfadeSec,
      ambient: resolvedAmbient,
      sfx: cue.sfx,
      cue,
    };
  }

  private updateContemplativeState(position: ReadingPosition): void {
    const scalar = toScalarPosition(position.imageIndex, position.heightRatio);
    const hasMoved =
      this.lastScalarPosition === null ||
      Math.abs(scalar - this.lastScalarPosition) >= 0.015 ||
      Math.abs(position.scrollVelocityPxPerSec) >= 25;

    if (hasMoved || this.lastMovementTimestampMs === null) {
      this.lastScalarPosition = scalar;
      this.lastMovementTimestampMs = position.timestamp;
      this.isContemplativeReading = false;
      return;
    }

    const idleDuration = position.timestamp - this.lastMovementTimestampMs;
    this.isContemplativeReading = idleDuration >= this.contemplativeIdleMs;
  }

  private resetCandidate(): void {
    this.candidateMood = null;
    this.candidateCue = null;
    this.candidateEnteredAtMs = null;
    this.candidateDwellMs = 0;
  }

  private normalizeUrl(raw: string): string {
    try {
      const u = new URL(raw);
      return `${u.origin}${u.pathname}${u.search}`;
    } catch {
      return raw;
    }
  }
}
