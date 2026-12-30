import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectSession,resolveSessionAgent,flushSessions,sessionArtifact} from '../packages/dsh-plugin/src/session-host.mjs';
import {anchor,nativeFixture} from './native-support.mjs';

test('new host observations are copied and disposed even on read failure',async()=>{
  let disposed=0;const events=[{seq:0}];
  const ctx={sessionController:{},sessionQuery:{async observeSession(id,options){assert.equal(id,'chat');assert.equal(options.projectionMode,'none');return {header:{id},events,inheritedEventCount:0,[Symbol.dispose](){disposed++;}};}}};
  const view=await inspectSession(ctx,'chat');assert.equal(disposed,1);view.events[0].seq=99;assert.equal(events[0].seq,0);
  ctx.sessionQuery.observeSession=async()=>({get header(){throw Error('corrupt');},[Symbol.dispose](){disposed++;}});
  await assert.rejects(inspectSession(ctx,'chat'),/corrupt/);assert.equal(disposed,2);
});

test('new host uses the owning agent resolver and awaits durable per-session flush',async()=>{
  const session={},agent={session};let flushed;
  const owner={async resolveAgent(id){assert.equal(this,owner);assert.equal(id,'chat');return {agent};}};
  const ctx={sessionController:{agents:owner},sessionPersistence:{},sessions:{async flush(value){flushed=value;return true;}}};
  assert.equal((await resolveSessionAgent(ctx,'chat')).agent,agent);await flushSessions(ctx,session);assert.equal(flushed,session);
  ctx.sessions.flush=async()=>false;await assert.rejects(flushSessions(ctx,session),/DURABILITY_UNAVAILABLE/);
  ctx.sessions.flush=async()=>{throw Error('disk full');};await assert.rejects(flushSessions(ctx,session),/disk full/);
  assert.equal(sessionArtifact(ctx,{id:'chat'}),null);
});

test('legacy host retains its inspect, resolver, flush and artifact contracts',async()=>{
  let flushed=0;const view={},agent={};const ctx={sessionController:{inspect:async()=>view,resolveAgent:async()=>({agent})},sessionPersistence:{flush:async()=>{flushed++;},locate:()=>({path:'native-log'})}};
  assert.equal(await inspectSession(ctx,'chat'),view);assert.equal((await resolveSessionAgent(ctx,'chat')).agent,agent);await flushSessions(ctx);assert.equal(flushed,1);assert.equal(sessionArtifact(ctx,{}),'native-log');
});

test('real new session-query reads live public events without legacy controller inspect',{skip:!anchor},async t=>{
  const f=await nativeFixture(t),module=await f.r.load('@deepseek-ai/dsh-session-query');
  if(typeof module.SessionQueryEngine?.prototype.observeSession!=='function'){t.skip('older query generation');return;}
  const controller=await f.r.load('@deepseek-ai/dsh-api-session-controller');assert.equal(typeof controller.default.prototype.inspect,'undefined');
  f.createSession('query-fixture',{meta:{cwd:f.dir}});
  if(module.default.inject?.includes('sessionProjections')){
    const projections=await f.r.load('@deepseek-ai/dsh-session-projection');
    await f.native.plugin(projections.default);
  }
  await f.native.plugin(module.default);
  const ctx={sessionController:{},sessionQuery:f.native.sessionQuery};
  const view=await inspectSession(ctx,'query-fixture');assert.equal(view.meta.id,'query-fixture');assert.deepEqual(view.events,[]);
});
