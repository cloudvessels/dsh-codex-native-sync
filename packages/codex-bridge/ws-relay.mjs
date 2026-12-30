// Lets the Codex desktop connect to a bridge through CODEX_APP_SERVER_WS_URL.
// The desktop speaks JSON-RPC over a WebSocket; we relay every frame to
// proxy-v3.mjs (which spawns the real codex app-server over stdio and keeps its
// existing forward/reverse sync + visible-turn decoration logic).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const configFile = process.argv[3] ?? process.env.DSH_BRIDGE_CONFIG ?? path.join(root, 'config-v3.json');
const port = Number(process.argv[2] ?? 19390);
const logFile = path.join(path.dirname(configFile), 'ws-relay.log');
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const frameLimit = 128 * 1024 * 1024;
if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid relay port');
fs.accessSync(configFile, fs.constants.R_OK);

function log(message) {
  try { fs.appendFileSync(logFile, new Date().toISOString() + ' ' + message + '\n'); } catch {}
}

function encodeFrameHeader(len, opcode = 1, fin = true) {
  const first = (fin ? 0x80 : 0) | (opcode & 0x0f);
  if (len < 126) return Buffer.from([first, len]);
  if (len < 65536) {
    const head = Buffer.allocUnsafe(4);
    head[0] = first;
    head[1] = 126;
    head.writeUInt16BE(len, 2);
    return head;
  }
  const head = Buffer.allocUnsafe(10);
  head[0] = first;
  head[1] = 127;
  head.writeBigUInt64BE(BigInt(len), 2);
  return head;
}

function writeFrame(socket, payload, opcode = 1, fin = true) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const head = encodeFrameHeader(buf.length, opcode, fin);
  try {
    const ok1 = socket.write(head);
    if (!buf.length) return ok1;
    return socket.write(buf) && ok1;
  } catch {
    return false;
  }
}

function utf8SafeCutoff(buf) {
  if (!buf.length) return 0;
  let end = buf.length;
  if (buf[end - 1] === 0x0d) end -= 1;
  let back = 0;
  while (back < 3 && end - back > 0 && (buf[end - back - 1] & 0xc0) === 0x80) back++;
  if (end - back > 0) {
    const lead = buf[end - back - 1];
    const needed = lead < 0x80 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
    if (back + 1 < needed) end -= (back + 1);
  }
  return end;
}

function attachFrames(socket, onMessage, onClose) {
  let buffer = Buffer.alloc(0);
  let fragments = [];
  let fragmentBytes = 0;
  socket.on('data', chunk => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    while (buffer.length >= 2) {
      const fin = (buffer[0] & 0x80) !== 0;
      const opcode = buffer[0] & 0x0f;
      const masked = (buffer[1] & 0x80) !== 0;
      let len = buffer[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buffer.length < 4) return;
        len = buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buffer.length < 10) return;
        len = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (!masked || len > frameLimit) { socket.destroy(); return; }
      const maskOffset = offset;
      if (masked) offset += 4;
      if (buffer.length < offset + len) return;
      let payload = buffer.subarray(offset, offset + len);
      if (masked) {
        const mask = buffer.subarray(maskOffset, maskOffset + 4);
        const unmasked = Buffer.allocUnsafe(payload.length);
        for (let i = 0; i < payload.length; i++) unmasked[i] = payload[i] ^ mask[i & 3];
        payload = unmasked;
      }
      buffer = buffer.subarray(offset + len);
      if (opcode === 8) { try { socket.end(); } catch {} onClose?.(); return; }
      if (opcode === 9) { writeFrame(socket, payload, 10, true); continue; }
      if (opcode === 10) continue;
      if (opcode === 0) {
        fragments.push(payload);
        fragmentBytes += payload.length;
      } else {
        fragments = [payload];
        fragmentBytes = payload.length;
      }
      if (fragmentBytes > frameLimit) { socket.destroy(); return; }
      if (fin) {
        const full = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments);
        fragments = [];
        fragmentBytes = 0;
        onMessage(full);
      }
    }
  });
  socket.on('close', () => onClose?.());
  socket.on('error', () => onClose?.());
}

const STREAM_FLUSH_BYTES = 8 * 1024 * 1024;

function handleClient(socket) {
  try { socket.setNoDelay(true); } catch {}
  const child = spawn(process.execPath, [path.join(root, 'proxy-v3.mjs'), 'app-server', '--analytics-default-enabled'], {
    env: {...process.env, DSH_BRIDGE_CONFIG: configFile},
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let closed = false;
  const closeChild = () => { if (closed) return; closed = true; try { child.kill(); } catch {} };
  child.stdin.on('error', err => log('proxy stdin error: ' + err.message));
  child.stdout.on('error', err => log('proxy stdout error: ' + err.message));
  child.on('error', err => { log('proxy spawn error: ' + err.message); closeChild(); try { socket.end(); } catch {} });

  let chunks = [];
  let totalBytes = 0;
  let streaming = false;
  let paused = false;
  const sendWithBackpressure = (buf, opcode, fin) => {
    const ok = writeFrame(socket, buf, opcode, fin);
    if (!ok && !paused && !closed) {
      paused = true;
      child.stdout.pause();
      socket.once('drain', () => {
        paused = false;
        if (!closed) child.stdout.resume();
      });
    }
  };
  const flushFragment = () => {
    if (!totalBytes) return;
    const combined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
    const cut = utf8SafeCutoff(combined);
    if (cut <= 0) return;
    const out = combined.subarray(0, cut);
    const rest = combined.subarray(cut);
    chunks = rest.length ? [rest] : [];
    totalBytes = rest.length;
    sendWithBackpressure(out, streaming ? 0 : 1, false);
    streaming = true;
  };
  child.stdout.on('data', chunk => {
    if (!Buffer.isBuffer(chunk)) chunk = Buffer.from(chunk);
    let offset = 0;
    while (offset < chunk.length) {
      const nl = chunk.indexOf(0x0a, offset);
      if (nl >= 0) {
        const piece = chunk.subarray(offset, nl);
        if (piece.length) { chunks.push(piece); totalBytes += piece.length; }
        let payload = totalBytes === 0 ? Buffer.alloc(0) : (chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes));
        chunks = [];
        totalBytes = 0;
        if (payload.length > 0 && payload[payload.length - 1] === 0x0d) payload = payload.subarray(0, payload.length - 1);
        if (streaming) {
          sendWithBackpressure(payload, 0, true);
          streaming = false;
        } else if (payload.length > 0) {
          sendWithBackpressure(payload, 1, true);
        }
        offset = nl + 1;
      } else {
        const piece = chunk.subarray(offset);
        if (piece.length) { chunks.push(piece); totalBytes += piece.length; }
        if (totalBytes >= STREAM_FLUSH_BYTES) flushFragment();
        return;
      }
    }
  });
  child.stderr.on('data', chunk => log('proxy stderr: ' + chunk.toString('utf8').trim().slice(0, 400)));
  child.on('exit', (code, signal) => { log('proxy exit ' + code + ' ' + signal); closeChild(); try { socket.end(); } catch {} });
  attachFrames(socket, payload => {
    if (closed || child.stdin.destroyed || !payload.length) return;
    let start = 0;
    while (start < payload.length) {
      const nl = payload.indexOf(0x0a, start);
      let slice = nl >= 0 ? payload.subarray(start, nl) : payload.subarray(start);
      let a = 0, b = slice.length;
      while (a < b && (slice[a] === 0x20 || slice[a] === 0x09 || slice[a] === 0x0d)) a++;
      while (b > a && (slice[b - 1] === 0x20 || slice[b - 1] === 0x09 || slice[b - 1] === 0x0d)) b--;
      if (b > a) {
        try {
          child.stdin.write(slice.subarray(a, b));
          child.stdin.write('\n');
        } catch {}
      }
      if (nl < 0) break;
      start = nl + 1;
    }
  }, closeChild);
  log('client connected, proxy pid=' + child.pid);
}

process.on('uncaughtException', err => log('uncaughtException: ' + (err?.stack ?? err)));
process.on('unhandledRejection', err => log('unhandledRejection: ' + (err?.stack ?? err)));

const server = http.createServer((request, response) => {
  response.writeHead(426, {'content-type': 'text/plain'});
  response.end('websocket only');
});
server.on('error', err => log('server error: ' + err.message));
server.on('upgrade', (request, socket) => {
  // The desktop app-server client is local. Browser origins must never open a
  // command channel, and the explicit Host check rejects DNS-rebinding names.
  if (request.headers.origin !== undefined || ![`127.0.0.1:${port}`, `localhost:${port}`].includes(request.headers.host)) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  const key = request.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  const accept = createHash('sha1').update(key + GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  handleClient(socket);
}).listen(port, '127.0.0.1', () => log('listening ' + port));
