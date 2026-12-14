import { defineConfig } from 'wxt';

export default defineConfig({
  srcDir: 'src',
  browser: 'firefox',
  manifestVersion: 3,
  manifest: {
    name: 'Manhua Adaptive OST',
    description:
      'Bande-son adaptative temps réel (Web Audio Stems, Génération Musicale Google Lyria 3.5, Streaming YouTube & Vision IA) sans coupure inter-chapitres.',
    version: '0.4.1',
    browser_specific_settings: {
      gecko: {
        id: 'manhua-ost@manhua-adaptive.dev',
        strict_min_version: '140.0',
        data_collection_permissions: {
          required: ['none'],
        },
      } as Record<string, unknown>,
      gecko_android: {
        strict_min_version: '142.0',
      },
    },
    permissions: [
      'storage',
      'activeTab',
      'scripting',
      'declarativeNetRequestWithHostAccess',
    ],
    host_permissions: ['<all_urls>'],
    content_security_policy: {
      extension_pages:
        "script-src 'self'; object-src 'none'; worker-src 'self'; frame-src https://www.youtube-nocookie.com https://www.youtube.com;",
    },
    commands: {
      _execute_sidebar_action: {
        suggested_key: {
          default: 'Alt+Shift+O',
        },
        description: 'Afficher ou masquer le pupitre latéral Manhua OST',
      },
      'toggle-ost-playback': {
        suggested_key: {
          default: 'Alt+Shift+M',
        },
        description: 'Mettre en pause ou reprendre la bande-son',
      },
      'toggle-ost-muffle': {
        suggested_key: {
          default: 'Alt+Shift+F',
        },
        description: 'Activer ou désactiver le filtre sourdine passe-bas',
      },
    },
  },
});
