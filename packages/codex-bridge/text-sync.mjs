import fs from 'node:fs';
import path from 'node:path';
import {atomicJson, readJson, PREFIX, hash, codexId} from './history.mjs';
import {resolveRollout, rolloutRecords} from './rollout-source.mjs';

export const REVISION = '0.5.0';

export function incomingMessages(view, sessionId, identitySessionId = sessionId) {
  if (view.targetSessionId !== sessionId) throw Error('DSH_BINDING_MISMATCH');
  return (view.messages ?? []).filter(m => typeof m.id === 'string' && !m.id.startsWith('shared-chat-') &&
    ['user', 'assistant'].includes(m.role) && typeof m.text === 'string' && m.text.trim() &&
    !(m.contentTypes ?? []).some(t => !['text', 'thinking', 'reasoning'].includes(t)) && !m.operation)
    .map(m => ({id: codexId(identitySessionId, m.id), dshId: m.id, role: m.role, text: m.text, time: m.time ?? Date.now(), seq: m.seq}));
}

/** Save both directions before acknowledging an automatically created binding. */
export function persistBinding(file, binding) {
  const config = readJson(file, null);
  if (!config || !Array.isArray(config.bindings)) throw Error('INVALID_BINDING_CONFIG');
  const rows = config.bindings;
  const old = rows.find(b => b.threadId === binding.threadId);
  if (old && old.sessionId !== binding.sessionId) throw Error('BINDING_CONFLICT');
  if (rows.some(b => b.sessionId === binding.sessionId && b.threadId !== binding.threadId)) throw Error('SESSION_ALREADY_BOUND');
  const value = {...old, threadId: binding.threadId, sessionId: binding.sessionId, title: binding.title ?? '',
    identitySessionId: binding.identitySessionId ?? old?.identitySessionId ?? binding.sessionId,
    sourceFile: binding.rolloutPath ?? old?.sourceFile, ledgerFile: binding.ledger.file,
    origin: binding.origin ?? old?.origin ?? 'codex', archived: !!binding.archived, registered: binding.registered !== false,
    ...(binding.antigravityConversationId ? {antigravityConversationId: binding.antigravityConversationId} : {})};
  if (old) rows[rows.indexOf(old)] = value; else rows.push(value);
  atomicJson(file, config);
}

/** Durable per-chat forward outbox. Only complete, public response messages are collected. */
export class TextOutbox {
  constructor(file, threadId) {
    this.file = file; this.threadId = threadId;
    this.data = readJson(file, {version: 1, threadId, sourceFile: null, offset: 0, line: 0, pending: []});
    if (this.data.threadId !== threadId) throw Error('OUTBOX_BINDING_MISMATCH');
  }
  save() { atomicJson(this.file, this.data); }
  async scan(sourceFile) {
    const resolved = resolveRollout(sourceFile);
    if (!resolved) return;
    const stat = fs.statSync(resolved);
    const physicalRevision = [resolved,stat.size,stat.mtimeMs,stat.ctimeMs].join('\0');
    if(this.data.sourceFile===sourceFile && this.data.physicalRevision===physicalRevision)return;
    const next = structuredClone(this.data);
    const changedPath = next.sourceFile && path.resolve(next.sourceFile) !== path.resolve(sourceFile);
    if (!changedPath && !resolved.endsWith('.zst') && fs.statSync(resolved).size < next.offset) throw Error('SOURCE_TRUNCATED');
    const head = rolloutRecords(resolved);
    let first;
    try { first = (await head.next()).value; } finally { await head.return(); }
    const headHash = first ? hash(first.bytes) : null;
    const changedHead = next.headHash && next.headHash !== headHash;
    if (changedPath || changedHead) {
      if (first?.row?.type !== 'session_meta' || first.row.payload?.id !== this.threadId) throw Error('SOURCE_PATH_CHANGED');
      // A continuation is not the old file with a different name. Reconcile its
      // entire public prefix by stable message ID instead of reusing byte offsets.
      next.offset = 0; next.line = 0;
    }
    if (!resolved.endsWith('.zst') && fs.statSync(resolved).size < next.offset) throw Error('SOURCE_TRUNCATED');
    const known = new Set(next.pending.map(m => m.id));
    for await (const {row, end} of rolloutRecords(resolved, {offset: next.offset})) {
      next.offset = end; next.line++;
      const p = row?.payload;
      if (row?.type !== 'response_item' || p?.type !== 'message' || !['user', 'assistant'].includes(p.role)) continue;
      if (String(p.id ?? '').startsWith(PREFIX)) continue;
      if (p.role === 'assistant' && !['commentary', 'final_answer'].includes(p.phase)) continue;
      const text = (p.content ?? []).filter(b => ['text', 'input_text', 'output_text'].includes(b.type)).map(b => b.text ?? '').join('').trim();
      if (!text || (p.role === 'user' && (/^\s*<(environment_context|external_codex_apps_open_page)>/.test(text) || /^\s*# AGENTS\.md instructions\b/.test(text)))) continue;
      const id = p.id ?? 'line-' + next.line;
      if (known.has(id)) continue;
      next.pending.push({id, role: p.role, text, time: Date.parse(row.timestamp) || 0}); known.add(id);
    }
    next.sourceFile = sourceFile; next.headHash = headHash; next.physicalRevision = physicalRevision;
    // Parse/decompression failures must never advance the durable receipt cursor.
    this.data = next; this.save();
  }
  forget(ids) { this.data.pending = this.data.pending.filter(m => !ids.has(m.id)); this.save(); }
  importedId(id) { return 'shared-chat-' + hash('codex:' + this.threadId + '\0' + id); }
  reconcile(existing) {
    const acknowledged=[],ready=[],conflicts=[];
    for(const message of this.data.pending){
      try{(this.receipted(message,existing)?acknowledged:ready).push(message);}
      catch(error){if(error.message!=='DSH_FORWARD_MESSAGE_CHANGED')throw error;conflicts.push(message);}
    }
    return {acknowledged,ready,conflicts};
  }
  receipted(message, existing) {
    // Initial historical imports used the same original message ID with the
    // bare thread source. Recognize that exact identity when rescanning a file.
    const keys=[this.importedId(message.id),'shared-chat-'+hash(this.threadId+'\0'+message.id)];
    let found=false;
    for(const id of keys){const stored=existing.get(id);if(!stored)continue;
      let same=stored.text===message.text;
      if(!same&&message.role==='user'){
        const comparable=text=>{
          text=String(text??'').replace(/\r\n/g,'\n').trim();
          if(text.startsWith('# Files mentioned by the user:')){const at=text.indexOf('## My request:');if(at<0)return text;text=text.slice(at+14).replace(/<image\b[^>]*>[\s\S]*?<\/image>/g,'').trim();}
          return text.replace(/\n\n附件：[\s\S]*$/,'').trim();
        };
        same=comparable(stored.text)===comparable(message.text);
      }
      if(stored.role!==message.role||!same)throw Error('DSH_FORWARD_MESSAGE_CHANGED');found=true;
    }
    return found;
  }
}
