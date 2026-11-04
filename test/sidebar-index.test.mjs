import fs from 'node:fs';import path from 'node:path';import test from 'node:test';import assert from 'node:assert/strict';import {DatabaseSync} from 'node:sqlite';
import {fixture} from './support.mjs';import {ensureSidebarIndex} from '../packages/codex-bridge/sidebar-index.mjs';
test('empty sidebar index is derived from committed public user text, without changing assignment or existing metadata',t=>{
 const f=fixture(t),file=path.join(f.dir,'state.sqlite'),db=new DatabaseSync(file);
 db.exec("create table threads(id text primary key,first_user_message text,title text,preview text,has_user_event integer,name text,project_id text);insert into threads values('external','','','',0,'Existing name','project');insert into threads values('native','Original user','Native title','Original preview',0,'Name','other');");
 const batches=[{messages:[{id:'user',role:'user',text:'Real public question'}]}];
 assert(ensureSidebarIndex(file,'external',batches));
 assert.deepEqual({...db.prepare("select * from threads where id='external'").get()},{id:'external',first_user_message:'Real public question',title:'Real public question',preview:'Real public question',has_user_event:1,name:'Existing name',project_id:'project'});
 const before={...db.prepare("select * from threads where id='native'").get()};assert(ensureSidebarIndex(file,'native',batches));assert.deepEqual({...db.prepare("select * from threads where id='native'").get()},before);
 assert.equal(ensureSidebarIndex(file,'deleted',batches),false);assert.equal(ensureSidebarIndex(file,'external',[{messages:[{role:'assistant',text:'only answer'}]}]),false);db.close();
});
