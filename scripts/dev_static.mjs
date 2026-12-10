// Pure static file server for testing dist/ locally (mimics GitHub Pages with zero backend APIs).
// Supports optional BASE_PATH (e.g. BASE_PATH=/tmnf-wasm-pages) to test GitHub Pages project subpaths.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const DIST = path.resolve('dist');
const PORT = parseInt(process.env.PORT || '8088', 10);
const BASE_PATH = (process.env.BASE_PATH || '').replace(/\/+$/, '');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

export function createStaticServer(distDir = DIST, basePath = BASE_PATH) {
  return http.createServer((req, res) => {
    let urlPath = (req.url || '/').split('?')[0];
    if (basePath) {
      if (urlPath === basePath) {
        res.writeHead(302, { Location: basePath + '/' });
        res.end();
        return;
      }
      if (!urlPath.startsWith(basePath + '/')) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not found');
        return;
      }
      urlPath = urlPath.slice(basePath.length);
    }
    if (urlPath === '/' || urlPath === '') urlPath = '/index.html';
    const rel = decodeURIComponent(urlPath).replace(/^\/+/, '');
    const full = path.resolve(distDir, rel);
    if (!full.startsWith(distDir) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found: ' + urlPath);
      return;
    }
    const ext = path.extname(full).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    fs.createReadStream(full).pipe(res);
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const srv = createStaticServer();
  srv.listen(PORT, '127.0.0.1', () => {
    console.log(`Static preview server running at http://127.0.0.1:${PORT}${BASE_PATH || ''}/`);
  });
}
