import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultAiPolicyForRole,defaultModuleFlagsForRole,type Actor } from '@workbench/shared';
import { openDatabase } from '../src/db/client.js';
import { createActionEngine } from '../src/actions/engine.js';
import { SseHub } from '../src/sse/hub.js';
import { createApiApp } from '../src/app.js';

import { createUserApiToken } from '../src/auth/service.js';
import type { RelayBridge } from '../src/ai/relay-bridge.js';
type Data=Record<string,unknown>;
function http(t:test.TestContext,reply=''){
 const f=fixture(t);
 const {plainToken}=createUserApiToken(f.db,{userId:'u',name:'test',scopes:['full'],allowDirectWrite:true});
 const relayBridge={isOnline:()=>true,ask:async()=>reply,askTurn:async()=>({kind:'text',text:reply}),getCatalog:()=>({defaultModel:'test',models:[]}),getConnectedAgent:()=>null} as unknown as RelayBridge;
 const {app}=createApiApp({db:f.db,relayBridge});
 const post=async(path:string,data:Data)=>{
   const res=await app.request('http://localhost/api/'+path,{method:'POST',headers:{Authorization:`Bearer ${plainToken}`,'Content-Type':'application/json'},body:JSON.stringify(data)});
   const result=await res.json() as any;
   return {status:res.status,...result};
 };
 return {...f,post};
}
test('API mixed retries, confirm, undo',async t=>{
 const f=http(t);const data={suggestions:[{actionName:'task.update',payload:{id:'a',note:'记事'}},{action:'task.update',payload:{id:'foreign',note:'不可写'}}]};
 const r=await f.post('agent/propose',data);assert.equal(r.count,1);assert.equal(r.failures.length,1);
 await f.post('agent/propose',data);assert.equal(f.db.prepare('SELECT COUNT(*) n FROM inbox_suggestions').get()!.n,1);
 const id=r.items[0].id;
 const c=await f.post('actions/inbox.confirm',{payload:{id}});assert.equal(c.status,200);assert.equal(f.task().note,'记事');
 const undo=await f.post('actions/inbox.undo',{payload:{batchId:c.batchId}});assert.equal(undo.status,200);assert.equal(f.task().note,'');
});
test('API AI direct and round isolation',async t=>{
 const f=http(t,'建议\n```wb-suggestions\n'+JSON.stringify(['secret','a','b','foreign'].map(id=>({actionName:'task.update',payload:{id,note:'新值'},intent:id==='a'||id==='b'?'suggestion':'explicit_command'})))+'\n```');
 f.run('project.create',{id:'p',name:'项目'});
 const res=await f.post('ai/chat',{scopeId:'project:p',message:'调整任务'});assert.equal(res.status,200);assert.equal(res.suggestions.length,2);assert.equal(res.appliedReceipts.length,0);assert.equal(f.task('secret').note,'');assert.equal(f.task('foreign').note,'');
 assert.deepEqual(res.suggestions.map((x:any)=>JSON.parse(x.source_json).order),[1,2]);assert.ok(res.roundId.startsWith('chat_'));
});
test('API triage failure leaves pending',async t=>{
 const f=http(t,JSON.stringify([{captureId:'cap',actionName:'task.create',payload:{title:'任务',estimatedMinutes:-5}}]));f.run('capture.create',{id:'cap',content:'任务'});
 const res=await f.post('captures/triage',{});assert.equal(res.status,200);assert.equal(res.triagedCount,0);assert.equal(f.db.prepare('SELECT status FROM captures').get()!.status,'pending');
});
test('manual move denied on task, note and event',t=>{const f=fixture(t);for(const kind of ['task','note','event']){f.run(kind+'.create',{id:'move',title:'x',content:'x',startDate:'2026-12-24'});assert.throws(()=>f.run(kind+'.update',{id:'move',projectId:'other'}));}});
test('permission revoked before confirm',t=>{const f=fixture(t);f.db.exec(`UPDATE projects SET visibility='shared' WHERE id='other'; INSERT INTO project_members(project_id,user_id,role,added_at) VALUES('other','u','editor','')`);f.propose('project.update',{id:'other',nextStep:'复核'});f.db.exec('DELETE FROM project_members');assert.throws(()=>f.confirm());});
test('concurrent drift still prevents undo',t=>{const f=fixture(t);f.propose('task.update',{id:'a',note:'建议'});const c=f.confirm();f.run('task.update',{id:'a',note:'人工'});assert.throws(()=>f.run('inbox.undo',{batchId:c.batchId}));assert.equal(f.task().note,'人工')});
test('legacy date preserved and atomic undo',t=>{const f=fixture(t);f.db.exec(`INSERT INTO inbox_suggestions(id,user_id,action_name,status,source_json,payload_json,summary_zh,created_at,updated_at) VALUES('i','u','top3','pending','{}','{"taskIds":["b","a"]}','','2025-12-24','2025-12-24')`);const c=f.confirm();for(const id of ['a','b'])assert.equal(f.task(id).pinned_top3_date,'2025-12-24');f.run('inbox.undo',{batchId:c.batchId});for(const id of ['a','b'])assert.equal(f.task(id).pinned_top3_date,'')});

function fixture(t:test.TestContext){
 const db=openDatabase(':memory:',{initSchema:true}); t.after(()=>db.close());
 const engine=createActionEngine(db,new SseHub());
 const actor:Actor={userId:'u',username:'u',displayName:'测试',role:'super_admin',status:'active',authType:'session',moduleFlags:defaultModuleFlagsForRole('super_admin'),aiPolicy:defaultAiPolicyForRole('super_admin'),allowDirectWrite:false,tenantId:'default'};
 for(const id of ['u','v']) db.prepare(`INSERT INTO users(id,username,display_name,password_hash,role,status,module_flags_json,ai_policy_json,created_at,updated_at) VALUES(?,?,?,'hash','super_admin','active','{}','{}','','')`).run(id,id,id);
 const run=(actionName:string,payload:Data,userId='u')=>engine.execute({actor:{...actor,userId},actionName,payload});
 run('project.create',{id:'other',name:'他人'},'v');run('project.create',{id:'iso',name:'隔离',aiScopePolicy:'isolated'});
 for(const id of ['a','b','c','d','secret','foreign']) run('task.create',{id,title:id,projectId:id==='secret'?'iso':null},id==='foreign'?'v':'u');
 const propose=(targetAction:string,payload:Data,id='i')=>run('inbox.propose',{id,targetAction,payload,source:{scopeId:'project:iso',roundId:'fake'}});
 const confirm=(id='i',payloadOverride?:Data)=>run('inbox.confirm',{id,payloadOverride});
 const task=(id='a')=>db.prepare('SELECT * FROM tasks WHERE id=?').get(id)!;
 return {db,actor,run,propose,confirm,task};
}
const good:[string,Data][]=[['capture.create',{content:'速记'}],['shutdown.commit',{tomorrowTop3Ids:['a','b']}],['task.to_waiting',{id:'a',waitingFor:'客户'}],['task.postpone',{taskIds:['a','b'],dueDate:'2027-01-10'}],['note.create',{content:'记录'}],['event.create',{title:'会面',startDate:'2027-01-11'}],['doc.save',{projectId:'personal:test',markdown:'文档'}],['project.create',{name:'项目'}]];
for(const [name,data] of good)test(`apply and undo ${name}`,t=>{const f=fixture(t);f.propose(name,data);const c=f.confirm();assert.ok(c.batchId);const u=f.run('inbox.undo',{batchId:c.batchId});assert.ok(Number(u.data.restoredCount)>0);assert.equal(f.task().pinned_top3_date,'');assert.equal(f.task().due_date,'')});
const bad:[string,Data][]=[['task.update',{id:'foreign',priority:'高'}],['task.update',{id:'secret',note:'x'}],['task.update',{id:'a',projectId:'other'}],['top3',{taskIds:['a','secret']}],['top3',{taskIds:['a','missing']}],['task.update',{id:'a',due:'2026-02-30'}],['task.schedule_block',{id:'a',scheduledDate:'2026-12-25',scheduledStart:'',scheduledEnd:''}],['task.create',{title:'x',estimatedMinutes:-1}],['capture.delete',{id:'missing'}],['shutdown.commit',{}],['shutdown.commit',{tomorrowTop3Ids:['secret']}],['task.update',{id:'a',unknown:true}],['task.update',{id:'a',priority:'高',expectedVersion:5}]];
for(const [i,[name,p]] of bad.entries()) test(`reject ${i} ${name}`,t=>{const f=fixture(t);assert.throws(()=>f.propose(name,p));assert.equal(f.db.prepare('SELECT * FROM inbox_suggestions').get(),undefined)});
test('malformed date alias and partial updates fail closed',t=>{const f=fixture(t);assert.throws(()=>f.propose('task.update',{id:'a',note:'x',unknown:true}));});
test('TOP3 no silent substitution',t=>{const f=fixture(t);f.propose('top3',{taskIds:['a','b']});assert.throws(()=>f.run('inbox.update',{id:'i',payload:{id:'a',taskIds:[]}}));f.run('task.update',{id:'b',status:'done'});assert.throws(()=>f.confirm());assert.equal(f.task().pinned_top3_date,'')});
test('historical stale date existing value no baseline',t=>{const f=fixture(t);f.run('task.schedule_block',{id:'a',scheduledDate:'2026-12-28',scheduledStart:'09:00',scheduledEnd:'10:00'});f.db.exec(`INSERT INTO inbox_suggestions(id,user_id,action_name,status,source_json,payload_json,summary_zh,created_at,updated_at) VALUES('i','u','task.schedule_block','pending','{}','{"id":"a","scheduledDate":"2026-12-25","scheduledStart":"11:00","scheduledEnd":"12:00"}','','2099-12-24','2099-12-24')`);assert.throws(()=>f.confirm());assert.equal(f.task().scheduled_start,'09:00')});
test('manual edit and source authenticity',t=>{const f=fixture(t);f.propose('task.create',{title:'任务'});const title='这是人工明确保留的很长任务标题（此处文字需要保留在标题当中）';f.run('inbox.update',{id:'i',payload:{title,note:'原备注'}});const row=f.db.prepare('SELECT source_json,summary_zh FROM inbox_suggestions').get()!;assert.equal(JSON.parse(String(row.source_json)).roundId,undefined);assert.match(String(row.summary_zh),/人工/);const c=f.confirm();assert.equal((c.data.applied as any).task.title,title);assert.equal((c.data.applied as any).task.note,'原备注')});
test('stale legacy schedule',t=>{const f=fixture(t);f.run('task.schedule_block',{id:'a',scheduledDate:'2026-12-28',scheduledStart:'09:00',scheduledEnd:'10:00'});f.db.exec(`INSERT INTO inbox_suggestions(id,user_id,action_name,status,source_json,payload_json,summary_zh,created_at,updated_at) VALUES('i','u','task.schedule_block','pending','{}','{"id":"a","scheduledDate":"2026-12-25"}','','2026-12-24','2026-12-24')`);assert.throws(()=>f.confirm());assert.equal(f.task().scheduled_start,'09:00')});
test('independent writes then reverse undo',t=>{const f=fixture(t);f.propose('task.update',{id:'a',note:'first'});f.propose('task.update',{id:'a',priority:'高'},'j');const x=f.confirm(),y=f.confirm('j');f.run('inbox.undo',{batchId:y.batchId});f.run('inbox.undo',{batchId:x.batchId});assert.equal(f.task().note,'');assert.equal(f.task().priority,'中')});
test('conflicting writes',t=>{const f=fixture(t);f.propose('task.update',{id:'a',note:'first'});f.propose('task.update',{id:'a',note:'second'},'j');f.confirm('j');assert.throws(()=>f.confirm());assert.equal(f.task().note,'second')});
test('edit and override cannot redirect',t=>{const f=fixture(t);f.propose('task.update',{id:'a',note:'x'});assert.throws(()=>f.run('inbox.update',{id:'i',payload:{id:'secret',note:'x'}}));assert.throws(()=>f.confirm('i',{projectId:'other'}))});
test('focus order persisted and restored',t=>{const f=fixture(t);f.propose('top3',{taskIds:['c','b','a'],date:'2027-01-03'});const c=f.confirm();const row=f.db.prepare("SELECT value_json FROM user_settings WHERE setting_key='focus'").get();assert.ok(row);assert.deepEqual(JSON.parse(String(row.value_json))['2027-01-03'].items.map((x:any)=>x.taskId),['c','b','a']);f.run('inbox.undo',{batchId:c.batchId});assert.equal(f.db.prepare("SELECT * FROM user_settings WHERE setting_key='focus'").get(),undefined)});
test('focus cap',t=>{const f=fixture(t);const date='2026-12-26';for(const id of ['a','b','c']) f.run('task.set_top3',{id,date});assert.throws(()=>f.run('task.set_top3',{id:'d',date}))});
test('focus locked',t=>{const f=fixture(t);const date='2026-12-26';f.run('task.set_top3',{id:'a',date});f.db.exec(`INSERT INTO user_settings VALUES('u','focus','{"2026-12-26":{"items":[{"taskId":"a","locked":true}]}}','')`);assert.throws(()=>f.run('task.set_top3',{id:'a',pinned:false}))});
test('replace focus list',t=>{const f=fixture(t);f.propose('top3',{taskIds:['a','b']});assert.throws(()=>f.confirm('i',{taskIds:[]}));const x=f.confirm('i',{taskIds:['b']});assert.equal(f.task().pinned_top3_date,'');assert.ok(f.task('b').pinned_top3_date);f.run('inbox.undo',{batchId:x.batchId});assert.equal(f.task('b').pinned_top3_date,'')});
test('unsafe project deletion refused',t=>{const f=fixture(t);f.run('project.create',{id:'p',name:'项目'});f.run('task.update',{id:'a',projectId:'p'});assert.throws(()=>f.propose('project.delete',{id:'p'}))});
