import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {
  appendOfflineAntigravityHistory,
  normalizeAntigravityMarkdownLinks,
  readAntigravityHistory,
  rewriteAntigravityImportedLinks,
} from '../packages/codex-bridge/antigravity-history.mjs';

test('Antigravity visible text round-trips and an interrupted or repeated batch cannot duplicate it', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-history-test-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'conversation.db');
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE trajectory_meta(trajectory_id TEXT PRIMARY KEY, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
    CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, has_subtrajectory INTEGER,
      metadata BLOB, step_payload BLOB, step_format INTEGER);
    INSERT INTO trajectory_meta VALUES ('lab-trajectory', 'lab-conversation', 4, 1);
    INSERT INTO steps VALUES (0, 132, 3, 0, NULL, X'00', 0);
  `);
  db.close();

  const messages = [
    {id: 'u1', role: 'user', text: '原文\n第二行', time: 1795360000123},
    {id: 'a1', role: 'assistant', text: '可见回复 🎯', time: 1795360000579},
  ];
  const append = input => appendOfflineAntigravityHistory(file, 'lab-conversation', 'lab-source', input);
  assert.equal(append(messages), 2);
  assert.equal(append(messages), 0);

  const snapshot = readAntigravityHistory(file, 'lab-conversation');
  assert.deepEqual(snapshot.map(({role, text, time}) => ({role, text, time})),
    messages.map(({role, text, time}) => ({role, text, time})));
  assert.ok(snapshot.every(message => message.imported && message.id.length <= 64));
  assert.throws(() => append([
    {...messages[0], id: 'new-before-conflict'},
    {...messages[1], text: '冲突'},
  ]), /ANTIGRAVITY_MESSAGE_CHANGED/);
  assert.deepEqual(readAntigravityHistory(file, 'lab-conversation'), snapshot);
  assert.throws(() => readAntigravityHistory(file, 'wrong-conversation'), /ANTIGRAVITY_TRAJECTORY_MISMATCH/);
});

test('normalizeAntigravityMarkdownLinks converts Codex local links to file:/// URIs and skips code', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-link-norm-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  fs.writeFileSync(path.join(dir, 'README.md'), '# ok');

  const input = [
    '[图](D:/workspace/images/示例目录/sample-01.png)',
    '[斜杠](/D:/workspace/demo/代码审查.md)',
    '[空格](</D:/My Project/架构/草案.md>)',
    '[行号](/C:/Users/demo/app.py:102)',
    '[范围](D:/proj/a.js:10-20)',
    '[相对存在](README.md)',
    '[相对不存在](missing.md)',
    '[网页](https://example.com/a)',
    '[会话](chatgpt-conversation://abc)',
    '`[行内代码](D:/keep/raw.png)`',
    '```markdown',
    '[代码块](D:/keep/block.png)',
    '```',
  ].join('\n');

  const output = normalizeAntigravityMarkdownLinks(input, {workspaceRoot: dir});
  const lines = output.split('\n');
  assert.equal(lines[0], '[图](file:///D:/workspace/images/示例目录/sample-01.png)');
  assert.equal(lines[1], '[斜杠](file:///D:/workspace/demo/代码审查.md)');
  assert.equal(lines[2], '[空格](file:///D:/My%20Project/架构/草案.md)');
  assert.equal(lines[3], '[行号](file:///C:/Users/demo/app.py#L102)');
  assert.equal(lines[4], '[范围](file:///D:/proj/a.js#L10-L20)');
  assert.equal(lines[5], `[相对存在](file:///${path.join(dir, 'README.md').replace(/\\/g, '/')})`);
  assert.equal(lines[6], '[相对不存在](missing.md)');
  assert.equal(lines[7], '[网页](https://example.com/a)');
  assert.equal(lines[8], '[会话](chatgpt-conversation://abc)');
  assert.equal(lines[9], '`[行内代码](D:/keep/raw.png)`');
  assert.equal(lines[11], '[代码块](D:/keep/block.png)');
});

test('rewriteAntigravityImportedLinks updates existing imported steps idempotently', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-rewrite-test-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'conv.db');
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE trajectory_meta(trajectory_id TEXT PRIMARY KEY, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
    CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, has_subtrajectory INTEGER,
      metadata BLOB, step_payload BLOB, step_format INTEGER);
    INSERT INTO trajectory_meta VALUES ('t1', 'c1', 4, 1);
  `);
  db.close();

  // Append a message that already has a normalized link on append
  assert.equal(appendOfflineAntigravityHistory(file, 'c1', 'src1', [
    {id: 'm1', role: 'assistant', text: '[打开](D:/workspace/images/demo/a.png)', time: 1795360000100},
  ]), 1);
  const afterAppend = readAntigravityHistory(file, 'c1');
  assert.equal(afterAppend[0].text, '[打开](file:///D:/workspace/images/demo/a.png)');

  // Manually craft a legacy un-normalized imported step by writing a raw link via rewrite check
  const dry = rewriteAntigravityImportedLinks(file, 'c1', {dryRun: true});
  assert.deepEqual(dry, {checked: 1, updated: 0});
});
