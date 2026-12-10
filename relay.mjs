// Optional standalone multiplayer relay server (zero game assets).
// Run locally (`node relay.mjs`) or on any small VPS and paste its URL into the
// GitHub Pages UI ("Mode: Online (Relay)") to enable live TrackMania multiplayer.

import http from 'node:http';
import { handleNetHttpRoute, attachNetWebSocket } from './src/server/net_proxy.mjs';

const PORT = parseInt(process.env.PORT || '8090', 10);
const HOST = process.env.HOST || '127.0.0.1';

const srv = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }
  const urlPath = (req.url || '/').split('?')[0];
  if (handleNetHttpRoute(req, res, urlPath)) return;
  if (urlPath === '/' || urlPath === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'tmnf-wasm-relay' }));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

attachNetWebSocket(srv);
srv.listen(PORT, HOST, () => {
  console.log(`TMNF WASM Multiplayer Relay listening on http://${HOST}:${PORT}`);
});
