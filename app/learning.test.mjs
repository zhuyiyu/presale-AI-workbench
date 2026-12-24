import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createApp } from './server.mjs';
import { tmpdir } from 'node:os';
import { createLearning } from './learning.mjs';

const article={title:'队列控制',paragraphs:[{text:'控制排队时延',citation:'网络手册 §1',url:'https://example.org/1'}],
  meta:{verified:true,domain:'网络基础',concept:'队列管理',goal:'比较吞吐与时延'},
  questions:[0,1,2].map(i=>({prompt:`题${i}`,options:['对','错'],answer:0,hint:'观察',explanation:'依据'}))};

test('单一通道触发生成、插件与协作能力设置开关、静态入口',async t=>{
  const dir=mkdtempSync(tmpdir()+'/learn-http-');
  const token=randomUUID();
  writeFileSync(dir+'/login',token,{mode:0o600});
  const config={WB_PASSWORD_FILE:dir+'/login',WB_LEARNING_WORKER:'0'};
  Object.assign(process.env,config);
  const server=createApp(dir);
  t.after(async()=>{
    await new Promise(resolve=>server.close(resolve));
    for (const name of Object.keys(config)) delete process.env[name];
    rmSync(dir,{recursive:true});
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+server.address().port;
  const post=(path,body,auth)=>fetch(origin+path,{method:'POST',headers:{origin,'Content-Type':'application/json',...auth},body:JSON.stringify(body)});
  assert.equal((await fetch(origin+'/api/learning/read')).status,401);
  assert.equal((await post('/api/host/learning',{action:'claim'},{})).status,401);
  const login=await post('/api/login',{token});
  const cookie=login.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(origin+'/learning.js',{headers:{cookie}})).status,200);
  const capRes=await (await post('/api/settings/ai',{capabilities:{memoryHistory:true,docCollaboration:true},modules:{learning:false}},{cookie})).json();
  assert.equal(capRes.capabilities.memoryHistory,true);
  assert.equal(capRes.capabilities.docCollaboration,true);
  assert.equal(capRes.modules.learning,false);
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let relayCap='';
  const l=createLearning({
    db, dataDir:dir, now:()=>Date.parse('2026-10-10T03:00Z'),
    env:{HERMES_URL:'http://127.0.0.1:9',HERMES_TOKEN:'tok'},
    fetchImpl:async(url,init)=>{
      relayCap=JSON.parse(init.body).wb_capability;
      return {ok:true,json:async()=>({choices:[{message:{content:JSON.stringify({action:'publish',articles:[article,{...article,id:'c2',title:'透视2'}]})}}]})};
    }
  });
  await l.triggerGeneration();
  assert.equal(relayCap,'learning_generate');
  const v=await l.api('read');
  assert.equal(v.items.length,4);
  assert.equal(v.unread,true);
});
function setup(t) {
  const db=new DatabaseSync(':memory:'),dataDir=mkdtempSync(tmpdir()+'/learn-');
  t.after(()=>{db.close();rmSync(dataDir,{recursive:true});});
  const opts={db,dataDir,now:()=>Date.parse('2026-10-10T03:00Z'),ask:async(d,k,msg)=>{
    assert.doesNotMatch(JSON.stringify(msg),/依据|answer/);return '讨论';}};
  const {host,api}=createLearning(opts),job=host({action:'claim'});
  return {host,api,job,opts,day:job.day};
}
test('每日租约、发布防重、身份隔离、逐题隐藏与首次判分',async t=>{
  const {host,api,job,opts,day}=setup(t);
  assert.deepEqual(host({action:'claim'}),{});
  assert.throws(()=>host({...job,action:'publish',article:{...article,questions:[]}}));
  host({...job,action:'publish',article});
  assert.throws(()=>host({...job,action:'publish',article}));
  assert.equal((await createLearning({...opts,owner:'other'}).api('read')).day,undefined);
  assert.doesNotMatch(JSON.stringify(await api('read')),/answer|hint|依据|队列管理/);
  assert.equal((await api('seen',{day})).unread,false);
  await api('hint',{day,i:1});
  for (const i of [0,1]) await api('answer',{day,i,value:i});
  const d=await api('answer',{day,i:1,value:0});
  assert.equal(d.questions[2].answer,undefined);
  const [r]=await api('records');
  assert.equal(r.results[0].assisted,false); assert.equal(r.results[1].assisted,true); assert.equal(r.results[1].correct,false);
});
test('失败重试、偏好、追问、选区与确认写入',async t=>{
  const {host,api,job,opts,day}=setup(t);
  host({...job,action:'fail',reason:'source'});
  assert.match((await api('read')).status,/核验失败/);
  await api('retry'); host({...host({action:'claim'}),action:'publish',article});
  await api('ask',{day,value:'为什么'});
  await assert.rejects(api('ask',{day,value:'为什么',projectId:'unknown'}));
  await api('note',{day,quote:'控制排队',value:'固定'});
  const value=(await api('draft',{day})).progress.draft;
  await assert.rejects(api('confirm',{day,value}));
  const {progress}=await api('confirm',{day,value,confirm:true});
  assert.match(readFileSync(opts.dataDir+'/trial-vault/learning/'+progress.saved,'utf8'),/固定/);
  assert.equal(progress.chat[1].content,'讨论');
  await api('settings',{value:{enabled:false,minutes:'6–10',explore:'混合'}});
  assert.equal((await api('read')).status,'已暂停');
});

test('北京时间周末十点、租约过期、次日回看与跳过',async t=>{
  const {opts}=setup(t);
  let time=Date.parse('2026-10-10T01:59:00Z');
  const {api,host}=createLearning({...opts,owner:'weekend',now:()=>time});
  assert.deepEqual(host({action:'claim'}),{});
  time+=60000;
  const first=host({action:'claim'});
  time+=1800001;
  assert.throws(()=>host({...first,action:'publish',article}));
  await api('retry');
  const next=host({action:'claim'});
  host({...next,action:'publish',article});
  await api('skip',{day:next.day});
  time+=86400000;
  assert.equal((await api('read')).day,next.day);
  const sunday=host({action:'claim'});
  assert.equal(sunday.history[0].skipped,true);
  assert.equal(sunday.day,'2026-10-11');
});
