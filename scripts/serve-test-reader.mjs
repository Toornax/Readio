import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';

const PORT = Number(process.env.PORT || 4173);
const ROOT = resolve(import.meta.dirname, '..', 'test-reader');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const t = Buffer.from(type);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
  return Buffer.concat([len, t, data, crc]);
}

const pngCache = new Map();

/**
 * Génère à la volée une vraie planche PNG (512x1024) colorée selon la scène
 * pour tester de bout en bout `fetch` + `Referer` + `OffscreenCanvas` WebP + VLM !
 */
function generateSimulatedPanelPng(slug) {
  if (pngCache.has(slug)) return pngCache.get(slug);

  const w = 512;
  const h = 1024;
  const isCombat = /-(8|9|10|11)|ch2-(0|1|2)/.test(slug);
  const isFlashback = /-(4|5)/.test(slug);
  const isTriumph = /ch2-(3|4|5)/.test(slug);

  const baseR = isCombat ? 175 : isFlashback ? 95 : isTriumph ? 210 : 28;
  const baseG = isCombat ? 24 : isFlashback ? 65 : isTriumph ? 155 : 85;
  const baseB = isCombat ? 42 : isFlashback ? 115 : isTriumph ? 40 : 95;

  const raw = Buffer.alloc(h * (w * 3 + 1));
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1);
    raw[row] = 0;
    const grad = y / h;
    for (let x = 0; x < w; x++) {
      const p = row + 1 + x * 3;
      const stripe = isCombat && (x + y * 2) % 64 < 10 ? 60 : 0;
      raw[p] = Math.min(255, Math.round(baseR * (0.65 + 0.35 * grad) + stripe));
      raw[p + 1] = Math.min(255, Math.round(baseG * (1 - 0.3 * grad) + stripe));
      raw[p + 2] = Math.min(255, Math.round(baseB * (0.7 + 0.3 * grad)));
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // RGB

  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 3 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);

  pngCache.set(slug, png);
  return png;
}

const server = createServer(async (req, res) => {
  const reqPath = req.url === '/' || !req.url ? '/chapter-1.html' : req.url.split('?')[0];

  // Endpoint CDN simulé exigeant un en-tête Referer valide (teste declarativeNetRequest !)
  if (reqPath.startsWith('/cdn-panels/')) {
    const referer = req.headers['referer'] || '';
    if (!referer.includes('localhost') && !referer.includes('127.0.0.1')) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('403 Forbidden — Missing Referer header (CDN Anti-Hotlink Simulation)');
      return;
    }
    const slug = reqPath.replace('/cdn-panels/', '').replace('.png', '');
    const png = generateSimulatedPanelPng(slug);
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Cache-Control': 'public, max-age=3600',
    });
    res.end(png);
    return;
  }

  const safePath = join(ROOT, reqPath.replace(/\.\./g, ''));

  try {
    const content = await readFile(safePath);
    const ext = extname(safePath);
    res.writeHead(200, { 'Content-Type': MIME[ext] ?? 'application/octet-stream' });
    res.end(content);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Manhua Test Reader (avec CDN Referer simulé) prêt sur http://localhost:${PORT}/chapter-1.html`);
});
