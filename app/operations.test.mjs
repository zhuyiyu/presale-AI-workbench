import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync,writeFileSync,readdirSync,copyFileSync,mkdirSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import http from 'node:http';
import {createApp} from './server.mjs';
import {makeGuard,snapshot,startOps} from './operations.mjs';
import {rehearse,convert} from './migrate.mjs';
import {syncOnce} from './connectors.mjs';
function folder(t){const d=mkdtempSync(tmpdir()+'/wb-case-');t.after(()=>rmSync(d,{force:true,recursive:true}));return d}
async function serve(dir,secret){
 if(secret!==undefined){const file=join(dir,'auth-secret');writeFileSync(file,secret,{mode:0o600});process.env.WB_PASSWORD_FILE=file}
 let server;try{server=createApp(dir)}finally{delete process.env.WB_PASSWORD_FILE}
 await new Promise((r,j)=>{server.once('error',j);server.listen(0,'127.0.0.1',r)});
 const port=server.address().port;
 return {url:'http://127.0.0.1:'+port,port,close:()=>new Promise(r=>server.close(r))}
}
function writePublic(dir){
 const pub=join(dir,'public');mkdirSync(pub,{recursive:true});
 for(const [name,body] of [['index.html','<title>app</title>'],['login.html','<title>login</title>'],['login.css','body{color:#111}'],['login.js','console.log("login")'],['app.js','console.log("app")'],['style.css','body{}']])writeFileSync(join(pub,name),body);
}
function raw(port,path,{method='GET',headers={},body}={}){
 return new Promise((resolve,reject)=>{
  const req=http.request({host:'127.0.0.1',port,path,method,headers},res=>{
   const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>{
    const text=Buffer.concat(chunks).toString('utf8');let json=null;try{json=text?JSON.parse(text):null}catch{}
    resolve({status:res.statusCode,headers:res.headers,body:text,json});
   });
  });
  req.on('error',reject);if(body!==undefined)req.write(body);req.end();
 });
}
function setCookies(res){const value=res.headers['set-cookie'];return Array.isArray(value)?value:value?[value]:[]}
function cookieValue(res){const c=setCookies(res).find(x=>x.startsWith('wb_session='));return c?c.split(';')[0]:''}
function login(port,{host,origin,token,headers={}}){return raw(port,'/api/login',{method:'POST',headers:{Host:host,Origin:origin,'Content-Type':'application/json',...headers},body:JSON.stringify({token})})}

test('makeGuard requires credentials for production, UAT and connected modes and keeps temporary test mode',t=>{
 for(const env of [{WB_MODE:'production'},{WB_MODE:'uat'},{HERMES_TOKEN:'x'},{HERMES_URL:'http://x'},{WB_SYNC_FILE:'x'}])assert.throws(()=>makeGuard(env),/required/);
 const guard=makeGuard({});assert.equal(typeof guard,'function');assert.equal(guard({headers:{}}),true);
 const dir=folder(t),file=dir+'/short';writeFileSync(file,'short');assert.throws(()=>makeGuard({WB_PASSWORD_FILE:file}),/24/);
});
test('login gate serves public health/login assets, redirects pages and returns 401 JSON without Basic challenge',async t=>{
 const dir=folder(t);writePublic(dir);const secret=randomUUID();const app=await serve(dir,secret);
 try{
  assert.equal((await fetch(app.url+'/health')).status,200);
  for(const [path,type] of [['/login',/text\/html/],['/login.css',/text\/css/],['/login.js',/javascript/]]){
   const r=await fetch(app.url+path);assert.equal(r.status,200,path);assert.match(r.headers.get('content-type')||'',type);
  }
  assert.equal((await fetch(app.url+'/login',{method:'HEAD'})).status,200);
  for(const path of ['/','/index.html'])for(const method of ['GET','HEAD']){
   const r=await fetch(app.url+path,{method,redirect:'manual'});assert.equal(r.status,303,method+' '+path);assert.equal(r.headers.get('location'),'/login');
  }
  for(const path of ['/api/state','/api/operations','/app.js','/style.css','/missing','/api/doc?projectId=p']){
   const r=await fetch(app.url+path);assert.equal(r.status,401,path);assert.match(r.headers.get('content-type')||'',/application\/json/);
   assert.equal(r.headers.get('www-authenticate'),null);assert.equal((await r.json()).error.code,'unauthorized');
  }
  const basic='Basic '+Buffer.from('work:'+secret).toString('base64');
  const old=await fetch(app.url+'/api/state',{headers:{Authorization:basic}});assert.equal(old.status,401);assert.equal(old.headers.get('www-authenticate'),null);
 }finally{await app.close()}
});
test('POST /api/login rejects wrong, oversized and cross-origin requests and issues a Host-bound session cookie',async t=>{
 const dir=folder(t);writePublic(dir);const secret=randomUUID();const app=await serve(dir,secret);const base=app.url,host='127.0.0.1:'+app.port;
 try{
  for(const headers of [{'Content-Type':'application/json'},{'Content-Type':'application/json',Origin:'https://evil.example'},{'Content-Type':'application/json',Origin:'http://localhost:'+app.port}]){
   const r=await raw(app.port,'/api/login',{method:'POST',headers,body:JSON.stringify({token:secret})});assert.equal(r.status,403);assert.equal(setCookies(r).length,0);
  }
  const crossSite=await login(app.port,{host,origin:base,token:secret,headers:{'Sec-Fetch-Site':'cross-site'}});assert.equal(crossSite.status,403);assert.equal(setCookies(crossSite).length,0);
  const wrong=await login(app.port,{host,origin:base,token:'wrong-'+secret});assert.equal(wrong.status,401);assert.equal(wrong.headers['www-authenticate'],undefined);assert.equal(setCookies(wrong).length,0);
  assert.equal((await login(app.port,{host,origin:base,token:'x'.repeat(5000)})).status,400);
  assert.equal((await raw(app.port,'/api/login',{method:'POST',headers:{Host:host,Origin:base,'Content-Type':'application/json'},body:JSON.stringify({token:123})})).status,400);
  const ok=await login(app.port,{host,origin:base,token:secret});assert.equal(ok.status,200);assert.deepEqual(ok.json,{ok:true});
  const cookies=setCookies(ok);assert.equal(cookies.length,1);const sc=cookies[0];
  assert.match(sc,/^wb_session=[A-Za-z0-9_-]{43};/);assert.match(sc,/HttpOnly/i);assert.match(sc,/SameSite=Lax/i);assert.match(sc,/Path=\//);assert.match(sc,/Max-Age=86400/);
  assert.doesNotMatch(sc,/;\s*Secure/i);assert.doesNotMatch(sc,/Domain=/i);
  const cookie=cookieValue(ok);
  assert.equal((await raw(app.port,'/api/state',{headers:{Host:host,Cookie:cookie}})).status,200);
  assert.equal((await raw(app.port,'/',{headers:{Host:host,Cookie:cookie}})).status,200);
  const bounce=await raw(app.port,'/login',{headers:{Host:host,Cookie:cookie}});assert.equal(bounce.status,303);assert.equal(bounce.headers.location,'/');
  assert.equal((await raw(app.port,'/api/state',{headers:{Host:host}})).status,401);
  assert.equal((await raw(app.port,'/api/state',{headers:{Host:'localhost:'+app.port,Cookie:cookie}})).status,401);
 }finally{await app.close()}
});
test('configured https host accepts only https same-origin login and sets Secure cookie while ignoring proxy headers',async t=>{
 const prev={a:process.env.WB_ALLOWED_HOSTS,h:process.env.WB_HTTPS_ONLY_HOSTS,s:process.env.WB_SECURE_HOSTS};
 process.env.WB_ALLOWED_HOSTS='localhost,127.0.0.1,workbench.example.com';
 process.env.WB_HTTPS_ONLY_HOSTS='workbench.example.com';
 process.env.WB_SECURE_HOSTS='workbench.example.com';
 const dir=folder(t);writePublic(dir);const secret=randomUUID();const app=await serve(dir,secret);const host='workbench.example.com',origin='https://workbench.example.com';
 try{
  assert.equal((await raw(app.port,'/api/state',{headers:{Host:host}})).status,401);
  const httpOrigin=await login(app.port,{host,origin:'http://workbench.example.com',token:secret});assert.equal(httpOrigin.status,403);assert.equal(setCookies(httpOrigin).length,0);
  const ok=await login(app.port,{host,origin,token:secret,headers:{'X-Forwarded-Proto':'http','X-Forwarded-Host':'evil.example','X-Forwarded-For':'203.0.113.9'}});
  assert.equal(ok.status,200);const sc=setCookies(ok)[0];assert.match(sc,/;\s*Secure/i);assert.match(sc,/HttpOnly/i);assert.match(sc,/SameSite=Lax/i);
  const cookie=cookieValue(ok);
  assert.equal((await raw(app.port,'/api/state',{headers:{Host:host,Cookie:cookie}})).status,200);
  assert.equal((await raw(app.port,'/api/state',{headers:{Host:host,'X-Forwarded-Host':'localhost','X-Forwarded-Proto':'https'}})).status,401);
  const cross=await raw(app.port,'/api/state',{headers:{Host:'evil.example'}});assert.equal(cross.status,403);
  const out=await raw(app.port,'/api/logout',{method:'POST',headers:{Host:host,Origin:origin,Cookie:cookie}});assert.equal(out.status,200);assert.match(setCookies(out)[0],/;\s*Secure/i);
 }finally{
  if(prev.a===undefined)delete process.env.WB_ALLOWED_HOSTS;else process.env.WB_ALLOWED_HOSTS=prev.a;
  if(prev.h===undefined)delete process.env.WB_HTTPS_ONLY_HOSTS;else process.env.WB_HTTPS_ONLY_HOSTS=prev.h;
  if(prev.s===undefined)delete process.env.WB_SECURE_HOSTS;else process.env.WB_SECURE_HOSTS=prev.s;
  await app.close();
 }
});
test('failed logins are rate limited per socket peer with 429 despite forged proxy headers',async t=>{
 const dir=folder(t);writePublic(dir);const secret=randomUUID();const app=await serve(dir,secret);const base=app.url,host='127.0.0.1:'+app.port;
 try{
  let limited=false,firstStatus;
  for(let i=0;i<12;i++){
   const r=await login(app.port,{host,origin:base,token:'bad-'+i,headers:{'X-Forwarded-For':'198.51.100.'+i,'X-Real-IP':'198.51.100.'+i}});
   if(firstStatus===undefined)firstStatus=r.status;
   assert.equal(r.headers['www-authenticate'],undefined);
   if(r.status===429){limited=true;break}
   assert.equal(r.status,401);
  }
  assert.equal(firstStatus,401);assert.equal(limited,true,'expected 429 after repeated failures');
  const blocked=await login(app.port,{host,origin:base,token:secret,headers:{'X-Forwarded-For':'198.51.100.200'}});assert.equal(blocked.status,429);assert.equal(setCookies(blocked).length,0);
 }finally{await app.close()}
});
test('same-origin logout revokes session, clears cookie and blocks replay; cross-origin logout is rejected',async t=>{
 const dir=folder(t);writePublic(dir);const secret=randomUUID();const app=await serve(dir,secret);const base=app.url,host='127.0.0.1:'+app.port;
 try{
  const ok=await login(app.port,{host,origin:base,token:secret});assert.equal(ok.status,200);const cookie=cookieValue(ok);
  assert.equal((await raw(app.port,'/api/state',{headers:{Host:host,Cookie:cookie}})).status,200);
  for(const headers of [{Host:host,Cookie:cookie},{Host:host,Cookie:cookie,Origin:'https://evil.example'},{Host:host,Cookie:cookie,Origin:'http://localhost:'+app.port},{Host:host,Cookie:cookie,Origin:base,'Sec-Fetch-Site':'cross-site'}]){
   const r=await raw(app.port,'/api/logout',{method:'POST',headers});assert.equal(r.status,403);assert.equal(setCookies(r).length,0);
  }
  assert.equal((await raw(app.port,'/api/state',{headers:{Host:host,Cookie:cookie}})).status,200);
  const out=await raw(app.port,'/api/logout',{method:'POST',headers:{Host:host,Origin:base,Cookie:cookie}});
  assert.equal(out.status,200);assert.deepEqual(out.json,{ok:true});
  const cleared=setCookies(out)[0];assert.match(cleared,/^wb_session=;/);assert.match(cleared,/Max-Age=0/);assert.match(cleared,/HttpOnly/i);assert.match(cleared,/SameSite=Lax/i);assert.match(cleared,/Path=\//);assert.doesNotMatch(cleared,/;\s*Secure/i);
  const replay=await raw(app.port,'/api/state',{headers:{Host:host,Cookie:cookie}});assert.equal(replay.status,401);
  const again=await raw(app.port,'/api/logout',{method:'POST',headers:{Host:host,Origin:base}});assert.equal(again.status,200);
 }finally{await app.close()}
});
test('WAL snapshot into separate directory restores complete app and Markdown versions',async t=>{
 const d=folder(t),app=await serve(d);const post=async(path,body)=>assert.equal((await fetch(app.url+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})).status,200);
 const db=new DatabaseSync(d+'/workdashboard.sqlite');try{
 await post('/api/state',{baseRevision:0,projects:[{id:'p'}]});await post('/api/doc',{projectId:'p',taskId:'',baseVersion:0,markdown:'one'});await post('/api/doc',{projectId:'p',taskId:'',baseVersion:1,markdown:'two'});
 const result=await snapshot(db,d+'/snap');assert.equal(result.documents,2);assert.equal(result.revision,1);
 assert.equal(readdirSync(d+'/snap').length,1);
 mkdirSync(d+'/restore');copyFileSync(d+'/snap/'+readdirSync(d+'/snap').find(f=>f.endsWith('.sqlite')),d+'/restore/workdashboard.sqlite');
 const replica=await serve(d+'/restore');try{const doc=await (await fetch(replica.url+'/api/doc?projectId=p')).json();assert.equal(doc.markdown,'two');assert.equal(doc.history.length,2)}finally{await replica.close()}
 }finally{db.close();await app.close()}
});
test('connector scheduling denies missing grant and imports read-only calendar with valid configuration',async t=>{
 const d=folder(t);const app=await serve(d);await app.close();const db=new DatabaseSync(d+'/workdashboard.sqlite');
 try{for(const enabled of [false,true]){
 writeFileSync(d+'/sync',JSON.stringify(enabled?{calendar:{enabled:true,icalText:'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:abc\r\nDTSTART:20261218T130000\r\nDTEND:20261218T140000\r\nSUMMARY:Test\r\nEND:VEVENT\r\nEND:VCALENDAR'}}:{todoist:{enabled:true,projectId:'blocked'}}));
 const ops=startOps(db,{WB_SYNC_FILE:d+'/sync'});await new Promise(r=>setTimeout(r,45));await ops.stop();assert.equal(ops.info.sync.ok,enabled);
 assert.equal(JSON.parse(db.prepare('SELECT data FROM app_state').get().data).events.length,Number(enabled));}}
 finally{db.close()}
});
test('no remote creates for personal, migrated completed, waiting and excluded tasks',async t=>{
 const d=folder(t);const app=await serve(d);await app.close();const db=new DatabaseSync(d+'/workdashboard.sqlite');try{const tasks=[{personal:true},{work:false},{createdRevision:88,status:'done'},{waiting:true},{source:'Outlook'},{syncTodoist:false}].map((x,i)=>({id:String(i),title:'test',...x}));
 db.prepare('UPDATE app_state SET data=?').run(JSON.stringify({tasks,projects:[],notes:[],events:[],inbox:[],settings:{},revision:0}));let n=0;
 const block=async()=>{n++;throw Error('unexpected')};const result=await syncOnce(db,{todoist:{enabled:true,projectId:'dedicated',adapter:{listTasks:async()=>[],createTask:block,completeTask:block,updateTask:block}}});assert.equal(n,0);assert.equal(result.todoist.errors,0);assert.equal(result.todoist.error,undefined);
 }finally{db.close()}
});
test('ambiguous creates stay on hold after restart with both remote services',async t=>{
 const d=folder(t),app=await serve(d);await app.close();const file=d+'/workdashboard.sqlite';let db=new DatabaseSync(file);
 const row={projects:[],tasks:[{id:'t',title:'test'}],events:[],notes:[{id:'n',text:'test'}],inbox:[],settings:{},revision:0};db.prepare('UPDATE app_state SET data=?').run(JSON.stringify(row));
 const count={task:0,note:0};const failed=k=>async()=>{count[k]++;throw Error('response lost')};
 const cfg={todoist:{enabled:true,projectId:'dedicated',adapter:{holdAmbiguousCreates:true,listTasks:async()=>[],createTask:failed('task'),updateTask:failed('task'),completeTask:failed('task')}},siyuan:{enabled:true,notebookId:'isolated',rootPath:'/uat',adapter:{holdAmbiguousCreates:true,getDoc:async()=>null,createDoc:failed('note'),updateDoc:failed('note')}}};
 try{await syncOnce(db,cfg);db.close();db=new DatabaseSync(file);await syncOnce(db,cfg);assert.deepEqual(count,{task:1,note:1});assert.equal(db.prepare("SELECT count(*) n FROM connector_conflicts WHERE reason='verify_remote_before_recreate'").get().n,2)}finally{db.close()}
});
test('migration preserves fields, rejects orphan, duplicate, deleted and unknown status',async()=>{
 const src={revision:45,nextProjectNumber:7,tombstones:{projects:{},tasks:{z:2},notes:{}},entities:{projects:[{id:'p',num:6,status:'done',next:'test'}],tasks:[{id:'t',pid:'',done:true,prio:1}],notes:[]}};
 const check=await rehearse(src);assert.equal(check.archived,1);assert.equal(check.unassigned,1);assert.equal(check.tombstones,1);
 for(const f of [x=>x.entities.tasks[0].pid='bad',x=>x.entities.tasks.push(x.entities.tasks[0]),x=>x.entities.tasks[0].id='z',x=>x.entities.projects[0].status='other']){const s=structuredClone(src);f(s);assert.throws(()=>convert(s))}
});
