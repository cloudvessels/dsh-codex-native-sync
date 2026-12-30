import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';

export async function runtime(anchor) {
  const require=createRequire(anchor);
  const load=async n=>import(pathToFileURL(require.resolve(n)).href);
  const [s,f,p,c]=await Promise.all([
    load('@deepseek-ai/dsh-session'),
    load('@deepseek-ai/dsh-session-format-v3-to-v4'),
    load('@deepseek-ai/dsh-session-format-catalog/message-projections'),
    load('@deepseek-ai/cordis'),
  ]);
  const store=s.Session?.fromRestore?null:await load('@deepseek-ai/dsh-session-store');
  function validate(header,events,inheritedEventCount=0){
    const canonical={...header,delegationDepth:header.delegationDepth??0,isSeeded:header.isSeeded??false};
    f.restoreReleasedV4Artifact({header:canonical,events,inheritedEventCount},s.KNOWN_SESSION_EVENT_TYPES);
    if(s.Session?.fromRestore){
      s.Session.fromRestore(canonical.id,structuredClone(events),structuredClone(canonical),inheritedEventCount,'detached',p.currentSessionMessageProjections);
    }else if(store?.validateSessionLog){
      store.validateSessionLog(structuredClone(canonical),structuredClone(events),inheritedEventCount,'detached',p.currentSessionMessageProjections);
    }else throw Error('DSH_SESSION_VALIDATOR_UNAVAILABLE');
  }
  return {load,validate,...s,default:s.default??store?.default,...(store?.Session?{Session:store.Session}:{}),Context:c.Context};
}
