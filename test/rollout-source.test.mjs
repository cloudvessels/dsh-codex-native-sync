import fs from 'node:fs';import path from 'node:path';import {zstdCompressSync} from 'node:zlib';
import {test} from 'node:test';import assert from 'node:assert/strict';
import {fixture,write} from './support.mjs';
import {TextOutbox} from '../packages/codex-bridge/text-sync.mjs';
import {readInjected,responseItem,hash} from '../packages/codex-bridge/history.mjs';
import {rolloutRecords} from '../packages/codex-bridge/rollout-source.mjs';
const row=p=>JSON.stringify(p)+'\n';
const meta=id=>row({type:'session_meta',payload:{id}});
const message=(id,text)=>row({type:'response_item',payload:{type:'message',id,role:'user',content:[{type:'input_text',text}]}});

test('image-heavy records preserve public text and later receipts while retaining a hard size bound',async t=>{
 const f=fixture(t),source=path.join(f.dir,'images.jsonl'),box=new TextOutbox(path.join(f.dir,'outbox.json'),'t');
 const image={type:'response_item',payload:{type:'message',id:'with-image',role:'user',content:[{type:'input_image',image_url:'data:image/png;base64,'+'A'.repeat(33*1024*1024)},{type:'input_text',text:'public caption'}]}};
 write(source,meta('t')+row(image)+row({type:'response_item',payload:responseItem({id:'receipt',role:'assistant',text:'saved'})}));
 await box.scan(source);assert.deepEqual(box.data.pending.map(m=>[m.id,m.text]),[['with-image','public caption'],['receipt','saved']]);
 assert.equal((await readInjected(source,new Set(['receipt']))).get('receipt').text,'saved');
 await assert.rejects(async()=>{for await(const unused of rolloutRecords(source,{maxRecord:32*1024*1024})){}},/ROLLOUT_RECORD_TOO_LARGE/);
});

test('plain-to-compressed history preserves logical offsets and collects compressed-only messages',async t=>{
 const f=fixture(t),source=path.join(f.dir,'rollout.jsonl'),box=new TextOutbox(path.join(f.dir,'outbox.json'),'t');
 const first=meta('t')+message('one','first');write(source,first);await box.scan(source);box.forget(new Set(['one']));
 fs.writeFileSync(source+'.zst',zstdCompressSync(Buffer.from(first+message('two','second'))));fs.unlinkSync(source);
 await box.scan(source);assert.deepEqual(box.data.pending.map(m=>m.id),['two']);await box.scan(source);assert.equal(box.data.pending.length,1);
 const injected=responseItem({id:'receipt',role:'assistant',text:'do not inject twice'});
 fs.writeFileSync(source+'.zst',zstdCompressSync(Buffer.from(first+row({type:'response_item',payload:injected}))));
 assert.equal((await readInjected(source,new Set(['receipt']))).get('receipt').text,'do not inject twice');
});

test('a continuation resets old-file offsets but unrelated identities are rejected',async t=>{
 const f=fixture(t),first=path.join(f.dir,'one.jsonl'),second=path.join(f.dir,'two.jsonl'),box=new TextOutbox(path.join(f.dir,'outbox.json'),'t');
 write(first,meta('t')+message('one','old '.repeat(500)));await box.scan(first);box.forget(new Set(['one']));
 write(second,meta('t')+message('two','previously skipped prefix'));await box.scan(second);
 assert.deepEqual(box.data.pending.map(m=>m.id),['two']);
 const wrong=path.join(f.dir,'other.jsonl');write(wrong,meta('other')+message('foreign','private'));
 await assert.rejects(box.scan(wrong),/SOURCE_PATH_CHANGED/);assert.deepEqual(box.data.pending.map(m=>m.id),['two']);
});

test('invalid JSON and compressed decode failures leave durable cursor and pending messages unchanged',async t=>{
 const f=fixture(t),source=path.join(f.dir,'rollout.jsonl'),box=new TextOutbox(path.join(f.dir,'outbox.json'),'t');
 write(source,meta('t')+message('one','first'));await box.scan(source);const before=fs.readFileSync(box.file,'utf8');
 fs.appendFileSync(source,message('two','must not be forgotten')+'broken JSON\n');await assert.rejects(box.scan(source));
 assert.equal(fs.readFileSync(box.file,'utf8'),before);assert.deepEqual(box.data.pending.map(m=>m.id),['one']);
 fs.writeFileSync(source+'.zst',Buffer.from('bad compression'));fs.unlinkSync(source);await assert.rejects(box.scan(source));
 assert.equal(fs.readFileSync(box.file,'utf8'),before);
});

test('rescanning recognizes original import identities without hiding a new identical utterance',t=>{
 const f=fixture(t),box=new TextOutbox(path.join(f.dir,'outbox.json'),'thread');
 const old='shared-chat-'+hash('thread\0old-user');
 const existing=new Map([[old,{id:old,role:'user',text:'继续\n\n附件：\n- [image.png](local/image.png)'}]]);
 assert.equal(box.receipted({id:'old-user',role:'user',text:'# Files mentioned by the user:\n\n## image.png: C:/old/image.png\n\n## My request:\n继续'},existing),true);
 assert.equal(box.receipted({id:'new-user',role:'user',text:'继续'},existing),false);
 assert.throws(()=>box.receipted({id:'old-user',role:'user',text:'changed request'},existing),/DSH_FORWARD_MESSAGE_CHANGED/);
});
