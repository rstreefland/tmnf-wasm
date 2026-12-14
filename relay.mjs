// Standalone Zero-Asset Multiplayer Relay for TrackMania Nations Forever (WASM)
// Bridges browser WebSocket/HTTP calls to native TCP, UDP, DNS, and legacy TLS 1.0
// for Nadeo master servers & live TrackMania game servers.

import http from 'node:http';
import { handleNetHttpRoute, attachNetWebSocket } from './src/server/net_proxy.mjs';

const REQUESTED_PORT = parseInt(process.env.PORT || '8090', 10);
const HOST = process.env.HOST || '127.0.0.1';

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
}

export function createRelayServer() {
  const srv = http.createServer((req, res) => {
    setCorsHeaders(res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    const urlPath = (req.url || '/').split('?')[0];
    if (handleNetHttpRoute(req, res, urlPath)) return;
    if (urlPath === '/' || urlPath === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, service: 'tmnf-wasm-relay', version: '1.0.0' }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  });
  attachNetWebSocket(srv);
  return srv;
}

function startRelay(port) {
  const srv = createRelayServer();
  srv.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE' && port !== 0) {
      console.log(`Port ${port} is already in use; choosing an available port...`);
      startRelay(0);
      return;
    }
    console.error('Failed to start relay server:', err?.message || err);
    process.exit(1);
  });
  srv.listen(port, HOST, () => {
    const addr = srv.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : port;
    const displayHost = HOST === '0.0.0.0' ? '127.0.0.1' : HOST;
    const relayUrl = `http://${displayHost}:${actualPort}`;
    const line = '='.repeat(60);
    console.log('');
    console.log(line);
    console.log('  TrackMania Nations Forever — Online Gameplay Relay');
    console.log(line);
    console.log('');
    console.log('  Paste this Relay URL into "Set up online gameplay":');
    console.log('');
    console.log(`    ${relayUrl}`);
    console.log('');
    console.log('  Keep this window open while playing online.');
    console.log('  Press Ctrl+C to stop.');
    console.log(line);
    console.log('');
  });
}

// Start automatically when executed directly (or as a Node Single Executable Application)
const isDirect =
  typeof process !== 'undefined' &&
  (process.argv[1] === undefined ||
    import.meta.url === `file://${process.argv[1]}` ||
    process.env.TMNF_RELAY_MAIN === '1');

if (isDirect) {
  startRelay(REQUESTED_PORT);
}
