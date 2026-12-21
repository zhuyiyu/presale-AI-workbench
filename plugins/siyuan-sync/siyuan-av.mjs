import {isDeepStrictEqual as same} from 'node:util';
const avID=process.env.SIYUAN_AV_ID||'';
const names={status:'状态',type:'任务类型',progress:'摘要',nextStep:'下一步动作',blocker:'项目备注'};
const status={archived:'已完成',active:'进行中',paused:'未开始'};
const keys=Object.keys(names);
function cols(av){if(av.id!==avID)throw Error('旧表不匹配');return Object.fromEntries(av.keyValues.map(z=>[z.key.name,z]))}
function view(p){return Object.fromEntries(keys.map(k=>[k,k==='status'?status[p.status]:p[k]||'']))}
function record(c,id,num){
 const get=k=>{const list=c[k].values.filter(x=>x.blockID===id);if(list.length>1)throw Error('表格行重复');return list[0]};
 if(get('编号')?.number?.content!=num)throw Error('表格编号不符');
 return Object.fromEntries(keys.map(k=>{const x=get(names[k]);if(x?.mSelect?.length>1)throw Error('多值待核对');return [k,x?.mSelect?.[0]?.content??x?.text?.content??'']}));
}
export function seed(av,projects){const c=cols(av);return Object.fromEntries(projects.filter(p=>p.siyuanAvRowID).map(p=>{const id=p.siyuanAvRowID;const remote=record(c,id,p.num);const local={...remote};if(!p.nextStep&&remote.nextStep)local.nextStep='';return [id,{local,remote,num:p.num,project:p.id}]}))}
export function plan(prev,row,current){
 const local=view(row),next={...row},write={};
 for(const k of keys){const left=local[k]!==prev.local[k],right=current[k]!==prev.remote[k];
  if(left&&right&&local[k]!==current[k])throw Error('项目表和文档同时修改');
  if(right){const v=current[k];if(k==='status'){const mapped=Object.keys(status).find(s=>status[s]===v);if(!mapped||v==='未开始')throw Error('旧状态待核对');next.status=mapped;if('archived'in next)next.archived=mapped==='archived';if(mapped==='archived')next.waiting=false;}
   else next[k]=v;
  }else if(left&&local[k]!==current[k]){if(k==='status'&&row.status==='paused')continue;write[k]=local[k]}
 }
 return {next,write};
}
export async function bridge(api,book){
 const read=async()=>cols((await api('av/getAttributeView',{id:avID})).av);
 const first=await read();return function prepare(row){
 const id=row.siyuanAvRowID,prev=book.baseline(id);if(!prev)return null;
 if(prev.project!==row.id||prev.num!==row.num)throw Error('旧表关联不符');
 const current=record(first,id,row.num),{next,write}=plan(prev,row,current);
 return {next,commit:async()=>{
  const desired={...current,...write};
  if(Object.keys(write).length){
   const fresh=await read();if(!same(record(fresh,id,row.num),current))throw Error('项目表已变更');
   for(const [k,v]of Object.entries(write)){
    const {key}=fresh[names[k]];const option=key.options?.find(o=>o.name===v);
    if(key.type!=='text'&&!option)throw Error('表格选项不符');
    const value=key.type==='text'?{type:'text',text:{content:v}}:{type:key.type,mSelect:[{content:v,color:option.color}]};
    await api('av/setAttributeViewBlockAttr',{avID,keyID:key.id,itemID:id,value});
   }
   if(!same(record(await read(),id,row.num),desired))throw Error('表格回读不符');
  }
  const result={...prev,local:view(next),remote:desired};if(!same(result,prev))book.track(id,result);
 }};
 }}
