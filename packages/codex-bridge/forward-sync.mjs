export async function pushPublicText({pending, receipt, source, sessionId, dsh, enabled = () => true, forget = () => {}}) {
  const result = {appended: 0, verified: 0, conflicts: 0, oversized: 0, deferred: false};
  if (!pending.length || !enabled()) return result;
  const snapshot = () => dsh('/snapshot?sessionId=' + encodeURIComponent(sessionId));
  const index = view => {
    if (view.targetSessionId !== sessionId || !Array.isArray(view.messages)) throw Error('DSH_BINDING_MISMATCH');
    return new Map(view.messages.map(message => [message.id, message]));
  };
  const view = await snapshot();
  const existing = index(view);
  if (view.agentStatus === 'running') return {...result, deferred: true};
  const acknowledged = new Set();
  const ready = [];
  for (const message of pending) {
    try {
      if (receipt(message, existing)) acknowledged.add(message.id);
      else if (message.text.length > 100000) result.oversized++;
      else ready.push(message);
    } catch (error) {
      if (error.message !== 'DSH_FORWARD_MESSAGE_CHANGED') throw error;
      result.conflicts++;
    }
  }
  if (acknowledged.size) forget(acknowledged);
  let batch = [];
  let bytes = 0;
  async function flush() {
    if (!enabled()) { result.deferred = true; return; }
    const written = await dsh('/append', {sessionId, source, messages: batch});
    const persisted = index(await snapshot());
    if (!batch.every(message => receipt(message, persisted))) throw Error('DSH_APPEND_NOT_READABLE');
    forget(new Set(batch.map(message => message.id)));
    result.appended += written.appendedMessages;
    result.verified += batch.length;
    batch = [];
    bytes = 0;
  }
  for (const message of ready) {
    const length = Buffer.byteLength(JSON.stringify(message));
    if (batch.length === 100 || bytes + length > 3 * 1024 * 1024) {
      await flush();
      if (result.deferred) return result;
    }
    batch.push(message);
    bytes += length;
  }
  if (batch.length) await flush();
  return result;
}

export function localDshClient(config, readToken) {
  const endpoint = new URL(config.dshUrl);
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || endpoint.username || endpoint.password || endpoint.pathname !== '/' || endpoint.search || endpoint.hash) {
    throw Error('DSH_LOOPBACK_REQUIRED');
  }
  return async (route, body = {}) => {
    const response = await fetch(endpoint.origin + route, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: {authorization: 'Bearer ' + readToken(), 'content-type': 'application/json'},
      body: JSON.stringify(body),
    });
    const value = await response.json();
    if (!response.ok) throw Error(value.error ?? 'DSH_HTTP_' + response.status);
    return value;
  };
}
