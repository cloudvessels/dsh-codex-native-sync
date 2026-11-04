import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';

/** Injected response items do not populate the native sidebar's user-event index.
 * Repair only empty derived fields, using a durably committed real user message.
 * Never create a thread, change ownership/project, or alter its native history.
 */
export function ensureSidebarIndex(file,threadId,batches){
 const user=batches.flatMap(b=>b.messages).find(m=>m.role==='user'&&m.text?.trim());
 if(!file||!fs.existsSync(file)||!user)return false;
 const db=new DatabaseSync(file);
 try{
  db.exec('PRAGMA busy_timeout=250');
  const columns=new Set(db.prepare('pragma table_info(threads)').all().map(c=>c.name));
  if(!['id','first_user_message','title','has_user_event'].every(c=>columns.has(c)))return false;
  const row=db.prepare('select first_user_message from threads where id=?').get(threadId);
  if(!row)return false;
  if(row.first_user_message?.trim())return true;
  const preview=columns.has('preview')?", preview=case when coalesce(preview,'')='' then ? else preview end":'';
  db.prepare("update threads set first_user_message=?, has_user_event=1, title=case when coalesce(title,'')='' then ? else title end"+preview+" where id=? and coalesce(first_user_message,'')=''")
    .run(user.text,user.text.slice(0,500),...(preview?[user.text.slice(0,500)]:[]),threadId);
  return true;
 }finally{db.close();}
}
