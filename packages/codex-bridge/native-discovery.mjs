import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {atomicJson, readJson} from '../dsh-plugin/src/state.mjs';
import {loadSettings} from '../dsh-plugin/src/settings.mjs';

const AUTO_BIND_SOURCES = new Set(['cli', 'vscode', 'app-server', 'desktop']);

// Mirrors Codex projects/workspaces into DSH without launching Codex through a
// bridge. The old proxy-v3 discovery sweep only ran while Codex was wrapped;
// native-start Codex never triggers it, so new chats and their project
// workspaces stopped appearing. This sweep runs inside native-forward.
export async function discoverProjects(configFile, config) {
  try {
    if (!config.codexStateDb || !config.dshUrl || !config.dshTokenFile) return null;
    const settings = loadSettings(configFile, config);
    if (!settings.enabled || !settings.autoBind) return null;
    if (config.pluginControlFile && readJson(config.pluginControlFile, {enabled: true}).enabled === false) return null;
    const token = fs.readFileSync(config.dshTokenFile, 'utf8').trim();
    const call = async (route, body = {}) => {
      const response = await fetch(config.dshUrl + route, {
        method: 'POST',
        headers: {authorization: 'Bearer ' + token, 'content-type': 'application/json'},
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8000),
      });
      const value = await response.json();
      if (!response.ok) throw Error(value.error ?? 'DSH_HTTP_' + response.status);
      return value;
    };
    let rows;
    const db = new DatabaseSync(config.codexStateDb, {readOnly: true});
    try {
      rows = db.prepare('select id, archived, rollout_path, cwd, coalesce(name, title) as title, source from threads').all();
    } finally {
      db.close();
    }
    if (!Array.isArray(config.bindings)) config.bindings = [];
    const byThread = new Map(config.bindings.map(binding => [binding.threadId, binding]));
    let added = 0;
    let archived = 0;
    for (const row of rows) {
      if (!row.id || !row.cwd) continue;
      const existing = byThread.get(row.id);
      if (!existing) {
        if (row.archived || !AUTO_BIND_SOURCES.has(row.source) || !row.rollout_path || !fs.existsSync(row.rollout_path)) continue;
        const result = await call('/ensure', {threadId: row.id, cwd: row.cwd, title: row.title ?? ''});
        if (!result?.sessionId) continue;
        const binding = {threadId: row.id, sessionId: result.sessionId, title: row.title ?? '', origin: 'codex', archived: false, registered: true};
        config.bindings.push(binding);
        byThread.set(row.id, binding);
        added++;
      } else if (settings.archiveMirror && Boolean(row.archived) !== Boolean(existing.archived)) {
        await call(row.archived ? '/archive' : '/unarchive', {sessionId: existing.sessionId});
        existing.archived = !!row.archived;
        archived++;
      }
    }
    if (added || archived) atomicJson(configFile, config);
    let moved = 0;
    if (added || archived || Date.now() - (discoverProjects.lastOrganize ?? 0) > 300000) {
      const organized = await call('/organize-projects', {});
      moved = organized?.moved ?? 0;
      discoverProjects.lastOrganize = Date.now();
    }
    return {added, archived, moved};
  } catch (error) {
    return {error: error.message};
  }
}
