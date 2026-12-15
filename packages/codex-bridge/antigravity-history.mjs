import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {hash} from './history.mjs';

const userType = 14;
const assistantType = 15;
const done = 3;
const importedPrefix = 'codex-sync-';
const textDecoder = new TextDecoder('utf-8', {fatal: true});

export function antigravityImportId(sourceThreadId, messageId) {
  return importedPrefix + hash(sourceThreadId + '\0' + messageId).slice(0, 48);
}

function encodeFileUriPath(filePath) {
  return filePath.replace(/\\/g, '/').replace(/[ ()<>"]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
}

function splitPathAndFragment(raw) {
  let clean = raw.trim();
  if (clean.startsWith('<') && clean.endsWith('>')) clean = clean.slice(1, -1).trim();
  let fragment = '';
  const hashIndex = clean.indexOf('#');
  if (hashIndex >= 0) {
    fragment = clean.slice(hashIndex);
    clean = clean.slice(0, hashIndex);
  } else {
    const lineMatch = clean.match(/^(.*?):(\d+)(?:-(\d+)|:(\d+))?$/);
    if (lineMatch && lineMatch[1].length > 1) {
      clean = lineMatch[1];
      fragment = lineMatch[3] ? `#L${lineMatch[2]}-L${lineMatch[3]}` : `#L${lineMatch[2]}`;
    }
  }
  return {clean, fragment};
}

function normalizeLinkTarget(rawTarget, options = {}) {
  const trimmed = rawTarget.trim();
  if (!trimmed) return rawTarget;
  const unwrapped = trimmed.startsWith('<') && trimmed.endsWith('>') ? trimmed.slice(1, -1).trim() : trimmed;
  if (/^(https?:|mailto:|tel:|data:|conversation:|chatgpt-conversation:|#)/i.test(unwrapped)) return rawTarget;

  const {clean, fragment} = splitPathAndFragment(rawTarget);
  if (!clean) return rawTarget;

  if (/^file:\/\//i.test(clean)) {
    return fragment ? `${clean}${fragment}` : rawTarget;
  }

  const winMatch = clean.match(/^\/?([A-Za-z]:[\\/].+)$/);
  if (winMatch) {
    return `file:///${encodeFileUriPath(winMatch[1])}${fragment}`;
  }

  if (options.workspaceRoot && !/^[a-z][a-z0-9+.-]*:/i.test(clean) && !clean.startsWith('/')) {
    const candidate = path.resolve(options.workspaceRoot, clean.replace(/\//g, path.sep));
    const shouldVerify = options.verifyRelativeExists !== false;
    if (!shouldVerify || fs.existsSync(candidate)) {
      return `file:///${encodeFileUriPath(candidate)}${fragment}`;
    }
  }
  return rawTarget;
}

function normalizeInlineMarkdown(segment, options) {
  // Split out inline code spans (`...`) so code examples are never modified.
  const parts = segment.split(/(`+[^`]*`+)/g);
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = parts[i].replace(/(!?\[[^\]\n]*\]\()((?:<[^>\n]+>|[^)\n]+))(\))/g, (full, prefix, target, suffix) => {
      const normalized = normalizeLinkTarget(target, options);
      if (normalized === target) return full;
      return `${prefix}${normalized}${suffix}`;
    });
  }
  return parts.join('');
}

export function normalizeAntigravityMarkdownLinks(input, options = {}) {
  if (typeof input !== 'string' || !input.includes('](')) return input;
  const lines = input.split('\n');
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const fenceMatch = lines[i].match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      if (!fence) fence = fenceMatch[1][0];
      else if (fenceMatch[1][0] === fence) fence = null;
      continue;
    }
    if (!fence && lines[i].includes('](')) {
      lines[i] = normalizeInlineMarkdown(lines[i], options);
    }
  }
  return lines.join('\n');
}

function varint(value) {
  const bytes = [];
  while (value > 127) {
    bytes.push((value % 128) | 128);
    value = Math.floor(value / 128);
  }
  return Buffer.from([...bytes, value]);
}

function scalar(field, value) {
  return Buffer.concat([varint(field * 8), varint(value)]);
}

function sized(field, value) {
  const bytes = Buffer.from(value);
  return Buffer.concat([varint(field * 8 + 2), varint(bytes.length), bytes]);
}

// Antigravity 2.34.0 stores serialized gemini_coder.Step in SQLite format 0.
// Read only the fields needed for visible text and preserve native unknown fields.
function fields(bytes) {
  let offset = 0;
  function readVarint(asNumber = true) {
    let value = 0n;
    for (let group = 0; group < 10 && offset < bytes.length; group++) {
      const byte = bytes[offset++];
      if (group === 9 && byte > 1) throw Error('INVALID_ANTIGRAVITY_PROTO');
      value |= BigInt(byte & 127) << BigInt(group * 7);
      if (byte < 128) {
        if (!asNumber) return value;
        if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw Error('INVALID_ANTIGRAVITY_PROTO');
        return Number(value);
      }
    }
    throw Error('INVALID_ANTIGRAVITY_PROTO');
  }
  const values = new Map();
  while (offset < bytes.length) {
    const tag = readVarint(), number = Math.floor(tag / 8), wire = tag % 8;
    if (number < 1) throw Error('INVALID_ANTIGRAVITY_PROTO');
    let value;
    if (wire === 0) value = readVarint(false);
    else {
      const count = wire === 2 ? readVarint() : wire === 1 ? 8 : wire === 5 ? 4 : -1;
      if (count < 0 || count > bytes.length - offset) throw Error('INVALID_ANTIGRAVITY_PROTO');
      value = bytes.subarray(offset, offset + count);
      offset += count;
    }
    const existing = values.get(number) ?? [];
    existing.push(value);
    values.set(number, existing);
  }
  return values;
}

function binary(input, number) {
  const result = input.get(number)?.at(-1);
  if (result === undefined) return Buffer.alloc(0);
  if (!(result instanceof Uint8Array)) throw Error('ANTIGRAVITY_FIELD_TYPE_CHANGED');
  return result;
}

function text(input, number) {
  return textDecoder.decode(binary(input, number));
}

function identity(db, conversationId) {
  const rows = db.prepare('SELECT trajectory_id, cascade_id, trajectory_type FROM trajectory_meta').all();
  const entry = rows[0];
  if (rows.length !== 1 || entry.cascade_id !== conversationId || entry.trajectory_type !== 4 ||
      typeof entry.trajectory_id !== 'string' || !entry.trajectory_id) throw Error('ANTIGRAVITY_TRAJECTORY_MISMATCH');
  return entry.trajectory_id;
}

function visible(row, trajectoryId) {
  if (row.status !== done || ![userType, assistantType].includes(row.step_type)) return null;
  if (row.step_format !== 0 || !row.step_payload) throw Error('ANTIGRAVITY_STEP_FORMAT_CHANGED');
  const step = fields(row.step_payload);
  if (step.get(1)?.at(-1) !== BigInt(row.step_type) || step.get(4)?.at(-1) !== BigInt(row.status)) {
    throw Error('ANTIGRAVITY_STEP_MISMATCH');
  }
  const isUser = row.step_type === userType;
  const content = fields(binary(step, isUser ? 19 : 20));
  const metadata = fields(binary(step, 5));
  const timestamp = fields(binary(metadata, 1));
  const items = (content.get(3) ?? []).filter(value => value instanceof Uint8Array);
  const body = isUser ? text(content, 2) || items.map(item => text(fields(item), 1)).join('') || text(content, 1)
    : text(content, 8) || text(content, 1);
  if (!body.trim()) return null;
  const nativeId = text(content, isUser ? 19 : 6);
  const imported = nativeId.startsWith(importedPrefix);
  return {
    id: imported ? nativeId : 'agy-' + hash([trajectoryId, row.idx, nativeId].join('\0')),
    role: isUser ? 'user' : 'assistant',
    text: body,
    time: Number(timestamp.get(1)?.at(-1) ?? 0n) * 1000 + Math.floor(Number(timestamp.get(2)?.at(-1) ?? 0n) / 1e6),
    imported,
  };
}

function readVisible(db, trajectoryId) {
  return db.prepare('SELECT idx, step_type, status, step_format, step_payload FROM steps ORDER BY idx')
    .iterate().map(row => visible(row, trajectoryId)).filter(Boolean).toArray();
}

export function readAntigravityHistory(file, conversationId) {
  const db = new DatabaseSync(file, {readOnly: true, timeout: 5000});
  try { return readVisible(db, identity(db, conversationId)); }
  finally { db.close(); }
}

function newStep(index, trajectoryId, conversationId, id, message) {
  const isUser = message.role === 'user', kind = isUser ? userType : assistantType;
  const seconds = Math.floor(message.time / 1000);
  const timestamp = Buffer.concat([scalar(1, seconds), scalar(2, (message.time - seconds * 1000) * 1e6)]);
  const origin = Buffer.concat([sized(1, trajectoryId), scalar(2, index), sized(4, conversationId)]);
  const metadata = Buffer.concat([sized(1, timestamp), scalar(3, isUser ? 4 : 2),
    sized(20, origin), sized(35, hash(id).slice(0, 32))]);
  const content = isUser ? Buffer.concat([sized(2, message.text), sized(3, sized(1, message.text)), sized(19, id)])
    : Buffer.concat([sized(1, message.text), sized(6, id)]);
  const payload = Buffer.concat([scalar(1, kind), scalar(4, done), sized(5, metadata), sized(isUser ? 19 : 20, content)]);
  return [index, kind, metadata, payload];
}

// The caller must own a stopped, isolated profile. The live host caches even idle trajectories.
export function appendOfflineAntigravityHistory(file, conversationId, sourceThreadId, messages, options = {}) {
  if (!fs.statSync(file).isFile()) throw Error('ANTIGRAVITY_DATABASE_REQUIRED');
  if (typeof sourceThreadId !== 'string' || !sourceThreadId) throw Error('ANTIGRAVITY_SOURCE_REQUIRED');
  const db = new DatabaseSync(file, {timeout: 5000});
  try {
    db.exec('BEGIN IMMEDIATE');
    const trajectoryId = identity(db, conversationId);
    const existing = new Map(readVisible(db, trajectoryId).filter(message => message.imported).map(message => [message.id, message]));
    const insert = db.prepare(`INSERT INTO steps(idx, step_type, status, has_subtrajectory, metadata, step_payload, step_format)
      VALUES (?, ?, 3, 0, ?, ?, 0)`);
    let index = db.prepare('SELECT COALESCE(MAX(idx) + 1, 0) AS next FROM steps').get().next;
    let appended = 0;
    for (const message of messages) {
      if (!['user', 'assistant'].includes(message.role) || typeof message.id !== 'string' || !message.id ||
          typeof message.text !== 'string' || !message.text.trim() ||
          !Number.isSafeInteger(message.time) || message.time < 0) throw Error('INVALID_ANTIGRAVITY_MESSAGE');
      const normalizedText = normalizeAntigravityMarkdownLinks(message.text, options);
      const normalizedMessage = normalizedText === message.text ? message : {...message, text: normalizedText};
      const id = antigravityImportId(sourceThreadId, message.id);
      const previous = existing.get(id);
      if (previous) {
        if (previous.role !== normalizedMessage.role || previous.text !== normalizedMessage.text) {
          throw Error('ANTIGRAVITY_MESSAGE_CHANGED');
        }
        continue;
      }
      insert.run(...newStep(index++, trajectoryId, conversationId, id, normalizedMessage));
      existing.set(id, normalizedMessage);
      appended++;
    }
    db.exec('COMMIT');
    return appended;
  } finally { db.close(); }
}

// Rewrites local file links inside already-imported steps on a stopped Antigravity profile.
export function rewriteAntigravityImportedLinks(file, conversationId, options = {}) {
  if (!fs.statSync(file).isFile()) throw Error('ANTIGRAVITY_DATABASE_REQUIRED');
  const dryRun = Boolean(options.dryRun);
  const db = new DatabaseSync(file, {readOnly: dryRun, timeout: 5000});
  try {
    if (!dryRun) db.exec('BEGIN IMMEDIATE');
    identity(db, conversationId);
    const rows = db.prepare('SELECT idx, step_type, status, step_format, step_payload FROM steps ORDER BY idx').all();
    const update = dryRun ? null : db.prepare('UPDATE steps SET step_payload = ? WHERE idx = ?');
    let checked = 0;
    let updated = 0;
    for (const row of rows) {
      if (row.status !== done || ![userType, assistantType].includes(row.step_type)) continue;
      if (row.step_format !== 0 || !row.step_payload) continue;
      const step = fields(row.step_payload);
      if (step.get(1)?.at(-1) !== BigInt(row.step_type) || step.get(4)?.at(-1) !== BigInt(row.status)) {
        throw Error('ANTIGRAVITY_STEP_MISMATCH');
      }
      const isUser = row.step_type === userType;
      const content = fields(binary(step, isUser ? 19 : 20));
      const nativeId = text(content, isUser ? 19 : 6);
      if (!nativeId.startsWith(importedPrefix)) continue;
      checked++;
      const items = (content.get(3) ?? []).filter(value => value instanceof Uint8Array);
      const body = isUser ? text(content, 2) || items.map(item => text(fields(item), 1)).join('') || text(content, 1)
        : text(content, 8) || text(content, 1);
      if (!body.trim()) continue;
      const rewritten = normalizeAntigravityMarkdownLinks(body, options);
      if (rewritten === body) continue;
      updated++;
      if (!dryRun) {
        const metadataBytes = binary(step, 5);
        const newContent = isUser
          ? Buffer.concat([sized(2, rewritten), sized(3, sized(1, rewritten)), sized(19, nativeId)])
          : Buffer.concat([sized(1, rewritten), sized(6, nativeId)]);
        const newPayload = Buffer.concat([
          scalar(1, row.step_type),
          scalar(4, done),
          sized(5, metadataBytes),
          sized(isUser ? 19 : 20, newContent),
        ]);
        update.run(newPayload, row.idx);
      }
    }
    if (!dryRun) db.exec('COMMIT');
    return {checked, updated};
  } catch (error) {
    if (!dryRun) try { db.exec('ROLLBACK'); } catch {}
    throw error;
  } finally {
    db.close();
  }
}
