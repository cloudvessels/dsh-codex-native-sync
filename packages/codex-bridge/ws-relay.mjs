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
import {StringDecoder} from 'node:string_decoder';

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

function encodeFrame(text, opcode = 1) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x80 | opcode, len])
    : len < 65536 ? Buffer.concat([Buffer.from([0x80 | opcode, 126]), Buffer.from([len >> 8, len & 255])])
    : Buffer.concat([Buffer.from([0x80 | opcode, 127]), Buffer.from([0, 0, 0, 0, len >>> 24, (len >> 16) & 255, (len >> 8) & 255, len & 255])]);
  return Buffer.concat([head, payload]);
}

function attachFrames(socket, onMessage, onClose) {
  let buffer = Buffer.alloc(0);
  let fragments = [];
  let fragmentBytes = 0;
  socket.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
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
        payload = Buffer.from(payload.map((byte, index) => byte ^ mask[index % 4]));
      }
      buffer = buffer.subarray(offset + len);
      if (opcode === 8) { try { socket.end(); } catch {} onClose?.(); return; }
      if (opcode === 9) { try { socket.write(encodeFrame(payload.toString('utf8'), 10)); } catch {} continue; }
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
        const text = Buffer.concat(fragments).toString('utf8');
        fragments = [];
        fragmentBytes = 0;
        onMessage(text);
      }
    }
  });
  socket.on('close', () => onClose?.());
  socket.on('error', () => onClose?.());
}

function handleClient(socket) {
  const child = spawn(process.execPath, [path.join(root, 'proxy-v3.mjs'), 'app-server', '--analytics-default-enabled'], {
    env: {...process.env, DSH_BRIDGE_CONFIG: configFile},
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let closed = false;
  const closeChild = () => { if (closed) return; closed = true; try { child.kill(); } catch {} };
  let pending = '';
  const decoder = new StringDecoder('utf8');
  child.stdout.on('data', chunk => {
    pending += decoder.write(chunk);
    let index;
    while ((index = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, index).trim();
      pending = pending.slice(index + 1);
      if (line) { try { socket.write(encodeFrame(line)); } catch {} }
    }
  });
  child.stderr.on('data', chunk => log('proxy stderr: ' + chunk.toString('utf8').trim().slice(0, 400)));
  child.on('error', error => { log('proxy startup error: ' + error.message); socket.destroy(); });
  child.stdin.on('error', () => socket.destroy());
  child.on('exit', (code, signal) => { log('proxy exit ' + code + ' ' + signal); closeChild(); try { socket.end(); } catch {} });
  attachFrames(socket, text => {
    for (const line of text.split('\n')) {
      if (line.trim()) child.stdin.write(line.trim() + '\n');
    }
  }, closeChild);
  log('client connected, proxy pid=' + child.pid);
}

http.createServer((request, response) => {
  response.writeHead(426, {'content-type': 'text/plain'});
  response.end('websocket only');
}).on('upgrade', (request, socket) => {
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
