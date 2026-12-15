// Keep host-generation differences here; never open a second persistence writer.
export async function inspectSession(ctx, sessionId) {
  if (typeof ctx.sessionController.inspect === 'function') return ctx.sessionController.inspect(sessionId);
  const query = ctx.get?.('sessionQuery') ?? ctx.sessionQuery;
  if (typeof query?.observeSession !== 'function') throw Error('DSH_SESSION_QUERY_UNAVAILABLE');
  const observation = await query.observeSession(sessionId, {projectionMode: 'none', signal: AbortSignal.timeout(10000)});
  try {
    return {meta: structuredClone(observation.header), events: structuredClone(observation.events), inheritedEventCount: observation.inheritedEventCount};
  } finally { observation[Symbol.dispose](); }
}

export async function resolveSessionAgent(ctx, sessionId) {
  const owner = typeof ctx.sessionController.resolveAgent === 'function' ? ctx.sessionController : ctx.sessionController.agents;
  if (typeof owner?.resolveAgent !== 'function') throw Error('DSH_SESSION_AGENT_UNAVAILABLE');
  return owner.resolveAgent(sessionId);
}

export async function flushSessions(ctx, session) {
  if (typeof ctx.sessionPersistence.flush === 'function') return ctx.sessionPersistence.flush();
  if (typeof ctx.sessions.flush !== 'function') throw Error('DSH_SESSION_FLUSH_UNAVAILABLE');
  for (const target of session ? [session] : ctx.sessions.list()) {
    if (await ctx.sessions.flush(target) === false) throw Error('DSH_SESSION_DURABILITY_UNAVAILABLE');
  }
}

export function sessionArtifact(ctx, header) {
  // New persistence backends need not expose a filesystem path.
  return typeof ctx.sessionPersistence.locate === 'function' ? ctx.sessionPersistence.locate(header).path : null;
}
