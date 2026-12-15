import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {hash, readJson} from './history.mjs';
import {localDshClient, pushPublicText} from './forward-sync.mjs';
import {loadSettings} from '../dsh-plugin/src/settings.mjs';

export const transcriptFormat = 'gemini-task-transcript-v1';
const maxFileBytes = 24 * 1024 * 1024;

export function parseGeminiTranscript(value) {
  if (value?.format !== transcriptFormat || typeof value.conversationId !== 'string' ||
      !value.conversationId.trim() || value.conversationId.length > 512 ||
      !Array.isArray(value.messages) || value.messages.length === 0) throw Error('INVALID_GEMINI_TRANSCRIPT');
  const seen = new Set();
  const messages = value.messages.map(message => {
    const {id, role, text} = message ?? {};
    if (typeof id !== 'string' || !id.trim() || id.length > 512 || seen.has(id) ||
        !['user', 'assistant', 'model'].includes(role) || typeof text !== 'string' || !text.trim() || text.length > 100000) {
      throw Error('INVALID_GEMINI_MESSAGE');
    }
    seen.add(id);
    return {id, role: role === 'model' ? 'assistant' : role, text};
  });
  return {source: 'gemini:' + hash(value.conversationId), messages};
}

export async function importGeminiTranscript({value, sessionId, dsh, enabled}) {
  const {source, messages} = parseGeminiTranscript(value);
  const receipt = (message, existing) => {
    const stored = existing.get('shared-chat-' + hash(source + '\0' + message.id));
    if (!stored) return false;
    if (stored.role !== message.role || stored.text !== message.text) throw Error('DSH_FORWARD_MESSAGE_CHANGED');
    return true;
  };
  return pushPublicText({source, pending: messages, sessionId, dsh, receipt, enabled});
}

async function main() {
  const [mode, configPath, sessionId, file, flag, ...extra] = process.argv.slice(2);
  if (!['import', 'export'].includes(mode) || !configPath || !sessionId || !file || extra.length ||
      (flag && (mode !== 'import' || flag !== '--apply'))) {
    throw Error('Usage: node gemini-transfer.mjs <import|export> <bridge-config.json> <DSH-session-id> <file.json> [--apply]');
  }
  const configFile = path.resolve(configPath);
  let transcript;
  if (mode === 'import') {
    if (fs.statSync(file).size > maxFileBytes) throw Error('GEMINI_TRANSCRIPT_TOO_LARGE');
    transcript = readJson(file, null);
    const parsed = parseGeminiTranscript(transcript);
    if (!flag) { console.log(JSON.stringify({mode: 'preview', messages: parsed.messages.length})); return; }
  }
  const config = readJson(configFile, null);
  if (!config || !Array.isArray(config.bindings)) throw Error('INVALID_BRIDGE_CONFIG');
  if (!config.bindings.some(binding => binding.sessionId === sessionId && !binding.archived)) throw Error('DSH_BINDING_REQUIRED');
  const dsh = localDshClient(config, () => fs.readFileSync(config.dshTokenFile, 'utf8').trim());
  const enabled = () => loadSettings(configFile, config).enabled &&
    !(config.pluginControlFile && readJson(config.pluginControlFile, {}).enabled === false);
  if (mode === 'import') {
    if (!enabled()) throw Error('SYNC_PAUSED');
    const result = await importGeminiTranscript({value: transcript, sessionId, dsh, enabled});
    console.log(JSON.stringify(result));
    if (result.conflicts || result.deferred) process.exitCode = 1;
  } else {
    const view = await dsh('/snapshot?sessionId=' + encodeURIComponent(sessionId));
    if (view.targetSessionId !== sessionId || !Array.isArray(view.messages)) throw Error('DSH_BINDING_MISMATCH');
    const messages = view.messages.filter(m => !m.operation && ['user', 'assistant'].includes(m.role) &&
      typeof m.text === 'string' && m.text.trim()).map(({role, text}) => ({role, text}));
    fs.writeFileSync(file, JSON.stringify({format: 'gemini-task-handoff-v1', messages}, null, 2), {flag: 'wx'});
    console.log(JSON.stringify({mode, messages: messages.length}));
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
