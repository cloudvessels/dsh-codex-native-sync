import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {buildCutoffHandoff} from '../packages/codex-bridge/antigravity-offline-sync.mjs';

test('interrupted turns report progress without raw tool data, reasoning, or error details', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-handoff-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'event-stream');
  const events = [
    {type:'event_msg', payload:{type:'task_started'}},
    {type:'response_item', payload:{type:'function_call', arguments:'already reported'}},
    {type:'response_item', payload:{type:'message', role:'assistant'}},
    {type:'response_item', payload:{type:'function_call', arguments:'secret-args'}},
    {type:'response_item', payload:{type:'function_call_output', output:'secret-result'}},
    {type:'response_item', payload:{type:'reasoning', summary:[{text:'secret-thought'}]}},
    {type:'event_msg', payload:{type:'item_completed', item:{savedPath:path.join(dir, 'done.png')}}},
    {type:'event_msg', payload:{type:'task_complete', turn_id:'test-turn', error:'usage limit secret-error'}},
  ];
  const run=()=>{
    fs.writeFileSync(file,events.map(e=>JSON.stringify(e)).join('\n'));
    return buildCutoffHandoff('synthetic-thread',file);
  };
  const result = run();
  assert.equal(result.turnId, 'test-turn');
  assert.match(result.text, /额度/);
  assert.match(result.text, /1 次工具/);
  assert.match(result.text, /done\.png/);
  assert.doesNotMatch(result.text, /secret|already reported|sync-handoff-/);
  delete events.at(-1).payload.error;
  assert.equal(run(), null);
});
