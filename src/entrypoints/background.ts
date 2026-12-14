import { DualDeckMixer } from '@/audio/dual-deck-mixer';
import { HysteresisOrchestrator } from '@/orchestrator/hysteresis-engine';
import {
  DEFAULT_VLM_SETTINGS,
  PORT_CONTROL,
  PORT_READER,
  type AudioSourceMode,
  type BgToControlMessage,
  type ControlToBgMessage,
  type CustomStemSummary,
  type OrchestratorSnapshot,
  type ReaderToBgMessage,
  type SoundPackId,
  type StemChannel,
  type VlmSettings,
} from '@/shared/protocol';
import { scoreDb } from '@/storage/score-db';
import { ChapterVisionPipeline } from '@/vision/analysis-pipeline';
import {
  ensureLocalVlmOriginRules,
  ensureYouTubeEmbedRefererRules,
} from '@/vision/network-rules';
import { ImageSlicerClient } from '@/vision/slicer-client';

const STORAGE_KEYS = {
  masterVolume: 'manhuaOst.masterVolume',
  sfxVolume: 'manhuaOst.sfxVolume',
  soundPack: 'manhuaOst.soundPack',
  audioSourceMode: 'manhuaOst.audioSourceMode',
  vlmSettings: 'manhuaOst.vlmSettings',
} as const;

export default defineBackground({
  type: 'module',
  main() {
    const mixer = new DualDeckMixer({
      customStemLoader: async (packId) => {
        const records = await scoreDb.getCustomStemsForPack(packId);
        const buffers: Partial<Record<StemChannel, ArrayBuffer>> = {};
        for (const key of ['base', 'tension', 'percussion', 'melody'] as const) {
          const rec = records[key];
          if (rec) {
            buffers[key] = rec.audioData;
          }
        }
        return buffers;
      },
    });

    const orchestrator = new HysteresisOrchestrator({
      requiredDwellMs: 2000,
      fastScrollThresholdPxPerSec: 1800,
      contemplativeIdleMs: 12000,
    });
    const slicerClient = new ImageSlicerClient();

    const readerPorts = new Set<Browser.runtime.Port>();
    const controlPorts = new Set<Browser.runtime.Port>();
    const youtubeHostPorts = new Set<Browser.runtime.Port>();

    let audioSourceMode: AudioSourceMode = 'webaudio';
    let youtubeLibraryVersion = 0;
    let userManuallyPickedPack = false;
    let customStemSummary: CustomStemSummary = {
      murim: {},
      dungeon: {},
      thriller: {},
    };

    const syncExternalMusicBus = (): void => {
      // Coupe les stems musicaux Web Audio uniquement quand le mode YouTube est choisi
      // ET qu'une Sidebar hébergeant le double lecteur YouTube est ouverte.
      // Si l'utilisateur ferme la Sidebar par mégarde, Web Audio reprend le relais sans silence !
      const ytTakingOver = audioSourceMode === 'youtube' && youtubeHostPorts.size > 0;
      mixer.setExternalMusicMuted(ytTakingOver);
    };

    const refreshCustomStemSummary = async (): Promise<void> => {
      try {
        customStemSummary = await scoreDb.getCustomStemSummary();
      } catch {
        // Ignoré
      }
    };

    const broadcastState = (): void => {
      if (controlPorts.size === 0) return;
      const message: BgToControlMessage = {
        type: 'STATE_SNAPSHOT',
        state: buildSnapshot(),
      };
      for (const port of controlPorts) {
        try {
          port.postMessage(message);
        } catch {
          controlPorts.delete(port);
          youtubeHostPorts.delete(port);
        }
      }
    };

    const visionPipeline = new ChapterVisionPipeline({
      initialSettings: DEFAULT_VLM_SETTINGS,
      db: scoreDb,
      slicer: slicerClient,
      callbacks: {
        onStatusChanged: () => {
          broadcastState();
        },
        onScoreReady: ({ chapterUrl, score, recommendedPack }) => {
          const transition = orchestrator.applyDynamicScore(chapterUrl, score);
          const nextPack = !userManuallyPickedPack ? recommendedPack : undefined;

          if (transition) {
            mixer.crossfadeTo(transition.mood, {
              packId: nextPack,
              intensity: transition.intensity,
              crossfadeSec: transition.crossfadeSec,
              ambient: transition.ambient,
              sfx: transition.sfx,
            });
          } else if (nextPack && nextPack !== mixer.getSnapshot().soundPack) {
            mixer.crossfadeTo(mixer.getSnapshot().currentMood, {
              packId: nextPack,
              crossfadeSec: 1.6,
            });
          }
          broadcastState();
        },
      },
    });

    function buildSnapshot(): OrchestratorSnapshot {
      const mixerSnap = mixer.getSnapshot();
      const orchSnap = orchestrator.getState();

      return {
        ...mixerSnap,
        audioSourceMode,
        youtubeSidebarReady: youtubeHostPorts.size > 0,
        youtubeLibraryVersion,
        currentMood: mixerSnap.currentMood,
        candidateMood: orchSnap.candidateMood,
        candidateDwellMs: orchSnap.candidateDwellMs,
        requiredDwellMs: orchSnap.requiredDwellMs,
        isFastScrolling: orchSnap.isFastScrolling,
        isContemplativeReading: orchSnap.isContemplativeReading,
        manualMoodOverride: orchSnap.manualMoodOverride,
        manualAmbientOverride: orchSnap.manualAmbientOverride,
        customStemSummary,
        activeChapter: orchSnap.activeChapter,
        position: orchSnap.position,
        connectedReaderTabs: readerPorts.size,
        vlmSettings: visionPipeline.getSettings(),
        visionStatus: visionPipeline.getStatus(),
      };
    }

    window.__manhuaOstUnlockAudio = async () => {
      const running = await mixer.unlockAndStart();
      syncExternalMusicBus();
      broadcastState();
      return running;
    };

    void ensureLocalVlmOriginRules();
    void ensureYouTubeEmbedRefererRules();
    void scoreDb.ensureBuiltinYouTubeTracks();
    void refreshCustomStemSummary().then(() => broadcastState());

    browser.commands?.onCommand.addListener((command) => {
      if (command === 'toggle-ost-playback') {
        const nextPlaying = !mixer.getSnapshot().isPlaying;
        void mixer.setPlaying(nextPlaying).then(() => broadcastState());
      } else if (command === 'toggle-ost-muffle') {
        mixer.setMuffleOverride(!mixer.getSnapshot().muffleOverride);
        broadcastState();
      }
    });

    void browser.storage.local
      .get([
        STORAGE_KEYS.masterVolume,
        STORAGE_KEYS.sfxVolume,
        STORAGE_KEYS.soundPack,
        STORAGE_KEYS.audioSourceMode,
        STORAGE_KEYS.vlmSettings,
      ])
      .then(async (stored) => {
        const vol = stored[STORAGE_KEYS.masterVolume];
        if (typeof vol === 'number') {
          mixer.setMasterVolume(vol);
        }
        const sfxVol = stored[STORAGE_KEYS.sfxVolume];
        if (typeof sfxVol === 'number') {
          mixer.setSfxVolume(sfxVol);
        }
        const savedSourceMode = stored[STORAGE_KEYS.audioSourceMode];
        if (savedSourceMode === 'webaudio' || savedSourceMode === 'youtube') {
          audioSourceMode = savedSourceMode;
          syncExternalMusicBus();
        }
        const pack = stored[STORAGE_KEYS.soundPack];
        if (pack === 'murim' || pack === 'dungeon' || pack === 'thriller') {
          userManuallyPickedPack = true;
          mixer.crossfadeTo(mixer.getSnapshot().currentMood, {
            packId: pack,
            crossfadeSec: 0.4,
          });
        }

        const savedVlm = stored[STORAGE_KEYS.vlmSettings] as Partial<VlmSettings> | undefined;
        if (savedVlm && typeof savedVlm === 'object') {
          await visionPipeline.updateSettings(savedVlm);
          const migrated = visionPipeline.getSettings();
          if (savedVlm.geminiModel && savedVlm.geminiModel !== migrated.geminiModel) {
            await browser.storage.local.set({ [STORAGE_KEYS.vlmSettings]: migrated });
          }
          if (savedVlm.ollamaBaseUrl) {
            await ensureLocalVlmOriginRules(savedVlm.ollamaBaseUrl);
          }
        }
        broadcastState();
      })
      .catch(() => {
        // Stockage optionnel au démarrage
      });

    browser.runtime.onConnect.addListener((port) => {
      if (port.name === PORT_READER) {
        readerPorts.add(port);
        broadcastState();

        port.onMessage.addListener((rawMsg: unknown) => {
          const msg = rawMsg as ReaderToBgMessage;
          if (!msg || typeof msg !== 'object' || !('type' in msg)) return;

          switch (msg.type) {
            case 'CHAPTER_HELLO': {
              orchestrator.onChapterHello({
                url: msg.url,
                title: msg.title,
                totalImages: msg.totalImages,
              });
              broadcastState();
              break;
            }
            case 'CHAPTER_PANELS_MANIFEST': {
              void visionPipeline.onChapterPanelsManifest({
                url: msg.url,
                title: msg.title,
                refererUrl: msg.refererUrl,
                panels: msg.panels,
              });
              break;
            }
            case 'READING_POSITION': {
              const transition = orchestrator.onReadingPosition(msg.url, msg.position);
              mixer.setContemplativeReading(orchestrator.getState().isContemplativeReading);
              if (transition) {
                mixer.crossfadeTo(transition.mood, {
                  intensity: transition.intensity,
                  crossfadeSec: transition.crossfadeSec,
                  ambient: transition.ambient,
                  sfx: transition.sfx,
                });
              }
              broadcastState();
              break;
            }
            case 'NEXT_CHAPTER_PREFETCH_HINT': {
              orchestrator.onNextChapterHint(msg.nextChapterUrl);
              broadcastState();
              void visionPipeline.prefetchNextChapter(msg.nextChapterUrl, msg.currentUrl);
              break;
            }
          }
        });

        port.onDisconnect.addListener(() => {
          readerPorts.delete(port);
          broadcastState();
        });
        return;
      }

      if (port.name === PORT_CONTROL) {
        controlPorts.add(port);
        port.postMessage({
          type: 'STATE_SNAPSHOT',
          state: buildSnapshot(),
        } satisfies BgToControlMessage);

        port.onMessage.addListener((rawMsg: unknown) => {
          const msg = rawMsg as ControlToBgMessage;
          if (!msg || typeof msg !== 'object' || !('type' in msg)) return;

          switch (msg.type) {
            case 'GET_STATE': {
              port.postMessage({
                type: 'STATE_SNAPSHOT',
                state: buildSnapshot(),
              } satisfies BgToControlMessage);
              break;
            }
            case 'UNLOCK_AND_START': {
              void mixer.unlockAndStart().then(() => {
                syncExternalMusicBus();
                broadcastState();
              });
              break;
            }
            case 'TOGGLE_PLAYBACK': {
              const nextPlaying = !mixer.getSnapshot().isPlaying;
              void mixer.setPlaying(nextPlaying).then(() => {
                syncExternalMusicBus();
                broadcastState();
              });
              break;
            }
            case 'SET_AUDIO_SOURCE_MODE': {
              audioSourceMode = msg.mode;
              syncExternalMusicBus();
              void browser.storage.local.set({
                [STORAGE_KEYS.audioSourceMode]: audioSourceMode,
              });
              broadcastState();
              break;
            }
            case 'YOUTUBE_HOST_ACTIVE': {
              if (msg.active) {
                youtubeHostPorts.add(port);
              } else {
                youtubeHostPorts.delete(port);
              }
              syncExternalMusicBus();
              broadcastState();
              break;
            }
            case 'NOTIFY_YOUTUBE_LIBRARY_CHANGED': {
              youtubeLibraryVersion += 1;
              broadcastState();
              break;
            }
            case 'SET_MASTER_VOLUME': {
              mixer.setMasterVolume(msg.volume);
              void browser.storage.local.set({ [STORAGE_KEYS.masterVolume]: msg.volume });
              broadcastState();
              break;
            }
            case 'SET_SFX_VOLUME': {
              mixer.setSfxVolume(msg.volume);
              void browser.storage.local.set({ [STORAGE_KEYS.sfxVolume]: msg.volume });
              broadcastState();
              break;
            }
            case 'SET_SOUND_PACK': {
              userManuallyPickedPack = true;
              const packId: SoundPackId = msg.packId;
              mixer.crossfadeTo(mixer.getSnapshot().currentMood, {
                packId,
                crossfadeSec: 1.4,
              });
              void browser.storage.local.set({ [STORAGE_KEYS.soundPack]: packId });
              broadcastState();
              break;
            }
            case 'SET_MANUAL_MOOD': {
              const transition = orchestrator.setManualMoodOverride(msg.mood);
              if (transition) {
                mixer.crossfadeTo(transition.mood, {
                  intensity: transition.intensity,
                  crossfadeSec: transition.crossfadeSec ?? 1.2,
                  ambient: transition.ambient,
                  sfx: transition.sfx,
                });
              }
              broadcastState();
              break;
            }
            case 'SET_MANUAL_AMBIENT': {
              const resolved = orchestrator.setManualAmbientOverride(msg.ambient);
              mixer.setAmbientLoop(resolved);
              broadcastState();
              break;
            }
            case 'TRIGGER_SFX_PREVIEW': {
              void mixer.unlockAndStart().then(() => {
                syncExternalMusicBus();
                mixer.triggerSfx(msg.sfx, { force: true });
                broadcastState();
              });
              break;
            }
            case 'SET_MUFFLE_OVERRIDE': {
              mixer.setMuffleOverride(msg.muffled);
              broadcastState();
              break;
            }
            case 'UPDATE_VLM_SETTINGS': {
              void (async () => {
                await visionPipeline.updateSettings(msg.settings);
                const fullSettings = visionPipeline.getSettings();
                await browser.storage.local.set({
                  [STORAGE_KEYS.vlmSettings]: fullSettings,
                });
                if (msg.settings.ollamaBaseUrl) {
                  await ensureLocalVlmOriginRules(msg.settings.ollamaBaseUrl);
                }
                broadcastState();
                const canAutoAnalyze =
                  fullSettings.mode === 'ollama' ||
                  (fullSettings.mode === 'gemini' && fullSettings.geminiApiKey.trim().length > 0);
                if (canAutoAnalyze) {
                  await visionPipeline.reanalyzeActiveChapter();
                }
              })();
              break;
            }
            case 'TEST_VLM_CONNECTION': {
              void visionPipeline.testConnection();
              break;
            }
            case 'REANALYZE_ACTIVE_CHAPTER': {
              void visionPipeline.reanalyzeActiveChapter();
              break;
            }
            case 'CLEAR_SCORE_CACHE': {
              void visionPipeline.clearCache();
              break;
            }
            case 'NOTIFY_CUSTOM_STEM_CHANGED': {
              void (async () => {
                await refreshCustomStemSummary();
                await mixer.reloadPackStems(msg.packId);
                broadcastState();
              })();
              break;
            }
          }
        });

        port.onDisconnect.addListener(() => {
          controlPorts.delete(port);
          if (youtubeHostPorts.delete(port)) {
            syncExternalMusicBus();
            broadcastState();
          }
        });
      }
    });
  },
});
