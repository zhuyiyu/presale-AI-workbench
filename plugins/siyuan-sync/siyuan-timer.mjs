// Local user timer. The web container has neither the SiYuan token nor LAN access.
import { readFileSync, mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { pathToFileURL } from 'node:url';
import { buildConfig } from '../../app/http-adapters.mjs';
import { encode, decode, merge } from './siyuan-fields.mjs';
import {bridge} from './siyuan-av.mjs';
import { validateStages } from '../../app/stages.mjs';

const origin=process.env.WB_ORIGIN||'http://127.0.0.1:8080', home=process.env.HOME||process.env.USERPROFILE||'.', folder=process.env.WB_CONFIG_DIR||(home+'/.config/presale-ai-workbench');
const baseUrl=process.env.SIYUAN_BASE_URL||'http://127.0.0.1:6806', notebookId=process.env.SIYUAN_NOTEBOOK_ID||'';
const parent=process.env.SIYUAN_PARENT_PATH||'/Personal Workbench';
const labels={projects:'项目', tasks:'待办', notes:'随手记', events:'日程', settings:'复盘与设置', inbox:'收件记录'};
const digest=s=>createHash('sha256').update(s).digest('hex').slice(0,12);
const check=(v,reason)=>{if(!v) throw Error(reason)};
const trimExport=s=>s.replace(/\r\n/g,'\n').replace(/\n$/,'');
const bodyDivider='\n```\n\n## 正文\n\n```markdown\n';
const escapeFence=s=>s.replace(/`\u200b/g,'`\u200b\u200b').replace(/`(?=``)/g,'`\u200b');
function unescapeFence(s){return s.replace(/`\u200b/g,'`')}
export function page(kind,row,body){
  const fields=encode(kind,row);
  for(const v of [fields,body??''])check(!v.includes('\r'),'编码保护');
  return '```text\n'+escapeFence(fields)+(body==null?'':bodyDivider+escapeFence(body))+'\n```';
}
export function parsePage(kind,base,markdown,hasBody){
  const text=trimExport(markdown);
  check(text.startsWith('```text\n')&&text.endsWith('\n```'),'格式');
  const parts=text.slice(8,-4).split(bodyDivider);
  check(parts.length===(hasBody?2:1)&&!parts.some(x=>x.includes('```')),'格式');
  return {row:decode(kind,unescapeFence(parts[0]),base),body:hasBody?unescapeFence(parts[1]):null};
}
export function client(url,login){
  check(url===origin||/^http:\/\/127\.0\.0\.1:\d+$/.test(url),'工作台地址不匹配');
  let cookie;
  return async function call(path,input){
    const r=await fetch(url+'/api/'+path,{redirect:'error',signal:AbortSignal.timeout(15000),
      method:input?'POST':'GET',headers:{Origin:url,'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{})},
      body:input?JSON.stringify(path==='login'?{token:login}:input):undefined});
    check(r.ok,r.status===409?'版本变动':'工作台请求失败');
    if(path==='login')cookie=r.headers.get('set-cookie').split(';')[0];
    return r.status===204?null:r.json();
  };
}
export function remoteStore(test=false){
  if(test!==false&&test!==true)throw Error('invalid mode');
  const token=readFileSync(folder+'/siyuan-token','utf8').trim();
  const rootPath=test?parent+'/联调/自动往返'+Date.now():parent;
  const expectedId=process.env.SIYUAN_ROOT_ID;
  check(token && expectedId && notebookId && parent.startsWith('/') && parent.length>1,'未指定同步范围');
  const adapter=buildConfig({siyuan:{enabled:true,token,notebookId,rootPath,baseUrl}}).siyuan.adapter;
  async function lookup(path){
    check(path===(test?parent:rootPath)||path.startsWith(rootPath+'/'),'目录');
    const r=await fetch(baseUrl+'/api/filetree/getIDsByHPath',{method:'POST',redirect:'error',signal:AbortSignal.timeout(12000),
      headers:{Authorization:'Token '+token,'Content-Type':'application/json'},body:JSON.stringify({notebook:notebookId,path})});
    const j=await r.json();check(r.ok&&j.code===0&&Array.isArray(j.data),'思源目录查询');return j.data;
  }
  async function table(p,b){
    const r=await fetch(baseUrl+'/api/'+p,{method:'POST',redirect:'error',headers:{Authorization:'Token '+token,'Content-Type':'application/json'},body:JSON.stringify(b),signal:AbortSignal.timeout(15000)});
    const j=await r.json();check(r.ok&&j.code===0,'思源表格请求失败');return j.data;
  }
  return {adapter,rootPath,lookup,table:test||!process.env.SIYUAN_AV_ID?null:table,async verify(){check(equal(await lookup(test?parent:rootPath),[expectedId]),'同步目录变更')}};
}
export function journal(file){
  const db=new DatabaseSync(file);
  db.exec(`PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS pages(k TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS tracking(id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS history(k TEXT, at TEXT, data TEXT);
    CREATE TABLE IF NOT EXISTS problems(k TEXT PRIMARY KEY, data TEXT NOT NULL);`);
  return {
    baseline(id){return JSON.parse(db.prepare('SELECT data FROM tracking WHERE id=?').get(id)?.data??'null')},
    track(id,v){db.prepare('INSERT OR REPLACE INTO tracking VALUES(?,?)').run(id,JSON.stringify(v))},
    get(k){return JSON.parse(db.prepare('SELECT data FROM pages WHERE k=?').get(k)?.data??'null')},
    keys(){return db.prepare('SELECT k FROM pages').all().map(r=>r.k)},
    save(k,obj){const v=JSON.stringify(obj);if(v===JSON.stringify(this.get(k)))return;
      db.prepare('INSERT INTO history SELECT k,datetime(\'now\'),data FROM pages WHERE k=?').run(k);
      db.prepare('INSERT OR REPLACE INTO pages VALUES(?,?)').run(k,v)},
    problem(k,obj){if(obj)db.prepare('INSERT OR REPLACE INTO problems VALUES(?,?)').run(k,JSON.stringify(obj));
      else db.prepare('DELETE FROM problems WHERE k=?').run(k)},
    close(){db.close()}
  };
}
function entries(state,docs){
  const result=[];
  for(const [kind,label] of Object.entries(labels)){
    const rows=kind==='settings'?[state.settings]:state[kind];
    for(const row of rows){
      // Inbox is a read-only record. Only the dashboard can approve suggestions.
      const id=kind==='settings'?'settings':row.id;
      check(typeof id==='string'&&id,'标识');
      const key=kind+':'+id;
      const projectId=kind==='projects'?id:kind==='tasks'?row.projectId||'':'';
      const taskId=kind==='tasks'?id:'';
      const doc=projectId?docs.find(x=>x.projectId===projectId&&x.taskId===taskId):null;
      const body=projectId?doc?.markdown??'':null;
      const name=(row.name||row.title||row.text||label).slice(0,46).replace(/[^\p{L}\p{N} -]/gu,' ').replace(/\s+/g,' ').trim();
      const caption=label+' '+(row.num?'#'+row.num+' ':'')+name;
      result.push({key,kind,row,body,caption,projectId,taskId,version:doc?.version??0,
        path:'/'+label+'/'+(row.num?row.num+' ':'')+name+' '+digest(key)});
    }
  }
  check(new Set(result.map(x=>x.key)).size===result.length,'重复标识');return result;
}
export function verifyRows(s,docs=[]){
  const all=entries(s,docs);const report={};
  for(const e of all){const text=page(e.kind,e.row,e.body);const parsed=parsePage(e.kind,e.row,text+'\n',e.body!==null);
    check(equal(parsed.row,e.row)&&parsed.body===e.body,e.kind+' 读回不一致');report[e.kind]=(report[e.kind]||0)+1;}
  return report;
}
// Compare each record against the last verified common value. Never infer a deletion.
export async function run(call,store,book){
  const report={phase:'running',count:0,revision:0,issues:0,details:[],push:0,pull:0};
  async function announce(){
    const v=await call('siyuan/status',report);
    check(v.phase===report.phase,'回执');
  }
  await call('login',{});
  try {
    const state=await call('state');report.revision=state.revision;
    const docs=await call('siyuan/documents');check(docs.revision===state.revision,'版本变动');
    const all=entries(state,docs.items);report.count=all.length;
    await announce();await store.verify();
    const issue=(e,msg,remote)=>{
      report.issues++;if(report.details.length<30)report.details.push(e.caption+' · '+msg);
      book.problem(e.key,{msg,local:e.row,localBody:e.body,remote});
    };
    const alive=new Set(all.map(e=>e.key));
    for(const k of book.keys())if(!alive.has(k)){
      if(k.startsWith('inbox:'))continue;
      const old=book.get(k);issue({key:k,caption:old.path.split('/').at(-1)},'本地已移除，保留笔记');
    }
    const changes=[];
    const prepare=store.table?await bridge(store.table,book):null;
    async function syncEntry(e){
      const {key,row,kind,body}=e;
      let old=book.get(key),path=old?.path||store.rootPath+e.path;
      check(path.startsWith(store.rootPath+'/'),'目录不匹配');
      let remote;
      try {
        if(!old?.id){
          const text=page(kind,row,body);
          const ids=await store.lookup(path);check(ids.length<2,'同名笔记');
          if(ids.length){remote=await store.adapter.getDoc(ids[0]);
            check(remote?.path===path,'笔记被移动');
            check(trimExport(remote.markdown)===page(kind,old?.row||row,old?old.body:body),'已有笔记待核对');
          }else{
            book.save(key,{path,row,body});
            remote=await store.adapter.createDoc({path,notebookId,markdown:text});
            check(trimExport(remote.markdown)===text,'新建回读失败');report.push++;old=null;
          }
          old={path,id:remote.id,row:old?.row||row,body:old?old.body:body};book.save(key,old);
        }
        remote??=await store.adapter.getDoc(old.id);
        check(remote?.path===path&&remote.id===old.id,'笔记缺失或移动');
        const text=trimExport(remote.markdown);
        if(old.pending&&text===page(kind,old.pending.row,old.pending.body)){
          old={path,id:remote.id,...old.pending};book.save(key,old);
        }
        let value=row, targetBody=body;
        if(text!==page(kind,old.row,old.body)){
          const edited=parsePage(kind,old.row,remote.markdown,old.body!==null);
          const base=structuredClone(old.row);
          for(const k of ['updatedAt','updatedRevision','completedAt','doneAt'])if(k in row&&equal(base[k],edited.row[k]))base[k]=edited.row[k]=row[k];
          const merged=merge(kind,base,row,edited.row);
          if(merged.conflicts.length){issue(e,'双方修改 '+merged.conflicts.join('、'),remote.markdown);return;}
          value=merged.row;
          if(kind==='projects')validateStages([value]);
          if(edited.body!==old.body){
            if(body!==old.body&&body!==edited.body){issue(e,'正文双方修改',remote.markdown);return;}
            targetBody=edited.body;
          }
        }
        const av=kind==='projects'&&value.siyuanAvRowID&&prepare?prepare(value):null;
        if(av){value=av.next;validateStages([value]);}
        if(!equal(row,value)){
          if(kind!=='settings'&&'updatedAt' in row)value.updatedAt=new Date().toISOString();
          if(kind!=='settings'&&'updatedRevision' in row)value.updatedRevision=state.revision+1;
        }
        const desired=page(kind,value,targetBody);
        const verified=parsePage(kind,value,desired,targetBody!==null);
        check(equal(verified.row,value)&&verified.body===targetBody,'字段回读失败');
        const entry={path,id:old.id,row:value,body:targetBody};
        const commit=async()=>{
          if(desired!==text){
            book.save(key,{...old,pending:{row:value,body:targetBody}});
            const wrote=await store.adapter.updateDoc(old.id,{baseRevision:remote.revision,markdown:desired});
            check(wrote.path===path&&trimExport(wrote.markdown)===desired,'回读失败');report.push++;
          }
          await av?.commit();book.save(key,entry);book.problem(key,null);
        };
        if(equal(row,value)&&body===targetBody){await commit();return;}
        changes.push({e,value,targetBody,commit,remote});
      } catch(err) {
        if(err instanceof TypeError||err.name==='TimeoutError'||err.name==='AbortError')throw err;
        issue(e,/^[\u4e00-\u9fff]+$/.test(err.message)?err.message:'字段或版本异常',remote?.markdown);
      }
    }
    // Serialize creates (the kernel can create duplicate parent directories on concurrent requests).
    for(const e of all)await syncEntry(e);
    const updates=changes.filter(({e,value})=>!equal(e.row,value));
    if(updates.length){
      for(const {e,value} of updates){if(e.kind==='settings')state.settings=value;else state[e.kind][state[e.kind].indexOf(e.row)]=value}
      const saved=await call('state',state);report.revision=saved.revision;
      const current=await call('state');check(equal(current,saved)&&current.revision===state.revision+1,'版本变动');
      for(const {e,value} of updates)check(equal(e.kind==='settings'?current.settings:current[e.kind].find(x=>x.id===e.row.id),value),'状态回读失败');
    }
    for(const {e,targetBody,commit,remote} of changes){
      try{
        if(e.body!==targetBody){
          const {projectId,taskId,version}=e;
          const d=await call('doc',{projectId,taskId,markdown:targetBody,baseVersion:version});
          const after=await call('doc?'+new URLSearchParams({projectId,...(taskId?{taskId}:{})}));
          check(d.version===version+1&&after.version===d.version&&after.markdown===targetBody,'正文回读失败');
        }
        report.pull++;await commit();
      }catch{issue(e,'并发修改，待重试',remote.markdown)}
    }
    report.phase=report.issues?'conflict':'ok';await announce();return report;
  } catch (err) {
    report.phase='offline';await announce().catch(()=>{});throw err;
  } finally {await call('logout',{}).catch(()=>{})}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  process.umask(0o077);mkdirSync(folder+'/mirror',{recursive:true,mode:0o700});
  const book=journal(folder+'/mirror/siyuan.sqlite');
  try{
    const call=client(origin,readFileSync(folder+'/login','utf8').trim());
    const {details,...result}=await run(call,remoteStore(),book);console.log(JSON.stringify(result));
  }catch(e){console.error('sync failed, retry on timer',e.name,e.cause?.code||'');process.exitCode=1}finally{book.close()}
}
