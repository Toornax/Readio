# Politique de Confidentialité — Manhua Adaptive OST (Mozilla AMO)

**Manhua Adaptive OST** ne collecte, ne télémétrise et ne revend **aucune donnée personnelle** (`data_collection_permissions.required: ["none"]`).

## Traitement local par défaut

1. **Suivi de lecture (`Content Script` → `Event Page`)** : Les indices de planches (`{ imageIndex, heightRatio }`) et la vitesse de défilement sont traités exclusivement en mémoire vive locale pour piloter la **Web Audio API**. Aucun historique de navigation n'est transmis à un serveur tiers.
2. **Stockage local (`browser.storage.local` & `IndexedDB`)** : Les réglages audio, les pistes `.ogg`/`.mp3` importées par l'utilisateur et le cache des partitions JSON restent stockés localement dans le profil Firefox de l'utilisateur et peuvent être purgés en un clic depuis le pupitre latéral (**Vider cache** / **Réinitialiser**).

## Connecteurs Vision IA optionnels (activés uniquement par l'utilisateur)

Par défaut, l'extension fonctionne en mode **Statique / Hors-ligne** sans aucun envoi réseau externe.

- **Option A — Connecteur Local (Ollama / OpenAI-compatible)** : Les tranches d'images redimensionnées en WebP (`512 px`) sont envoyées uniquement vers l'adresse locale configurée par l'utilisateur (par défaut `http://127.0.0.1:11434`). Aucune donnée ne quitte l'ordinateur.
- **Option B — Connecteur Cloud (Google Gemini API — Vision & Lyria 3.5)** : Uniquement si l'utilisateur saisit volontairement sa propre clé API Google AI Studio :
  - En mode **Gemini AI (Vision)** (`gemini-4-hydrogen` / `gemini-3.5-flash-lite`), des vignettes WebP basse résolution (`512 px`, qualité `0.5`) des planches du chapitre actif sont transmises directement à `https://generativelanguage.googleapis.com` afin de générer la partition locale.
  - En mode **✨ Lyria IA (Génération musicale)** (`lyria-3-clip-preview` / `lyria-3.5`), le prompt musical (et, si l'option multimodale est cochée, une vignette WebP `512 px` de la planche en cours) est envoyé à `https://generativelanguage.googleapis.com/v1beta/interactions` pour composer une piste instrumentale mise en cache localement dans `IndexedDB`.
  - La clé API n'est jamais envoyée ailleurs que vers l'API officielle Google Gemini.

## Streaming YouTube Optionnel (`youtube-nocookie.com`)

Uniquement lorsque l'utilisateur active explicitement le mode **▶ YouTube** dans le pupitre latéral (`Sidebar`) :
- Les pistes associées aux ambiances sont lues via le lecteur officiel intégré **`https://www.youtube-nocookie.com/embed/`** (mode de confidentialité améliorée de YouTube).
- Lors de l'ajout manuel d'un nouveau lien YouTube dans la bibliothèque locale, l'extension interroge ponctuellement `https://www.youtube.com/oembed` pour récupérer le titre public de la vidéo et vérifier qu'elle autorise l'intégration.
- La bibliothèque d'URLs personnalisée reste stockée exclusivement en local dans `IndexedDB` et peut être exportée/importée en fichier `.json` par l'utilisateur.
