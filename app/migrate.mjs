import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync,existsSync,chmodSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {createApp} from './server.mjs';
import assert from 'node:assert/strict';
const digest = v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const time=v=>typeof v==='number'&&v>0?new Date(v<1e11?v*1000:v).toISOString():v||'';
export function convert(src){
 const {entities:e,tombstones:t,revision,nextProjectNumber}=src;
 if(!Number.isSafeInteger(revision)||!Number.isSafeInteger(nextProjectNumber))throw Error('Invalid source revision');
 for(const k of ['tasks','projects','notes']){
  if(!Array.isArray(e[k])||!t[k]||new Set(e[k].map(x=>x.id)).size!==e[k].length||e[k].some(x=>!x.id||Object.hasOwn(t[k],x.id)))throw Error('Invalid or deleted entity in '+k);
 }
 const ids=new Set(e.projects.map(p=>p.id));
 if(new Set(e.projects.map(p=>p.num)).size!==ids.size||e.projects.some(p=>!Number.isSafeInteger(p.num)||p.num>=nextProjectNumber||!['done','active','paused','archived'].includes(p.status)))throw Error('Project number or status needs review');
 if(e.tasks.some(x=>x.pid&&!ids.has(x.pid)))throw Error('Dangling project reference');
 const mapTime=x=>({...x,createdAt:time(x.createdAt),updatedAt:time(x.updatedAt)});
 return {revision:1,projects:e.projects.map(p=>({...mapTime(p),status:p.status==='done'?'archived':p.status,progress:p.progress||p.stage||'',nextStep:p.next||'',waitingFor:p.blocker||'',waiting:Boolean(p.blocker),legacyStatus:p.status})),tasks:e.tasks.map(x=>({...mapTime(x),projectId:x.pid||'',priority:({1:'高',2:'中',3:'中',4:'低'})[x.prio]||'中',status:x.done?'done':'todo',completedAt:time(x.doneAt)})),notes:e.notes.map(mapTime),events:[],inbox:[],settings:{nextProjectNumber,legacyRevision:revision}};
}
export async function importSnapshot(src,dir){
 if(process.env.WB_SYNC_FILE || process.env.WB_BACKUP_DIR || process.env.HERMES_URL)throw Error('Use isolated migration process');
 const state=convert(src);const hash=digest(src);const app=createApp(dir);await new Promise(r=>app.listen(0,'127.0.0.1',r));await new Promise(r=>app.close(r));
 const file=join(dir,'workdashboard.sqlite');chmodSync(file,0o600);const db=new DatabaseSync(file);
 try{
  db.exec('BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS legacy_snapshot (revision INTEGER PRIMARY KEY, hash TEXT NOT NULL, payload TEXT NOT NULL)');
  const old=db.prepare('SELECT revision,data FROM app_state WHERE id=1').get();
  const prior=db.prepare('SELECT hash FROM legacy_snapshot WHERE revision=?').get(src.revision);
  if(prior?.hash===hash){db.exec('ROLLBACK');return false;}
  if(old.revision!==0||['tasks','projects','events','notes','inbox'].some(k=>JSON.parse(old.data)[k]?.length))throw Error('Refusing to overwrite nonempty target');
  db.prepare('INSERT INTO legacy_snapshot VALUES (?,?,?)').run(src.revision,hash,JSON.stringify(src));
  db.prepare('UPDATE app_state SET revision=1,data=? WHERE id=1').run(JSON.stringify(state));
  db.exec('COMMIT');return true;
 } finally{db.close();}
}
export async function rehearse(src){
 const dir=mkdtempSync(join(tmpdir(),'wb-migrate-'));try{
  assert.equal(await importSnapshot(src,dir),true);assert.equal(await importSnapshot(src,dir),false);
  await assert.rejects(importSnapshot({...src,revision:src.revision+1},dir),/nonempty/);
  const db=new DatabaseSync(join(dir,'workdashboard.sqlite'));const snap=join(dir,'restore.sqlite');
  try{db.exec(`VACUUM INTO '${snap.replaceAll("'","''")}'`)}finally{db.close()}
  const restored=new DatabaseSync(snap,{readOnly:true});try{
   assert.equal(restored.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
   const state=JSON.parse(restored.prepare('SELECT data FROM app_state').get().data);
   if(digest(state)!==digest(convert(src))||digest(JSON.parse(restored.prepare('SELECT payload FROM legacy_snapshot').get().payload))!==digest(src))throw Error('Content mismatch');
   return {revision:src.revision,projects:state.projects.length,archived:state.projects.filter(p=>p.status==='archived').length,tasks:state.tasks.length,unassigned:state.tasks.filter(t=>!t.projectId).length,notes:state.notes.length,tombstones:Object.values(src.tombstones).reduce((n,obj)=>n+Object.keys(obj).length,0),bytes:Buffer.byteLength(JSON.stringify(state)),restore:'ok',replay:'ok',overwrite:'blocked'};
  }finally{restored.close()}
 }finally{rmSync(dir,{recursive:true,force:true})}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 let raw='';process.stdin.setEncoding('utf8');for await(const chunk of process.stdin)raw+=chunk;
 try{const data=JSON.parse(raw);if(process.argv[2]==='--new-dir'){const target=resolve(process.argv[3]);if(existsSync(target))throw Error('Destination exists');console.log({imported:await importSnapshot(data,target)})}else console.log(await rehearse(data))}catch(e){console.error('Migration aborted:',e.name,e instanceof SyntaxError?'invalid input':e.message.slice(0,90));process.exitCode=1}
}
