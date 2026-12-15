import fs from 'node:fs';
import {createZstdDecompress} from 'node:zlib';

export function resolveRollout(file) {
  if (!file) return null;
  if (fs.existsSync(file)) return file;
  if (!file.endsWith('.zst') && fs.existsSync(file + '.zst')) return file + '.zst';
  return null;
}

/** Offsets are uncompressed JSONL bytes, so compression does not change them. */
export async function* rolloutRecords(file, {maxRecord = 64 * 1024 * 1024, offset = 0} = {}) {
  const resolved = resolveRollout(file);
  if (!resolved) throw Error('ROLLOUT_SOURCE_MISSING');
  const compressed = resolved.endsWith('.zst');
  const input = fs.createReadStream(resolved, {highWaterMark: 256 * 1024, ...(!compressed ? {start: offset} : {})});
  const stream = compressed ? input.pipe(createZstdDecompress()) : input;
  const fail = error => stream.destroy(error);
  if (compressed) input.on('error', fail);
  const pieces = []; let size = 0, position = compressed ? 0 : offset;
  try {
    for await (const chunk of stream) {
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(10, start), end = newline < 0 ? chunk.length : newline;
        const part = chunk.subarray(start, end); size += part.length;
        if (size > maxRecord) throw Error('ROLLOUT_RECORD_TOO_LARGE');
        if (part.length) pieces.push(part);
        if (newline < 0) break;
        const bytes = Buffer.concat(pieces, size); position += size + 1;
        size = 0; pieces.length = 0; start = newline + 1;
        if (position <= offset) continue;
        if (position - bytes.length - 1 < offset) throw Error('ROLLOUT_OFFSET_NOT_RECORD_BOUNDARY');
        yield {row: bytes.length ? JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')) : null, end: position, bytes};
      }
    }
    if (position < offset) throw Error('SOURCE_TRUNCATED');
  } finally {
    stream.destroy(); input.destroy(); if (compressed) input.off('error', fail);
  }
}
