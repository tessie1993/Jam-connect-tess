import { readFile, realpath } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 8080);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
};

const TRAILING_SLASH_REDIRECTS = new Set([
  '/demo',
  '/apps',
  '/apps/jam303',
  '/apps/jam909',
  '/apps/jamFM',
  '/apps/jamBREAKZ',
  '/apps/jamBASS',
]);

// Note: COEP uses `credentialless` (not `require-corp`) so existing apps'
// external CDN scripts keep loading in dev mode. For self-hosted production
// deployments, tighten to `require-corp` and drop external hosts from CSP.
export const SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'microphone=(self), camera=(self), geolocation=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval' 'unsafe-inline' https://cdn.tailwindcss.com https://cdnjs.cloudflare.com https://unpkg.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "worker-src 'self' blob:",
    "connect-src 'self' https: wss:",
    "frame-ancestors 'none'",
    "base-uri 'self'",
  ].join('; '),
});

function writeTextError(res, status, message, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    ...SECURITY_HEADERS,
    ...extraHeaders,
  });
  res.end(message);
}

export function createDemoServer(rootDir = ROOT_DIR) {
  const normalizedRoot = path.resolve(rootDir);
  return http.createServer(async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      writeTextError(res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD' });
      return;
    }

    const rawUrlPath = (req.url || '/').split('?')[0];
    let urlPath;
    try {
      urlPath = decodeURIComponent(rawUrlPath);
    } catch {
      writeTextError(res, 400, 'Bad Request');
      return;
    }

    if (urlPath.includes('\0')) {
      writeTextError(res, 400, 'Bad Request');
      return;
    }

    if (urlPath === '/') {
      res.writeHead(302, { Location: '/demo/', ...SECURITY_HEADERS });
      res.end();
      return;
    }
    if (TRAILING_SLASH_REDIRECTS.has(urlPath)) {
      res.writeHead(302, { Location: `${urlPath}/`, ...SECURITY_HEADERS });
      res.end();
      return;
    }

    const relativePath = urlPath.endsWith('/') ? `${urlPath}index.html` : urlPath;
    const resolved = path.resolve(normalizedRoot, `.${relativePath}`);
    if (resolved !== normalizedRoot && !resolved.startsWith(normalizedRoot + path.sep)) {
      writeTextError(res, 403, 'Forbidden');
      return;
    }

    try {
      const [realRoot, realResolved] = await Promise.all([
        realpath(normalizedRoot),
        realpath(resolved),
      ]);
      if (realResolved !== realRoot && !realResolved.startsWith(realRoot + path.sep)) {
        writeTextError(res, 403, 'Forbidden');
        return;
      }

      const body = await readFile(realResolved);
      const ext = path.extname(realResolved).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
        ...SECURITY_HEADERS,
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch {
      writeTextError(res, 404, 'Not found');
    }
  });
}

const isMainModule =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  const server = createDemoServer(ROOT_DIR);
  server.listen(PORT, () => {
    console.log(`JamConnect Web Demo running at http://localhost:${PORT}/demo/`);
    console.log(`JamConnect Migrated Apps running at http://localhost:${PORT}/apps/`);
    console.log('Open two browser tabs to test Host <-> Guest WebRTC sync via JC1:/JA1: copy/paste or QR.');
  });
}
