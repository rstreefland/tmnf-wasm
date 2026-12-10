// Zero-dependency Native TCP / UDP / DNS / HTTP(S) WebSocket Bridge for TrackMania Nations Forever.
// Lets the browser WASM runtime talk to real TMNF master servers (HTTP/HTTPS via WinINet)
// and live multiplayer game servers (non-blocking TCP + UDP port 2350 via Winsock2).

import crypto from 'node:crypto';
import dns from 'node:dns';
import net from 'node:net';
import dgram from 'node:dgram';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

// Binary frame opcodes (11-byte header: [op:1][id:4 BE][ip:4 BE][port:2 BE][payload...])
export const BIN_UDP_SEND = 1;
export const BIN_UDP_DATA = 2;
export const BIN_TCP_SEND = 3;
export const BIN_TCP_DATA = 4;

export function ipv4ToU32(ip) {
  if (!ip) return 0;
  const clean = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  const parts = clean.split('.');
  if (parts.length !== 4) return 0;
  return (((parts[0] & 0xFF) << 24) | ((parts[1] & 0xFF) << 16) | ((parts[2] & 0xFF) << 8) | (parts[3] & 0xFF)) >>> 0;
}

export function u32ToIpv4(u) {
  return `${(u >>> 24) & 0xFF}.${(u >>> 16) & 0xFF}.${(u >>> 8) & 0xFF}.${u & 0xFF}`;
}

export function getLocalLanInfo() {
  const hostname = os.hostname() || 'tmnf-wasm';
  let ip = '127.0.0.1';
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    if (!list) continue;
    for (const info of list) {
      if (info.family === 'IPv4' && !info.internal && info.address) {
        ip = info.address;
        break;
      }
    }
    if (ip !== '127.0.0.1') break;
  }
  return { hostname, ip, ipU32: ipv4ToU32(ip) };
}

function mapErrnoToWsa(err) {
  const code = err?.code || '';
  if (code === 'EADDRINUSE') return 10048;   // WSAEADDRINUSE
  if (code === 'EADDRNOTAVAIL') return 10049;
  if (code === 'ECONNREFUSED') return 10061; // WSAECONNREFUSED
  if (code === 'ETIMEDOUT') return 10060;    // WSAETIMEDOUT
  if (code === 'ECONNRESET') return 10054;   // WSAECONNRESET
  if (code === 'EHOSTUNREACH') return 10065; // WSAEHOSTUNREACH
  if (code === 'ENETUNREACH') return 10051;  // WSAENETUNREACH
  if (code === 'EACCES') return 10013;       // WSAEACCES
  return 10054;
}

// ---- Minimal RFC 6455 WebSocket Framing ----
function sendWsFrame(socket, opcode, payloadBuf) {
  if (!socket || socket.destroyed || !socket.writable) return;
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeUInt32BE(0, 2);
    header.writeUInt32BE(len, 6);
  }
  socket.write(Buffer.concat([header, payloadBuf]));
}

function sendWsJson(socket, obj) {
  sendWsFrame(socket, 0x01, Buffer.from(JSON.stringify(obj), 'utf8'));
}

function sendWsBin(socket, op, id, ipU32, port, payload) {
  const buf = Buffer.allocUnsafe(11 + payload.length);
  buf[0] = op;
  buf.writeUInt32BE(id >>> 0, 1);
  buf.writeUInt32BE(ipU32 >>> 0, 5);
  buf.writeUInt16BE(port & 0xFFFF, 9);
  if (payload.length > 0) payload.copy(buf, 11);
  sendWsFrame(socket, 0x02, buf);
}

// ---- HTTP/HTTPS Proxy Request Helper (supports redirects, custom headers, binary bodies) ----
export function executeHttpProxy(opts, redirectsLeft = 5) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(opts.url);
    } catch (e) {
      resolve({ ok: false, error: 12005 /* ERROR_INTERNET_INVALID_URL */, errorMsg: String(e) });
      return;
    }
    const isHttps = parsed.protocol === 'https:';
    const mod = isHttps ? https : http;
    const headers = { ...(opts.headers || {}) };
    if (!headers['User-Agent'] && !headers['user-agent']) {
      headers['User-Agent'] = 'GameBox';
    }
    const bodyBuf = opts.body ? (Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body, 'base64')) : null;
    if (bodyBuf && bodyBuf.length > 0 && !headers['Content-Length'] && !headers['content-length']) {
      headers['Content-Length'] = String(bodyBuf.length);
    }
    // Avoid gzip encoding unless requested so WinINet receives raw bytes directly
    if (!headers['Accept-Encoding'] && !headers['accept-encoding']) {
      headers['Accept-Encoding'] = 'identity';
    }

    const reqOpts = {
      hostname: parsed.hostname,
      port: parsed.port ? parseInt(parsed.port, 10) : (isHttps ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: opts.method || 'GET',
      headers,
      timeout: opts.timeoutMs || 20000,
    };
    if (isHttps) {
      // Allow legacy TLS 1.0/1.1 + older ciphers/certs used by 2008 Nadeo servers (e.g. game2.trackmaniaforever.com:443)
      reqOpts.rejectUnauthorized = false;
      reqOpts.minVersion = 'TLSv1';
      reqOpts.ciphers = 'ALL:@SECLEVEL=0';
      reqOpts.secureOptions = crypto.constants.SSL_OP_LEGACY_SERVER_CONNECT;
    }
    const req = mod.request(reqOpts, (res) => {
      const status = res.statusCode || 200;
      // Handle HTTP redirects unless INTERNET_FLAG_NO_AUTO_REDIRECT was set
      if (!opts.noAutoRedirect && redirectsLeft > 0 && (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) && res.headers.location) {
        res.resume();
        let nextUrl;
        try { nextUrl = new URL(res.headers.location, opts.url).toString(); } catch { nextUrl = res.headers.location; }
        const nextMethod = (status === 303 || ((status === 301 || status === 302) && opts.method === 'POST')) ? 'GET' : opts.method;
        executeHttpProxy({
          ...opts,
          url: nextUrl,
          method: nextMethod,
          body: nextMethod === 'GET' ? null : bodyBuf,
        }, redirectsLeft - 1).then(resolve);
        return;
      }

      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        const flatHeaders = {};
        for (const [k, v] of Object.entries(res.headers)) {
          flatHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
        }
        resolve({
          ok: true,
          status,
          statusText: res.statusMessage || 'OK',
          finalUrl: opts.url,
          headers: flatHeaders,
          body,
        });
      });
    });

    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, error: 12002 /* ERROR_INTERNET_TIMEOUT */, errorMsg: 'timeout' });
    });
    req.on('error', (err) => {
      let code = 12029; // ERROR_INTERNET_CANNOT_CONNECT
      if (err?.code === 'ENOTFOUND' || err?.code === 'EAI_AGAIN') code = 12007; // ERROR_INTERNET_NAME_NOT_RESOLVED
      else if (err?.code === 'ECONNRESET') code = 12030; // ERROR_INTERNET_CONNECTION_ABORTED
      resolve({ ok: false, error: code, errorMsg: err?.message || String(err) });
    });

    if (bodyBuf && bodyBuf.length > 0) req.write(bodyBuf);
    req.end();
  });
}

// ---- DNS Cache ----
const dnsCache = new Map(); // lowerHost -> { ip, ipU32, expires }

export async function resolveHost(host) {
  const key = String(host || '').trim().toLowerCase();
  if (!key) return null;
  if (key === 'localhost') {
    return { ip: '127.0.0.1', ipU32: 0x7F000001 };
  }
  const lan = getLocalLanInfo();
  if (key === lan.hostname.toLowerCase() || key === 'wasm-pc') {
    return { ip: lan.ip, ipU32: lan.ipU32 };
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(key)) {
    return { ip: key, ipU32: ipv4ToU32(key) };
  }
  const now = Date.now();
  const cached = dnsCache.get(key);
  if (cached && cached.expires > now) return { ip: cached.ip, ipU32: cached.ipU32 };
  try {
    const res = await dns.promises.lookup(key, { family: 4 });
    const entry = { ip: res.address, ipU32: ipv4ToU32(res.address), expires: now + 300000 };
    dnsCache.set(key, entry);
    return { ip: entry.ip, ipU32: entry.ipU32 };
  } catch {
    return null;
  }
}

// ---- HTTP API Routes for server.mjs ----
export function handleNetHttpRoute(req, res, urlPath) {
  if (urlPath === '/api/local-ip') {
    const info = getLocalLanInfo();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
    res.end(JSON.stringify(info));
    return true;
  }

  if (urlPath === '/api/dns') {
    const u = new URL(req.url, 'http://127.0.0.1');
    const host = u.searchParams.get('host') || '';
    resolveHost(host).then((r) => {
      if (r) {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
        res.end(JSON.stringify({ ok: true, host, ...r }));
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
        res.end(JSON.stringify({ ok: false, host }));
      }
    });
    return true;
  }

  if (urlPath === '/api/http-proxy' && req.method === 'POST') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const r = await executeHttpProxy(body);
        const out = {
          ok: r.ok,
          status: r.status || 0,
          statusText: r.statusText || '',
          finalUrl: r.finalUrl || body.url,
          headers: r.headers || {},
          bodyBase64: r.body ? r.body.toString('base64') : '',
          error: r.error || 0,
          errorMsg: r.errorMsg || '',
        };
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
        res.end(JSON.stringify(out));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 12004, errorMsg: String(e) }));
      }
    });
    return true;
  }

  return false;
}

// ---- WebSocket Upgrade Handler (/api/net-ws) ----
export function attachNetWebSocket(httpServer) {
  httpServer.on('upgrade', (req, socket, head) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath !== '/api/net-ws') {
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    if (!key) { socket.destroy(); return; }
    const accept = crypto.createHash('sha1').update(key + WS_MAGIC).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    socket.setNoDelay(true);

    const udpSockets = new Map();  // id -> { sock: dgram.Socket, bound: boolean, pending: Array }
    const tcpSockets = new Map();  // id -> net.Socket
    const tcpServers = new Map();  // id -> net.Server
    let nextAcceptedId = 0x40000000;

    const cleanup = () => {
      for (const u of udpSockets.values()) { try { u.sock.close(); } catch {} }
      for (const s of tcpSockets.values()) { try { s.destroy(); } catch {} }
      for (const s of tcpServers.values()) { try { s.close(); } catch {} }
      udpSockets.clear();
      tcpSockets.clear();
      tcpServers.clear();
    };

    const createUdpEntry = (id, port, notifyBound) => {
      const old = udpSockets.get(id);
      if (old) { try { old.sock.close(); } catch {} udpSockets.delete(id); }
      const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      const entry = { sock: s, bound: false, pending: [] };
      udpSockets.set(id, entry);
      s.on('message', (data, rinfo) => {
        sendWsBin(socket, BIN_UDP_DATA, id, ipv4ToU32(rinfo.address), rinfo.port, data);
      });
      s.on('error', (err) => {
        if (notifyBound && !entry.bound) {
          sendWsJson(socket, { op: 'udp_bound', id, ok: false, errno: mapErrnoToWsa(err) });
        }
        try { s.close(); } catch {}
        if (udpSockets.get(id) === entry) udpSockets.delete(id);
      });
      s.bind(port || 0, '0.0.0.0', () => {
        entry.bound = true;
        const addr = s.address();
        try { s.setBroadcast(true); } catch {}
        if (notifyBound) {
          sendWsJson(socket, { op: 'udp_bound', id, ok: true, port: addr.port });
        }
        for (const p of entry.pending) {
          try { s.send(p.payload, p.port, p.host); } catch {}
        }
        entry.pending.length = 0;
      });
      return entry;
    };

    const handleControl = (msg) => {
      const id = msg.id >>> 0;
      if (msg.op === 'udp_bind') {
        createUdpEntry(id, msg.port || 0, true);
      } else if (msg.op === 'udp_close') {
        const u = udpSockets.get(id);
        if (u) { try { u.sock.close(); } catch {} udpSockets.delete(id); }
      } else if (msg.op === 'tcp_connect') {
        const old = tcpSockets.get(id);
        if (old) { try { old.destroy(); } catch {} tcpSockets.delete(id); }
        const host = msg.ip || u32ToIpv4(msg.ipU32 >>> 0);
        const s = net.createConnection({ host, port: msg.port });
        s.setNoDelay(true);
        tcpSockets.set(id, s);
        let connected = false;
        s.on('connect', () => {
          connected = true;
          sendWsJson(socket, {
            op: 'tcp_connected',
            id,
            localIp: s.localAddress || '0.0.0.0',
            localPort: s.localPort || 0,
          });
        });
        s.on('data', (chunk) => {
          sendWsBin(socket, BIN_TCP_DATA, id, 0, 0, chunk);
        });
        s.on('end', () => {
          sendWsJson(socket, { op: 'tcp_eof', id });
        });
        s.on('error', (err) => {
          sendWsJson(socket, { op: 'tcp_error', id, errno: mapErrnoToWsa(err), duringConnect: !connected });
          tcpSockets.delete(id);
        });
        s.on('close', () => {
          sendWsJson(socket, { op: 'tcp_closed', id });
          tcpSockets.delete(id);
        });
      } else if (msg.op === 'tcp_listen') {
        const old = tcpServers.get(id);
        if (old) { try { old.close(); } catch {} tcpServers.delete(id); }
        const srv = net.createServer((client) => {
          const newId = nextAcceptedId++;
          client.setNoDelay(true);
          tcpSockets.set(newId, client);
          sendWsJson(socket, {
            op: 'tcp_accept',
            id,
            newId,
            remoteIp: client.remoteAddress || '127.0.0.1',
            remotePort: client.remotePort || 0,
          });
          client.on('data', (chunk) => sendWsBin(socket, BIN_TCP_DATA, newId, 0, 0, chunk));
          client.on('end', () => sendWsJson(socket, { op: 'tcp_eof', id: newId }));
          client.on('error', (err) => {
            sendWsJson(socket, { op: 'tcp_error', id: newId, errno: mapErrnoToWsa(err) });
            tcpSockets.delete(newId);
          });
          client.on('close', () => {
            sendWsJson(socket, { op: 'tcp_closed', id: newId });
            tcpSockets.delete(newId);
          });
        });
        srv.on('error', (err) => {
          sendWsJson(socket, { op: 'tcp_listen_res', id, ok: false, errno: mapErrnoToWsa(err) });
        });
        srv.listen(msg.port || 0, '0.0.0.0', () => {
          const addr = srv.address();
          tcpServers.set(id, srv);
          sendWsJson(socket, { op: 'tcp_listen_res', id, ok: true, port: addr.port });
        });
      } else if (msg.op === 'tcp_shutdown') {
        const s = tcpSockets.get(id);
        if (s) { try { s.end(); } catch {} }
      } else if (msg.op === 'tcp_close') {
        const s = tcpSockets.get(id);
        if (s) { try { s.destroy(); } catch {} tcpSockets.delete(id); }
        const srv = tcpServers.get(id);
        if (srv) { try { srv.close(); } catch {} tcpServers.delete(id); }
      } else if (msg.op === 'http_req') {
        executeHttpProxy(msg).then((r) => {
          sendWsJson(socket, {
            op: 'http_res',
            id,
            ok: r.ok,
            status: r.status || 0,
            statusText: r.statusText || '',
            finalUrl: r.finalUrl || msg.url,
            headers: r.headers || {},
            bodyBase64: r.body ? r.body.toString('base64') : '',
            error: r.error || 0,
            errorMsg: r.errorMsg || '',
          });
        });
      }
    };

    const handleBinary = (buf) => {
      if (buf.length < 11) return;
      const op = buf[0];
      const id = buf.readUInt32BE(1);
      const ipU32 = buf.readUInt32BE(5);
      const port = buf.readUInt16BE(9);
      const payload = buf.subarray(11);
      if (op === BIN_UDP_SEND) {
        let entry = udpSockets.get(id);
        if (!entry) {
          // Auto-bind ephemeral UDP socket on first sendto
          entry = createUdpEntry(id, 0, false);
        }
        const host = u32ToIpv4(ipU32);
        if (!entry.bound) {
          if (entry.pending.length < 128) entry.pending.push({ payload: Buffer.from(payload), port, host });
        } else {
          try { entry.sock.send(payload, port, host); } catch {}
        }
      } else if (op === BIN_TCP_SEND) {
        const s = tcpSockets.get(id);
        if (s && !s.destroyed && s.writable) {
          try { s.write(payload); } catch {}
        }
      }
    };

    // RFC 6455 frame parser (supports fragmented & coalesced frames)
    let rxBuf = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    let fragOpcode = 0;
    let fragChunks = [];

    const parseFrames = () => {
      while (rxBuf.length >= 2) {
        const b0 = rxBuf[0];
        const b1 = rxBuf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0F;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7F;
        let offset = 2;
        if (payloadLen === 126) {
          if (rxBuf.length < 4) return;
          payloadLen = rxBuf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (rxBuf.length < 10) return;
          const hi = rxBuf.readUInt32BE(2);
          const lo = rxBuf.readUInt32BE(6);
          payloadLen = hi * 4294967296 + lo;
          offset = 10;
        }
        const maskOffset = offset;
        if (masked) offset += 4;
        if (rxBuf.length < offset + payloadLen) return;

        const payload = Buffer.allocUnsafe(payloadLen);
        if (masked) {
          const m0 = rxBuf[maskOffset], m1 = rxBuf[maskOffset + 1], m2 = rxBuf[maskOffset + 2], m3 = rxBuf[maskOffset + 3];
          const mask = [m0, m1, m2, m3];
          for (let i = 0; i < payloadLen; i++) payload[i] = rxBuf[offset + i] ^ mask[i & 3];
        } else {
          rxBuf.copy(payload, 0, offset, offset + payloadLen);
        }
        rxBuf = rxBuf.subarray(offset + payloadLen);

        if (opcode === 0x08) { // Close
          sendWsFrame(socket, 0x08, Buffer.alloc(0));
          socket.end();
          cleanup();
          return;
        }
        if (opcode === 0x09) { // Ping -> Pong
          sendWsFrame(socket, 0x0A, payload);
          continue;
        }
        if (opcode === 0x0A) continue; // Pong

        let fullPayload = payload;
        let effectiveOpcode = opcode;
        if (opcode === 0x00) {
          fragChunks.push(payload);
          if (!fin) continue;
          fullPayload = Buffer.concat(fragChunks);
          effectiveOpcode = fragOpcode;
          fragChunks = [];
          fragOpcode = 0;
        } else if (!fin) {
          fragOpcode = opcode;
          fragChunks = [payload];
          continue;
        }

        if (effectiveOpcode === 0x01) {
          try { handleControl(JSON.parse(fullPayload.toString('utf8'))); } catch {}
        } else if (effectiveOpcode === 0x02) {
          handleBinary(fullPayload);
        }
      }
    };

    socket.on('data', (chunk) => {
      rxBuf = rxBuf.length === 0 ? chunk : Buffer.concat([rxBuf, chunk]);
      parseFrames();
    });
    socket.on('close', cleanup);
    socket.on('error', cleanup);
    if (rxBuf.length > 0) parseFrames();
  });
}
