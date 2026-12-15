import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {atomicJson, readJson, registerBridgeOwner} from '../dsh-plugin/src/state.mjs';
import {loadSettings} from '../dsh-plugin/src/settings.mjs';
import {localDshClient, pushPublicText} from './forward-sync.mjs';
import {resolveRollout} from './rollout-source.mjs';
import {TextOutbox} from './text-sync.mjs';
import {discoverProjects} from './native-discovery.mjs';

const [file, option, ...extra] = process.argv.slice(2);
if (!file || extra.length || (option && option !== '--watch')) {
  throw Error('Usage: node native-forward.mjs <bridge-config.json> [--watch]');
}
const configFile = path.resolve(file);
const dataDir = path.dirname(configFile);
const statusFile = path.join(dataDir, 'native-forward-status.json');
let stopped = false;
process.once('SIGINT', () => { stopped = true; });
process.once('SIGTERM', () => { stopped = true; });

async function scan() {
  const config = readJson(configFile, null);
  if (!Array.isArray(config?.bindings) || !config.codexStateDb) throw Error('INVALID_BRIDGE_CONFIG');
  const enabled = () => !stopped && loadSettings(configFile, config).enabled &&
    !(config.pluginControlFile && readJson(config.pluginControlFile, {}).enabled === false);
  const status = {mode: 'native-forward', pid: process.pid, appended: 0, verified: 0, paused: !enabled(), bindings: []};
  if (status.paused) return status;
  // Native-start Codex never runs the old proxy discovery sweep, so new chats
  // and their project workspaces are mirrored here instead.
  await discoverProjects(configFile, config);
  const call = localDshClient(config, () => fs.readFileSync(config.dshTokenFile, 'utf8').trim());
  const registered = await call('/bindings');
  const db = new DatabaseSync(config.codexStateDb, {readOnly: true});
  let rows;
  try { rows = new Map(db.prepare('SELECT id, rollout_path, archived FROM threads').all().map(row => [row.id, row])); }
  finally { db.close(); }
  for (const binding of config.bindings) {
    if (!enabled()) break;
    const {threadId, sessionId} = binding;
    const row = rows.get(threadId);
    if (row?.archived || binding.archived || threadId === config.legacyForwardThreadId) continue;
    const item = {threadId, sessionId};
    status.bindings.push(item);
    try {
      if (registered[threadId] !== sessionId) throw Error('DSH_BINDING_MISMATCH');
      const source = row?.rollout_path;
      if (!resolveRollout(source)) throw Error('CODEX_ROLLOUT_MISSING');
      if (!/^[a-f\d-]{36}$/i.test(threadId)) throw Error('INVALID_THREAD_ID');
      const box = new TextOutbox(path.join(dataDir, 'native-forward', threadId + '.json'), threadId);
      await box.scan(source);
      const result = await pushPublicText({pending: box.data.pending, receipt: box.receipted.bind(box), forget: box.forget.bind(box),
        source: 'codex:' + threadId, sessionId, dsh: call, enabled});
      Object.assign(item, result, {pending: box.data.pending.length});
      status.appended += result.appended;
      status.verified += result.verified;
    } catch (error) {
      item.error = error.message;
    }
  }
  return status;
}

let totalAppended = 0;
do {
  let status;
  let release;
  try {
    if (fs.existsSync(path.join(dataDir, '..', '.updates', 'apply.migration.lock'))) throw Error('UPDATE_IN_PROGRESS');
    release = registerBridgeOwner(configFile, 'forward');
    status = await scan();
  }
  catch (error) { status = {mode: 'native-forward', pid: process.pid, error: error.message}; }
  finally { release?.(); }
  totalAppended += status.appended ?? 0;
  atomicJson(statusFile, {...status, totalAppended, at: new Date().toISOString()});
  console.log(JSON.stringify({mode: status.mode, appended: status.appended, verified: status.verified,
    bindings: status.bindings?.length, errors: status.bindings?.filter(item => item.error).length, error: status.error}));
  if (!option) { if (status.error || status.bindings?.some(item => item.error)) process.exitCode = 1; break; }
  if (!stopped) await delay(10000);
} while (!stopped);
