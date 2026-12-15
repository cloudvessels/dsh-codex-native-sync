import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {appendOfflineAntigravityHistory} from '../packages/codex-bridge/antigravity-history.mjs';
import {readInjected, readJson, atomicJson} from '../packages/codex-bridge/history.mjs';
import {fixture, write} from './support.mjs';
import {Client} from './rpc-client.mjs';

test('Antigravity local text reaches the open Codex timeline and survives a bridge restart', {
  skip: !process.env.CODEX_TEST_CLI,
}, async t => {
  const f = fixture(t);
  const home = path.join(f.dir, 'codex');
  const antigravityProfile = path.join(f.dir, 'antigravity');
  const conversationId = randomUUID();
  const database = path.join(antigravityProfile, 'conversations', conversationId + '.db');
  fs.mkdirSync(path.dirname(database), {recursive: true});
  const source = new DatabaseSync(database);
  f.cleanups.push(() => source.close());
  source.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE trajectory_meta(trajectory_id TEXT PRIMARY KEY, cascade_id TEXT, trajectory_type INTEGER);
    CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, has_subtrajectory INTEGER,
      metadata BLOB, step_payload BLOB, step_format INTEGER);
  `);
  source.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 4)').run('fixture-trajectory', conversationId);

  const exported = {id: 'old', role: 'user', text: 'Previously imported Codex text', time: Date.now()};
  appendOfflineAntigravityHistory(database, conversationId, 'fixture-source', [exported]);

  function addNative(messages) {
    const firstNew = source.prepare('SELECT MAX(idx) + 1 AS idx FROM steps').get().idx;
    appendOfflineAntigravityHistory(database, conversationId, 'synthetic-native', messages);
    for (const row of source.prepare('SELECT idx, step_payload FROM steps WHERE idx >= ?').all(firstNew)) {
      const payload = Buffer.from(row.step_payload);
      const prefix = payload.indexOf('codex-sync-');
      assert(prefix >= 0);
      // Keep the stored field length and role payload unchanged while making the fixture local-origin.
      payload.write('test-local-', prefix, 'ascii');
      source.prepare('UPDATE steps SET step_payload = ? WHERE idx = ?').run(payload, row.idx);
    }
  }

  const modelRequests = [];
  let dshRequests = 0;
  const server = http.createServer(async (req, res) => {
    if (req.url.startsWith('/v1/')) {
      let body = '';
      for await (const chunk of req) body += chunk;
      modelRequests.push(JSON.parse(body));
      res.writeHead(400, {'content-type': 'application/json'});
      res.end('{"error":{"message":"Local fixture does not generate"}}');
    } else {
      dshRequests++;
      req.resume();
      res.writeHead(503, {'content-type': 'application/json'});
      res.end('{}');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  f.cleanups.push(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = 'http://127.0.0.1:' + server.address().port;
  write(path.join(home, 'config.toml'), `model="gpt-5.1"
model_provider="no_inference"
[model_providers.no_inference]
name="Local fixture"
base_url="${base}/v1"
wire_api="responses"
requires_openai_auth=false
supports_websockets=false
`);

  let client = new Client(process.env.CODEX_TEST_CLI, ['app-server'], {CODEX_HOME: home});
  f.cleanups.push(() => client?.close());
  await client.initialize();
  const {thread} = await client.request('thread/start', {cwd: f.dir, historyMode: 'paginated', ephemeral: false});
  await client.request('thread/inject_items', {threadId: thread.id, items: [
    {type: 'message', role: 'user', id: 'fixture_initial_user', content: [{type: 'input_text', text: 'Fixture chat seed'}]},
  ]});
  await client.close();

  const configFile = path.join(f.dir, 'bridge.json');
  const ledgerFile = path.join(f.dir, 'ledger.json');
  const tokenFile = path.join(f.dir, 'token');
  write(tokenFile, 'fixture');
  atomicJson(configFile, {
    nativeCli: process.env.CODEX_TEST_CLI, codexStateDb: path.join(home, 'state_5.sqlite'),
    statusFile: path.join(f.dir, 'status.json'), dshUrl: base, dshTokenFile: tokenFile, antigravityProfile,
    antigravityOnly: true,
    bindings: [{threadId: thread.id, sessionId: 'fixture-dsh', sourceFile: thread.path, ledgerFile,
      antigravityConversationId: conversationId}],
    autoBind: false, reverseBind: false, archiveMirror: false, reconcileMs: 60, debounceMs: 15,
  });

  const proxy = fileURLToPath(new URL('../packages/codex-bridge/proxy-v3.mjs', import.meta.url));
  const runtimeSource = process.env.ANTIGRAVITY_TEST_RUNTIME;
  const launcher = runtimeSource ? path.join(f.dir, 'Codex-DSH-Runtime.exe') : null;
  if (launcher) {
    fs.copyFileSync(runtimeSource, launcher);
    write(path.join(f.dir, 'native.path'), process.env.CODEX_TEST_CLI);
    atomicJson(path.join(f.dir, 'runtime.json'), {
      node: process.execPath, home, config: configFile, proxy, nativeCli: process.env.CODEX_TEST_CLI,
      preflight: fileURLToPath(new URL('../packages/codex-bridge/src/runtime-preflight.mjs', import.meta.url)),
      antigravityOnly: true,
    });
  }
  async function openBridge() {
    client = new Client(launcher ?? process.execPath, launcher
      ? ['app-server', '--analytics-default-enabled']
      : [proxy, 'app-server'], {CODEX_HOME: home, DSH_BRIDGE_CONFIG: configFile});
    await client.initialize();
    if (launcher) assert.equal(readJson(path.join(f.dir, 'last-launch.json')).mode, 'bridge');
    await client.request('thread/resume', {threadId: thread.id});
  }

  const delivered = new Set();
  const user = {id: 'u1', role: 'user', text: 'User text from Antigravity', time: Date.now()};
  const assistant = {id: 'a1', role: 'assistant', text: 'Assistant text from Antigravity', time: Date.now()};
  await openBridge();
  client.lines.on('line', line => {
    const event = JSON.parse(line);
    if (event.method === 'item/completed') delivered.add(event.params.item.id);
  });
  addNative([user, assistant]);
  const deadline = Date.now() + 10000;
  while (delivered.size < 2 && Date.now() < deadline) await delay(35);
  assert.equal(delivered.size, 2, client.stderr);

  async function verifyHistory() {
    const options = {threadId: thread.id, limit: 20};
    const timeline = JSON.stringify(await client.request('thread/timeline/list', options));
    const turns = JSON.stringify(await client.request('thread/turns/list', {...options, itemsView: 'full'}));
    for (const page of [timeline, turns]) {
      for (const message of [user, assistant]) assert.equal(page.split(message.text).length - 1, 1);
      assert(!page.includes(exported.text));
    }
    const messages = readJson(ledgerFile).batches.flatMap(batch => batch.messages);
    assert.deepEqual(messages.map(message => [message.role, message.text]), [user, assistant].map(m => [m.role, m.text]));
    assert.equal((await readInjected(thread.path, new Set(messages.map(message => message.id)))).size, 2);
  }

  await verifyHistory();
  await client.close();
  await openBridge();
  await delay(250);
  await verifyHistory();
  assert.equal(modelRequests.length, 0, 'Sync must not start a model request');
  assert.equal(dshRequests, 0, 'Antigravity-only mode must leave DSH to its existing process');

  // An intentional later user turn should receive the persisted messages as context.
  await client.request('turn/start', {threadId: thread.id, input: [
    {type: 'text', text: 'Check the existing context', text_elements: []},
  ]});
  const contextDeadline = Date.now() + 10000;
  while (!modelRequests.length && Date.now() < contextDeadline) await delay(35);
  assert(modelRequests.length > 0, 'Expected the deliberate turn to reach the isolated model endpoint');
  const modelInput = modelRequests[0].input;
  assert(modelInput.some(item => item.role === 'user' && JSON.stringify(item.content).includes(user.text)));
  assert(modelInput.some(item => item.role === 'assistant' && JSON.stringify(item.content).includes(assistant.text)));
  assert(!JSON.stringify(modelInput).includes(exported.text));
});
