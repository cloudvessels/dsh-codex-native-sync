import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {Ledger, atomicJson, readJson, responseItem, notifications, mergeTurns, mergeTimelinePage, pageRows, readInjected, PREFIX, codexId} from './history.mjs';
import {REVISION, incomingMessages, persistBinding, TextOutbox} from './text-sync.mjs';
import {OperationOutbox} from './operation-sync.mjs';
import {TurnCache} from './turn-cache.mjs';
import {loadSettings} from '../dsh-plugin/src/settings.mjs';
import {registerBridgeOwner} from '../dsh-plugin/src/state.mjs';
import {resolveNativeCli} from './src/native-cli.mjs';
import {resolveRollout} from './rollout-source.mjs';
import {ensureSidebarIndex} from './sidebar-index.mjs';
import {pushPublicText} from './forward-sync.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const configFile = process.env.DSH_BRIDGE_CONFIG ?? path.join(root, 'config-v3.json');
const args = process.argv.slice(2);
const serverMode = args.includes('app-server') && !args.some(x => ['generate-ts', 'generate-json-schema', 'daemon', 'proxy', '--help'].includes(x));
if(serverMode){const release=registerBridgeOwner(configFile);process.once('exit',release);}
const config = readJson(configFile);
if (!config?.nativeCli || !Array.isArray(config.bindings)) throw Error('INVALID_BRIDGE_CONFIG');
const antigravityOnly = config.antigravityOnly === true;

// Never rewrite a live rollout on startup. The preflight refuses legacy oversized IDs.

const nativeHint=path.basename(config.nativeCli).toLowerCase()==='codex.exe'?(process.env.DSH_SYNC_NATIVE_CLI??config.nativeCli):config.nativeCli;
const nativeCli=resolveNativeCli(nativeHint);
const child = spawn(nativeCli, args, {env: process.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true});
child.stderr.pipe(process.stderr);

if (!serverMode) {
  process.stdin.pipe(child.stdin);
  child.stdout.pipe(process.stdout);
  child.on('exit', code => process.exit(code ?? 1));
} else {
    const imported = new Map(); // dsh message id -> {role,text} for already-synced forward imports
  const states = config.bindings.map(b => ({
    threadId: b.threadId,
    sessionId: b.sessionId,
    identitySessionId: b.identitySessionId ?? b.sessionId,
    title: b.title ?? '',
    ledger: new Ledger(b.ledgerFile, b.threadId, b.sessionId),
    rolloutPath: b.sourceFile,
    loaded: false,
    active: false,
    uncertain: false,
    delivered: 0,
    lastError: null,
    lastSyncAt: null,
    origin: b.origin ?? 'codex',
    registered: b.registered !== false,
    archived: !!b.archived,
    lastPushError: null,
    antigravityConversationId: b.antigravityConversationId,
  }));
  const byThread = new Map(states.map(s => [s.threadId, s]));
  const bootstrapOnly=process.env.DSH_BRIDGE_BOOTSTRAP_ONLY==='1';
  const initialThreads=new Set(byThread.keys());
  const settings = () => loadSettings(configFile, config);
  const syncEnabled = () => settings().enabled && !(config.pluginControlFile && readJson(config.pluginControlFile, {enabled:true}).enabled === false);
  const registering = new Map();
  const draftCandidates = new Map();
  const reverseJobsFile = path.join(path.dirname(config.statusFile), 'reverse-jobs.json');
  const reverseJobs = readJson(reverseJobsFile, {});

  async function dsh(route, body = {}) {
    const token = fs.readFileSync(config.dshTokenFile, 'utf8').trim();
    const response = await fetch(config.dshUrl + route, {method: 'POST', headers: {authorization: 'Bearer ' + token, 'content-type': 'application/json'}, body: JSON.stringify(body), signal: AbortSignal.timeout(10000)});
    const value = await response.json();
    if (!response.ok) throw Error(value.error ?? 'DSH_HTTP_' + response.status);
    return value;
  }

  // Codex chats get their own DSH mirror; unrelated chats are never implicitly claimed.
  async function autoRegister(thread) {
    const tid=thread?.id;
    if(antigravityOnly||bootstrapOnly||!tid||!syncEnabled()||!settings().autoBind||thread.ephemeral||typeof thread.source==='object')return;
    // thread/start may describe a disposable draft. Discovery will register it
    // after a real message has materialized its durable native history.
    if(!resolveRollout(thread.path)){draftCandidates.set(tid,thread);return;}
    if(byThread.has(tid))return;
    if(registering.has(tid))return registering.get(tid);
    const operation=(async()=>{
      try {
        const result=await dsh('/ensure',{threadId:tid,cwd:thread.cwd,title:thread.name??thread.title});
        const ledgerDir=config.ledgerDir??path.join(root,'data','ledgers');
        const binding={threadId:tid,sessionId:result.sessionId,title:thread.name??thread.title??'',
          ledger:new Ledger(path.join(ledgerDir,tid+'.json'),tid,result.sessionId),
          rolloutPath:thread.path,loaded:true,active:thread.status?.type==='active',uncertain:false,
          delivered:0,lastError:null,lastPushError:null,lastSyncAt:null,origin:'codex',archived:false};
        persistBinding(configFile,binding);states.push(binding);byThread.set(tid,binding);draftCandidates.delete(tid);
        debug({state:'auto-bound',threadId:tid,sessionId:binding.sessionId});save();
      }catch(error){discoveryError=error.message;save();}
    })();
    registering.set(tid,operation);
    try{return await operation;}finally{registering.delete(tid);}
  }

  // The database is read-only. An archive hides the mirror without deleting history.
  let lastSweep=0,discoveryError=null;
  async function sweepArchive() {
    if(bootstrapOnly||!config.codexStateDb||Date.now()-lastSweep<(config.discoveryMs??60000))return;
    lastSweep=Date.now();
    let rows;
    try {
      const {DatabaseSync}=await import('node:sqlite');
      const db=new DatabaseSync(config.codexStateDb,{readOnly:true});
      try { rows=db.prepare('select id,archived,rollout_path,cwd,coalesce(name,title) as title,source from threads').all(); }
      finally { db.close(); }
    }catch(error){discoveryError='CODEX_DISCOVERY: '+error.message;save();return;}
    discoveryError=null;
    for(const row of rows){
      if(!syncEnabled())return;
      const b=byThread.get(row.id);
      if(antigravityOnly){
        if(b){b.archived=!!row.archived;b.rolloutPath=row.rollout_path??b.rolloutPath;}
        continue;
      }
      if(!b){
        if(!row.archived&&settings().autoBind&&['cli','vscode','app-server','desktop'].includes(row.source)&&row.rollout_path&&fs.existsSync(row.rollout_path))
          await autoRegister({id:row.id,path:row.rollout_path,cwd:row.cwd,title:row.title,source:row.source});
        continue;
      }
      if(row.rollout_path && row.rollout_path !== b.rolloutPath && fs.existsSync(row.rollout_path)) {
        b.rolloutPath=row.rollout_path;persistBinding(configFile,b);
      }
      if(!settings().archiveMirror||!!row.archived===!!b.archived)continue;
      try {
        await dsh(row.archived?'/archive':'/unarchive',{sessionId:b.sessionId});
        b.archived=!!row.archived;persistBinding(configFile,b);save();
      }catch(error){b.lastError='ARCHIVE: '+error.message;save();}
    }
  }

  const pending = new Map();
  const desktopPending = new Map();
  let serial = 0, initialized = false, closed = false, chain = Promise.resolve(), timer, watcher;
  let bootGraceUntil = 0;
  const debugFile = path.join(root, 'data', 'bridge-v2-debug.log');
  const TRACE = process.env.DSH_BRIDGE_TRACE === '1';
  const debug = entry => { try { fs.mkdirSync(path.dirname(debugFile),{recursive:true}); if (fs.existsSync(debugFile) && fs.statSync(debugFile).size > 4 * 1024 * 1024) fs.truncateSync(debugFile, 0); fs.appendFileSync(debugFile, new Date().toISOString() + ' ' + JSON.stringify(entry) + '\n'); } catch {} };
  child.stdin.on('error', () => {});
  process.stdout.on('error', () => {});
  let stdoutPassthrough = false;
  const stdoutQueue = [];
  const writeStdoutLine = raw => {
    if (stdoutPassthrough) stdoutQueue.push(raw);
    else try { process.stdout.write(raw); } catch {}
  };
  const flushStdoutQueue = () => {
    while (!stdoutPassthrough && stdoutQueue.length) {
      try { process.stdout.write(stdoutQueue.shift()); } catch {}
    }
  };
  let stdinPassthrough = false;
  const stdinQueue = [];
  const writeChildLine = raw => {
    if (closed || child.stdin.destroyed) return;
    if (stdinPassthrough) stdinQueue.push(raw);
    else try { child.stdin.write(raw); } catch {}
  };
  const flushStdinQueue = () => {
    while (!stdinPassthrough && stdinQueue.length) {
      if (closed || child.stdin.destroyed) { stdinQueue.length = 0; return; }
      try { child.stdin.write(stdinQueue.shift()); } catch {}
    }
  };
  const output = x => writeStdoutLine(JSON.stringify(x) + '\n');

  const state = () => ({
    version: 3,
    ...(antigravityOnly && {mode: 'antigravity-receive'}),
    bridgeRevision: REVISION,
    runtimeVersion: "0.2.0",
    recordedAt: new Date().toISOString(),
    syncSteps: settings().syncSteps,
    settings: settings(),
    discoveryError,
    pid: process.pid,
    backendPid: child.pid,
    initialized,
    bindings: states.map(s => ({
      threadId: s.threadId,
      sessionId: s.sessionId,
      title: s.title,
      origin: s.origin,
      archived: !!s.archived,
      lastPushError: s.lastPushError,
      lastOperationError:s.lastOperationError??null,
      ...(s.antigravityConversationId && {antigravityReceiveError: s.antigravityReceiveError ?? null}),
      loaded: s.loaded,
      active: s.active,
      committedMessages: s.ledger.committed().reduce((n, b) => n + b.messages.length, 0),
      pendingMessages: s.ledger.data.batches.filter(b => b.state !== 'committed').reduce((n, b) => n + b.messages.length, 0),
      deliveredThisProcess: s.delivered,
      lastSyncAt: s.lastSyncAt,
      lastError: s.lastError,
    })),
  });
  const save = () => atomicJson(process.env.DSH_BRIDGE_STATUS_FILE ?? config.statusFile, state());

  function request(method, params = {}) {
    if(['turn/start','turn/addUserMessage','turn/steer','review/start'].includes(method))return Promise.reject(Error('SYNC_CANNOT_START_MODEL_GENERATION'));
    if (closed) return Promise.reject(Error('BACKEND_CLOSED'));
    const id = 'dshbridge-internal-' + process.pid + '-' + (++serial);
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { pending.delete(id); reject(Error('OUTCOME_UNKNOWN: ' + method)); }, 20000);
      pending.set(id, {resolve, reject, timeout});
      writeChildLine(JSON.stringify({id, method, params}) + '\n');
    });
  }

  const nativeTurnsCache = new TurnCache();
  let internalHistoryActive=0;const internalHistoryQueue=[];
  async function historyRequest(params){
    if(internalHistoryActive<2)internalHistoryActive++;else await new Promise(resolve=>internalHistoryQueue.push(resolve));
    try{return await request('thread/turns/list',params);}
    finally{const next=internalHistoryQueue.shift();if(next)next();else internalHistoryActive--;}
  }
  async function allNativeTurns(binding, {light = false} = {}) {
    const fetchAll = async itemsView => {
      let rows = [], cursor = null;
      do {
        const p = await historyRequest({threadId: binding.threadId, limit: 100, sortDirection: 'asc', itemsView, ...(cursor ? {cursor} : {})});
        rows.push(...p.data);
        if (p.nextCursor === cursor && cursor) throw Error('NATIVE_CURSOR_STALLED');
        cursor = p.nextCursor;
        if (rows.length > 20000) throw Error('HISTORY_TOO_LARGE');
      } while (cursor);
      return rows;
    };
    if (light) return fetchAll('notLoaded');
    return nativeTurnsCache.get(binding.threadId, async () => {
      try { return await fetchAll('full'); }
      catch (error) {
        if (!String(error?.message || '').includes('OVERSIZED_INTERNAL_RESPONSE')) throw error;
        return fetchAll('notLoaded');
      }
    });
  }
  async function latestNativeTurnId(binding) {
    const p = await historyRequest({threadId: binding.threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded'});
    return p.data?.[0]?.id ?? null;
  }

  async function decorateRequest(x) {
    const p = x.params ?? {};
    const binding = byThread.get(p.threadId);
    if (!binding) return false;
    const committed = binding.ledger.committed();
    if (!committed.length) return false;
    if(x.method==='thread/timeline/list'){
      const page=await request(x.method,p);
      const native=await allNativeTurns(binding,{light:true});
      const lastItemInPage=new Map();
      for(const e of page.data??[])if(e.type==='item'&&e.item?.id)lastItemInPage.set(e.turnId,e.item.id);
      const interruptedEnds=new Map(native.filter(t=>t.status==='interrupted'||t.status==='failed').map(t=>[t.id,t.items?.at(-1)?.id??lastItemInPage.get(t.id)]));
      output({id:x.id,result:mergeTimelinePage(page,committed,new Set(native.map(t=>t.id)),interruptedEnds)});
      return true;
    }
    if (['thread/turns/list', 'thread/items/list', 'thread/items/read'].includes(x.method)) {
      const externalIds = new Set(binding.ledger.turns().map(t => t.id));
      if (p.turnId && !externalIds.has(p.turnId)) return false;
      const native = await allNativeTurns(binding);
      const turns = mergeTurns(native, binding.ledger.turns(), p.sortDirection ?? (x.method === 'thread/turns/list' ? 'desc' : 'asc'), committed);
      if (x.method === 'thread/turns/list') {
        const scope = 'turns:' + binding.threadId;
        let adjusted = {...p, sortDirection: p.sortDirection ?? 'desc'};
        if (typeof p.cursor === 'string' && !p.cursor.startsWith('dshpage:')) {
          const original = await request(x.method, p);
          if (!original.data.length) { output({id: x.id, result: original}); return true; }
          const first = turns.findIndex(t => t.id === original.data[0].id), nativeIds = new Set(native.map(t => t.id));
          const previous = turns.slice(0, first).findLast(t => nativeIds.has(t.id));
          adjusted.cursor = previous ? 'dshpage:' + Buffer.from(JSON.stringify({scope, id: previous.id})).toString('base64url') : null;
        }
        const full = pageRows(turns, adjusted, scope);
        full.data = full.data.map(t => p.itemsView === 'notLoaded' ? {...t, items: [], itemsView: 'notLoaded'} : {...t, itemsView: 'full'});
        output({id: x.id, result: full});
        return true;
      }
      let rows = turns.filter(t => !p.turnId || p.turnId === t.id).flatMap(t => (p.sortDirection === 'desc' ? [...t.items].reverse() : t.items).map(item => ({turnId: t.id, item, startedAtMs: (t.startedAt ?? 0) * 1000, completedAtMs: (t.completedAt ?? 0) * 1000})));
      if (x.method === 'thread/items/read') { output({id: x.id, result: {data: rows.filter(r => p.itemIds.includes(r.item.id))}}); return true; }
      const scope = 'items:' + binding.threadId + ':' + (p.turnId ?? '');
      let adjusted = p;
      if (typeof p.cursor === 'string' && !p.cursor.startsWith('dshpage:')) {
        // Resume supplies a native snapshot cursor to every turn. Synthetic DSH
        // turns have no native item ordinals: asking native for that turn yields
        // an empty page. Start their own item pagination instead.
        if(p.turnId&&externalIds.has(p.turnId))adjusted={...p,cursor:null};
        else {
        const original = await request(x.method, p);
        if (!original.data.length) { output({id: x.id, result: original}); return true; }
        const first = rows.findIndex(r => r.item.id === original.data[0].item.id), nativeIds = new Set(native.flatMap(t => t.items.map(i => i.id)));
        const previous = rows.slice(0, first).findLast(r => nativeIds.has(r.item.id));
        adjusted = {...p, cursor: previous ? 'dshpage:' + Buffer.from(JSON.stringify({scope, id: previous.item.id})).toString('base64url') : null};
        }
      }
      output({id: x.id, result: pageRows(rows, adjusted, scope)});
      return true;
    }
    return false;
  }

  async function stageAntigravity(binding) {
    const id = binding.antigravityConversationId;
    if (id == null) return;
    try {
      if (typeof config.antigravityProfile !== 'string' || !path.isAbsolute(config.antigravityProfile) ||
          typeof id !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id) ||
          states.some(other => other !== binding && typeof other.antigravityConversationId === 'string' &&
            other.antigravityConversationId.toLowerCase() === id.toLowerCase())) {
        throw Error('ANTIGRAVITY_INVALID_BINDING');
      }
      const file = path.join(config.antigravityProfile, 'conversations', id + '.db');
      const revision = JSON.stringify([file, file + '-wal'].map(name => {
        const stat = fs.statSync(name, {throwIfNoEntry: false});
        return stat && [stat.size, stat.mtimeMs, stat.ctimeMs];
      }));
      if (revision !== binding.antigravityRevision) {
        const {readAntigravityHistory} = await import('./antigravity-history.mjs');
        const messages = readAntigravityHistory(file, id).filter(message => !message.imported).map(message => ({
          ...message, id: codexId('antigravity:' + id, message.id),
        }));
        binding.ledger.stage(messages);
        binding.antigravityRevision = revision;
      }
      binding.antigravityReceiveError = null;
    } catch (error) {
      binding.antigravityReceiveError = error.message;
    }
  }

  async function readDshSnapshot(sessionId) {
    const token = fs.readFileSync(config.dshTokenFile, 'utf8').trim();
    const response = await fetch(config.dshUrl + '/snapshot?sessionId=' + encodeURIComponent(sessionId), {method: 'POST', headers: {authorization: 'Bearer ' + token}, body: '{}', signal: AbortSignal.timeout(4000)});
    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      throw Error('DSH_SNAPSHOT_' + response.status + (bodyText ? ' ' + bodyText.slice(0,120) : ''));
    }
    return response.json();
  }

  // Both sources use the same per-thread writer and durable receipt ledger.
  async function pump(binding) {
    if (!syncEnabled()) return;
    if (closed || !initialized || Date.now()<bootGraceUntil || binding.active || binding.archived || (bootstrapOnly&&initialThreads.has(binding.threadId))) return;
    try {
      if (!antigravityOnly && binding.origin === 'dsh' && !binding.registered) {
        await dsh('/register', {threadId: binding.threadId, sessionId: binding.sessionId});
        binding.registered=true;persistBinding(configFile,binding);
      }
      if (binding.uncertain) {
        const barrier=await request('thread/read',{threadId:binding.threadId,includeTurns:false});
        if(barrier.thread?.status?.type==='active') return;
        binding.rolloutPath=barrier.thread?.path??binding.rolloutPath;binding.uncertain=false;
      }
      let dshError = null;
      if (!antigravityOnly) try {
        const view = await readDshSnapshot(binding.sessionId);
        if (!syncEnabled() || binding.active) return;
        if (view.agentStatus !== 'running') {
          let incoming = incomingMessages(view, binding.sessionId, binding.identitySessionId);
          // Optional sync boundary: never replay everything that was missed
          // while the bridge was offline; only messages at/after this moment.
          const since = config.syncSince ? Date.parse(config.syncSince) : NaN;
          if (Number.isFinite(since)) incoming = incoming.filter(m => (m.time ?? 0) >= since);
          binding.ledger.stage(incoming);
        } else if (!binding.antigravityConversationId) {
          // While a DSH turn is still streaming, only the user's prompt is
          // stable. Push it immediately; the in-progress assistant reply
          // stays out until the turn finishes (otherwise we read half text).
          let incoming = incomingMessages(view, binding.sessionId, binding.identitySessionId).filter(m => m.role === 'user');
          const since = config.syncSince ? Date.parse(config.syncSince) : NaN;
          if (Number.isFinite(since)) incoming = incoming.filter(m => (m.time ?? 0) >= since);
          binding.ledger.stage(incoming);
        }
      } catch (error) {
        if (!binding.antigravityConversationId) throw error;
        dshError = error.message;
      }
      if (!syncEnabled() || binding.active) return;
      await stageAntigravity(binding);
      // Retry every batch that is still pending, including ones interrupted by a restart.
      for (const batch of binding.ledger.data.batches.filter(b => b.state === 'pending')) {
        if(!syncEnabled()||binding.active)return;
        // A freshly restarted backend only knows threads it has opened; load it before injecting.
        if (!binding.loaded) {
          try {
            const resumed = await request('thread/resume', {threadId: binding.threadId, excludeTurns: true});
            binding.rolloutPath = resumed.thread?.path ?? binding.rolloutPath;
            binding.loaded = true;
            if (resumed.thread?.status?.type === 'active') { binding.active = true; return; }
          }
          catch (error) { throw Error('THREAD_LOAD_FAILED: ' + error.message); }
        }
        if (!Object.hasOwn(batch, 'anchorTurnId')) { batch.anchorTurnId = binding.rolloutPath && fs.existsSync(binding.rolloutPath) ? await latestNativeTurnId(binding) : null; binding.ledger.save(); }
        const expected = new Set(batch.messages.map(m => m.id));
        const present = await readInjected(binding.rolloutPath, expected);
        for (const message of batch.messages) {
          const saved = present.get(message.id);
          if (saved && (saved.role !== message.role || saved.text !== message.text)) throw Error('CODEX_HISTORY_RECEIPT_CHANGED');
        }
        const missing = batch.messages.filter(m => !present.has(m.id));
        if(!syncEnabled()||binding.active)return;
        if (missing.length) {
          await request('thread/inject_items', {threadId: binding.threadId, items: missing.map(responseItem)});
          nativeTurnsCache.invalidate(binding.threadId);
          // The native response can precede the rollout flush. Wait for the
          // original receipts rather than immediately injecting the batch again.
          const sent = new Set(missing.map(m => m.id));
          let saved = await readInjected(binding.rolloutPath, sent);
          for (const ms of [50, 100, 200, 400, 800, 1600]) {
            if (closed || saved.size === sent.size) break;
            await new Promise(resolve => setTimeout(resolve, ms));
            saved = await readInjected(binding.rolloutPath, sent);
          }
          if (missing.some(m => saved.get(m.id)?.role !== m.role || saved.get(m.id)?.text !== m.text)) throw Error('CODEX_HISTORY_RECEIPT_PENDING');
        }
        binding.ledger.commit(batch);
        for (const n of notifications(binding.threadId, batch)) output(n);
        binding.delivered += batch.messages.length;
      }
      if(!binding.sidebarVerified)binding.sidebarVerified=ensureSidebarIndex(config.codexStateDb,binding.threadId,binding.ledger.committed());
      binding.lastError = dshError;
      const creationJob=reverseJobs[binding.sessionId];
      if(!antigravityOnly && binding.origin==='dsh' && creationJob && !creationJob.nameSet) {
        await request('thread/name/set',{threadId:binding.threadId,name:binding.title});
        creationJob.nameSet=true;creationJob.state='bound';atomicJson(reverseJobsFile,reverseJobs);
      }
      binding.lastSyncAt = new Date().toISOString();
      save();
    } catch (error) {
      binding.lastError = error.message;
      if (String(binding.lastError).startsWith('OUTCOME_UNKNOWN')) binding.uncertain = true;
      save();
    }
  }

  // Persist a creation intent immediately, so a retry reuses the same Codex thread.
  let lastReverse=0;
  const projectMapFile = path.join(path.dirname(configFile), 'antigravity-project-chats.json');
  const agyConfigFile = process.env.AGY_CONFIG ?? path.join(path.dirname(path.dirname(path.dirname(configFile))), 'CodexAntigravitySync', 'data', 'config.json');
  async function reverseBind(){
    if(antigravityOnly||!syncEnabled()||!settings().reverseBind||Date.now()-lastReverse<(config.discoveryMs??60000))return;
    lastReverse=Date.now();
    let items;
    try{items=(await dsh('/sessions')).items??[];}catch(error){discoveryError='DSH_DISCOVERY: '+error.message;save();return;}
    const bound=new Set(states.map(s=>s.sessionId));
    const projEntries = Array.isArray(readJson(projectMapFile, [])) ? readJson(projectMapFile, []) : [];
    const projBySid = new Map(projEntries.filter(e => e?.sessionId && e?.conversationId).map(e => [e.sessionId, e]));
    let projMapDirty = false;
    for(const s of items){
      if(!syncEnabled())return;
      const sid=String(s.sessionId??'');
      const agEntry = projBySid.get(sid);
      const isStandardDsh = sid && !sid.startsWith('codexhist-') && !sid.startsWith('codex-') && !sid.startsWith('shared-chat-probe-');
      if(!sid||bound.has(sid)||(!isStandardDsh && !agEntry)||s.running||s.blank||s.archived||s.parentSessionId||s.delegationDepth>0)continue;
      try{
        const snapshot=await dsh('/snapshot?sessionId='+encodeURIComponent(sid));
        if(!syncEnabled())return;
        if(snapshot.agentStatus==='running')continue;
        if(!agEntry && !incomingMessages(snapshot,sid).length)continue;
        if(agEntry && !(snapshot.messages||[]).length)continue;
        let job=reverseJobs[sid];
        if(!job){
          const made=await request('thread/start',{cwd:agEntry?.cwd||s.cwd||root,historyMode:'paginated',ephemeral:false});
          if(!made.thread?.id)throw Error('THREAD_CREATE_FAILED');
          job=reverseJobs[sid]={threadId:made.thread.id,sourceFile:made.thread.path,state:'created'};
          atomicJson(reverseJobsFile,reverseJobs);
        }
        const tid=job.threadId,ledgerDir=config.ledgerDir??path.join(root,'data','ledgers');
        const binding={threadId:tid,sessionId:sid,title:agEntry?.title||s.title||snapshot.title||'[DSH] '+sid.slice(0,8),
          ledger:new Ledger(path.join(ledgerDir,tid+'.json'),tid,sid),rolloutPath:job.sourceFile,
          loaded:!!(job.state==='created'&&!fs.existsSync(job.sourceFile??'')),active:false,uncertain:false,
          delivered:0,lastError:null,lastPushError:null,lastSyncAt:null,origin:'dsh',archived:false,registered:false,
          ...(agEntry ? {antigravityConversationId: agEntry.conversationId} : {})};
        persistBinding(configFile,binding);states.push(binding);byThread.set(tid,binding);bound.add(sid);
        await dsh('/register',{threadId:tid,sessionId:sid,rebind:!!agEntry});
        binding.registered=true;persistBinding(configFile,binding);
        if(agEntry && fs.existsSync(agyConfigFile)){
          try{
            const agyCfg=readJson(agyConfigFile,null);
            if(agyCfg?.bindings && !agyCfg.bindings.some(x=>x.threadId===tid)){
              agyCfg.bindings.push({threadId:tid,sessionId:'antigravity:'+agEntry.conversationId,origin:'dsh',
                sourceFile:binding.rolloutPath||'',ledgerFile:path.join(path.dirname(agyConfigFile),'ledgers',tid+'.json'),
                antigravityConversationId:agEntry.conversationId});
              atomicJson(agyConfigFile,agyCfg);
            }
          }catch{}
        }
        // Injection itself materializes a fresh rollout; querying turns beforehand cannot.
        await pumpSafe(binding);
        if(binding.lastError)throw Error(binding.lastError);
        job.state='bound';atomicJson(reverseJobsFile,reverseJobs);
        if(agEntry){
          const idx=projEntries.findIndex(e=>e.sessionId===sid);
          if(idx>=0){projEntries.splice(idx,1);projMapDirty=true;}
        }
        save();
      }catch(error){discoveryError='REVERSE_BIND '+sid+': '+error.message;save();}
    }
    if(projMapDirty){try{atomicJson(projectMapFile,projEntries);}catch{}}
  }

  async function pumpAll() {
    if(!syncEnabled())return;
    for (const binding of states) { if (closed) return; await pumpSafe(binding); }
    for(const [tid,draft] of draftCandidates){
      if(!resolveRollout(draft.path))continue;
      try{const current=await request('thread/read',{threadId:tid,includeTurns:false});await autoRegister(current.thread);}
      catch(error){discoveryError='DRAFT_DISCOVERY: '+error.message;}
    }
    await sweepArchive();
    await reverseBind();
  }

  // Lightweight frequent pass for message delivery: the discovery sweep above
  // walks every Codex/DSH session and can take tens of seconds, which kept
  // missing the short idle windows when a DSH turn had just finished.
  async function pumpSafe(binding){
    if(binding.busy)return;
    binding.busy=true;
    try{await pump(binding);}finally{binding.busy=false;}
  }
  let fastBusy=false;
  const fastTimer=setInterval(async()=>{
    if(fastBusy||closed)return;
    fastBusy=true;
    try{for(const binding of states){ if(closed)return; await pumpSafe(binding); }}finally{fastBusy=false;}
  }, config.fastPumpMs ?? 2000);
  fastTimer.unref?.();

  let pumpInFlight = null;
  const enqueue = () => {
    if(pumpInFlight)return pumpInFlight;
    pumpInFlight=chain.then(pumpAll,pumpAll).finally(()=>{pumpInFlight=null;});chain=pumpInFlight;return chain;
  };
  // A reconcile interval shorter than debounce must not postpone receipt forever.
  const schedule = () => { if(timer)return; timer = setTimeout(() => {timer=null;void enqueue();}, config.debounceMs ?? 500); };

  // Forward only persisted public text. The durable outbox retries busy/offline peers.
  const outboxes=new Map(),operationBoxes=new Map();let forwardBusy=false;
  function bufferPush(){scheduleForward();}
  function scheduleForward(){void flushPush();}
  async function flushOperations(b){
    try{
      let ops=operationBoxes.get(b.threadId);
      if(!ops){ops=new OperationOutbox(b.ledger.file+'.operations.json',b.threadId);operationBoxes.set(b.threadId,ops);}
      const options=settings();ops.scan(b.rolloutPath,options.syncSteps,options.operationEpoch,options.operationEnabledAt);
      if(syncEnabled()&&options.syncSteps&&ops.data.pending.length){
        const view=await dsh('/snapshot?sessionId='+encodeURIComponent(b.sessionId));
        if(view.agentStatus!=='running')while(ops.data.pending.length&&syncEnabled()&&settings().syncSteps){
          const steps=ops.data.pending.slice(0,100);
          await dsh('/append-steps',{sessionId:b.sessionId,source:'codex:'+b.threadId,steps});
          ops.forget(new Set(steps.map(s=>s.id)));
        }
      }
      b.lastOperationError=null;
    }catch(error){b.lastOperationError=error.message;}
  }
  async function flushPush(){
    if(antigravityOnly||bootstrapOnly||closed||!initialized||forwardBusy||!syncEnabled())return;
    forwardBusy=true;
    try{
      for(const b of states){
        if(!syncEnabled())return;
        if(b.archived)continue;
        try{
          if(b.threadId===config.legacyForwardThreadId)continue;
          let box=outboxes.get(b.threadId);
          if(!box){box=new TextOutbox(b.ledger.file+'.forward.json',b.threadId);outboxes.set(b.threadId,box);}
          await box.scan(b.rolloutPath);
          const result = await pushPublicText({pending: box.data.pending, receipt: box.receipted.bind(box), forget: box.forget.bind(box),
            source: 'codex:' + b.threadId, sessionId: b.sessionId, enabled: syncEnabled, dsh});
          if (!result.deferred) b.lastPushError = result.conflicts || result.oversized
            ? `DSH_FORWARD_PENDING: ${result.conflicts} conflicts, ${result.oversized} oversized` : null;
        }catch(error){b.lastPushError=error.message;}
        finally{await flushOperations(b);}
      }
    }finally{forwardBusy=false;save();}
  }
  const forwardInterval=setInterval(scheduleForward,config.forwardMs??1000);
  forwardInterval.unref();

  function observeRequest(x) {
    const binding = byThread.get(x.params?.threadId);
    if(binding && ['thread/archive','thread/unarchive','thread/unsubscribe'].includes(x.method)) binding.loaded=false;
    if (binding && ['turn/start', 'turn/addUserMessage', 'turn/steer', 'review/start', 'thread/compact/start', 'thread/shellCommand'].includes(x.method)) { binding.active = true; save(); }
    if (x.id != null) desktopPending.set(String(x.id), {method: x.method, params: x.params ?? {}});
  }

  async function desktop(x) {
    try { if (await decorateRequest(x)) return; observeRequest(x); writeChildLine(JSON.stringify(x) + '\n'); }
    catch (error) { output({id: x.id, error: {code: -32000, message: 'DSH bridge: ' + error.message}}); }
  }

  const MAX_JSON_LINE_BYTES = 64 * 1024 * 1024;
  function createLineReader(stream, {maxBytes = MAX_JSON_LINE_BYTES, onLine, onPassthroughStart, onPassthroughChunk, onPassthroughEnd, onClose}) {
    let chunks = [];
    let totalBytes = 0;
    let passthrough = false;
    let ended = false;
    const emitBufferedLine = tailBuf => {
      let buf;
      if (chunks.length === 0) {
        buf = tailBuf;
      } else {
        if (tailBuf.length) chunks.push(tailBuf);
        buf = Buffer.concat(chunks, totalBytes + tailBuf.length);
        chunks = [];
        totalBytes = 0;
      }
      if (buf.length > 0 && buf[buf.length - 1] === 0x0d) buf = buf.subarray(0, buf.length - 1);
      onLine(buf.toString('utf8'));
    };
    const enterPassthrough = extraChunk => {
      passthrough = true;
      const headPreview = chunks.length ? chunks[0].subarray(0, 4096) : extraChunk.subarray(0, 4096);
      onPassthroughStart?.(headPreview);
      for (const c of chunks) onPassthroughChunk(c);
      chunks = [];
      totalBytes = 0;
      if (extraChunk.length) onPassthroughChunk(extraChunk);
    };
    const onData = chunk => {
      if (!Buffer.isBuffer(chunk)) chunk = Buffer.from(chunk);
      let offset = 0;
      while (offset < chunk.length) {
        const nl = chunk.indexOf(0x0a, offset);
        if (passthrough) {
          if (nl >= 0) {
            onPassthroughChunk(chunk.subarray(offset, nl + 1));
            passthrough = false;
            onPassthroughEnd?.();
            offset = nl + 1;
          } else {
            onPassthroughChunk(chunk.subarray(offset));
            return;
          }
        } else if (nl >= 0) {
          const piece = chunk.subarray(offset, nl);
          if (totalBytes + piece.length > maxBytes) {
            enterPassthrough(chunk.subarray(offset, nl + 1));
            passthrough = false;
            onPassthroughEnd?.();
          } else {
            emitBufferedLine(piece);
          }
          offset = nl + 1;
        } else {
          const piece = chunk.subarray(offset);
          if (totalBytes + piece.length > maxBytes) {
            enterPassthrough(piece);
          } else {
            chunks.push(piece);
            totalBytes += piece.length;
          }
          return;
        }
      }
    };
    const finish = () => {
      if (ended) return;
      ended = true;
      if (passthrough) {
        onPassthroughChunk(Buffer.from('\n'));
        passthrough = false;
        onPassthroughEnd?.();
      } else if (totalBytes > 0) {
        emitBufferedLine(Buffer.alloc(0));
      }
      onClose?.();
    };
    stream.on('data', onData);
    stream.on('end', finish);
    stream.on('close', finish);
    return {
      close() {
        stream.off('data', onData);
        stream.off('end', finish);
        stream.off('close', finish);
        finish();
      },
    };
  }

  const input = createLineReader(process.stdin, {
    onLine: line => {
      let x; try { x = JSON.parse(line); } catch { writeChildLine(line + '\n'); return; }
      if (TRACE) debug({t:'in',id:x.id??null,m:x.method??null,at:Date.now()});
      void desktop(x).catch(error => { save(); });
    },
    onPassthroughStart: () => {
      stdinPassthrough = true;
      debug({state: 'oversized-stdin-passthrough'});
    },
    onPassthroughChunk: buf => {
      if (!closed && !child.stdin.destroyed) try { child.stdin.write(buf); } catch {}
    },
    onPassthroughEnd: () => {
      stdinPassthrough = false;
      flushStdinQueue();
    },
    onClose: () => {
      closed = true; clearTimeout(timer); clearInterval(interval); clearInterval(heartbeat); clearInterval(forwardInterval); watcher?.close(); child.stdin.end();
    },
  });

  let suppressBackendPassthrough = false;
  createLineReader(child.stdout, {
    onLine: line => {
      let x; try { x = JSON.parse(line); } catch { writeStdoutLine(line + '\n'); return; }
      if (TRACE) debug({t:'res',id:x.id??null,m:x.method??null,at:Date.now()});
      const internal = pending.get(String(x.id));
      if (x.id != null && internal) { clearTimeout(internal.timeout); pending.delete(String(x.id)); if (x.error) internal.reject(Error(JSON.stringify(x.error))); else internal.resolve(x.result); return; }
      if (String(x.id ?? '').startsWith('dshbridge-internal-')) return;
      if (x.id != null) {
        const original = desktopPending.get(String(x.id));
        desktopPending.delete(String(x.id));
        if (original?.method === 'initialize' && !x.error) { initialized = true; bootGraceUntil=Date.now()+Math.max(0,config.startupGraceMs??0); debug({state: 'initialized'}); save(); schedule(); }
        if (x.result?.thread && !byThread.has(x.result.thread.id)) void autoRegister(x.result.thread);
        const binding = byThread.get(original?.params?.threadId);
        if (binding) {
          if(antigravityOnly && !x.error && ['thread/archive','thread/unarchive'].includes(original.method)){
            binding.archived=original.method==='thread/archive';
          }
          if (['thread/resume', 'thread/read'].includes(original.method) && x.result?.thread) {
            const t = x.result.thread;
            binding.rolloutPath = t.path ?? binding.rolloutPath;
            binding.loaded = true;
            if (t.status?.type === 'active') binding.active = true; else if (t.status?.type === 'idle') binding.active = false;
            if (Array.isArray(t.turns) && !original.params.excludeTurns && (original.method === 'thread/resume' || original.params.includeTurns === true)) t.turns = mergeTurns(t.turns, binding.ledger.turns(), 'asc', binding.ledger.committed());
            for (const k of ['initialTurnsPage', 'turnsPage']) if (x.result[k]) x.result[k].data = mergeTurns(x.result[k].data, binding.ledger.turns(), 'desc', binding.ledger.committed());
            save(); schedule();
          }
          if (x.error && ['turn/start', 'turn/addUserMessage', 'review/start'].includes(original.method)) binding.active = false;
        }
      }
      if (x.params?.threadId && ['turn/started','turn/completed','item/completed','thread/compacted','thread/reverted'].includes(x.method)) nativeTurnsCache.invalidate(x.params.threadId);
      const notifyBinding = byThread.get(x.params?.threadId);
      if(x.method==='thread/closed')draftCandidates.delete(x.params?.threadId);
      if (notifyBinding) {
        if (x.method === 'turn/started') { notifyBinding.active = true; save(); }
        if (x.method === 'item/completed' && x.params?.item) bufferPush(x.params.threadId, x.params.item);
        if (x.method === 'turn/completed') { notifyBinding.active = false; schedule(); }
        if (x.method === 'thread/status/changed') { notifyBinding.active = x.params.status?.type === 'active'; if (!notifyBinding.active) schedule(); }
        if (x.method === 'thread/closed') notifyBinding.loaded = false;
      }
      output(x);
    },
    onPassthroughStart: headPreview => {
      const m = headPreview.toString('utf8').match(/"id"\s*:\s*(?:"([^"\\]*)"|(\d+))/);
      const id = m ? (m[1] ?? m[2]) : null;
      suppressBackendPassthrough = false;
      if (id != null) {
        const internal = pending.get(id);
        if (internal) {
          clearTimeout(internal.timeout);
          pending.delete(id);
          internal.reject(Error('OVERSIZED_INTERNAL_RESPONSE'));
          suppressBackendPassthrough = true;
        } else if (id.startsWith('dshbridge-internal-')) {
          suppressBackendPassthrough = true;
        } else {
          desktopPending.delete(id);
        }
      }
      if (!suppressBackendPassthrough) stdoutPassthrough = true;
      debug({state: 'oversized-backend-passthrough', id, suppressed: suppressBackendPassthrough});
    },
    onPassthroughChunk: buf => {
      if (!suppressBackendPassthrough) try { process.stdout.write(buf); } catch {}
    },
    onPassthroughEnd: () => {
      suppressBackendPassthrough = false;
      if (stdoutPassthrough) {
        stdoutPassthrough = false;
        flushStdoutQueue();
      }
    },
  });

  const heartbeat=setInterval(save,5000);heartbeat.unref();
  try { watcher=fs.watch(config.watchDir,(_,filename)=>{if(String(filename??'')==='control.json')schedule();}); } catch {}
  const interval = setInterval(schedule, config.reconcileMs ?? 30000);
  interval.unref();
  child.on('exit', code => { closed = true; for (const p of pending.values()) { clearTimeout(p.timeout); p.reject(Error('BACKEND_EXITED')); } pending.clear(); clearTimeout(timer); clearInterval(interval); clearInterval(heartbeat); clearInterval(forwardInterval); watcher?.close(); save(); process.exitCode = code ?? 1; input.close(); process.stdin.destroy(); });
  process.on('SIGTERM', () => child.kill());
  process.on('SIGINT', () => child.kill());
  save();
}
