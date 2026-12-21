import {DatabaseSync,backup} from 'node:sqlite';
import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';
import {chmodSync,existsSync,mkdirSync,readFileSync,readdirSync,renameSync,unlinkSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {syncOnce} from './connectors.mjs';
import {buildConfig} from './http-adapters.mjs';
const hash=s=>createHash('sha256').update(s).digest();
export const SESSION_COOKIE='wb_session';
export const MAX_TOKEN_LENGTH=4096;
const SESSION_TTL_MS=86400*1000,MAX_SESSIONS=1024;
const LOGIN_FAILURE_LIMIT=5,LOGIN_WINDOW_MS=15*60*1000,MAX_LIMIT_ENTRIES=4096;
function readCookie(header,name){
 if(typeof header!=='string')return '';
 for(const part of header.split(';')){
  const i=part.indexOf('=');if(i<0)continue;
  if(part.slice(0,i).trim()===name)return part.slice(i+1).trim();
 }
 return '';
}
function normalizeHost(host){return typeof host==='string'?host.trim().toLowerCase():''}
function isLoopbackHost(host){const h=normalizeHost(host);return !h||h==='127.0.0.1'||h==='localhost'||h==='::1'||h==='[::1]'}
export function makeGuard(env){
 const f=env.WB_PASSWORD_FILE;
 const inline=typeof env.WB_PASSWORD==='string'?env.WB_PASSWORD.trim():'';
 const nonLoopback=Boolean(env.HOST&&!isLoopbackHost(env.HOST));
 const requireFlag=env.WB_REQUIRE_AUTH==='true'||env.WB_REQUIRE_AUTH==='1';
 const required=env.WB_MODE==='production'||env.WB_MODE==='uat'||requireFlag||nonLoopback||env.WB_SYNC_FILE||env.HERMES_URL||env.HERMES_TOKEN;
 if(!f&&!inline){
  if(required)throw Error('WB_PASSWORD_FILE required for production, UAT, non-loopback or connected mode');
  const allow=()=>true;
  return Object.assign(allow,{enabled:false,verifyPassword:()=>false,createSession:()=>'',revokeSession:()=>false,loginAllowed:()=>true,recordLoginFailure:()=>1,clearLoginFailures:()=>{}});
 }
 const password=f?readFileSync(f,'utf8').trim():inline;
 if(password.length<24)throw Error('Use at least 24 random characters');
 const expected=hash(password);
 const sessions=new Map(),attempts=new Map();
 const enabled=true;
 function prune(now){
  for(const [token,session] of sessions)if(session.expiresAt<=now)sessions.delete(token);
 }
 function authenticate(request){
  if(!enabled)return true;
  const token=readCookie(request.headers.cookie,SESSION_COOKIE);
  if(!token)return false;
  const session=sessions.get(token);
  if(!session)return false;
  if(session.expiresAt<=Date.now()){sessions.delete(token);return false;}
  const host=normalizeHost(request.headers.host);
  return Boolean(host)&&session.host===host;
 }
 return Object.assign(authenticate,{
  enabled,
  verifyPassword(token){
   if(!enabled||typeof token!=='string'||token.length>MAX_TOKEN_LENGTH)return false;
   return timingSafeEqual(hash(token),expected);
  },
  createSession(host){
   const bound=normalizeHost(host);if(!enabled||!bound)return '';
   const now=Date.now();prune(now);while(sessions.size>=MAX_SESSIONS){const oldest=sessions.keys().next().value;if(oldest===undefined)break;sessions.delete(oldest)}
   const token=randomBytes(32).toString('base64url');
   sessions.set(token,{host:bound,expiresAt:now+SESSION_TTL_MS});
   return token;
  },
  revokeSession(token,host){
   if(typeof token!=='string'||!token)return false;
   const session=sessions.get(token);if(!session)return false;
   if(session.expiresAt<=Date.now()){sessions.delete(token);return false;}
   if(session.host!==normalizeHost(host))return false;
   sessions.delete(token);return true;
  },
  loginAllowed(peer){
   const key=String(peer||''),entry=attempts.get(key);
   if(!entry)return true;
   if(entry.resetAt<=Date.now()){attempts.delete(key);return true;}
   return entry.count<LOGIN_FAILURE_LIMIT;
  },
  recordLoginFailure(peer){
   const key=String(peer||''),now=Date.now(),entry=attempts.get(key);
   if(!entry||entry.resetAt<=now){
    attempts.delete(key);attempts.set(key,{count:1,resetAt:now+LOGIN_WINDOW_MS});
    while(attempts.size>MAX_LIMIT_ENTRIES){const oldest=attempts.keys().next().value;if(oldest===undefined)break;attempts.delete(oldest)}
   }else entry.count++;
   return attempts.get(key).count;
  },
  clearLoginFailures(peer){attempts.delete(String(peer||''))},
 });
}
export function checkSnapshot(file){
 const db=new DatabaseSync(file,{readOnly:true});
 try{
  if(db.prepare('PRAGMA integrity_check').get().integrity_check!=='ok')throw Error('integrity check failed');
  const row=db.prepare('SELECT revision,data FROM app_state WHERE id=1').get();const s=JSON.parse(row.data);
  if(s.revision!==row.revision||!['tasks','projects','events','notes','inbox'].every(k=>Array.isArray(s[k])))throw Error('invalid snapshot');
  return {revision:row.revision,documents:db.prepare('SELECT count(*) AS n FROM document_versions').get().n};
 }finally{db.close()}
}
export async function snapshot(db,dir){
 mkdirSync(dir,{recursive:true,mode:0o700});const id='wb-'+Date.now();const dest=join(dir,id+'.sqlite');const tmp=dest+'.partial';
 if(existsSync(dest)||existsSync(tmp))throw Error('snapshot already exists');
 await backup(db,tmp);chmodSync(tmp,0o600);
 const standalone=new DatabaseSync(tmp);
 try{if(standalone.prepare('PRAGMA journal_mode=DELETE').get().journal_mode!=='delete')throw Error('snapshot not standalone')}finally{standalone.close()}
 const checks=checkSnapshot(tmp);renameSync(tmp,dest);
 const files=readdirSync(dir).filter(x=>/^wb-\d{13}\.sqlite$/.test(x)).sort();
 for(const old of files.slice(0,-28))unlinkSync(join(dir,old));
 return {...checks,at:new Date().toISOString()};
}
export function startOps(db,env){
 const info={backup:{enabled:!!env.WB_BACKUP_DIR},sync:{enabled:!!env.WB_SYNC_FILE}};
 let stopped=false,active=null;const timers=[];
 function schedule(fn,interval){const t=setInterval(fn,interval);t.unref();timers.push(t);fn()}
 function run(key,work){if(stopped||info[key].running)return;info[key].running=true;
  active=Promise.resolve(active).then(async()=>{
   if(stopped)return;
   try{info[key]={enabled:true,ok:true,...await work()}}catch{info[key]={enabled:true,ok:false,at:new Date().toISOString()};console.error('workdashboard '+key+' failed')}
  });
 }
 if(env.WB_BACKUP_DIR)schedule(()=>run('backup',()=>snapshot(db,resolve(env.WB_BACKUP_DIR))),6*3600*1000);
 if(env.WB_SYNC_FILE)schedule(()=>run('sync',async()=>{
  const raw=JSON.parse(readFileSync(env.WB_SYNC_FILE,'utf8'));
  for(const key of ['siyuan','todoist'])if(raw[key]?.enabled && raw[key].allowWrites!==true)throw Error('explicit write scope required');
  if(raw.siyuan?.enabled && (!raw.siyuan.rootPath || raw.siyuan.rootPath.trim()==='/' || !raw.siyuan.notebookId))throw Error('dedicated root required');
  if(raw.todoist?.enabled && !raw.todoist.projectId)throw Error('dedicated project required');
  const result=await syncOnce(db,buildConfig(raw));const {siyuan:s,todoist:t,calendar:c}=result;
  const retries=(s.pendingRetries||0)+(t.pendingRetries||0)+(c.pendingRetries||0);
  const conflicts=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='connector_conflicts'").get()?db.prepare('SELECT count(*) AS n FROM connector_conflicts').get().n:0;
  return {at:result.now,disabled:result.disabled,retries,conflicts,ok:!(retries||conflicts||s.error||t.error||c.error||s.documents.errors||s.notes.errors||t.errors||c.errors)};
 }),5*60000);
 return {info,stop(){stopped=true;timers.forEach(clearInterval);return active?.catch(()=>{})}};
}
