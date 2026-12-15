// Mirror public chat text between explicitly configured DSH and Antigravity
// conversations. Writes default to waiting until Antigravity exits.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {incomingMessages} from './text-sync.mjs';
import {appendOfflineAntigravityHistory, readAntigravityHistory} from './antigravity-history.mjs';
import {localDshClient, pushPublicText} from './forward-sync.mjs';
import {hash} from './history.mjs';

const appData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const agyConfigFile = process.env.AGY_CONFIG ?? path.join(appData, 'OpenAI', 'CodexAntigravitySync', 'data', 'config.json');
const dshConfigFile = process.env.DSH_BRIDGE_CONFIG ?? path.join(appData, 'OpenAI', 'CodexDshSync', 'data', 'config-v3.json');
const stateFile = path.join(path.dirname(dshConfigFile), 'antigravity-offline-sync.json');
const projectMapFile = path.join(path.dirname(dshConfigFile), 'antigravity-project-chats.json');
const logFile = path.join(path.dirname(dshConfigFile), 'antigravity-offline-sync.log');

function log(message) {
  try { fs.appendFileSync(logFile, new Date().toISOString() + ' ' + message + '\n'); } catch {}
}
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, value) {
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}
function taskListRunning(name) {
  return new Promise(resolve => {
    execFile('tasklist.exe', ['/FI', 'IMAGENAME eq ' + name, '/NH'], {windowsHide: true, timeout: 8000}, (error, stdout) => {
      resolve(Boolean(error) || String(stdout).toLowerCase().includes(name.toLowerCase()));
    });
  });
}

function textSig(role, text) {
  return `${role}\0${String(text || '').trim().slice(0, 400)}`;
}

// Antigravity -> DSH: read the conversation database live (read-only) and push
// messages that DSH has not acknowledged yet. This does not depend on the
// per-project Antigravity hooks and is safe to poll: pushPublicText re-reads the
// DSH snapshot and deduplicates by receipt id before appending.
async function pushAntigravityToDsh(call, view, dshBinding, agyBinding, conv, since) {
  const db = path.join(agyBinding.antigravityProfile || path.join(process.env.USERPROFILE || '', '.gemini', 'antigravity'), 'conversations', conv + '.db');
  if (!fs.existsSync(db)) return 0;
  // Same boundary as DSH -> Antigravity: never replay history that predates
  // the sync cutover into DSH.
  const messages = readAntigravityHistory(db, conv).filter(m => !m.imported && m.text?.trim() && (m.time ?? 0) >= since);
  if (!messages.length) return 0;
  if (!view || view.agentStatus === 'running') return 0;
  const source = 'antigravity:' + conv;
  const receiptId = id => 'shared-chat-' + hash(source + '\0' + id);
  const index = new Map((view.messages || []).map(m => [m.id, m]));
  const own = new Set(messages.map(m => receiptId(m.id)));
  const otherText = new Set((view.messages || []).filter(m => !own.has(m.id)).map(m => textSig(m.role, m.text)));
  const receipt = (message, map) => {
    const found = map.get(receiptId(message.id));
    // Same receipt id + role is enough: DSH storage may replace an odd UTF-8
    // sequence with U+FFFD, which must not trigger an endless re-append loop.
    return Boolean(found && found.role === message.role);
  };
  const pending = [];
  for (const m of messages) {
    if (receipt(m, index)) continue;
    if (m.text.length > 100000) continue;
    if (otherText.has(textSig(m.role, m.text))) continue;
    pending.push({id: m.id, role: m.role, text: m.text});
  }
  if (!pending.length) return 0;
  const result = await pushPublicText({pending, receipt, source, sessionId: dshBinding.sessionId, dsh: call});
  return result.appended || 0;
}
async function antigravityRunning() {
  return (await taskListRunning('Antigravity.exe')) || (await taskListRunning('language_server.exe'));
}

function antigravityForeground() {
  try {
    const ps = "Add-Type -Namespace W -Name U -MemberDefinition '[DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow(); [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint id);'; $h=[W.U]::GetForegroundWindow(); [uint32]$wpid=0; [W.U]::GetWindowThreadProcessId($h,[ref]$wpid)|Out-Null; if($wpid -gt 0){ (Get-Process -Id $wpid -ErrorAction SilentlyContinue).ProcessName }";
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], {encoding: 'utf8', windowsHide: true, timeout: 8000}).trim();
    return /^Antigravity$/i.test(out);
  } catch { return true; }
}

function hubCandidates() {
  const dir = path.join(process.env.USERPROFILE || '', '.gemini', 'antigravity', 'daemon');
  let files = [];
  try {
    files = fs.readdirSync(dir).filter(f => f.startsWith('hub_') && f.endsWith('.json'))
      .map(f => ({file: path.join(dir, f), time: fs.statSync(path.join(dir, f)).mtimeMs}))
      .sort((a, b) => b.time - a.time);
  } catch {}
  const hubs = [];
  for (const entry of files.slice(0, 12)) {
    try { hubs.push({...JSON.parse(fs.readFileSync(entry.file, 'utf8')), file: entry.file}); } catch {}
  }
  return hubs;
}

function jsonPost(hub, route, body, header) {
  return fetch('http://127.0.0.1:' + hub.httpPort + route, {
    method: 'POST',
    headers: {'content-type': 'application/json', 'connect-protocol-version': '1', [header]: hub.csrfToken},
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(6000),
  }).then(async response => ({status: response.status, text: await response.text()}));
}

async function activeHub() {
  for (const hub of hubCandidates()) {
    try {
      const r = await fetch('http://127.0.0.1:' + hub.httpPort + '/', {signal: AbortSignal.timeout(2000)});
      if (r.ok) return hub;
    } catch {}
  }
  return null;
}

// Antigravity caches trajectories inside the live language server. Writing the
// sqlite file is not enough while the app runs; calling Exit makes the Electron
// main process auto-restart the LS and reload every window, which then reads
// our new steps without triggering any model turn.
async function reloadAntigravity() {
  const hub = await activeHub();
  if (!hub) return false;
  // Do not pull the UI out from under someone actively using Antigravity.
  // The reload stays pending and runs once the window is in the background.
  if (antigravityForeground()) return false;
  // Never interrupt a running agent turn or a busy conversation.
  if (await antigravityBusy()) return false;
  try {
    const result = await jsonPost(hub, '/exa.language_server_pb.LanguageServerService/Exit', {}, 'x-codeium-csrf-token');
    if (result.status !== 200) { log(`exit status ${result.status}: ${result.text.slice(0, 120)}`); return false; }
    return true;
  } catch (error) {
    log('exit error ' + error.message);
    return false;
  }
}

// Returns true when Antigravity has any running conversation (or when its
// state cannot be read safely). Used both for the reload decision and for
// deciding whether it is safe to write trajectories into sqlite at all.
async function antigravityBusy() {
  const hub = await activeHub();
  if (!hub) return true;
  try {
    const list = await jsonPost(hub, '/product.v1.ConversationService/ListConversations', {}, 'x-antigravity-csrf-token');
    if (list.status !== 200) return true;
    const data = JSON.parse(list.text);
    if (!Array.isArray(data.conversations) || data.nextPageToken) return true;
    const now = Date.now();
    return data.conversations.some(c => {
      // The desktop server uses RUN_STATE_RUNNING on current versions. Only
      // known idle states qualify for a write or reload.
      if (!['RUN_STATE_IDLE', 'IDLE'].includes(c.state?.runState)) return true;
      const updated = Date.parse(c.state?.updateTime || '');
      return Number.isFinite(updated) && now - updated < 8000;
    });
  } catch { return true; }
}

let busy = false;
const errorLoggedAt = new Map();
let lastDiscoveryAt = 0;

function stableThreadId(conversationId) {
  const b = createHash('sha1').update('antigravity-project-chat\0' + conversationId).digest().subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
  return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20, 32);
}

// Discover Antigravity project conversations that are not bound yet and create
// their DSH mirror sessions (same workspace-per-folder layout used elsewhere).
async function discoverProjects(agy, dsh) {
  if (Date.now() - lastDiscoveryAt < 60000) return;
  lastDiscoveryAt = Date.now();
  try {
    const hub = await activeHub();
    if (!hub) return;
    const list = await jsonPost(hub, '/product.v1.ConversationService/ListConversations', {}, 'x-antigravity-csrf-token');
    if (list.status !== 200) return;
    const convs = JSON.parse(list.text).conversations || [];
    const mapping = readJson(projectMapFile, []);
    const known = new Set([...(agy.bindings || []).map(b => b.antigravityConversationId), ...mapping.map(m => m.conversationId)]);
    const token = fs.readFileSync(dsh.dshTokenFile, 'utf8').trim();
    const projectsDir = path.join(process.env.USERPROFILE || '', '.gemini', 'config', 'projects');
    for (const c of convs) {
      if (known.has(c.id)) continue;
      const projectId = c.metadata?.projectId;
      if (!projectId || projectId === 'outside-of-project') continue;
      const st = await jsonPost(hub, '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectorySteps', {cascadeId: c.id}, 'x-codeium-csrf-token');
      let steps = 0;
      try { steps = (JSON.parse(st.text).steps || []).length; } catch {}
      if (!steps) continue;
      const pj = readJson(path.join(projectsDir, projectId + '.json'), null);
      const uri = pj?.projectResources?.resources?.[0]?.folderUri || '';
      if (!uri) continue;
      const cwd = decodeURIComponent(uri.replace('file:///', '')).replace(/\//g, '\\');
      if (!fs.existsSync(cwd)) continue;
      const title = c.annotations?.title || pj.name || c.id.slice(0, 8);
      const threadId = stableThreadId(c.id);
      const r = await fetch(dsh.dshUrl + '/ensure', {
        method: 'POST',
        headers: {authorization: 'Bearer ' + token, 'content-type': 'application/json'},
        body: JSON.stringify({threadId, cwd, title}),
        signal: AbortSignal.timeout(10000),
      });
      const j = await r.json().catch(() => ({}));
      if (r.status !== 200 || !j.sessionId) {
        if (!errorLoggedAt.has('discover:' + c.id) || Date.now() - (errorLoggedAt.get('discover:' + c.id)) > 300000) {
          errorLoggedAt.set('discover:' + c.id, Date.now());
          log(`discover FAIL ${c.id.slice(0, 8)} ${r.status} ${JSON.stringify(j).slice(0, 100)}`);
        }
        continue;
      }
      mapping.push({conversationId: c.id, threadId, sessionId: j.sessionId, cwd, title,
        projectId, projectName: pj.name, createdAt: new Date().toISOString()});
      writeJson(projectMapFile, mapping);
      known.add(c.id);
      log(`discovered project chat ${c.id.slice(0, 8)} -> ${j.sessionId}`);
    }
  } catch (error) {
    log('discover error ' + error.message);
  }
}

async function tick() {
  if (busy) return;
  busy = true;
  try {
    const running = await antigravityRunning();
    const agy = readJson(agyConfigFile, null);
    const dsh = readJson(dshConfigFile, null);
    if (!agy || !dsh?.dshUrl || !dsh.dshTokenFile) return;
    const state = readJson(stateFile, null) || {since: Date.now(), conversations: {}};
    if (!Number.isFinite(state.since)) state.since = Date.now();
    if (running) await discoverProjects(agy, dsh);
    // Antigravity's main process gives up after 3 language-server exits within
    // 60s (RESTART_WINDOW_MS=60000, MAX_RESTARTS=3). Exit is reported as a
    // normal exit (code 0), so reloads must stay farther apart than that window
    // or the app permanently stops the LS.
    const reloadDue = !running || Date.now() - (state.lastReload || 0) >= 75000;
    // Auto-reload via language-server Exit is opt-in: it reloads every
    // Antigravity window, which is disruptive while the app is in use. By
    // default only write while Antigravity is closed (offline catch-up).
    const autoReload = fs.existsSync(path.join(path.dirname(dshConfigFile), 'antigravity-auto-reload.on'));
    // While the user is looking at Antigravity, do not write its sqlite: the
    // live LS still has the old trajectory cached and could overwrite our steps
    // if it saves. Antigravity -> DSH reading stays active during that time.
    const agBusyNow = autoReload && running ? await antigravityBusy() : false;
    if (agBusyNow) {
      const last = errorLoggedAt.get('agbusy') || 0;
      if (Date.now() - last > 300000) {
        errorLoggedAt.set('agbusy', Date.now());
        log('skip write/reload: Antigravity busy (RUNNING or updated within 8s)');
      }
    }
    const dshToAgAllowed = autoReload
      ? (reloadDue && !agBusyNow && (!running || !antigravityForeground()))
      : !running;
  const dshByThread = new Map((dsh.bindings || []).map(b => [b.threadId, b]));
  const projectMappings = readJson(path.join(path.dirname(dshConfigFile), 'antigravity-project-chats.json'), []);
  const pairs = [];
  for (const binding of agy.bindings || []) {
    const conv = binding?.antigravityConversationId;
    const thread = binding?.threadId;
    if (!conv || !thread) continue;
    const dshBinding = dshByThread.get(thread);
    if (!dshBinding) continue;
    pairs.push({conv, thread, agyBinding: {...binding, antigravityProfile: agy.antigravityProfile}, dshBinding, since: state.since});
  }
  for (const m of Array.isArray(projectMappings) ? projectMappings : []) {
    if (!m?.conversationId || !m?.sessionId) continue;
    pairs.push({
      conv: m.conversationId,
      thread: m.threadId || m.conversationId,
      agyBinding: {antigravityConversationId: m.conversationId, antigravityProfile: agy.antigravityProfile},
      dshBinding: {sessionId: m.sessionId, threadId: m.threadId, identitySessionId: m.sessionId},
      since: 0,
    });
  }
  let call = null;
    let changed = false;
    let appendedAny = false;
  for (const pair of pairs) {
    const {conv, thread, agyBinding, dshBinding, since} = pair;
    const db = path.join(agy.antigravityProfile || path.join(process.env.USERPROFILE || '', '.gemini', 'antigravity'), 'conversations', conv + '.db');
    if (!fs.existsSync(db)) continue;
      try {
        call ??= localDshClient(dsh, () => fs.readFileSync(dsh.dshTokenFile, 'utf8').trim());
        const view = await call('/snapshot?sessionId=' + encodeURIComponent(dshBinding.sessionId));
        try {
          const pushed = await pushAntigravityToDsh(call, view, dshBinding, agyBinding, conv, since);
          if (pushed) log(`pushed-to-dsh=${pushed} conv=${conv.slice(0, 8)}`);
        } catch (error) {
          const last = errorLoggedAt.get('push:' + conv) || 0;
          if (Date.now() - last > 300000) {
            errorLoggedAt.set('push:' + conv, Date.now());
            log(`push err conv=${conv.slice(0, 8)} ${error.message}`);
          }
        }
        // Same idle gate as the Codex bridge: only deliver once the DSH turn
        // has finished (agentStatus is not "running").
        if (dshToAgAllowed && view.agentStatus !== 'running') {
          const sessionId = dshBinding.identitySessionId ?? dshBinding.sessionId;
          // DSH exposes in-progress assistant turns as empty-text placeholders;
          // completed text messages are already final. incomingMessages() drops
          // the empty ones, so syncing does not need to wait for the session to
          // become idle (which never happens during long autonomous tool loops).
          const incoming = incomingMessages(view, dshBinding.sessionId, sessionId)
            .filter(m => (m.time ?? 0) >= since && typeof m.dshId === 'string' && m.dshId && !m.dshId.startsWith('shared-chat-'));
          if (incoming.length) {
            const messages = incoming.map(m => ({id: m.dshId, role: m.role, text: m.text, time: m.time}));
            const appended = appendOfflineAntigravityHistory(db, conv, thread, messages);
            if (appended) {
              const entry = state.conversations[conv] || {last: 0};
              entry.last = Math.max(entry.last || 0, ...messages.map(m => m.time));
              state.conversations[conv] = entry;
              changed = true;
              appendedAny = true;
              log(`appended=${appended} conv=${conv.slice(0, 8)} thread=${thread.slice(0, 8)}`);
            }
          }
        }
      } catch (error) {
        const last = errorLoggedAt.get(conv) || 0;
        if (Date.now() - last > 300000) {
          errorLoggedAt.set(conv, Date.now());
          log(`err conv=${String(conv).slice(0, 8)} ${error.message}`);
        }
      }
    }
    if (changed) writeJson(stateFile, state);
    if (autoReload && reloadDue && (appendedAny || state.pendingReload) && running) {
      const ok = await reloadAntigravity();
      if (ok) {
        state.lastReload = Date.now();
        state.pendingReload = false;
        writeJson(stateFile, state);
        log('language server restarted to reload windows');
        await new Promise(resolve => setTimeout(resolve, 9000));
      } else if (appendedAny) {
        state.pendingReload = true;
        writeJson(stateFile, state);
      }
    }
  } catch (error) {
    log('tick error ' + error.message);
  } finally {
    busy = false;
  }
}

// Seed the boundary so older DSH history is never replayed into Antigravity.
if (!fs.existsSync(stateFile)) writeJson(stateFile, {since: Date.now(), conversations: {}});
log('started, boundary=' + new Date(readJson(stateFile, {}).since).toISOString());
setInterval(() => void tick(), 5000);
void tick();
