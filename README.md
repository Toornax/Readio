# Manhua Adaptive OST — Socle Firefox Manifest V3 (Phase 1)

Extension **Firefox Manifest V3** tirant parti des **Event Pages** (`background.scripts` non persistants avec accès natif à `window` et à la **Web Audio API**) pour offrir une bande-son adaptative temps réel **sans aucune coupure audio lors du passage au chapitre suivant**.

## Architecture Phase 1 implémentée

- **Capteur de lecture (`src/entrypoints/reader.content.ts` & `src/reader/panel-tracker.ts`)**
  - Indexation `{ imageIndex, heightRatio }` à **10 Hz** sur la ligne de regard (`38 %` de l'écran), insensible aux planches en *lazy-loading* de hauteur `0 px`.
  - Détection dynamique via `MutationObserver` + `IntersectionObserver`.
  - Détection anticipée du bouton HTML « Chapitre suivant » dès **80 %** de progression.
- **Chef d'orchestre (`src/orchestrator/hysteresis-engine.ts`)**
  - Machine à états avec **hystérésis de 2,0 secondes** et filtre **anti-zapping** (`|vitesse| > 1800 px/s`).
  - Partitions JSON statiques (`src/shared/mock-scores.ts`) pour les chapitres de test + partition adaptative de repli pour n'importe quel site de manhua/webtoon.
- **Mixeur Web Audio double platine & stems (`src/audio/dual-deck-mixer.ts` & `src/audio/stem-synthesizer.ts`)**
  - Double platine virtuelle (**Platine A / Platine B**) avec fondus exponentiels sans clic.
  - **4 stems stéréo synchronisés en phase** par univers musical (`base`, `tension`, `percussion`, `melody`) générés en `AudioBuffer` natifs (*Murim / Xianxia*, *Système / Donjon*, *Thriller / Occulte*).
  - Filtre passe-bas temps réel (`BiquadFilterNode`) s'abaissant automatiquement à **920 Hz** lors des scènes de *Flashback* (et **780 Hz** en mode Sourdine).
- **Pupitre de contrôle (`src/entrypoints/sidepanel/` & `src/entrypoints/popup/`)**
  - Panneau latéral natif Firefox (`sidebar_action`) et `Popup` permettant de déverrouiller l'`AudioContext` de l'`Event Page` dès le premier clic.

## Démarrage rapide

```bash
# 1. Lancer le lecteur Manhua de test (Chapitre 1 & Chapitre 2 avec simulation de lazy-loading)
pnpm reader
# -> http://localhost:4173/chapter-1.html

# 2. Lancer Firefox en mode développement avec rechargement à chaud WXT
pnpm dev

# Ou compiler le paquet Firefox MV3 (.output/firefox-mv3)
pnpm build
pnpm lint:ext
```

### Chargement manuel dans Firefox (128+)

1. Ouvrez `about:debugging#/runtime/this-firefox` dans Firefox.
2. Cliquez sur **Charger un module complémentaire temporaire…**
3. Sélectionnez `.output/firefox-mv3/manifest.json`.
4. Ouvrez le panneau latéral **Manhua OST** (`Alt+Maj+S` ou bouton `◫ Sidebar` dans la Popup), cliquez sur **▶ Lancer la session**, puis parcourez `http://localhost:4173/chapter-1.html` jusqu'au bouton **Chapitre suivant →**.

## Architecture Phase 2 implémentée (Pipeline Vision Hybride & Cache IndexedDB)

- **Règles réseau automatiques (`src/vision/network-rules.ts`)**
  - Injection dynamique de l'en-tête `Referer` du chapitre lors du téléchargement des planches protégées contre le *hotlinking*.
  - Suppression automatique de l'en-tête `Origin: moz-extension://...` vers Ollama local (`127.0.0.1:11434` / `localhost:11434`), éliminant l'erreur `403 Forbidden` sans configuration `OLLAMA_ORIGINS`.
- **Découpage virtuel & compression WebP `512 × 2000 px` en `Web Worker` (`src/vision/strip-layout.ts` & `src/vision/image-slicer.worker.ts`)**
  - Assemblage virtuel des bandes verticales (même de `15 000 px` de haut) et compression WebP qualité `0.5` sur `OffscreenCanvas` hors du thread Web Audio, avec correspondance exacte `{ startImage, startRatio, endImage, endRatio }`.
- **Adaptateur VLM Hybride (`src/vision/vlm-providers.ts`)**
  - **Gemini 4 Hydrogen** (`gemini-4-hydrogen`, défaut recommandé sur Google AI Studio, `thinkingLevel: LOW`) et **Gemini 3.5 Flash-Lite** (`gemini-3.5-flash-lite`) via l'API REST officielle avec sortie JSON structurée (`responseSchema`).
  - **Ollama Local & OpenAI-compatible** (`OllamaLocalProvider`) supportant `/api/chat` (JSON Schema natif + détection automatique des modèles via `/api/tags`) ainsi que `/v1/chat/completions` (LM Studio, llama.cpp, vLLM).
- **Fast-Start (< 3 s), Cache `Dexie.js` & Pré-analyse à 80 % (`src/vision/analysis-pipeline.ts` & `src/storage/score-db.ts`)**
  - Priorisation du premier lot de tranches (**Fast-Start** : 5 tranches sur Gemini, 3 sur Ollama), analyse du reste du chapitre en tâche de fond, mise en cache par URL normalisée dans `IndexedDB`, et pré-analyse automatique du chapitre suivant dès **80 %** du défilement.

## Architecture Phases 3 à 5 implémentée (SFX, Packs Audio Personnalisés, Mémoire & AMO)

- **Mixage adaptatif contemplatif (`src/orchestrator/hysteresis-engine.ts` & `src/audio/dual-deck-mixer.ts`)**
  - Détection automatique des pauses de lecture attentives (`> 12 s` sur des bulles denses) adoucissant les percussions de `32 %` sans couper la nappe harmonique, puis restauration immédiate au moindre mouvement de molette.
- **Bruitages contextuels & Environnements continus (`src/audio/ambient-sfx-engine.ts`)**
  - Boucles d'environnement stéréo en fondu enchaîné : **Pluie (`rain`)**, **Vent des cimes (`wind`)**, **Foule / Secte (`crowd`)**.
  - Impacts ponctuels avec anti-spam (`4 s`) : **Épées (`sword_clash`)**, **Explosion Qi (`qi_surge`)**, **Système RPG (`system_chime`)**, **Pulsation dramatique (`heartbeat_thud`)**, pilotés automatiquement par Gemini 4 Hydrogen / Ollama ou testables depuis la Sidebar.
- **Import de Packs Audio `.ogg` / `.opus` / `.mp3` & Optimisation RAM (`src/storage/score-db.ts` & `DualDeckMixer`)**
  - Tiroir **Packs Audio (.ogg / .mp3)** dans la Sidebar stockant les stems personnalisés directement dans `IndexedDB` (`Dexie.js` v2) avec rechargement à chaud.
  - Arrêt automatique des `AudioBufferSourceNode` de la platine sortante après chaque fondu, mise en veille `0 % CPU` (`AudioContext.suspend()`) à la pause, et éviction mémoire LRU (`evictInactivePackBuffers`) des packs non utilisés.
- **Raccourcis clavier Firefox & Conformité AMO (`wxt.config.ts` & `PRIVACY.md`)**
  - `Alt+Shift+O` : Ouvrir/fermer la Sidebar · `Alt+Shift+M` : Lecture/Pause · `Alt+Shift+F` : Filtre sourdine passe-bas.
  - Validation `web-ext lint` à **0 erreur, 0 notice, 0 warning** + déclaration [PRIVACY.md](./PRIVACY.md).

## Mode Streaming YouTube Double Platine & Bibliothèque par Style (`v0.3.0`)

- **Double Platine YouTube (`src/youtube/youtube-dual-player.ts`)**
  - Deux lecteurs officiels `youtube-nocookie.com/embed` (`≥ 200 px` visibles dans la `Sidebar`) pilotés par `postMessage` (`enablejsapi=1`, conforme à la CSP Manifest V3 `script-src 'self'`).
  - Fondu croisé de volume à puissance égale (`YT A ↔ YT B`) sans aucune coupure lors du passage au chapitre suivant, repli automatique sur la piste suivante en cas d'erreur d'intégration (`101 / 150`), et règle `declarativeNetRequest` anti-Erreur `153` limitée aux vues de l'extension (`tabIds: [-1]`).
  - **Mixage hybride** : pendant que YouTube joue la musique dans la `Sidebar`, l'`Event Page` coupe uniquement ses stems musicaux internes et continue de superposer les **bruitages Web Audio** (*pluie, vent, foule, épées, explosion Qi, système RPG*). Si la `Sidebar` est fermée par mégarde, le moteur Web Audio reprend automatiquement le relais sans silence.
- **Bibliothèque persistante d'URLs YouTube par Style (`src/youtube/youtube-presets.ts` & `Dexie.js` v3)**
  - Livrée avec **29 pistes instrumentales pré-vérifiées via `oEmbed`** couvrant les 3 styles (*Murim / Xianxia*, *Système / Donjon*, *Thriller / Occulte*) × 6 émotions.
  - Ajout de liens YouTube (`watch?v=...`, `youtu.be/...`, timestamps `?t=45s`, playlists), vérification `oEmbed` instantanée, et sauvegarde/partage via **⬇ Exporter JSON** / **⬆ Importer JSON**.

## Mode Génération Musicale IA Google Lyria 3.5 (`v0.4.0`)

- **Client multimodal Gemini Interactions API (`src/lyria/lyria-client.ts` & `src/lyria/lyria-prompts.ts`)**
  - Supporte **`lyria-3-clip-preview`** (*boucles OST 30 s à faible latence, 48 kHz stéréo*) et **`lyria-3.5`** (*morceaux complets ~2 min, 44.1 kHz stéréo*) via `POST https://generativelanguage.googleapis.com/v1beta/interactions` en partageant la clé API Google AI Studio de la Vision IA.
  - **Inspiration multimodale par la planche** : peut joindre automatiquement une vignette WebP `512 px` de la planche de manhua en cours de lecture + le contexte de scène VLM à la matrice de 18 directions musicales (*3 Univers × 6 Émotions*, `100 % Instrumental` par défaut).
- **Double Platine Lyria native dans l'`Event Page` & Pont Zéro-Silence (`src/audio/lyria-deck-controller.ts` & `src/lyria/lyria-orchestrator.ts`)**
  - Décodage Web Audio natif (`decodeAudioData` + adoucissement cosinus des bords de boucle) traversant le `BiquadFilterNode` passe-bas (**920 Hz** en *Flashback*, **780 Hz** en *Sourdine*) et superposé aux bruitages Web Audio — continue de jouer sans coupure entre deux chapitres **même si la Sidebar est fermée**.
  - **Cache `IndexedDB` (`Dexie.js` v4 `lyriaTracks`) & Pont Zéro-Silence** : pendant les quelques secondes de la toute première composition d'une émotion, les stems Web Audio maintiennent l'ambiance sans silence puis enchaînent en fondu exponentiel dès réception du MP3 ; toutes les lectures suivantes de cette émotion sont servies instantanément (`0 ms`, `0 $`) depuis `IndexedDB`, avec sélection de prises et export **⬇ `.mp3`**.
