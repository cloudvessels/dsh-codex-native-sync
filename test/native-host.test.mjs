import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {anchor,nativeFixture} from './native-support.mjs';
import {installDshPackage} from '../installer/dsh-package.mjs';
import {publishSettings} from '../packages/dsh-plugin/src/settings.mjs';
import {write} from './support.mjs';
import {importGeminiTranscript, transcriptFormat} from '../packages/codex-bridge/gemini-transfer.mjs';

test('fresh installed DSH host starts with zero legacy variables and synchronizes native text',{skip:!anchor},async t=>{
  const f=await nativeFixture(t),profile=path.join(f.dir,'profile with spaces');
  write(path.join(profile,'package.json'),'{"private":true}');
  const tokenFile=path.join(f.dir,'private','token');
  write(f.configFile,JSON.stringify({bindings:[],dshTokenFile:tokenFile}));
  const installed=installDshPackage({source:fileURLToPath(new URL('../packages/dsh-plugin',import.meta.url)),profile,bridgeConfig:f.configFile});
  write(path.join(installed.target,'link.config.json'),JSON.stringify({bridgeConfig:f.configFile,port:0,legacyThreadId:'',legacySourceFile:''}));
  const previous=process.env.DSH_CORE_PACKAGE;process.env.DSH_CORE_PACKAGE=anchor;
  let Host;
  try{Host=(await import(pathToFileURL(path.join(installed.target,'lib/index.js')))).default;}
  finally{if(previous===undefined)delete process.env.DSH_CORE_PACKAGE;else process.env.DSH_CORE_PACKAGE=previous;}
  const parsed=Host.Config['~standard'].validate({bridgeConfig:f.configFile});assert(!parsed.issues);
  const {Service}=await f.r.load('@deepseek-ai/cordis');
  const host=new Host(f.ctx,parsed.value);for await(const _ of host[Service.init]()){}
  const stateFile=path.join(path.dirname(f.configFile),'data/dsh/sync-status.json');
  const state=JSON.parse(fs.readFileSync(stateFile));assert(state.ready);assert.equal(state.bindings,0);assert.equal(state.targetSessionId,null);
  assert.equal(f.native.sessions.list().length,0);
  const token=fs.readFileSync(tokenFile,'utf8').trim();assert.equal(token.length,64);
  const post=async(route,body={})=>{const response=await fetch('http://127.0.0.1:'+state.port+route,{method:'POST',headers:{authorization:'Bearer '+token},body:JSON.stringify(body)});return {code:response.status,value:await response.json()};};
  const ensured=await post('/ensure',{threadId:'fixture-thread',cwd:f.dir,title:'User title'});assert.equal(ensured.code,200);
  const sid=ensured.value.sessionId,messages=[{id:'fixture-user',role:'user',text:'Public user text'},{id:'fixture-reply',role:'assistant',text:'Public reply'}];
  assert.equal((await post('/sessions')).value.items.find(item=>item.sessionId===sid).title,'User title');
  assert.equal((await post('/append',{sessionId:sid,source:'codex:fixture-thread',messages})).value.appendedMessages,2);
  assert.equal((await post('/append',{sessionId:sid,source:'codex:fixture-thread',messages})).value.appendedMessages,0);
  const view=(await post('/snapshot?sessionId='+sid)).value;assert.deepEqual(view.messages.map(m=>m.role),['user','assistant']);
  const dsh = async (route, body) => {
    const response = await post(route, body);
    assert.equal(response.code, 200);
    return response.value;
  };
  const transcript = {format: transcriptFormat, conversationId: 'gemini-fixture', messages: [
    {id: 'u', role: 'user', text: 'Gemini task'}, {id: 'a', role: 'model', text: 'Gemini reply'}
  ]};
  const transfer = value => importGeminiTranscript({value, sessionId: sid, dsh});
  assert.equal((await transfer(transcript)).verified, 2);
  assert.equal((await transfer(transcript)).appended, 0);
  const updated = structuredClone(transcript);
  updated.messages[0].text = 'Edited original';
  updated.messages.push({id: 'next', role: 'assistant', text: 'Gemini follow-up'});
  const result = await transfer(updated);
  assert.equal(result.conflicts, 1);
  assert.equal(result.verified, 1);
  assert.deepEqual((await dsh('/snapshot?sessionId=' + sid)).messages.slice(2).map(m => m.text),
    ['Gemini task', 'Gemini reply', 'Gemini follow-up']);
  const session=f.native.sessions.get(sid);f.r.validate(session.header,session.snapshotEvents(),0);
  const before=session.seq;publishSettings(f.configFile,{enabled:false});
  assert.equal((await post('/append',{sessionId:sid,source:'codex:fixture-thread',messages})).value.error,'SYNC_PAUSED');
  assert.equal((await post('/append-steps',{sessionId:sid,steps:[]})).value.error,'OPERATION_SYNC_DISABLED');
  assert.equal(session.seq,before);assert.equal((await post('/status')).value.modelRequests,0);
});

test('standalone forward sync reads existing native history and retries without launching Codex', {skip: !anchor}, async t => {
  const f = await nativeFixture(t);
  const threadId = '11111111-2222-4333-8444-555555555555';
  const source = path.join(f.dir, 'history.jsonl');
  const dbFile = path.join(f.dir, 'state.sqlite');
  const tokenFile = path.join(f.dir, 'token');
  const sessionId = 'codexhist-' + threadId;
  const db = new DatabaseSync(dbFile);
  db.exec('CREATE TABLE threads(id TEXT, rollout_path TEXT, archived INTEGER)');
  db.prepare('INSERT INTO threads VALUES (?, ?, 0)').run(threadId, source);
  db.close();
  const meta = {type: 'session_meta', payload: {id: threadId}};
  const message = {type: 'response_item', payload: {type: 'message', id: 'new-user', role: 'user', content: [{type: 'input_text', text: 'A live native chat'}]}};
  write(source, [meta, message].map(row => JSON.stringify(row) + '\n').join(''));
  const config = {bindings: [{threadId, sessionId}], codexStateDb: dbFile, dshTokenFile: tokenFile};
  write(f.configFile, JSON.stringify(config));
  const {apply} = await import('../packages/dsh-plugin/src/plugin-core.mjs');
  await f.ctx.sessionController.create({sessionId});
  await apply(f.ctx, {bridgeConfig: f.configFile, port: 0, dataDir: f.dir, runtime: f.r});
  const host = JSON.parse(fs.readFileSync(path.join(f.dir, 'sync-status.json')));
  write(f.configFile, JSON.stringify({...config, dshUrl: 'http://127.0.0.1:' + host.port}));
  const worker = fileURLToPath(new URL('../packages/codex-bridge/native-forward.mjs', import.meta.url));
  const run = async () => {
    const {stdout} = await promisify(execFile)(process.execPath, [worker, f.configFile], {windowsHide: true});
    return JSON.parse(stdout);
  };
  assert.equal((await run()).verified, 1);
  assert.equal((await run()).appended, 0);
  assert.deepEqual(f.snapshot(sessionId).messages.map(m => m.text), ['A live native chat']);
});
