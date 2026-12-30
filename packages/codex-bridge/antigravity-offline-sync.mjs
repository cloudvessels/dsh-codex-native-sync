// DSH -> Antigravity catch-up uses offline writes by default.
// The Antigravity language server caches trajectories even when idle, so a
// running app never sees direct sqlite writes. We therefore wait until both
// Antigravity.exe and language_server.exe are gone, then append the missing
// DSH messages. Optional background writes require an explicit opt-in and idle checks.
import fs from 'node:fs';
import os from 'node:os';
import {pathToFileURL} from 'node:url';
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
  try {
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > 4 * 1024 * 1024) {
      const keep = fs.readFileSync(logFile, 'utf8').slice(-512 * 1024);
      fs.writeFileSync(logFile, keep, 'utf8');
    }
    fs.appendFileSync(logFile, new Date().toISOString() + ' ' + message + '\n');
  } catch {}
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
    return !out || /^Antigravity$/i.test(out);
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

// ListConversations is paginated (default page returns only 20 items while the
// user may have 40+). Always walk every page for busy checks and discovery.
async function listAllConversations(hub, includeArchived = true) {
  const all = [];
  let token = '';
  for (let i = 0; i < 20; i++) {
    const body = {pageSize: 200, includeArchived};
    if (token) body.pageToken = token;
    const result = await jsonPost(hub, '/product.v1.ConversationService/ListConversations', body, 'x-antigravity-csrf-token');
    if (result.status !== 200) throw Error('LIST_CONVERSATIONS_' + result.status);
    const data = JSON.parse(result.text);
    all.push(...(data.conversations || []));
    token = data.nextPageToken || '';
    if (!token) break;
  }
  return all;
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
    const conversations = await listAllConversations(hub, true);
    const now = Date.now();
    return conversations.some(c => {
      if (!['IDLE', 'RUN_STATE_IDLE'].includes(c.state?.runState)) return true;
      const updated = Date.parse(c.state?.updateTime || '');
      return Number.isFinite(updated) && now - updated < 8000;
    });
  } catch { return true; }
}

let busy = false;
const errorLoggedAt = new Map();
let lastDiscoveryAt = 0;
let lastReverseDiscoveryAt = 0;
let lastTitleSyncAt = 0;
let lastCutoffSyncAt = 0;
const NOISE_TITLES = new Set(['回复1', '只回复OK', '只回复两个字母：OK', 'test消息', 'Just reply: okay']);

function readTailLines(file, maxBytes = 8 * 1024 * 1024) {
  const st = fs.statSync(file);
  const start = Math.max(0, st.size - maxBytes);
  const len = st.size - start;
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, buf, 0, len, start); } finally { fs.closeSync(fd); }
  const lines = buf.toString('utf8').split(/\r?\n/);
  if (start > 0) lines.shift(); // drop possibly truncated first line
  return {lines: lines.filter(Boolean), mtimeMs: st.mtimeMs};
}

export function buildCutoffHandoff(threadId, rolloutFile) {
  const {lines} = readTailLines(rolloutFile, 8 * 1024 * 1024);
  if (!lines.length) return null;
  // Parse from end to locate the latest task_complete / turn_aborted
  let endObj = null, endIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('task_complete') && !lines[i].includes('turn_aborted')) continue;
    try {
      const o = JSON.parse(lines[i]);
      if (o?.type === 'event_msg' && (o.payload?.type === 'task_complete' || o.payload?.type === 'turn_aborted')) {
        endObj = o; endIdx = i; break;
      }
    } catch {}
  }
  if (!endObj) return null;
  const ep = endObj.payload || {};
  const isAborted = ep.type === 'turn_aborted';
  const errMsg = typeof ep.error === 'string' ? ep.error : ep.error?.message || (isAborted ? (ep.reason || 'turn_aborted') : '');
  if (!errMsg) return null; // Normal completion -> do nothing!

  const turnId = ep.turn_id || ep.root_turn_id || String(endObj.ordinal || endObj.timestamp || '');
  if (!turnId) return null;
  const completedMs = Date.parse(endObj.timestamp || '') || Date.now();

  // Walk backwards from endIdx to collect events in this turn (stop at previous task_complete or task_started)
  const turnEvents = [];
  let turnStartMs = completedMs - 600000;
  for (let i = endIdx - 1; i >= 0; i--) {
    let o;
    try { o = JSON.parse(lines[i]); } catch { continue; }
    if (o.type === 'event_msg' && o.payload?.type === 'task_complete') break;
    turnEvents.push(o);
    if (o.type === 'event_msg' && o.payload?.type === 'task_started') {
      const ts = Date.parse(o.timestamp || '');
      if (Number.isFinite(ts)) turnStartMs = ts;
      break;
    }
  }
  turnEvents.reverse();

  // Find last assistant text message inside this turn
  let lastAssistIdx = -1;
  for (let i = 0; i < turnEvents.length; i++) {
    const o = turnEvents[i];
    if (o.type === 'response_item' && o.payload?.type === 'message' && o.payload?.role === 'assistant') {
      lastAssistIdx = i;
    }
  }
  const afterEvents = turnEvents.slice(lastAssistIdx + 1);

  // Keep raw tool inputs, responses, error details and model internals local.
  let actions = 0;
  const filePaths = new Set();
  for (const o of afterEvents) {
    const p = o.payload || {};
    if (o.type === 'response_item' && ['custom_tool_call','function_call'].includes(p.type)) actions++;
    if (o.type === 'event_msg' && p.type === 'item_completed' && typeof p.item?.savedPath === 'string') {
      filePaths.add(path.basename(p.item.savedPath).replace(/[`\r\n]/g, '').slice(0, 100));
    }
  }
  const reason = isAborted ? '手动停止或取消'
    : /quota|usage limit|rate limit|429/i.test(errMsg) ? '额度或速率限制'
    : /timeout|network|fetch failed|ECONN/i.test(errMsg) ? '连接中断或超时' : '执行异常';

  // Check generated_images/<threadId>/ for images saved during this cutoff turn
  const genDir = path.join(process.env.USERPROFILE || '', '.codex', 'generated_images', threadId);
  const turnImages = [];
  if (fs.existsSync(genDir)) {
    try {
      for (const f of fs.readdirSync(genDir)) {
        const fp = path.join(genDir, f);
        const fst = fs.statSync(fp);
        if (fst.isFile() && fst.mtimeMs >= turnStartMs - 10000 && fst.mtimeMs <= completedMs + 10000) {
          turnImages.push({name: f, mtime: fst.mtimeMs});
        }
      }
      turnImages.sort((a, b) => a.mtime - b.mtime);
    } catch {}
  }

  const parts = ['【Codex 中断自动交接】', '- 中断原因：' + reason];
  if (turnImages.length) {
    const sample = turnImages.slice(-6).map(x => x.name.replace(/[`\r\n]/g, '').slice(0, 100)).join('、');
    parts.push('- 生成图片 ' + turnImages.length + ' 张，目录 ~/.codex/generated_images/' + threadId + '，最近文件 ' + sample);
  }
  if (actions) parts.push('- 上次进度说明后发起了 ' + actions + ' 次工具调用，结果请在原端核实。');
  if (filePaths.size) parts.push('- 已保存文件：' + [...filePaths].slice(0, 8).join('、'));
  return {turnId, completedMs, text: parts.join('\n')};
}

// Watch recent bound Codex threads for mid-turn quota/error cutoffs and push a
// single compact handoff summary to BOTH DSH and Antigravity (once per turnId).
async function syncCutoffHandoffs(agy, dsh, state, allowAgWrite) {
  if (Date.now() - lastCutoffSyncAt < 10000) return false;
  lastCutoffSyncAt = Date.now();
  try {
    const codexDbPath = dsh.codexStateDb || path.join(process.env.USERPROFILE || '', '.codex', 'state_5.sqlite');
    if (!fs.existsSync(codexDbPath)) return false;
    state.cutoffHandoffs = state.cutoffHandoffs && typeof state.cutoffHandoffs === 'object' ? state.cutoffHandoffs : {};
    state.cutoffMtimes = state.cutoffMtimes && typeof state.cutoffMtimes === 'object' ? state.cutoffMtimes : {};

    const dshByThread = new Map((dsh.bindings || []).filter(b => b?.threadId && !b.archived).map(b => [b.threadId, b]));
    const agByThread = new Map();
    for (const b of [...(agy.bindings || []), ...(dsh.bindings || [])]) {
      if (b?.threadId && b?.antigravityConversationId) agByThread.set(b.threadId, b.antigravityConversationId);
    }

    const {DatabaseSync} = await import('node:sqlite');
    const recentSec = Math.floor((Date.now() - 48 * 3600 * 1000) / 1000);
    let rows = [];
    const cdb = new DatabaseSync(codexDbPath, {readOnly: true, timeout: 3000});
    try {
      rows = cdb.prepare('SELECT id, rollout_path, cwd FROM threads WHERE archived = 0 AND updated_at >= ?').all(recentSec);
    } finally { cdb.close(); }

    let call = null;
    let pushedAny = false;
    const profileDir = agy.antigravityProfile || path.join(process.env.USERPROFILE || '', '.gemini', 'antigravity');

    for (const r of rows) {
      const dshB = dshByThread.get(r.id);
      const convId = agByThread.get(r.id);
      if (!dshB && (!convId || !allowAgWrite)) continue;
      const rp = String(r.rollout_path || '').replace(/^\\\\\?\\/, '');
      if (!rp || !fs.existsSync(rp)) continue;
      const mtimeMs = fs.statSync(rp).mtimeMs;
      if (state.cutoffMtimes[r.id] === mtimeMs) continue;

      const handoff = buildCutoffHandoff(r.id, rp);
      if (!handoff || handoff.completedMs < state.since) {
        state.cutoffMtimes[r.id] = mtimeMs;
        continue;
      }
      if (state.cutoffHandoffs[r.id] === handoff.turnId) continue;

      const msgId = 'codex-cutoff-' + handoff.turnId;
      let dshAppended = 0, agAppended = 0, acknowledged = false;

      if (dshB) {
        try {
          call ??= localDshClient(dsh, () => fs.readFileSync(dsh.dshTokenFile, 'utf8').trim());
          const view = await call('/snapshot?sessionId=' + encodeURIComponent(dshB.sessionId));
          if (view && view.agentStatus !== 'running') {
            const source = 'codex-cutoff:' + r.id;
            const rid = id => 'shared-chat-' + hash(source + '\0' + id);
            const idxMap = new Map((view.messages || []).map(m => [m.id, m]));
            const receipt = (m, map) => Boolean(map.get(rid(m.id)));
            if (!receipt({id: msgId}, idxMap)) {
              const res = await pushPublicText({
                pending: [{id: msgId, role: 'assistant', text: handoff.text}],
                receipt, source, sessionId: dshB.sessionId, dsh: call,
              });
              dshAppended = res.appended || 0;
            } else acknowledged = true;
          }
        } catch (e) {
          log(`cutoff dsh err ${r.id.slice(0, 8)} ${e.message}`);
        }
      }

      // Bound DSH messages are already forwarded by the normal shared-chat
      // path. A direct write as well would create a second receipt identity.
      if (!dshB && convId && allowAgWrite) {
        const dbPath = path.join(profileDir, 'conversations', convId + '.db');
        if (fs.existsSync(dbPath)) {
          try {
            const cwd = String(r.cwd || '').replace(/^\\\\\?\\/, '');
            agAppended = appendOfflineAntigravityHistory(dbPath, convId, r.id, [
              {id: msgId, role: 'assistant', text: handoff.text, time: handoff.completedMs},
            ], {workspaceRoot: cwd});
            if (agAppended) state.pendingReload = true;
          } catch (e) {
            log(`cutoff ag err ${convId.slice(0, 8)} ${e.message}`);
          }
        }
      }

      if (dshAppended || agAppended || acknowledged) {
        state.cutoffMtimes[r.id] = mtimeMs;
        state.cutoffHandoffs[r.id] = handoff.turnId;
        pushedAny = true;
        log(`cutoff-handoff thread=${r.id.slice(0, 8)} turn=${handoff.turnId.slice(0, 8)} dsh=${dshAppended} ag=${agAppended}`);
      }
    }
    writeJson(stateFile, state);
    return pushedAny;
  } catch (error) {
    const key = 'cutoff:' + error.message;
    const last = errorLoggedAt.get(key) || 0;
    if (Date.now() - last > 300000) {
      errorLoggedAt.set(key, Date.now());
      log('cutoff-handoff error ' + error.message);
    }
    return false;
  }
}

function cleanInitialTitle(raw) {
  let s = String(raw || '');
  const reqIdx = s.indexOf('## My request:');
  if (reqIdx >= 0) s = s.slice(reqIdx + '## My request:'.length);
  return s.replace(/\s+/g, ' ').trim().slice(0, 60);
}

// Live title sync: mirror Codex thread renames (state_5.sqlite threads.name)
// into bound Antigravity conversations via ConversationService/UpdateConversation.
async function syncTitlesToAntigravity(agy, dsh, state) {
  if (Date.now() - lastTitleSyncAt < 20000) return false;
  lastTitleSyncAt = Date.now();
  try {
    const hub = await activeHub();
    if (!hub) return false;
    const codexDbPath = dsh.codexStateDb || path.join(process.env.USERPROFILE || '', '.codex', 'state_5.sqlite');
    if (!fs.existsSync(codexDbPath)) return false;

    const tidByAg = new Map();
    for (const b of [...(agy.bindings || []), ...(dsh.bindings || [])]) {
      if (b?.threadId && b?.antigravityConversationId) tidByAg.set(b.antigravityConversationId, b.threadId);
    }
    if (!tidByAg.size) return false;

    const {DatabaseSync} = await import('node:sqlite');
    const nameByTid = new Map();
    const cdb = new DatabaseSync(codexDbPath, {readOnly: true, timeout: 3000});
    try {
      for (const r of cdb.prepare("SELECT id, name FROM threads WHERE name IS NOT NULL AND trim(name) != ''").all()) {
        nameByTid.set(r.id, String(r.name).trim());
      }
    } finally { cdb.close(); }

    const convs = await listAllConversations(hub, false);
    state.syncedTitles = state.syncedTitles && typeof state.syncedTitles === 'object' ? state.syncedTitles : {};
    let changed = false;

    for (const c of convs) {
      const tid = tidByAg.get(c.id);
      if (!tid) continue;
      const codexName = nameByTid.get(tid);
      if (!codexName) continue;
      const agTitle = String(c.annotations?.title || '').trim();
      if (agTitle === codexName) {
        if (state.syncedTitles[c.id] !== codexName) {
          state.syncedTitles[c.id] = codexName;
          changed = true;
        }
        continue;
      }
      const isRawPlaceholder = !agTitle || agTitle.startsWith('# Files mentioned by') || agTitle.startsWith('[DSH] session-');
      if (!isRawPlaceholder && state.syncedTitles[c.id] === codexName) {
        // Already synced this Codex name earlier; respect any subsequent manual rename in Antigravity.
        continue;
      }
      const res = await jsonPost(hub, '/product.v1.ConversationService/UpdateConversation', {
        conversationId: c.id,
        annotations: {title: codexName},
        updateMask: {paths: ['annotations.title']},
      }, 'x-antigravity-csrf-token');
      if (res.status === 200) {
        state.syncedTitles[c.id] = codexName;
        changed = true;
        log(`title-sync ag=${c.id.slice(0, 8)} "${agTitle.slice(0, 30)}" -> "${codexName}"`);
      }
    }
    if (changed) writeJson(stateFile, state);
    return changed;
  } catch (error) {
    const key = 'title-sync:' + error.message;
    const last = errorLoggedAt.get(key) || 0;
    if (Date.now() - last > 300000) {
      errorLoggedAt.set(key, Date.now());
      log('title-sync error ' + error.message);
    }
    return false;
  }
}

function normWinPath(p) {
  return String(p || '').replace(/^\\\\\?\\/, '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

function loadActiveAntigravityProjects() {
  const projectsDir = path.join(process.env.USERPROFILE || '', '.gemini', 'config', 'projects');
  if (!fs.existsSync(projectsDir)) return [];
  let activeOrder = [];
  try {
    const storagePath = path.join(process.env.APPDATA || '', 'Antigravity', 'app_storage.json');
    const storage = readJson(storagePath, {});
    activeOrder = JSON.parse(storage.projectsOrder || '[]');
  } catch {}
  const activeSet = new Set(Array.isArray(activeOrder) ? activeOrder : []);
  const list = [];
  for (const f of fs.readdirSync(projectsDir).filter(x => x.endsWith('.json'))) {
    const pj = readJson(path.join(projectsDir, f), null);
    if (!pj || pj.archived || pj.sidecar) continue;
    const id = pj.id || f.replace(/\.json$/, '');
    const folders = (pj.projectResources?.resources || [])
      .map(r => decodeURIComponent(String(r.folderUri || '').replace(/^file:\/\/\//i, '')).replace(/\//g, '\\'))
      .filter(Boolean);
    if (!folders.length) continue;
    list.push({id, name: pj.name || id, folders, active: activeSet.has(id)});
  }
  return list;
}

function matchAntigravityProject(cwd, projects) {
  const target = normWinPath(cwd);
  if (!target) return null;
  let best = null;
  for (const p of projects) {
    for (const folder of p.folders) {
      const nf = normWinPath(folder);
      if (!nf) continue;
      if (target === nf || target.startsWith(nf + '\\')) {
        const score = (p.active ? 10000 : 0) + nf.length;
        if (!best || score > best.score) best = {project: p, score};
      }
    }
  }
  return best?.project || null;
}

// Reverse discovery: when a new chat is created in DSH or Codex (since autoCreateSince),
// automatically create its matching Antigravity conversation in the corresponding project,
// backfill its messages, and register the 3-way binding so future messages sync live.
async function discoverDshToAntigravity(agy, dsh, state) {
  if (Date.now() - lastReverseDiscoveryAt < 15000) return false;
  lastReverseDiscoveryAt = Date.now();
  try {
    const hub = await activeHub();
    if (!hub) return false;
    const cutoff = Number.isFinite(state.autoCreateSince) ? state.autoCreateSince : state.since;
    const projects = loadActiveAntigravityProjects();
    if (!projects.length) return false;

    const boundThreads = new Set([
      ...(agy.bindings || []).map(b => b.threadId),
      ...((readJson(projectMapFile, []) || []).map(m => m.threadId)),
    ].filter(Boolean));
    const candidates = (dsh.bindings || []).filter(b =>
      b?.threadId && b?.sessionId && !b.archived && !b.antigravityConversationId && !boundThreads.has(b.threadId)
    );
    if (!candidates.length) return false;

    const {DatabaseSync} = await import('node:sqlite');
    const codexDbPath = dsh.codexStateDb || path.join(process.env.USERPROFILE || '', '.codex', 'state_5.sqlite');
    let threadMeta = new Map();
    if (fs.existsSync(codexDbPath)) {
      const cdb = new DatabaseSync(codexDbPath, {readOnly: true, timeout: 3000});
      try {
        for (const r of cdb.prepare('SELECT id, name, title, cwd, created_at, archived FROM threads').all()) {
          threadMeta.set(r.id, r);
        }
      } finally { cdb.close(); }
    }

    const call = localDshClient(dsh, () => fs.readFileSync(dsh.dshTokenFile, 'utf8').trim());
    const profileDir = agy.antigravityProfile || path.join(process.env.USERPROFILE || '', '.gemini', 'antigravity');
    let createdAny = false;

    for (const b of candidates) {
      const meta = threadMeta.get(b.threadId);
      if (meta?.archived) continue;
      const createdMs = meta?.created_at ? meta.created_at * 1000 : 0;
      if (createdMs && createdMs < cutoff) continue;

      let view;
      try { view = await call('/snapshot?sessionId=' + encodeURIComponent(b.sessionId)); }
      catch { continue; }
      const rawMsgs = (view?.messages || []).filter(m => ['user', 'assistant'].includes(m.role) && String(m.text || '').trim());
      if (!rawMsgs.length || view?.agentStatus === 'running') continue;

      const latestMsgTime = Math.max(...rawMsgs.map(m => Number.isFinite(m.time) ? m.time : 0), createdMs);
      if (latestMsgTime < cutoff) continue;

      const cwd = String(meta?.cwd || view?.header?.cwd || '').replace(/^\\\\\?\\/, '');
      const lowCwd = normWinPath(cwd);
      const extraSkip = String(process.env.AGY_SYNC_SKIP_DIRS || '').split(';').map(s => s.trim().toLowerCase()).filter(Boolean);
      if (!lowCwd || lowCwd.endsWith('\\test') || extraSkip.some(seg => lowCwd.includes(seg))) continue;

      const fallbackMsg = rawMsgs.find(m => {
        const t = String(m.text || '').trim();
        return t && !t.startsWith('# AGENTS.md') && !t.startsWith('# Files mentioned by');
      })?.text || '';
      const rawTitle = cleanInitialTitle(meta?.name || meta?.title || view?.header?.title || '') || cleanInitialTitle(fallbackMsg) || ('Codex 对话 ' + b.threadId.slice(0, 8));
      const title = rawTitle;
      if (!title || NOISE_TITLES.has(title) || title.startsWith('Guardian review')) continue;

      const matchedProject = matchAntigravityProject(cwd, projects);
      if (!matchedProject) continue;

      const createRes = await jsonPost(hub, '/product.v1.ConversationService/CreateConversation', {
        projectId: matchedProject.id,
        title,
      }, 'x-antigravity-csrf-token');
      if (createRes.status !== 200) {
        log(`discover dsh->ag FAIL ${b.threadId.slice(0, 8)} HTTP ${createRes.status}`);
        continue;
      }
      const convId = JSON.parse(createRes.text || '{}')?.conversation?.id;
      if (!convId) continue;

      const dbPath = path.join(profileDir, 'conversations', convId + '.db');
      for (let i = 0; i < 30 && !fs.existsSync(dbPath); i++) {
        await new Promise(r => setTimeout(r, 100));
      }
      if (!fs.existsSync(dbPath)) {
        log(`discover dsh->ag db missing ${convId.slice(0, 8)}`);
        continue;
      }

      await jsonPost(hub, '/product.v1.ConversationService/UpdateConversation', {
        conversationId: convId,
        annotations: {title},
        updateMask: {paths: ['annotations.title']},
      }, 'x-antigravity-csrf-token').catch(() => {});

      const baseTime = Date.now() - rawMsgs.length * 1000;
      const messages = rawMsgs.map((m, idx) => ({
        id: String(m.id || `msg-${idx}`),
        role: m.role,
        text: String(m.text),
        time: Number.isSafeInteger(m.time) && m.time > 0 ? m.time : baseTime + idx * 1000,
      }));
      let appended = 0;
      try {
        appended = appendOfflineAntigravityHistory(dbPath, convId, b.threadId, messages, {workspaceRoot: cwd});
      } catch (e) {
        log(`discover dsh->ag backfill err ${convId.slice(0, 8)} ${e.message}`);
      }

      // Persist binding into BOTH config-v3.json and CodexAntigravitySync/data/config.json
      const freshDsh = readJson(dshConfigFile, null);
      const freshAgy = readJson(agyConfigFile, null);
      if (freshDsh?.bindings) {
        const row = freshDsh.bindings.find(x => x.threadId === b.threadId);
        if (row && !row.antigravityConversationId) {
          row.antigravityConversationId = convId;
          writeJson(dshConfigFile, freshDsh);
        }
      }
      if (freshAgy?.bindings && !freshAgy.bindings.some(x => x.threadId === b.threadId)) {
        freshAgy.bindings.push({
          threadId: b.threadId,
          sessionId: 'antigravity:' + convId,
          origin: b.origin || 'dsh',
          sourceFile: b.sourceFile || '',
          ledgerFile: path.join(path.dirname(agyConfigFile), 'ledgers', b.threadId + '.json'),
          antigravityConversationId: convId,
        });
        writeJson(agyConfigFile, freshAgy);
      }
      b.antigravityConversationId = convId;
      agy.bindings.push({threadId: b.threadId, antigravityConversationId: convId});
      boundThreads.add(b.threadId);
      createdAny = true;
      log(`discovered dsh->ag ${b.threadId.slice(0, 8)} -> ${convId.slice(0, 8)} [${matchedProject.name}] msgs=${appended}/${messages.length}`);
    }
    return createdAny;
  } catch (error) {
    const key = 'rev-discover:' + error.message;
    const last = errorLoggedAt.get(key) || 0;
    if (Date.now() - last > 300000) {
      errorLoggedAt.set(key, Date.now());
      log('discover dsh->ag error ' + error.message);
    }
    return false;
  }
}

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
    const convs = await listAllConversations(hub, false);
    const mapping = readJson(projectMapFile, []);
    const known = new Set([
      ...(agy.bindings || []).map(b => b.antigravityConversationId),
      ...(dsh.bindings || []).map(b => b.antigravityConversationId),
      ...mapping.map(m => m.conversationId),
    ].filter(Boolean));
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
    const key = 'discover:err:' + error.message;
    const last = errorLoggedAt.get(key) || 0;
    if (Date.now() - last > 300000) {
      errorLoggedAt.set(key, Date.now());
      log('discover error ' + error.message);
    }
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
    if (!Number.isFinite(state.autoCreateSince)) {
      state.autoCreateSince = state.since;
      writeJson(stateFile, state);
    }
    let reverseCreated = false;
    if (running) {
      await discoverProjects(agy, dsh);
      await syncTitlesToAntigravity(agy, dsh, state);
    }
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
    if (running && dshToAgAllowed) {
      reverseCreated = await discoverDshToAntigravity(agy, dsh, state);
      if (reverseCreated) {
        state.pendingReload = true;
        writeJson(stateFile, state);
      }
    }
    await syncCutoffHandoffs(agy, dsh, state, dshToAgAllowed);
  const dshByThread = new Map((dsh.bindings || []).map(b => [b.threadId, b]));
  const projectMappings = readJson(path.join(path.dirname(dshConfigFile), 'antigravity-project-chats.json'), []);
  const pairs = [];
  for (const binding of agy.bindings || []) {
    const conv = binding?.antigravityConversationId;
    const thread = binding?.threadId;
    if (!conv || !thread) continue;
    const dshBinding = dshByThread.get(thread);
    if (!dshBinding || dshBinding.archived) continue;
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
          // Codex -> Antigravity: DSH mirrors Codex messages as shared-chat-*
          // imports. Skip our own AG-origin ids (source "antigravity:<conv>"),
          // forward the rest (Codex-origin) with a global boundary and a text
          // dedupe so old history is never replayed twice.
          const history = readAntigravityHistory(db, conv);
          const agOrigin = new Set(history.filter(m => !m.imported)
            .map(m => 'shared-chat-' + hash('antigravity:' + conv + '\0' + m.id)));
          const textSig = new Set(history.map(m => m.role + '\0' + String(m.text || '').trim().replace(/\s+/g, ' ')));
          const fromCodex = (view.messages || []).filter(m => {
            if (typeof m.id !== 'string' || !m.id.startsWith('shared-chat-') || agOrigin.has(m.id)) return false;
            if (!['user', 'assistant'].includes(m.role) || !String(m.text || '').trim()) return false;
            if ((m.time ?? 0) < state.since) return false;
            return !textSig.has(m.role + '\0' + String(m.text).trim().replace(/\s+/g, ' '));
          }).map(m => ({id: m.id, role: m.role, text: m.text, time: m.time}));
          if (fromCodex.length) {
            const appended = appendOfflineAntigravityHistory(db, conv, thread, fromCodex);
            if (appended) {
              const entry = state.conversations[conv] || {last: 0};
              entry.last = Math.max(entry.last || 0, ...fromCodex.map(m => m.time));
              state.conversations[conv] = entry;
              changed = true;
              appendedAny = true;
              log(`codex-to-ag=${appended} conv=${conv.slice(0, 8)}`);
            }
          }
        }
      } catch (error) {
        const isOffline = /fetch failed|ECONNREFUSED|timeout|aborted/i.test(String(error?.message || ''));
        const key = isOffline ? 'dsh-offline' : conv;
        const last = errorLoggedAt.get(key) || 0;
        if (Date.now() - last > 300000) {
          errorLoggedAt.set(key, Date.now());
          log(isOffline ? `dsh offline: ${error.message}` : `err conv=${String(conv).slice(0, 8)} ${error.message}`);
        }
        if (isOffline) break;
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Seed the boundary so older DSH history is never replayed into Antigravity.
  if (!fs.existsSync(stateFile)) writeJson(stateFile, {since: Date.now(), conversations: {}});
  log('started, boundary=' + new Date(readJson(stateFile, {}).since).toISOString());
  setInterval(() => void tick(), 5000);
  void tick();
}
