import {
  DEFAULT_LYRIA_PROMPTS,
  getEffectiveLyriaPrompt,
  makeLyriaPromptKey,
} from '@/lyria/lyria-prompts';
import {
  AMBIENT_LABELS,
  GEMINI_RECOMMENDED_MODELS,
  LYRIA_RECOMMENDED_MODELS,
  migrateDeprecatedGeminiModel,
  MOOD_PRESETS,
  PORT_CONTROL,
  SFX_LABELS,
  SOUND_PACKS,
  type AmbientLoopId,
  type AudioSourceMode,
  type BgToControlMessage,
  type ControlToBgMessage,
  type OllamaApiFormat,
  type OrchestratorSnapshot,
  type SceneMood,
  type SfxEventId,
  type SoundPackId,
  type StemChannel,
  type VlmProviderMode,
} from '@/shared/protocol';
import { scoreDb } from '@/storage/score-db';
import { YouTubeDualDeckPlayer } from '@/youtube/youtube-dual-player';
import {
  parseYouTubeUrl,
  verifyYouTubeTrackOembed,
} from '@/youtube/youtube-presets';

export interface MountControlPanelOptions {
  mode: 'sidebar' | 'popup';
  root: HTMLElement;
}

const ALL_MOODS: SceneMood[] = [
  'calm',
  'mystery',
  'flashback',
  'tension',
  'combat',
  'triumph',
];

const ALL_PACKS: SoundPackId[] = ['murim', 'dungeon', 'thriller'];

export function mountControlPanel({ mode, root }: MountControlPanelOptions): void {
  document.body.classList.add(`mode-${mode}`);

  let bgWindow: { __manhuaOstUnlockAudio?: () => Promise<boolean> } | null = null;
  if (typeof browser.runtime.getBackgroundPage === 'function') {
    void browser.runtime
      .getBackgroundPage()
      .then((win) => {
        bgWindow =
          (win as unknown as { __manhuaOstUnlockAudio?: () => Promise<boolean> }) ?? null;
      })
      .catch(() => {
        bgWindow = null;
      });
  }

  let port: Browser.runtime.Port | null = null;
  let latestState: OrchestratorSnapshot | null = null;

  const send = (msg: ControlToBgMessage): void => {
    if (!port) return;
    try {
      port.postMessage(msg);
    } catch {
      // Reconnexion gérée par onDisconnect
    }
  };

  const staticMarkup = `
    <div class="ost-shell">
      <header class="ost-header">
        <div class="ost-brand">
          <span class="ost-dot" id="audio-dot"></span>
          <span class="ost-title">Manhua Adaptive OST</span>
        </div>
        <span class="ost-badge" id="audio-badge">Veille</span>
      </header>

      <div class="ost-primary-actions" id="primary-actions">
        <button class="btn-primary" id="btn-session" type="button">
          ▶ Lancer la session
        </button>
      </div>

      <div class="source-switch">
        <button class="source-btn selected" type="button" data-source-mode="webaudio">
          🎛 Web Audio
        </button>
        <button class="source-btn" type="button" data-source-mode="youtube">
          ▶ YouTube
        </button>
        <button class="source-btn" type="button" data-source-mode="lyria">
          ✨ Lyria IA
        </button>
      </div>

      <section class="card yt-stage-card" id="yt-stage-card">
        <div class="section-label">
          <span>Double Platine YouTube</span>
          <span id="yt-deck-pill" class="deck-pill">YT A</span>
        </div>
        <div id="yt-stage-host"></div>
        <div class="vlm-status-line" id="yt-status-line">
          <span id="yt-status-text">Sélectionnez « Lancer la session » pour démarrer le flux…</span>
        </div>
      </section>

      <section class="card lyria-stage-card" id="lyria-stage-card">
        <div class="section-label">
          <span>✨ Studio Lyria 3.5 (Event Page)</span>
          <span id="lyria-deck-pill" class="deck-pill">Lyria A · 0/6</span>
        </div>

        <div class="vlm-config-box" id="lyria-inline-key-box">
          <div class="field-group">
            <label class="field-label" for="input-lyria-key">Clé API Google AI Studio (partagée avec Vision IA)</label>
            <div class="vlm-btn-row">
              <input class="field-input" id="input-lyria-key" type="password" placeholder="AIza..." autocomplete="off" style="flex:1;" />
              <button class="btn-mini accent" id="btn-lyria-save-key" type="button" style="flex:0 0 auto;">OK</button>
            </div>
          </div>
        </div>
        <div class="lyria-key-hint" id="lyria-key-shared-hint">
          ✓ Clé API Google AI Studio active (partagée avec Vision IA)
        </div>

        <div class="field-group">
          <label class="field-label" for="input-lyria-model">Modèle musical Google Lyria</label>
          <input class="field-input" id="input-lyria-model" type="text" value="lyria-3-clip-preview" />
        </div>
        <div class="detected-models" id="lyria-model-pills"></div>

        <label class="checkbox-row">
          <input id="chk-lyria-auto" type="checkbox" checked />
          <span>Générer auto. les émotions manquantes (pont zéro-silence)</span>
        </label>
        <label class="checkbox-row">
          <input id="chk-lyria-image" type="checkbox" checked />
          <span>🎨 Inspirer par la planche du chapitre (Multimodal)</span>
        </label>
        <label class="checkbox-row">
          <input id="chk-lyria-inst" type="checkbox" checked />
          <span>100 % Instrumental (sans chant ni paroles)</span>
        </label>

        <div class="vlm-btn-row">
          <button class="btn-mini accent" id="btn-lyria-compose-now" type="button">✨ Composer l'émotion</button>
          <button class="btn-mini" id="btn-lyria-pregen-pack" type="button">⚡ Pré-générer pack</button>
          <button class="btn-mini" id="btn-lyria-cancel" type="button" style="display:none;flex:0 0 auto;">⏹ Stop</button>
        </div>

        <div class="dwell-track">
          <div class="dwell-fill" id="lyria-progress-fill"></div>
        </div>
        <div class="vlm-status-line" id="lyria-status-line">
          <span id="lyria-status-text">Studio Lyria 3.5 prêt</span>
        </div>
      </section>

      <section class="card card-mood">
        <div class="section-label">
          <span>Ambiance Active</span>
          <span id="deck-indicator" class="deck-pill">Platine A</span>
        </div>
        <div class="mood-headline">
          <span class="mood-name" id="mood-name">Sérénité / Dialogue</span>
          <span class="ost-badge" id="filter-hz">18.0 kHz</span>
        </div>
        <div class="cue-title" id="cue-label">Ouvrez un chapitre pour démarrer le suivi…</div>

        <div class="dwell-wrap">
          <div class="dwell-track">
            <div class="dwell-fill" id="dwell-fill"></div>
          </div>
          <div class="dwell-status">
            <span id="dwell-text">Hystérésis stable (seuil 2.0 s)</span>
            <span id="transitions-count">Continuité : 0 chap.</span>
          </div>
        </div>

        <div class="prefetch-banner" id="prefetch-banner"></div>
      </section>

      <section class="card">
        <div class="section-label">
          <span>Capteur de lecture (10 Hz)</span>
          <span id="tabs-count">0 onglet</span>
        </div>
        <div class="metrics-grid">
          <div class="metric-box">
            <div class="metric-key">Index Planche</div>
            <div class="metric-val" id="metric-index">—</div>
          </div>
          <div class="metric-box">
            <div class="metric-key">Ratio Hauteur</div>
            <div class="metric-val" id="metric-ratio">—</div>
          </div>
          <div class="metric-box">
            <div class="metric-key">Lazy-Load</div>
            <div class="metric-val" id="metric-loaded">—</div>
          </div>
          <div class="metric-box">
            <div class="metric-key">Vitesse Scroll</div>
            <div class="metric-val" id="metric-velocity">0 px/s</div>
          </div>
        </div>
      </section>

      <section class="card">
        <div class="section-label">
          <span>Mixeur Stems &amp; Volume</span>
          <span id="volume-pct">75%</span>
        </div>
        <div class="slider-row" id="slider-row">
          <input id="volume-slider" type="range" min="0" max="100" value="75" />
        </div>
        <div class="stems-list">
          <div class="stem-row">
            <span>Nappe Base</span>
            <div class="stem-bar-bg"><div class="stem-bar-fill" id="stem-base"></div></div>
            <span class="stem-pct" id="stem-base-val">0%</span>
          </div>
          <div class="stem-row">
            <span>Tension</span>
            <div class="stem-bar-bg"><div class="stem-bar-fill" id="stem-tension"></div></div>
            <span class="stem-pct" id="stem-tension-val">0%</span>
          </div>
          <div class="stem-row">
            <span>Percussions</span>
            <div class="stem-bar-bg"><div class="stem-bar-fill" id="stem-percussion"></div></div>
            <span class="stem-pct" id="stem-percussion-val">0%</span>
          </div>
          <div class="stem-row">
            <span>Mélodie</span>
            <div class="stem-bar-bg"><div class="stem-bar-fill" id="stem-melody"></div></div>
            <span class="stem-pct" id="stem-melody-val">0%</span>
          </div>
        </div>
      </section>

      <section class="card">
        <div class="section-label">
          <span>Univers Musical</span>
        </div>
        <div class="pack-list" id="pack-list"></div>
      </section>

      <section class="card">
        <div class="section-label">
          <span>Pilotage d'ambiance</span>
        </div>
        <div class="mood-pills" id="mood-pills">
          <button class="mood-pill selected" type="button" data-mood="auto">Auto (Scroll)</button>
        </div>
      </section>

      <section class="card">
        <div class="section-label">
          <span>Bruitages &amp; Environnement (SFX)</span>
          <span id="sfx-vol-pct">65%</span>
        </div>
        <div class="slider-row">
          <input id="sfx-volume-slider" type="range" min="0" max="100" value="65" />
        </div>
        <div class="field-label">Environnement continu</div>
        <div class="mood-pills" id="ambient-pills">
          <button class="mood-pill selected" type="button" data-ambient="auto">Auto</button>
        </div>
        <div class="field-label">Aperçu impacts ponctuels</div>
        <div class="mood-pills" id="sfx-pills"></div>
      </section>

      <details class="card" id="lyria-library-details">
        <summary class="section-label">
          <span>▾ Bibliothèque &amp; Prompts Lyria</span>
          <span id="lyria-lib-badge">0 piste</span>
        </summary>
        <div class="details-body">
          <div class="cue-title">
            Personnalisez les prompts par émotion ou réécoutez / téléchargez vos pistes MP3 mises en cache dans IndexedDB :
          </div>
          <div class="mood-pills" id="lyria-lib-mood-tabs"></div>

          <div class="field-group">
            <label class="field-label" for="input-lyria-prompt">Direction musicale Lyria (instruments, BPM, ambiance)</label>
            <textarea class="field-textarea" id="input-lyria-prompt" rows="3"></textarea>
          </div>
          <div class="vlm-btn-row">
            <button class="btn-mini accent" id="btn-lyria-compose-tab" type="button">✨ Générer une prise</button>
            <button class="btn-mini" id="btn-lyria-save-prompt" type="button">Enregistrer prompt</button>
            <button class="btn-mini" id="btn-lyria-reset-prompt" type="button" title="Restaurer le prompt d'origine">↺ Défaut</button>
          </div>

          <div class="pack-list" id="lyria-lib-tracks-list"></div>
        </div>
      </details>

      <details class="card" id="yt-library-details">
        <summary class="section-label">
          <span>▾ Bibliothèque YouTube par Style</span>
          <span id="yt-lib-style-badge">Murim</span>
        </summary>
        <div class="details-body">
          <div class="cue-title" id="yt-lib-subtitle">
            Associez vos URLs YouTube préférées à chaque émotion du style actif :
          </div>
          <div class="mood-pills" id="yt-lib-mood-tabs"></div>
          <div class="pack-list" id="yt-lib-tracks-list"></div>

          <div class="field-group">
            <label class="field-label" for="input-yt-url">Ajouter une URL YouTube (watch, youtu.be, ?t=45s, playlist)</label>
            <input class="field-input" id="input-yt-url" type="text" placeholder="https://www.youtube.com/watch?v=..." />
          </div>
          <div class="field-group">
            <label class="field-label" for="input-yt-title">Titre personnalisé (optionnel — auto via oEmbed)</label>
            <input class="field-input" id="input-yt-title" type="text" placeholder="Laisser vide pour récupérer le titre YouTube" />
          </div>
          <div class="vlm-btn-row">
            <button class="btn-mini accent" id="btn-yt-add" type="button">+ Ajouter &amp; Vérifier</button>
          </div>
          <div class="vlm-check-msg" id="yt-lib-feedback"></div>

          <div class="vlm-btn-row">
            <button class="btn-mini" id="btn-yt-export" type="button">⬇ Exporter JSON</button>
            <label class="file-btn-label" style="flex:1;text-align:center;">
              ⬆ Importer JSON
              <input id="input-yt-import" type="file" accept="application/json,.json" />
            </label>
            <button class="btn-mini" id="btn-yt-reset" type="button" title="Restaurer les 29 pistes vérifiées">Défauts</button>
          </div>
        </div>
      </details>

      <details class="card" id="custom-stems-details">
        <summary class="section-label">
          <span>▾ Packs Audio (.ogg / .mp3)</span>
          <span id="ram-packs-badge">RAM : 0 pack</span>
        </summary>
        <div class="details-body">
          <div class="cue-title" id="custom-pack-target">Univers sélectionné : Murim / Xianxia</div>
          <div id="custom-stems-list" class="pack-list"></div>
          <button class="btn-mini" id="btn-reset-custom-pack" type="button">
            Réinitialiser vers synthèse intégrée
          </button>
        </div>
      </details>

      <section class="card">
        <div class="section-label">
          <span>Vision IA &amp; Cache IndexedDB</span>
          <span id="vlm-cache-count">0 en cache</span>
        </div>

        <div class="vlm-tabs">
          <button class="vlm-tab selected" type="button" data-vlm-mode="static">Statique</button>
          <button class="vlm-tab" type="button" data-vlm-mode="gemini">Gemini AI</button>
          <button class="vlm-tab" type="button" data-vlm-mode="ollama">Ollama Local</button>
        </div>

        <div class="vlm-config-box" id="vlm-box-gemini">
          <div class="field-group">
            <label class="field-label" for="input-gemini-key">Clé API Google AI Studio (stockée localement)</label>
            <input class="field-input" id="input-gemini-key" type="password" placeholder="AIza..." autocomplete="off" />
          </div>
          <div class="field-group">
            <label class="field-label" for="input-gemini-model">Modèle Cloud (Gemini 4 Hydrogen recommandé)</label>
            <input class="field-input" id="input-gemini-model" type="text" value="gemini-4-hydrogen" />
          </div>
          <div class="detected-models" id="gemini-preset-models"></div>
        </div>

        <div class="vlm-config-box" id="vlm-box-ollama">
          <div class="field-group">
            <label class="field-label" for="input-ollama-url">URL Serveur Local</label>
            <input class="field-input" id="input-ollama-url" type="text" value="http://127.0.0.1:11434" />
          </div>
          <div class="field-group">
            <label class="field-label" for="select-ollama-format">Protocole API</label>
            <select class="field-select" id="select-ollama-format">
              <option value="ollama-native">Ollama natif (/api/chat + JSON Schema)</option>
              <option value="openai-compat">Compatible OpenAI (/v1/chat/completions)</option>
            </select>
          </div>
          <div class="field-group">
            <label class="field-label" for="input-ollama-model">Modèle Vision Local</label>
            <input class="field-input" id="input-ollama-model" type="text" value="qwen2.5vl:7b" />
          </div>
          <div class="detected-models" id="ollama-detected-models"></div>
        </div>

        <label class="checkbox-row">
          <input id="chk-prefetch-next" type="checkbox" checked />
          <span>Pré-analyser le chapitre suivant à 80 %</span>
        </label>

        <div class="vlm-btn-row" id="vlm-actions-row">
          <button class="btn-mini accent" id="btn-vlm-save" type="button">Enregistrer</button>
          <button class="btn-mini" id="btn-vlm-test" type="button">Tester VLM</button>
          <button class="btn-mini" id="btn-vlm-reanalyze" type="button">Analyser</button>
          <button class="btn-mini" id="btn-vlm-clear-cache" type="button" title="Vider IndexedDB">Vider cache</button>
        </div>

        <div class="dwell-track">
          <div class="dwell-fill" id="vlm-progress-fill"></div>
        </div>
        <div class="vlm-status-line" id="vlm-status-line">
          <span id="vlm-status-msg">Mode Statique (sans IA) — Choisissez Gemini AI ou Ollama</span>
          <span id="vlm-slices-count"></span>
        </div>
        <div class="vlm-check-msg" id="vlm-check-msg"></div>
      </section>
    </div>
  `;

  const parsedDoc = new DOMParser().parseFromString(staticMarkup, 'text/html');
  root.replaceChildren(...Array.from(parsedDoc.body.childNodes));

  const primaryActions = root.querySelector<HTMLElement>('#primary-actions')!;
  const sliderRow = root.querySelector<HTMLElement>('#slider-row')!;

  if (mode === 'popup') {
    const openSideBtn = document.createElement('button');
    openSideBtn.className = 'btn-secondary';
    openSideBtn.id = 'btn-open-sidebar';
    openSideBtn.type = 'button';
    openSideBtn.title = 'Ancrer le pupitre latéral Firefox';
    openSideBtn.textContent = '◫ Sidebar';
    primaryActions.appendChild(openSideBtn);

    const muffleBtn = document.createElement('button');
    muffleBtn.className = 'btn-secondary';
    muffleBtn.id = 'btn-muffle';
    muffleBtn.type = 'button';
    muffleBtn.textContent = 'Sourdine';
    sliderRow.appendChild(muffleBtn);
  } else {
    const muffleBtn = document.createElement('button');
    muffleBtn.className = 'btn-secondary';
    muffleBtn.id = 'btn-muffle';
    muffleBtn.type = 'button';
    muffleBtn.title = 'Filtre passe-bas 780 Hz (Pause/Menu)';
    muffleBtn.textContent = '🔇 Sourdine';
    primaryActions.appendChild(muffleBtn);
  }

  const packListEl = root.querySelector<HTMLElement>('#pack-list')!;
  for (const id of ALL_PACKS) {
    const p = SOUND_PACKS[id];
    const btn = document.createElement('button');
    btn.className = 'pack-btn';
    btn.type = 'button';
    btn.setAttribute('data-pack', p.id);

    const topRow = document.createElement('div');
    topRow.className = 'pack-btn-top';
    const nameSpan = document.createElement('span');
    nameSpan.textContent = p.name;
    const bpmSpan = document.createElement('span');
    bpmSpan.textContent = `${p.bpm} BPM`;
    topRow.append(nameSpan, bpmSpan);

    const subRow = document.createElement('div');
    subRow.className = 'pack-btn-sub';
    subRow.textContent = p.subtitle;

    btn.append(topRow, subRow);
    packListEl.appendChild(btn);
  }

  const moodPillsEl = root.querySelector<HTMLElement>('#mood-pills')!;
  for (const m of ALL_MOODS) {
    const preset = MOOD_PRESETS[m];
    const pill = document.createElement('button');
    pill.className = 'mood-pill';
    pill.type = 'button';
    pill.setAttribute('data-mood', m);
    pill.textContent = preset.label.split(' / ')[0] ?? preset.label;
    moodPillsEl.appendChild(pill);
  }

  const ambientPillsEl = root.querySelector<HTMLElement>('#ambient-pills')!;
  for (const amb of ['none', 'rain', 'wind', 'crowd'] as const satisfies readonly AmbientLoopId[]) {
    const pill = document.createElement('button');
    pill.className = 'mood-pill';
    pill.type = 'button';
    pill.setAttribute('data-ambient', amb);
    pill.textContent = AMBIENT_LABELS[amb];
    ambientPillsEl.appendChild(pill);
  }

  const sfxPillsEl = root.querySelector<HTMLElement>('#sfx-pills')!;
  for (const sfx of [
    'sword_clash',
    'qi_surge',
    'system_chime',
    'heartbeat_thud',
  ] as const satisfies readonly SfxEventId[]) {
    const pill = document.createElement('button');
    pill.className = 'mood-pill';
    pill.type = 'button';
    pill.setAttribute('data-sfx-preview', sfx);
    pill.textContent = SFX_LABELS[sfx];
    pill.addEventListener('click', () => {
      if (bgWindow?.__manhuaOstUnlockAudio) {
        void bgWindow.__manhuaOstUnlockAudio();
      }
      send({ type: 'TRIGGER_SFX_PREVIEW', sfx });
    });
    sfxPillsEl.appendChild(pill);
  }

  const STEM_UI_LABELS: Record<StemChannel, string> = {
    base: 'Nappe Base',
    tension: 'Tension / Drone',
    percussion: 'Percussions',
    melody: 'Mélodie',
  };

  const customStemsListEl = root.querySelector<HTMLElement>('#custom-stems-list')!;
  const stemFileLabels: Partial<Record<StemChannel, HTMLElement>> = {};

  for (const stemKey of ['base', 'tension', 'percussion', 'melody'] as const) {
    const row = document.createElement('div');
    row.className = 'custom-stem-row';

    const meta = document.createElement('div');
    meta.className = 'custom-stem-meta';
    const titleEl = document.createElement('span');
    titleEl.className = 'custom-stem-title';
    titleEl.textContent = STEM_UI_LABELS[stemKey];
    const fileEl = document.createElement('span');
    fileEl.className = 'custom-stem-file';
    fileEl.textContent = 'Synthèse intégrée';
    stemFileLabels[stemKey] = fileEl;
    meta.append(titleEl, fileEl);

    const uploadLabel = document.createElement('label');
    uploadLabel.className = 'file-btn-label';
    uploadLabel.textContent = 'Importer';
    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = 'audio/*,.ogg,.opus,.mp3,.wav,.flac';
    fileInput.addEventListener('change', () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      const targetPack = latestState?.soundPack ?? 'murim';
      void file.arrayBuffer().then(async (audioData) => {
        await scoreDb.saveCustomStem({
          packId: targetPack,
          stemKey,
          fileName: file.name,
          mimeType: file.type || 'audio/ogg',
          audioData,
        });
        send({ type: 'NOTIFY_CUSTOM_STEM_CHANGED', packId: targetPack });
        fileInput.value = '';
      });
    });
    uploadLabel.appendChild(fileInput);

    row.append(meta, uploadLabel);
    customStemsListEl.appendChild(row);
  }

  const elDot = root.querySelector<HTMLElement>('#audio-dot')!;
  const elBadge = root.querySelector<HTMLElement>('#audio-badge')!;
  const btnSession = root.querySelector<HTMLButtonElement>('#btn-session')!;
  const btnOpenSidebar = root.querySelector<HTMLButtonElement>('#btn-open-sidebar');
  const btnMuffle = root.querySelector<HTMLButtonElement>('#btn-muffle');
  const elDeckIndicator = root.querySelector<HTMLElement>('#deck-indicator')!;
  const elMoodName = root.querySelector<HTMLElement>('#mood-name')!;
  const elFilterHz = root.querySelector<HTMLElement>('#filter-hz')!;
  const elCueLabel = root.querySelector<HTMLElement>('#cue-label')!;
  const elDwellFill = root.querySelector<HTMLElement>('#dwell-fill')!;
  const elDwellText = root.querySelector<HTMLElement>('#dwell-text')!;
  const elTransitionsCount = root.querySelector<HTMLElement>('#transitions-count')!;
  const elPrefetchBanner = root.querySelector<HTMLElement>('#prefetch-banner')!;
  const elTabsCount = root.querySelector<HTMLElement>('#tabs-count')!;
  const elMetricIndex = root.querySelector<HTMLElement>('#metric-index')!;
  const elMetricRatio = root.querySelector<HTMLElement>('#metric-ratio')!;
  const elMetricLoaded = root.querySelector<HTMLElement>('#metric-loaded')!;
  const elMetricVelocity = root.querySelector<HTMLElement>('#metric-velocity')!;
  const elVolumeSlider = root.querySelector<HTMLInputElement>('#volume-slider')!;
  const elVolumePct = root.querySelector<HTMLElement>('#volume-pct')!;
  const elSfxVolumeSlider = root.querySelector<HTMLInputElement>('#sfx-volume-slider')!;
  const elSfxVolPct = root.querySelector<HTMLElement>('#sfx-vol-pct')!;
  const elRamPacksBadge = root.querySelector<HTMLElement>('#ram-packs-badge')!;
  const elCustomPackTarget = root.querySelector<HTMLElement>('#custom-pack-target')!;
  const btnResetCustomPack = root.querySelector<HTMLButtonElement>('#btn-reset-custom-pack')!;

  btnSession.addEventListener('click', () => {
    if (!latestState || latestState.audioState !== 'running' || !latestState.isPlaying) {
      if (bgWindow?.__manhuaOstUnlockAudio) {
        void bgWindow.__manhuaOstUnlockAudio();
      } else {
        send({ type: 'UNLOCK_AND_START' });
      }
      return;
    }
    send({ type: 'TOGGLE_PLAYBACK' });
  });

  btnOpenSidebar?.addEventListener('click', () => {
    const sidebarApi = (
      browser as unknown as { sidebarAction?: { open: () => Promise<void> } }
    ).sidebarAction;
    if (sidebarApi?.open) {
      void sidebarApi.open().then(() => window.close());
    }
  });

  btnMuffle?.addEventListener('click', () => {
    const next = !(latestState?.muffleOverride ?? false);
    send({ type: 'SET_MUFFLE_OVERRIDE', muffled: next });
  });

  elVolumeSlider.addEventListener('input', () => {
    const val = Number(elVolumeSlider.value) / 100;
    elVolumePct.textContent = `${Math.round(val * 100)}%`;
    send({ type: 'SET_MASTER_VOLUME', volume: val });
  });

  elSfxVolumeSlider.addEventListener('input', () => {
    const val = Number(elSfxVolumeSlider.value) / 100;
    elSfxVolPct.textContent = `${Math.round(val * 100)}%`;
    send({ type: 'SET_SFX_VOLUME', volume: val });
  });

  btnResetCustomPack.addEventListener('click', () => {
    const targetPack = latestState?.soundPack ?? 'murim';
    void scoreDb.resetPackCustomStems(targetPack).then(() => {
      send({ type: 'NOTIFY_CUSTOM_STEM_CHANGED', packId: targetPack });
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-pack]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const packId = btn.getAttribute('data-pack') as SoundPackId;
      send({ type: 'SET_SOUND_PACK', packId });
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-mood]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const raw = btn.getAttribute('data-mood');
      send({
        type: 'SET_MANUAL_MOOD',
        mood: raw === 'auto' ? null : (raw as SceneMood),
      });
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-ambient]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const raw = btn.getAttribute('data-ambient');
      send({
        type: 'SET_MANUAL_AMBIENT',
        ambient: raw === 'auto' ? null : (raw as AmbientLoopId),
      });
    });
  });

  // === Mode Streaming YouTube (Double Platine + Bibliothèque par Style) ===
  const elYtStageCard = root.querySelector<HTMLElement>('#yt-stage-card')!;
  const elYtStageHost = root.querySelector<HTMLElement>('#yt-stage-host')!;
  const elYtDeckPill = root.querySelector<HTMLElement>('#yt-deck-pill')!;
  const elYtStatusLine = root.querySelector<HTMLElement>('#yt-status-line')!;
  const elYtStatusText = root.querySelector<HTMLElement>('#yt-status-text')!;

  const elYtLibDetails = root.querySelector<HTMLDetailsElement>('#yt-library-details')!;
  const elYtLibStyleBadge = root.querySelector<HTMLElement>('#yt-lib-style-badge')!;
  const elYtLibMoodTabs = root.querySelector<HTMLElement>('#yt-lib-mood-tabs')!;
  const elYtLibTracksList = root.querySelector<HTMLElement>('#yt-lib-tracks-list')!;
  const inputYtUrl = root.querySelector<HTMLInputElement>('#input-yt-url')!;
  const inputYtTitle = root.querySelector<HTMLInputElement>('#input-yt-title')!;
  const btnYtAdd = root.querySelector<HTMLButtonElement>('#btn-yt-add')!;
  const elYtLibFeedback = root.querySelector<HTMLElement>('#yt-lib-feedback')!;
  const btnYtExport = root.querySelector<HTMLButtonElement>('#btn-yt-export')!;
  const inputYtImport = root.querySelector<HTMLInputElement>('#input-yt-import')!;
  const btnYtReset = root.querySelector<HTMLButtonElement>('#btn-yt-reset')!;

  let ytPlayer: YouTubeDualDeckPlayer | null = null;
  if (mode === 'sidebar') {
    const viewport = document.createElement('div');
    viewport.className = 'yt-stage-viewport';
    elYtStageHost.appendChild(viewport);

    ytPlayer = new YouTubeDualDeckPlayer({
      container: viewport,
      db: scoreDb,
      callbacks: {
        onStatusText: (text, isError = false) => {
          elYtStatusText.textContent = text;
          elYtStatusLine.classList.toggle('error', isError);
        },
        onActiveTrackChanged: (_track, deck) => {
          elYtDeckPill.textContent = `YT ${deck}`;
        },
      },
    });
  } else {
    const popupHintBtn = document.createElement('button');
    popupHintBtn.type = 'button';
    popupHintBtn.className = 'btn-secondary';
    popupHintBtn.style.width = '100%';
    popupHintBtn.textContent = '◫ Ouvrir la Sidebar pour lancer le lecteur YouTube';
    popupHintBtn.addEventListener('click', () => {
      const sidebarApi = (
        browser as unknown as { sidebarAction?: { open: () => Promise<void> } }
      ).sidebarAction;
      if (sidebarApi?.open) {
        void sidebarApi.open().then(() => window.close());
      }
    });
    elYtStageHost.appendChild(popupHintBtn);
  }

  let selectedYtMoodTab: SceneMood = 'calm';
  let lastYtRenderKey = '';

  const showYtFeedback = (msg: string, ok: boolean): void => {
    elYtLibFeedback.classList.add('visible');
    elYtLibFeedback.classList.toggle('ok', ok);
    elYtLibFeedback.classList.toggle('fail', !ok);
    elYtLibFeedback.textContent = msg;
  };

  const renderYouTubeLibraryList = async (packId: SoundPackId): Promise<void> => {
    elYtLibStyleBadge.textContent = SOUND_PACKS[packId].name.split(' / ')[0] ?? packId;
    elYtLibMoodTabs.querySelectorAll<HTMLButtonElement>('[data-yt-mood]').forEach((tab) => {
      tab.classList.toggle('selected', tab.getAttribute('data-yt-mood') === selectedYtMoodTab);
    });

    const grouped = await scoreDb.getYouTubeTracksForPack(packId);
    const list = grouped[selectedYtMoodTab] ?? [];
    elYtLibTracksList.replaceChildren();

    if (list.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'cue-title';
      empty.textContent = 'Aucune URL enregistrée pour cette émotion — collez un lien ci-dessous.';
      elYtLibTracksList.appendChild(empty);
      return;
    }

    for (const track of list) {
      const row = document.createElement('div');
      row.className = `yt-track-item${track.isSelected ? ' selected' : ''}`;

      const selectBtn = document.createElement('button');
      selectBtn.type = 'button';
      selectBtn.className = 'yt-track-select';

      const titleSpan = document.createElement('span');
      titleSpan.className = 'yt-track-title';
      titleSpan.textContent = `${track.isSelected ? '● ' : '○ '}${track.title}`;
      const subSpan = document.createElement('span');
      subSpan.className = 'yt-track-sub';
      subSpan.textContent = `${track.author}${track.startSec > 0 ? ` · début ${track.startSec}s` : ''}`;
      selectBtn.append(titleSpan, subSpan);

      selectBtn.addEventListener('click', () => {
        void scoreDb.selectYouTubeTrack(track.id).then(() => {
          lastYtRenderKey = '';
          void renderYouTubeLibraryList(packId);
          send({ type: 'NOTIFY_YOUTUBE_LIBRARY_CHANGED' });
        });
      });

      const extLink = document.createElement('a');
      extLink.className = 'yt-icon-btn';
      extLink.href = track.url;
      extLink.target = '_blank';
      extLink.rel = 'noopener noreferrer';
      extLink.title = 'Ouvrir sur YouTube';
      extLink.textContent = '↗';

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'yt-icon-btn';
      delBtn.title = 'Supprimer de la base';
      delBtn.textContent = '✕';
      delBtn.addEventListener('click', () => {
        void scoreDb.deleteYouTubeTrack(track.id).then(() => {
          lastYtRenderKey = '';
          void renderYouTubeLibraryList(packId);
          send({ type: 'NOTIFY_YOUTUBE_LIBRARY_CHANGED' });
        });
      });

      row.append(selectBtn, extLink, delBtn);
      elYtLibTracksList.appendChild(row);
    }
  };

  for (const m of ALL_MOODS) {
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = `mood-pill${m === selectedYtMoodTab ? ' selected' : ''}`;
    tab.setAttribute('data-yt-mood', m);
    tab.textContent = MOOD_PRESETS[m].label.split(' / ')[0] ?? m;
    tab.addEventListener('click', () => {
      selectedYtMoodTab = m;
      const packId = latestState?.soundPack ?? 'murim';
      void renderYouTubeLibraryList(packId);
    });
    elYtLibMoodTabs.appendChild(tab);
  }

  // === Mode Lyria 3.5 / Lyria 3 Clip (Génération Musicale IA dans l'Event Page + Cache IndexedDB) ===
  const elLyriaStageCard = root.querySelector<HTMLElement>('#lyria-stage-card')!;
  const elLyriaDeckPill = root.querySelector<HTMLElement>('#lyria-deck-pill')!;
  const elLyriaInlineKeyBox = root.querySelector<HTMLElement>('#lyria-inline-key-box')!;
  const elLyriaKeySharedHint = root.querySelector<HTMLElement>('#lyria-key-shared-hint')!;
  const inputLyriaKey = root.querySelector<HTMLInputElement>('#input-lyria-key')!;
  const btnLyriaSaveKey = root.querySelector<HTMLButtonElement>('#btn-lyria-save-key')!;
  const inputLyriaModel = root.querySelector<HTMLInputElement>('#input-lyria-model')!;
  const elLyriaModelPills = root.querySelector<HTMLElement>('#lyria-model-pills')!;
  const chkLyriaAuto = root.querySelector<HTMLInputElement>('#chk-lyria-auto')!;
  const chkLyriaImage = root.querySelector<HTMLInputElement>('#chk-lyria-image')!;
  const chkLyriaInst = root.querySelector<HTMLInputElement>('#chk-lyria-inst')!;
  const btnLyriaComposeNow = root.querySelector<HTMLButtonElement>('#btn-lyria-compose-now')!;
  const btnLyriaPregenPack = root.querySelector<HTMLButtonElement>('#btn-lyria-pregen-pack')!;
  const btnLyriaCancel = root.querySelector<HTMLButtonElement>('#btn-lyria-cancel')!;
  const elLyriaProgressFill = root.querySelector<HTMLElement>('#lyria-progress-fill')!;
  const elLyriaStatusLine = root.querySelector<HTMLElement>('#lyria-status-line')!;
  const elLyriaStatusText = root.querySelector<HTMLElement>('#lyria-status-text')!;

  const elLyriaLibDetails = root.querySelector<HTMLDetailsElement>('#lyria-library-details')!;
  const elLyriaLibBadge = root.querySelector<HTMLElement>('#lyria-lib-badge')!;
  const elLyriaLibMoodTabs = root.querySelector<HTMLElement>('#lyria-lib-mood-tabs')!;
  const inputLyriaPrompt = root.querySelector<HTMLTextAreaElement>('#input-lyria-prompt')!;
  const btnLyriaComposeTab = root.querySelector<HTMLButtonElement>('#btn-lyria-compose-tab')!;
  const btnLyriaSavePrompt = root.querySelector<HTMLButtonElement>('#btn-lyria-save-prompt')!;
  const btnLyriaResetPrompt = root.querySelector<HTMLButtonElement>('#btn-lyria-reset-prompt')!;
  const elLyriaLibTracksList = root.querySelector<HTMLElement>('#lyria-lib-tracks-list')!;

  let selectedLyriaMoodTab: SceneMood = 'calm';
  let lastLyriaRenderKey = '';
  let lyriaFormHydrated = false;

  const syncLyriaPromptBox = (packId: SoundPackId): void => {
    if (document.activeElement === inputLyriaPrompt) return;
    inputLyriaPrompt.value = getEffectiveLyriaPrompt(
      packId,
      selectedLyriaMoodTab,
      latestState?.lyriaSettings.customPrompts,
    );
  };

  const renderLyriaLibraryList = async (packId: SoundPackId): Promise<void> => {
    elLyriaLibMoodTabs.querySelectorAll<HTMLButtonElement>('[data-lyria-mood]').forEach((tab) => {
      tab.classList.toggle(
        'selected',
        tab.getAttribute('data-lyria-mood') === selectedLyriaMoodTab,
      );
    });

    syncLyriaPromptBox(packId);

    const grouped = await scoreDb.getLyriaTrackMetasForPack(packId);
    const totalInPack = Object.values(grouped).reduce((acc, arr) => acc + arr.length, 0);
    elLyriaLibBadge.textContent = `${totalInPack} piste${totalInPack > 1 ? 's' : ''}`;

    // Met à jour le compteur par onglet d'émotion
    for (const m of ALL_MOODS) {
      const tabBtn = elLyriaLibMoodTabs.querySelector<HTMLButtonElement>(`[data-lyria-mood="${m}"]`);
      if (tabBtn) {
        const count = grouped[m]?.length ?? 0;
        const baseName = MOOD_PRESETS[m].label.split(' / ')[0] ?? m;
        tabBtn.textContent = count > 0 ? `${baseName} (${count})` : baseName;
      }
    }

    const list = grouped[selectedLyriaMoodTab] ?? [];
    elLyriaLibTracksList.replaceChildren();

    if (list.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'cue-title';
      empty.textContent =
        'Aucune prise Lyria enregistrée pour cette émotion — cliquez sur « ✨ Générer une prise ».';
      elLyriaLibTracksList.appendChild(empty);
      return;
    }

    for (const track of list) {
      const row = document.createElement('div');
      row.className = `yt-track-item${track.isSelected ? ' selected' : ''}`;

      const selectBtn = document.createElement('button');
      selectBtn.type = 'button';
      selectBtn.className = 'yt-track-select';

      const titleSpan = document.createElement('span');
      titleSpan.className = 'yt-track-title';
      titleSpan.textContent = `${track.isSelected ? '● ' : '○ '}${track.title}`;

      const kb = Math.max(1, Math.round(track.byteLength / 1024));
      const subSpan = document.createElement('span');
      subSpan.className = 'yt-track-sub';
      subSpan.textContent = `${track.model} · ${kb} Ko${track.usedSceneImage ? ' · 🎨 Planche' : ''}`;
      selectBtn.append(titleSpan, subSpan);

      selectBtn.addEventListener('click', () => {
        void scoreDb.selectLyriaTrack(track.id).then(() => {
          lastLyriaRenderKey = '';
          void renderLyriaLibraryList(packId);
          send({ type: 'NOTIFY_LYRIA_LIBRARY_CHANGED' });
        });
      });

      const dlBtn = document.createElement('button');
      dlBtn.type = 'button';
      dlBtn.className = 'yt-icon-btn';
      dlBtn.title = 'Télécharger le fichier audio généré';
      dlBtn.textContent = '⬇';
      dlBtn.addEventListener('click', () => {
        void scoreDb.getLyriaTrackById(track.id).then((fullRec) => {
          if (!fullRec) return;
          const ext = fullRec.mimeType.includes('wav') ? 'wav' : 'mp3';
          const blob = new Blob([fullRec.audioData], { type: fullRec.mimeType });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `readio-lyria-${fullRec.packId}-${fullRec.mood}.${ext}`;
          a.click();
          window.setTimeout(() => URL.revokeObjectURL(url), 1500);
        });
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'yt-icon-btn';
      delBtn.title = 'Supprimer cette prise';
      delBtn.textContent = '✕';
      delBtn.addEventListener('click', () => {
        void scoreDb.deleteLyriaTrack(track.id).then(() => {
          lastLyriaRenderKey = '';
          void renderLyriaLibraryList(packId);
          send({ type: 'NOTIFY_LYRIA_LIBRARY_CHANGED' });
        });
      });

      row.append(selectBtn, dlBtn, delBtn);
      elLyriaLibTracksList.appendChild(row);
    }
  };

  for (const m of ALL_MOODS) {
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = `mood-pill${m === selectedLyriaMoodTab ? ' selected' : ''}`;
    tab.setAttribute('data-lyria-mood', m);
    tab.textContent = MOOD_PRESETS[m].label.split(' / ')[0] ?? m;
    tab.addEventListener('click', () => {
      selectedLyriaMoodTab = m;
      const packId = latestState?.soundPack ?? 'murim';
      void renderLyriaLibraryList(packId);
    });
    elLyriaLibMoodTabs.appendChild(tab);
  }

  for (const preset of LYRIA_RECOMMENDED_MODELS) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'mood-pill';
    chip.setAttribute('data-lyria-preset', preset.id);
    chip.title = preset.description;
    chip.textContent = preset.shortLabel;
    chip.addEventListener('click', () => {
      inputLyriaModel.value = preset.id;
      elLyriaModelPills
        .querySelectorAll<HTMLButtonElement>('[data-lyria-preset]')
        .forEach((b) =>
          b.classList.toggle('selected', b.getAttribute('data-lyria-preset') === preset.id),
        );
      send({
        type: 'UPDATE_LYRIA_SETTINGS',
        settings: { model: preset.id },
      });
    });
    elLyriaModelPills.appendChild(chip);
  }

  const sendLyriaFlagsUpdate = (): void => {
    send({
      type: 'UPDATE_LYRIA_SETTINGS',
      settings: {
        model: inputLyriaModel.value.trim() || 'lyria-3-clip-preview',
        autoGenerateMissing: chkLyriaAuto.checked,
        useSceneImage: chkLyriaImage.checked,
        instrumentalOnly: chkLyriaInst.checked,
      },
    });
  };

  inputLyriaModel.addEventListener('change', sendLyriaFlagsUpdate);
  chkLyriaAuto.addEventListener('change', sendLyriaFlagsUpdate);
  chkLyriaImage.addEventListener('change', sendLyriaFlagsUpdate);
  chkLyriaInst.addEventListener('change', sendLyriaFlagsUpdate);

  btnLyriaSaveKey.addEventListener('click', () => {
    const key = inputLyriaKey.value.trim();
    if (!key) return;
    inputGeminiKey.value = key;
    send({
      type: 'UPDATE_VLM_SETTINGS',
      settings: { geminiApiKey: key },
    });
    inputLyriaKey.value = '';
  });

  btnLyriaComposeNow.addEventListener('click', () => {
    if (bgWindow?.__manhuaOstUnlockAudio) {
      void bgWindow.__manhuaOstUnlockAudio();
    }
    send({ type: 'LYRIA_GENERATE_MOOD' });
  });

  btnLyriaPregenPack.addEventListener('click', () => {
    if (bgWindow?.__manhuaOstUnlockAudio) {
      void bgWindow.__manhuaOstUnlockAudio();
    }
    send({ type: 'LYRIA_PREGENERATE_PACK' });
  });

  btnLyriaCancel.addEventListener('click', () => {
    send({ type: 'LYRIA_CANCEL_GENERATION' });
  });

  btnLyriaComposeTab.addEventListener('click', () => {
    if (bgWindow?.__manhuaOstUnlockAudio) {
      void bgWindow.__manhuaOstUnlockAudio();
    }
    const packId = latestState?.soundPack ?? 'murim';
    send({
      type: 'LYRIA_GENERATE_MOOD',
      packId,
      mood: selectedLyriaMoodTab,
      customPrompt: inputLyriaPrompt.value.trim(),
    });
  });

  btnLyriaSavePrompt.addEventListener('click', () => {
    const packId = latestState?.soundPack ?? 'murim';
    const key = makeLyriaPromptKey(packId, selectedLyriaMoodTab);
    send({
      type: 'UPDATE_LYRIA_SETTINGS',
      settings: {
        customPrompts: {
          ...(latestState?.lyriaSettings.customPrompts ?? {}),
          [key]: inputLyriaPrompt.value.trim(),
        },
      },
    });
  });

  btnLyriaResetPrompt.addEventListener('click', () => {
    const packId = latestState?.soundPack ?? 'murim';
    const key = makeLyriaPromptKey(packId, selectedLyriaMoodTab);
    const defaultText = DEFAULT_LYRIA_PROMPTS[packId][selectedLyriaMoodTab].prompt.trim();
    inputLyriaPrompt.value = defaultText;
    const nextMap = { ...(latestState?.lyriaSettings.customPrompts ?? {}) };
    delete nextMap[key];
    send({
      type: 'UPDATE_LYRIA_SETTINGS',
      settings: { customPrompts: nextMap },
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-source-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextMode = btn.getAttribute('data-source-mode') as AudioSourceMode;
      if (nextMode === 'youtube') {
        elYtLibDetails.open = true;
      } else if (nextMode === 'lyria') {
        elLyriaLibDetails.open = true;
      }
      send({ type: 'SET_AUDIO_SOURCE_MODE', mode: nextMode });
    });
  });

  btnYtAdd.addEventListener('click', () => {
    const rawUrl = inputYtUrl.value.trim();
    const customTitle = inputYtTitle.value.trim();
    const parsed = parseYouTubeUrl(rawUrl);
    if (!parsed) {
      showYtFeedback('Lien YouTube invalide (utilisez watch?v=..., youtu.be/... ou un ID de 11 caractères).', false);
      return;
    }

    const packId = latestState?.soundPack ?? 'murim';
    btnYtAdd.disabled = true;
    showYtFeedback('Vérification oEmbed de la vidéo YouTube…', true);

    void (async () => {
      try {
        const check = await verifyYouTubeTrackOembed(parsed.canonicalUrl);
        if (!check.ok && check.reason === 'embed_disabled') {
          showYtFeedback(
            'Attention : cet auteur YouTube bloque la lecture intégrée hors de youtube.com (Erreur 150). Choisissez un autre upload.',
            false,
          );
          return;
        }

        const entry = await scoreDb.addAndSelectYouTubeTrack({
          packId,
          mood: selectedYtMoodTab,
          rawUrl,
          title: customTitle || check.title,
          author: check.author,
        });

        inputYtUrl.value = '';
        inputYtTitle.value = '';
        lastYtRenderKey = '';
        await renderYouTubeLibraryList(packId);
        send({ type: 'NOTIFY_YOUTUBE_LIBRARY_CHANGED' });
        showYtFeedback(`✓ Ajouté à ${SOUND_PACKS[packId].name} (${MOOD_PRESETS[selectedYtMoodTab].label.split(' / ')[0]}) : ${entry.title}`, true);
      } catch (err) {
        showYtFeedback(err instanceof Error ? err.message : String(err), false);
      } finally {
        btnYtAdd.disabled = false;
      }
    })();
  });

  btnYtExport.addEventListener('click', () => {
    void scoreDb.exportYouTubeLibraryJson().then((json) => {
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'manhua-ost-youtube-library.json';
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1500);
      showYtFeedback('✓ Base JSON exportée (manhua-ost-youtube-library.json).', true);
    });
  });

  inputYtImport.addEventListener('change', () => {
    const file = inputYtImport.files?.[0];
    if (!file) return;
    void file.text().then(async (rawText) => {
      try {
        const count = await scoreDb.importYouTubeLibraryJson(rawText);
        lastYtRenderKey = '';
        await renderYouTubeLibraryList(latestState?.soundPack ?? 'murim');
        send({ type: 'NOTIFY_YOUTUBE_LIBRARY_CHANGED' });
        showYtFeedback(`✓ ${count} pistes YouTube importées avec succès.`, true);
      } catch (err) {
        showYtFeedback(err instanceof Error ? err.message : String(err), false);
      } finally {
        inputYtImport.value = '';
      }
    });
  });

  btnYtReset.addEventListener('click', () => {
    void scoreDb.resetBuiltinYouTubeTracks().then(async () => {
      lastYtRenderKey = '';
      await renderYouTubeLibraryList(latestState?.soundPack ?? 'murim');
      send({ type: 'NOTIFY_YOUTUBE_LIBRARY_CHANGED' });
      showYtFeedback('✓ Les 29 pistes vérifiées par défaut ont été restaurées.', true);
    });
  });

  const elVlmCacheCount = root.querySelector<HTMLElement>('#vlm-cache-count')!;
  const elVlmBoxGemini = root.querySelector<HTMLElement>('#vlm-box-gemini')!;
  const elVlmBoxOllama = root.querySelector<HTMLElement>('#vlm-box-ollama')!;
  const inputGeminiKey = root.querySelector<HTMLInputElement>('#input-gemini-key')!;
  const inputGeminiModel = root.querySelector<HTMLInputElement>('#input-gemini-model')!;
  const elGeminiPresetModels = root.querySelector<HTMLElement>('#gemini-preset-models')!;
  const inputOllamaUrl = root.querySelector<HTMLInputElement>('#input-ollama-url')!;
  const selectOllamaFormat = root.querySelector<HTMLSelectElement>('#select-ollama-format')!;
  const inputOllamaModel = root.querySelector<HTMLInputElement>('#input-ollama-model')!;
  const elDetectedModels = root.querySelector<HTMLElement>('#ollama-detected-models')!;
  const chkPrefetchNext = root.querySelector<HTMLInputElement>('#chk-prefetch-next')!;
  const btnVlmSave = root.querySelector<HTMLButtonElement>('#btn-vlm-save')!;
  const btnVlmTest = root.querySelector<HTMLButtonElement>('#btn-vlm-test')!;
  const btnVlmReanalyze = root.querySelector<HTMLButtonElement>('#btn-vlm-reanalyze')!;
  const btnVlmClearCache = root.querySelector<HTMLButtonElement>('#btn-vlm-clear-cache')!;
  const elVlmProgressFill = root.querySelector<HTMLElement>('#vlm-progress-fill')!;
  const elVlmStatusLine = root.querySelector<HTMLElement>('#vlm-status-line')!;
  const elVlmStatusMsg = root.querySelector<HTMLElement>('#vlm-status-msg')!;
  const elVlmSlicesCount = root.querySelector<HTMLElement>('#vlm-slices-count')!;
  const elVlmCheckMsg = root.querySelector<HTMLElement>('#vlm-check-msg')!;

  let selectedVlmMode: VlmProviderMode = 'static';
  let vlmFormHydrated = false;
  let lastRenderedModelsSig = '';

  const collectVlmFormSettings = (overrideMode?: VlmProviderMode) => ({
    mode: overrideMode ?? selectedVlmMode,
    geminiApiKey: inputGeminiKey.value.trim(),
    geminiModel: migrateDeprecatedGeminiModel(inputGeminiModel.value),
    ollamaBaseUrl: inputOllamaUrl.value.trim() || 'http://127.0.0.1:11434',
    ollamaFormat: (selectOllamaFormat.value as OllamaApiFormat) || 'ollama-native',
    ollamaModel: inputOllamaModel.value.trim() || 'qwen2.5vl:7b',
    prefetchNextChapter: chkPrefetchNext.checked,
  });

  for (const preset of GEMINI_RECOMMENDED_MODELS) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'mood-pill';
    chip.setAttribute('data-gemini-preset', preset.id);
    chip.title = preset.description;
    chip.textContent = preset.shortLabel;
    chip.addEventListener('click', () => {
      inputGeminiModel.value = preset.id;
      elGeminiPresetModels
        .querySelectorAll<HTMLButtonElement>('[data-gemini-preset]')
        .forEach((b) => b.classList.toggle('selected', b.getAttribute('data-gemini-preset') === preset.id));
      send({
        type: 'UPDATE_VLM_SETTINGS',
        settings: collectVlmFormSettings(),
      });
    });
    elGeminiPresetModels.appendChild(chip);
  }

  const updateVlmModeBoxes = (vlmMode: VlmProviderMode): void => {
    selectedVlmMode = vlmMode;
    root.querySelectorAll<HTMLButtonElement>('[data-vlm-mode]').forEach((tab) => {
      tab.classList.toggle('selected', tab.getAttribute('data-vlm-mode') === vlmMode);
    });
    elVlmBoxGemini.classList.toggle('visible', vlmMode === 'gemini');
    elVlmBoxOllama.classList.toggle('visible', vlmMode === 'ollama');
  };

  root.querySelectorAll<HTMLButtonElement>('[data-vlm-mode]').forEach((tab) => {
    tab.addEventListener('click', () => {
      const nextMode = tab.getAttribute('data-vlm-mode') as VlmProviderMode;
      updateVlmModeBoxes(nextMode);
      send({
        type: 'UPDATE_VLM_SETTINGS',
        settings: collectVlmFormSettings(nextMode),
      });
    });
  });

  btnVlmSave.addEventListener('click', () => {
    send({
      type: 'UPDATE_VLM_SETTINGS',
      settings: collectVlmFormSettings(),
    });
  });

  chkPrefetchNext.addEventListener('change', () => {
    send({
      type: 'UPDATE_VLM_SETTINGS',
      settings: { prefetchNextChapter: chkPrefetchNext.checked },
    });
  });

  btnVlmTest.addEventListener('click', () => {
    send({
      type: 'UPDATE_VLM_SETTINGS',
      settings: collectVlmFormSettings(),
    });
    send({ type: 'TEST_VLM_CONNECTION' });
  });

  btnVlmReanalyze.addEventListener('click', () => {
    send({ type: 'REANALYZE_ACTIVE_CHAPTER' });
  });

  btnVlmClearCache.addEventListener('click', () => {
    send({ type: 'CLEAR_SCORE_CACHE' });
  });

  const isEditingVlmField = (): boolean => {
    const active = document.activeElement;
    return (
      active === inputGeminiKey ||
      active === inputGeminiModel ||
      active === inputOllamaUrl ||
      active === selectOllamaFormat ||
      active === inputOllamaModel
    );
  };

  const render = (state: OrchestratorSnapshot): void => {
    latestState = state;
    const preset = MOOD_PRESETS[state.currentMood];
    document.documentElement.style.setProperty('--mood-color', preset.color);

    const isLive = state.audioState === 'running' && state.isPlaying;
    elDot.classList.toggle('live', isLive);
    elBadge.textContent = isLive
      ? 'Event Page : Actif'
      : state.audioState === 'suspended'
        ? 'Audio verrouillé'
        : 'En pause';

    btnSession.classList.toggle('playing', isLive);
    btnSession.textContent = isLive
      ? '⏸ Mettre en pause'
      : state.audioState === 'running'
        ? '▶ Reprendre la musique'
        : '▶ Lancer la session';

    btnMuffle?.classList.toggle('active', state.muffleOverride);

    elDeckIndicator.textContent = `Platine ${state.activeDeck}`;
    elMoodName.textContent = preset.label;
    elFilterHz.textContent =
      state.lowpassHz >= 1000
        ? `${(state.lowpassHz / 1000).toFixed(1)} kHz`
        : `${state.lowpassHz} Hz`;

    if (state.activeChapter) {
      elCueLabel.textContent = `${state.activeChapter.scoreTitle} — ${state.activeChapter.activeCueLabel}`;
      elTransitionsCount.textContent = `Continuité : ${state.activeChapter.chapterTransitionsCount} chap.`;

      if (state.activeChapter.nextChapterHintUrl) {
        elPrefetchBanner.classList.add('visible');
        elPrefetchBanner.textContent =
          '✓ Seuil 80 % atteint — Lien « Chapitre suivant » prêt pour transition sans coupure';
      } else {
        elPrefetchBanner.classList.remove('visible');
      }
    } else {
      elCueLabel.textContent =
        state.manualMoodOverride !== null
          ? `Mode test manuel actif (${preset.label})`
          : 'Ouvrez un chapitre Manhua pour synchroniser la partition…';
      elPrefetchBanner.classList.remove('visible');
    }

    elDwellText.classList.toggle('fast-warn', state.isFastScrolling);
    if (state.isFastScrolling) {
      elDwellFill.style.width = '15%';
      elDwellText.textContent = '⚡ Anti-zapping actif (scroll rapide ignoré)';
    } else if (state.candidateMood) {
      const pct = Math.min(
        100,
        Math.round((state.candidateDwellMs / state.requiredDwellMs) * 100),
      );
      elDwellFill.style.width = `${pct}%`;
      const candLabel = MOOD_PRESETS[state.candidateMood].label.split(' / ')[0];
      elDwellText.textContent = `Transition → ${candLabel} (${(state.candidateDwellMs / 1000).toFixed(1)}s / ${(state.requiredDwellMs / 1000).toFixed(1)}s)`;
    } else {
      elDwellFill.style.width = '0%';
      elDwellText.textContent =
        state.manualMoodOverride !== null
          ? 'Verrouillage manuel actif'
          : state.isContemplativeReading
            ? 'Mode contemplatif actif (percussions adoucies)'
            : 'Hystérésis stable (seuil 2.0 s)';
    }

    elTabsCount.textContent = `${state.connectedReaderTabs} onglet${state.connectedReaderTabs > 1 ? 's' : ''}`;

    if (state.position) {
      elMetricIndex.textContent = `#${state.position.imageIndex + 1} / ${state.position.totalImages}`;
      elMetricRatio.textContent = `${Math.round(state.position.heightRatio * 100)} %`;
      elMetricLoaded.textContent = `${state.position.loadedImages} / ${state.position.totalImages}`;
      elMetricVelocity.textContent = `${Math.abs(state.position.scrollVelocityPxPerSec)} px/s`;
    }

    if (document.activeElement !== elVolumeSlider) {
      const volPct = Math.round(state.masterVolume * 100);
      elVolumeSlider.value = String(volPct);
      elVolumePct.textContent = `${volPct}%`;
    }

    if (document.activeElement !== elSfxVolumeSlider) {
      const sfxPct = Math.round(state.sfxVolume * 100);
      elSfxVolumeSlider.value = String(sfxPct);
      elSfxVolPct.textContent = `${sfxPct}%`;
    }

    const activeStems = state.decks[state.activeDeck].stems;
    for (const key of ['base', 'tension', 'percussion', 'melody'] as const) {
      const pct = Math.round(activeStems[key] * 100);
      const bar = root.querySelector<HTMLElement>(`#stem-${key}`);
      const label = root.querySelector<HTMLElement>(`#stem-${key}-val`);
      if (bar) bar.style.width = `${pct}%`;
      if (label) label.textContent = `${pct}%`;
    }

    root.querySelectorAll<HTMLButtonElement>('[data-pack]').forEach((btn) => {
      btn.classList.toggle('selected', btn.getAttribute('data-pack') === state.soundPack);
    });

    root.querySelectorAll<HTMLButtonElement>('[data-mood]').forEach((btn) => {
      const attr = btn.getAttribute('data-mood');
      const selected =
        state.manualMoodOverride === null
          ? attr === 'auto'
          : attr === state.manualMoodOverride;
      btn.classList.toggle('selected', selected);
    });

    root.querySelectorAll<HTMLButtonElement>('[data-ambient]').forEach((btn) => {
      const attr = btn.getAttribute('data-ambient');
      const selected =
        state.manualAmbientOverride === null
          ? attr === 'auto'
          : attr === state.manualAmbientOverride;
      btn.classList.toggle('selected', selected);
      if (attr === 'auto') {
        btn.textContent =
          state.activeAmbient !== 'none'
            ? `Auto (${AMBIENT_LABELS[state.activeAmbient]})`
            : 'Auto';
      }
    });

    elRamPacksBadge.textContent = `RAM : ${state.cachedPackCountInMemory} pack${state.cachedPackCountInMemory > 1 ? 's' : ''}`;
    elCustomPackTarget.textContent = `Univers cible : ${SOUND_PACKS[state.soundPack].name}`;

    const packCustom = state.customStemSummary[state.soundPack] ?? {};
    for (const stemKey of ['base', 'tension', 'percussion', 'melody'] as const) {
      const fileLabel = stemFileLabels[stemKey];
      if (!fileLabel) continue;
      const customName = packCustom[stemKey];
      fileLabel.textContent = customName ? `✓ ${customName}` : 'Synthèse intégrée';
      fileLabel.classList.toggle('custom', Boolean(customName));
    }

    // Mise à jour Vision IA & Cache IndexedDB (sans écraser une saisie clavier en cours)
    if (!vlmFormHydrated || !isEditingVlmField()) {
      vlmFormHydrated = true;
      updateVlmModeBoxes(state.vlmSettings.mode);
      inputGeminiKey.value = state.vlmSettings.geminiApiKey;
      inputGeminiModel.value = state.vlmSettings.geminiModel;
      inputOllamaUrl.value = state.vlmSettings.ollamaBaseUrl;
      selectOllamaFormat.value = state.vlmSettings.ollamaFormat;
      inputOllamaModel.value = state.vlmSettings.ollamaModel;
      chkPrefetchNext.checked = state.vlmSettings.prefetchNextChapter;
      elGeminiPresetModels
        .querySelectorAll<HTMLButtonElement>('[data-gemini-preset]')
        .forEach((b) =>
          b.classList.toggle(
            'selected',
            b.getAttribute('data-gemini-preset') === state.vlmSettings.geminiModel,
          ),
        );
    }

    const vs = state.visionStatus;
    elVlmCacheCount.textContent = `${vs.cachedScoresCount} en cache`;
    elVlmStatusLine.classList.toggle('error', vs.phase === 'error');
    elVlmStatusMsg.textContent = vs.message;
    elVlmSlicesCount.textContent =
      vs.totalSlices > 0 ? `${vs.analyzedSlices}/${vs.totalSlices}` : '';

    const slicePct =
      vs.phase === 'ready' || vs.phase === 'cache-hit'
        ? 100
        : vs.totalSlices > 0
          ? Math.min(100, Math.round((vs.analyzedSlices / vs.totalSlices) * 100))
          : vs.phase === 'slicing' || vs.phase === 'fast-start'
            ? 25
            : 0;
    elVlmProgressFill.style.width = `${slicePct}%`;

    if (vs.lastConnectionCheck) {
      elVlmCheckMsg.classList.add('visible');
      elVlmCheckMsg.classList.toggle('ok', vs.lastConnectionCheck.ok);
      elVlmCheckMsg.classList.toggle('fail', !vs.lastConnectionCheck.ok);
      elVlmCheckMsg.textContent = vs.lastConnectionCheck.detail;

      const models = vs.lastConnectionCheck.models ?? [];
      const modelsSig = models.join('|');
      if (modelsSig !== lastRenderedModelsSig) {
        lastRenderedModelsSig = modelsSig;
        elDetectedModels.replaceChildren();
        for (const modelId of models.slice(0, 6)) {
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = 'mood-pill';
          chip.textContent = modelId;
          chip.addEventListener('click', () => {
            inputOllamaModel.value = modelId;
            send({
              type: 'UPDATE_VLM_SETTINGS',
              settings: collectVlmFormSettings(),
            });
          });
          elDetectedModels.appendChild(chip);
        }
      }
    } else {
      elVlmCheckMsg.classList.remove('visible');
    }

    // Synchronisation Source Musicale (Web Audio vs Streaming YouTube vs Lyria 3.5 IA)
    root.querySelectorAll<HTMLButtonElement>('[data-source-mode]').forEach((btn) => {
      btn.classList.toggle(
        'selected',
        btn.getAttribute('data-source-mode') === state.audioSourceMode,
      );
    });

    if (state.audioSourceMode === 'lyria' && state.lyriaStatus.phase === 'playing') {
      elDeckIndicator.textContent = `Lyria ${state.lyriaStatus.activeDeck}`;
    } else if (state.audioSourceMode === 'youtube' && state.youtubeSidebarReady) {
      elDeckIndicator.textContent = 'YouTube';
    } else {
      elDeckIndicator.textContent = `Platine ${state.activeDeck}`;
    }

    const isYtMode = state.audioSourceMode === 'youtube';
    const isLyriaMode = state.audioSourceMode === 'lyria';
    elYtStageCard.classList.toggle('visible', isYtMode);
    elLyriaStageCard.classList.toggle('visible', isLyriaMode);

    if (mode === 'popup' && isYtMode) {
      elYtStatusText.textContent = state.youtubeSidebarReady
        ? '✓ Lecteur YouTube actif dans la Sidebar (les SFX Web Audio restent superposés)'
        : 'Le lecteur YouTube vit dans la Sidebar pour ne jamais couper entre deux chapitres.';
    }

    if (ytPlayer) {
      void ytPlayer.syncWithSnapshot(state);
    }

    const nextYtRenderKey = `${state.soundPack}:${state.youtubeLibraryVersion}`;
    if (nextYtRenderKey !== lastYtRenderKey) {
      lastYtRenderKey = nextYtRenderKey;
      void renderYouTubeLibraryList(state.soundPack);
    }

    // Hydratation et rendu temps réel du Studio Lyria 3.5
    const hasGeminiKey = state.vlmSettings.geminiApiKey.trim().length > 0;
    elLyriaInlineKeyBox.classList.toggle('visible', !hasGeminiKey);
    elLyriaKeySharedHint.style.display = hasGeminiKey ? 'block' : 'none';

    const isEditingLyria =
      document.activeElement === inputLyriaModel ||
      document.activeElement === inputLyriaKey ||
      document.activeElement === inputLyriaPrompt;

    if (!lyriaFormHydrated || !isEditingLyria) {
      lyriaFormHydrated = true;
      inputLyriaModel.value = state.lyriaSettings.model;
      chkLyriaAuto.checked = state.lyriaSettings.autoGenerateMissing;
      chkLyriaImage.checked = state.lyriaSettings.useSceneImage;
      chkLyriaInst.checked = state.lyriaSettings.instrumentalOnly;
      elLyriaModelPills
        .querySelectorAll<HTMLButtonElement>('[data-lyria-preset]')
        .forEach((b) =>
          b.classList.toggle(
            'selected',
            b.getAttribute('data-lyria-preset') === state.lyriaSettings.model,
          ),
        );
    }

    const ls = state.lyriaStatus;
    elLyriaDeckPill.textContent =
      ls.phase === 'generating'
        ? `Composition… · ${ls.cachedMoodsForActivePack}/6`
        : `Lyria ${ls.activeDeck} · ${ls.cachedMoodsForActivePack}/6`;

    elLyriaStatusLine.classList.toggle('error', ls.phase === 'error');
    elLyriaStatusText.textContent = ls.message;

    const isGeneratingLyria = ls.phase === 'generating';
    btnLyriaComposeNow.disabled = isGeneratingLyria;
    btnLyriaPregenPack.disabled = isGeneratingLyria;
    btnLyriaComposeTab.disabled = isGeneratingLyria;
    btnLyriaCancel.style.display = isGeneratingLyria ? 'inline-block' : 'none';

    const lyriaPct = ls.batchProgress
      ? Math.min(100, Math.round((ls.batchProgress.done / Math.max(1, ls.batchProgress.total)) * 100))
      : ls.phase === 'playing'
        ? 100
        : ls.phase === 'generating'
          ? 45
          : Math.round((ls.cachedMoodsForActivePack / 6) * 100);
    elLyriaProgressFill.style.width = `${lyriaPct}%`;

    const nextLyriaRenderKey = `${state.soundPack}:${state.lyriaLibraryVersion}`;
    if (nextLyriaRenderKey !== lastLyriaRenderKey) {
      lastLyriaRenderKey = nextLyriaRenderKey;
      void renderLyriaLibraryList(state.soundPack);
    }
  };

  const connectControlPort = (): void => {
    try {
      const connected = browser.runtime.connect({ name: PORT_CONTROL });
      port = connected;

      if (mode === 'sidebar') {
        connected.postMessage({
          type: 'YOUTUBE_HOST_ACTIVE',
          active: true,
        } satisfies ControlToBgMessage);
      }

      connected.onMessage.addListener((raw: unknown) => {
        const msg = raw as BgToControlMessage;
        if (msg?.type === 'STATE_SNAPSHOT') {
          render(msg.state);
        }
      });

      connected.onDisconnect.addListener(() => {
        port = null;
        window.setTimeout(connectControlPort, 400);
      });
    } catch {
      window.setTimeout(connectControlPort, 600);
    }
  };

  connectControlPort();
}
