import type { DatabaseSync } from 'node:sqlite';
import type { Actor } from '@workbench/shared';
import { sha256Hex } from '../auth/crypto.js';
import { DomainError, getProjectMemberRole, safeJsonParse } from '../db/repositories.js';
import { normalizeSuggestion, buildCompactSummary } from './suggestion-normalizer.js';
import { taskActionHandlers } from './tasks.js';
import { projectActionHandlers } from './projects.js';
import { eventActionHandlers } from './events.js';
import { noteActionHandlers } from './notes.js';
import { captureActionHandlers } from './captures.js';
import { documentActionHandlers } from './documents.js';
import { shutdownActionHandlers } from './shutdown.js';
import { assertCan, type ActionExecutionContext, type ActionHandler } from './types.js';

import { TaskCreateSchema, TaskUpdateSchema, TaskToggleDoneSchema, TaskPostponeSchema, TaskToWaitingSchema, TaskRecordFollowupSchema, TaskScheduleBlockSchema, TaskSetTop3Schema, TaskDeleteSchema } from './tasks.js';
import { ProjectCreateSchema, ProjectUpdateSchema, ProjectUpdateProgressSchema, ProjectArchiveSchema, ProjectDeleteSchema } from './projects.js';
import { EventCreateSchema, EventUpdateSchema, EventMoveSchema, EventDeleteSchema } from './events.js';
import { NoteCreateSchema, NoteUpdateSchema, NoteDeleteSchema } from './notes.js';
import { CaptureUpdateStatusSchema, CaptureDeleteSchema } from './captures.js';
import { DocSaveSchema } from './documents.js';
import { ShutdownCommitSchema } from './shutdown.js';
import { CaptureCreateSchema } from './captures.js';
const schemas:Record<string,{safeParse:(x:unknown)=>{success:boolean;data?:unknown}}>={
  'task.create': TaskCreateSchema,
  'task.update': TaskUpdateSchema,
  'task.toggle_done': TaskToggleDoneSchema,
  'task.postpone': TaskPostponeSchema,
  'task.to_waiting': TaskToWaitingSchema,
  'task.record_followup': TaskRecordFollowupSchema,
  'task.schedule_block': TaskScheduleBlockSchema,
  'task.set_top3': TaskSetTop3Schema,
  'task.delete': TaskDeleteSchema,
  'project.create': ProjectCreateSchema,
  'project.update': ProjectUpdateSchema,
  'project.update_progress': ProjectUpdateProgressSchema,
  'project.archive': ProjectArchiveSchema,
  'project.delete': ProjectDeleteSchema,
  'event.create': EventCreateSchema,
  'event.update': EventUpdateSchema,
  'event.move': EventMoveSchema,
  'event.delete': EventDeleteSchema,
  'note.create': NoteCreateSchema,
  'note.update': NoteUpdateSchema,
  'note.delete': NoteDeleteSchema,
  'shutdown.commit': ShutdownCommitSchema,
  'capture.create': CaptureCreateSchema,
  'capture.update_status': CaptureUpdateStatusSchema,
  'capture.delete': CaptureDeleteSchema,
  'doc.save': DocSaveSchema,
};
type Data = Record<string, unknown>;
const handlers: Record<string, ActionHandler> = { ...taskActionHandlers, ...projectActionHandlers, ...eventActionHandlers, ...noteActionHandlers, ...captureActionHandlers, ...documentActionHandlers, ...shutdownActionHandlers };
const invalid = (message = '建议内容不完整，请重新生成'): never => { throw new DomainError(400, 'validation_error', message); };
const conflict = (): never => { throw new DomainError(409, 'version_conflict', '目标内容已改变或缺少原始版本，请核对后重新生成建议'); };
const denied = (): never => { throw new DomainError(403, 'forbidden', '目标任务不存在、无权修改或属于隐私隔离项目'); };
const hash = (value:unknown) => sha256Hex(JSON.stringify(value ?? null));
const column = (key:string) => key.replace(/[A-Z]/g, c=>'_'+c.toLowerCase());
const LEGACY_COLUMN_MAP: Record<string, string> = {
  progress: 'progress_summary',
  progressSummary: 'progress_summary',
  progress_summary: 'progress_summary',
  next: 'next_step',
  nextStep: 'next_step',
  next_step: 'next_step',
  due: 'due_date',
  dueDate: 'due_date',
  due_date: 'due_date',
  bidDue: 'due_date',
  bid_due: 'due_date',
  followUp: 'follow_up_date',
  followUpDate: 'follow_up_date',
  follow_up: 'follow_up_date',
  follow_up_date: 'follow_up_date',
  waitingFor: 'waiting_for',
  waiting_for: 'waiting_for',
  scheduledDate: 'scheduled_date',
  scheduled_date: 'scheduled_date',
  scheduledStart: 'scheduled_start',
  scheduled_start: 'scheduled_start',
  scheduledEnd: 'scheduled_end',
  scheduled_end: 'scheduled_end',
  pinnedTop3Date: 'pinned_top3_date',
  pinned_top3_date: 'pinned_top3_date',
  aiScopePolicy: 'ai_scope_policy',
  ai_scope_policy: 'ai_scope_policy',
  text: 'content',
};
const mapLegacyColumn = (key: string): string => LEGACY_COLUMN_MAP[key] ?? column(key);
function valuesMatch(actual: unknown, expected: unknown): boolean {
  if (hash(actual) === hash(expected)) return true;
  if ((actual === '' || actual === null || actual === undefined) && (expected === '' || expected === null || expected === undefined)) {
    return true;
  }
  return false;
}
function object(x:unknown):Data {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return invalid();
  return x as Data;
}
function changedFieldsEmpty(old:Data,next:Data|null){
  return !!next && Object.keys(next).every(k=>['version','updated_at'].includes(k)||old[k]===next[k]||old[k]==='');
}
function dates(data:Data) {
  for(const [key,value] of Object.entries(data)) {
    if(value == null || value === '') continue;
    if (/Date$|^(date|due|bidDue|followUp|due_date|follow_up|follow_up_date|scheduled_date|pinned_top3_date)$/.test(key)) {
      const day=String(value).trim().replace(/[/.]/g,'-');
      if(!/^\d{4}-\d\d-\d\d$/.test(day) || !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0,10)!==day) invalid('日期无效，请核对后重新生成');
    }
    if(/^(scheduled_?[Ss]tart|scheduled_?[Ee]nd|startTime|endTime|start|end)$/.test(key) && !/^([01]?\d|2[0-3]):[0-5]\d$/.test(String(value).trim())) invalid('时间格式无效');
  }
}
export function checkProject(db:DatabaseSync, user:string, id:unknown, write=true, isolated=false) {
  if(typeof id!=='string' || !id) return denied();
  const row=db.prepare('SELECT * FROM projects WHERE id=?').get(id);
  if(!row || (!isolated && row.ai_scope_policy==='isolated')) return denied();
  if(row.owner_id!==user){
    const role=getProjectMemberRole(db,id,user);
    if(row.visibility!=='shared'||!role|| (write && role==='viewer')) denied();
  }
  return row;
}
const tables:Record<string,string>={task:'tasks',project:'projects',event:'events',note:'notes',capture:'captures'};
export function checkResource(db:DatabaseSync,user:string,kind:string,id:unknown,manual=false){
  if(kind==='project') return checkProject(db,user,id,true,manual);
  if(typeof id!=='string'||!Object.hasOwn(tables,kind)) return denied();
  const row=db.prepare(`SELECT * FROM ${tables[kind]} WHERE id=?`).get(id);
  if(!row) return denied();
  if(row.project_id) checkProject(db,user,row.project_id,true,manual);
  else if(row.owner_id!==user) denied();
  return row;
}
export function checkReferences(db:DatabaseSync,user:string,name:string,p:Data,pid?:string|null){
  const [kind,op]=name.split('.') as [string,string];
  if(!Object.hasOwn(handlers,name)||name==='project.share_member') invalid('不支持的操作类型，请重新生成');
  const personal=name==='doc.save' && /^(review|personal):/.test(String(p.projectId));
  if(pid && !(personal && pid===p.projectId)) checkProject(db,user,pid);
  if(p.projectId && !personal) checkProject(db,user,p.projectId);
  if(name==='doc.save' && p.taskId && checkResource(db,user,'task',p.taskId).project_id!==p.projectId) denied();
  if(name==='shutdown.commit'){
    for(const key of ['taskDispositions','tomorrowTop3Ids','tomorrowBlocks','progressNotes']){
      const list=p[key]??[];
      if(!Array.isArray(list)) return invalid();
      for(const item of list){
        if(key==='tomorrowTop3Ids') checkResource(db,user,'task',item);
        else {
          const x=object(item);dates(x);
          if(key==='progressNotes'){if(x.projectId) checkProject(db,user,x.projectId);}
          else checkResource(db,user,'task',x.taskId);
        }
      }
    }
  }
  if(op!=='create' && Object.hasOwn(tables,kind)){
    const ids=Array.isArray(p.taskIds)?p.taskIds:[p.id];
    for(const id of ids){
      const row=checkResource(db,user,kind,id);
      if(name==='task.set_top3' && p.pinned!==false && ['done','cancelled'].includes(String(row.status))) invalid('已完成或取消的任务不能设为重点');
    }
  }
}
export function safePending(
  db:DatabaseSync,
  user:string,
  r:{action_name:string;payload_json:string;project_id:string|null;created_at?:string;source_json?:string},
  options?:{allowInvalidLegacy?:boolean;suggestionYmd?:string}
){
  try {
    const rawSource = r.source_json ? safeJsonParse<Data>(r.source_json, {}) : {};
    const ymd = (options?.suggestionYmd ?? r.created_at ?? '').slice(0, 10) || undefined;
    if (options?.allowInvalidLegacy && typeof rawSource.invalidReasonZh === 'string' && rawSource.invalidReasonZh.trim()) {
      if (r.project_id) checkProject(db, user, r.project_id, false, false);
      if (typeof rawSource.scopeProjectId === 'string' && rawSource.scopeProjectId) {
        checkProject(db, user, rawSource.scopeProjectId, false, false);
      }
      return true;
    }
    const n=normalizeSuggestion({
      actionName:r.action_name,
      payload:safeJsonParse(r.payload_json,{}),
      projectId:r.project_id,
      suggestionYmd:ymd,
      refineTitle:false,
    });
    if(!n.ok)return false;
    checkReferences(db,user,n.actionName,n.payload,r.project_id);
    return true;
  }catch{return false;}
}
export function isPendingSuggestionActionable(
  db: DatabaseSync,
  actor: Actor,
  r: {
    action_name: string;
    payload_json: string;
    project_id: string | null;
    created_at?: string;
    source_json?: string;
  }
): boolean {
  const src = r.source_json ? safeJsonParse<Data>(r.source_json, {}) : {};
  if (!src || typeof src !== 'object') return false;
  if (src.legacyV2 || src.legacyIndex != null) return false;
  if (typeof src.invalidReasonZh === 'string' && src.invalidReasonZh.trim()) return false;
  if (!safePending(db, actor.userId, r)) return false;
  const payload = safeJsonParse<Data>(r.payload_json, {});
  const previewCtx: ActionExecutionContext = {
    db,
    actor,
    via: 'web',
    ts: r.created_at || new Date().toISOString(),
    assertCan: ((permission, resource) => assertCan(actor, permission, resource)) as ActionExecutionContext['assertCan'],
  };
  try {
    prepareSuggestion(previewCtx, r.action_name, payload, r.project_id, '', {
      created: r.created_at || previewCtx.ts,
      source: src,
    });
    return true;
  } catch {
    return false;
  }
}
export function hasDependents(db:DatabaseSync,id:string){
  return ['tasks','notes','events','project_members','document_versions'].some(table=>db.prepare(`SELECT 1 FROM ${table} WHERE project_id=? LIMIT 1`).get(id));
}
export function prepareSuggestion(ctx:ActionExecutionContext,name:string,raw:Data,pid:string|null,summary:string,options:{created?:string;source?:Data;manual?:boolean;payloadOverride?:Data;skipBaselineCheck?:boolean}={}){
  object(raw); dates(raw);
  if(options.payloadOverride!==undefined){ object(options.payloadOverride); dates(options.payloadOverride); }
  const user=ctx.actor.userId;
  const day=(options.created??ctx.ts).slice(0,10);
  if(options.source?.invalidReasonZh && !options.manual) invalid(String(options.source.invalidReasonZh));
  if(options.source?.scopeProjectId && typeof options.source.scopeProjectId==='string'){
    checkProject(ctx.db,user,options.source.scopeProjectId,false,false);
  }
  if(!/^[a-z][a-z0-9_.]*$/i.test(name.trim()) || ['constructor','prototype'].includes(name.trim())) invalid('不支持的操作类型');
  const input={...raw};
  const override=options.payloadOverride ? {...options.payloadOverride} : undefined;
  const checkRaw=(obj:Data)=>{
    for(const key of ['taskId','eventId','noteId','captureId','task_id','event_id','note_id']){
      if(obj.id && obj[key] && obj.id!==obj[key]) invalid('目标不一致，请重新选择');
    }
    for(const key of ['pid','projectId','project_id']) if(obj[key] && !(name==='doc.save' && /^(review|personal):/.test(String(obj[key])))) checkProject(ctx.db,user,obj[key],true,false);
    if(obj.id && typeof obj.id!=='string') invalid();
    if(obj.baseVersion!=null && obj.expectedVersion!=null && obj.baseVersion!==obj.expectedVersion) conflict();
    if(obj.pinned!=null && typeof obj.pinned!=='boolean')invalid();
    if(obj.estimatedMinutes!=null && Number(obj.estimatedMinutes)<0)invalid();
    if(obj.expectedVersion!=null){
      obj.baseVersion=obj.expectedVersion;delete obj.expectedVersion;
    }
  };
  checkRaw(input);
  if(override) checkRaw(override);
  const activeObj = override && ('taskIds' in override || 'ids' in override || 'id' in override) ? override : input;
  const list=activeObj.taskIds??activeObj.ids;
  if('taskIds' in activeObj || 'ids' in activeObj){
    if(!Array.isArray(list)||!list.length||list.some(x=>typeof x!=='string'||!x.trim())||('taskIds' in activeObj && 'ids' in activeObj)) return invalid('请重新选择任务');
    delete activeObj.id;delete activeObj.taskId;delete activeObj.task_id;
  }
  const n=normalizeSuggestion({
    actionName:name,
    projectId:pid,
    payload:input,
    payloadOverride:override,
    summaryZh:summary,
    suggestionYmd:day,
    refineTitle:!options.manual && !options.created && /create|add/.test(name),
    manualEdit:Boolean(options.manual || override),
  });
  if(!n.ok)return invalid(n.reasonZh);
  const p=n.payload, action=n.actionName;
  if(list && !['task.set_top3','task.postpone'].includes(action)) invalid();
  if(Array.isArray(list)){
    const ids=[...new Set(list.map(x=>String(x).trim()))];
    if(ids.length!==list.length || (action==='task.set_top3' && ids.length>3)) invalid('请核对任务数量和重复项');
    p.id=ids[0];p.taskIds=ids;
  }
  if(action==='task.set_top3' && !p.date) p.date=day;
  if(action==='task.set_top3' && (!p.date || (input.date!==undefined && !input.date)))invalid('请核对重点日期');
  if(action==='task.set_top3' && p.pinned===false) {
    for(const id of Array.isArray(p.taskIds)?p.taskIds:[p.id]){
      if(checkResource(ctx.db,user,'task',id).pinned_top3_date!==p.date) conflict();
    }
  }
  if(action==='task.update' && p.scheduledDate==='' || p.scheduledEnd && !p.scheduledStart)invalid('请核对排期时段');
  if(action==='doc.save' && (!String(p.markdown??'').trim()||String(p.projectId).includes('|')||String(p.taskId).includes('|')))invalid();
  if(action.startsWith('project.') && p.status && !['active','archived','paused'].includes(String(p.status))) invalid();
  if(action.startsWith('event.') && p.endTime && p.startTime && (!p.endDate || p.endDate===p.startDate) && String(p.endTime)<=String(p.startTime)) invalid('结束时间必须晚于开始时间');
  if(action==='task.schedule_block' && (!p.scheduledDate||!p.scheduledStart||!p.scheduledEnd))invalid('请补全排期日期和时段');
  if(p.scheduledStart && String(p.scheduledStart)>=String(p.scheduledEnd??''))invalid('结束时间必须晚于开始时间');
  if(p.endDate && p.startDate && String(p.startDate)>String(p.endDate))invalid('结束日期早于开始日期');
  if(p.priority && !['高','中','低'].includes(String(p.priority))) invalid('优先级无效');
  if(action.startsWith('task.') && p.status!==undefined && !['todo','doing','waiting','done','cancelled'].includes(String(p.status))) invalid('任务状态无效');
  dates(p);
  checkReferences(ctx.db,user,action,p,pid);
  if(action==='project.delete' && hasDependents(ctx.db,String(p.id)))invalid('项目有关联内容，请先处理关联或改为归档');
  const steps=Array.isArray(p.taskIds)?p.taskIds.map(id=>({...p,id})): [p];
  const parsed=schemas[action]?.safeParse(p);
  if(!parsed?.success) return invalid();
  const accepted=object(parsed.data);
  for(const key of Object.keys(p)){
    if(key==='taskIds'||Object.hasOwn(accepted,key)) continue;
    if(key==='projectId' && p.projectId===n.projectId) continue;
    invalid('建议包含不适用的字段，请核对后重新生成');
  }
  const actor:Actor=ctx.actor.authType==='token' ? {...ctx.actor,authType:'session',tokenScopes:undefined}:ctx.actor;
  // Exercise the real Zod schemas, ACL and SQL constraints without committing preview mutations.
  const preview={...ctx,actor,assertCan:((permission,resource)=>assertCan(actor,permission,resource,ctx.policyEvaluator)) as ActionExecutionContext['assertCan']};
  const baseline:Data={},before:Data={};
  let title='';
  ctx.db.exec('SAVEPOINT suggestion_preview');
  try {
    for(const step of steps){
      const result=handlers[action]!(preview,step);
      if(!result.entries.length)invalid();
      for(const e of result.entries){
        const old=e.beforeRow as Data|null, next=e.afterRow as Data|null;
        if(e.op==='create' && e.entityType!=='document')continue;
        const key=`${e.entityType}:${e.entityId}`;
        const fields=new Set([...Object.keys(p).map(column),'project_id','status','owner_id','created_at']);
        if(action==='task.schedule_block')for(const k of ['scheduled_date','scheduled_start','scheduled_end'])fields.add(k);
        if(action==='task.set_top3')fields.add('pinned_top3_date');
        if(old && next){
          const changed=Object.keys(next).filter(k=>!['updated_at','version'].includes(k)&&next[k]!==old[k]);
          if(!changed.length) invalid('没有可生效的修改');
          changed.forEach(k=>fields.add(k));
        }
        if(!options.created && old){
          for(const k of Object.keys(p))if(column(k) in old) before[k]=old[column(k)];
        }
        title ||= String(old?.title??old?.name??'');
        const stamp=e.op==='delete'||e.entityType==='document'||p.baseVersion!=null?hash(e.beforeVersion):hash([...fields].sort().map(k=>[k,old?.[k]]));
        baseline[key]=stamp;
        if(options.created && !options.skipBaselineCheck){
          const previous=options.source?.baseline as Data|undefined;
          if(previous){if(previous[key]!==stamp) conflict();}
          else if(old){
            if(p.baseVersion!=null && !options.source?.before && !options.source?.baseProject)continue;
            const matched=new Set<string>();
            const checkSnapshot=(snap:unknown)=>{
              if(!snap || typeof snap!=='object' || Array.isArray(snap))return;
              const obj = snap as Data;
              const fieldsObj =
                obj.fields && typeof obj.fields === 'object' && !Array.isArray(obj.fields)
                  ? (obj.fields as Data)
                  : obj;
              for(const [k,v] of Object.entries(fieldsObj)){
                const field=mapLegacyColumn(k);
                if(!(field in old)) continue;
                if(!valuesMatch(old[field],v)) conflict();
                matched.add(field);
              }
            };
            checkSnapshot(options.source?.before);
            if(action.startsWith('project.')) checkSnapshot(options.source?.baseProject);
            if(p.baseVersion==null && !changedFieldsEmpty(old,next) && (!next || Object.keys(next).some(k=>!['updated_at','version'].includes(k) && next[k]!==old[k] && !matched.has(k)))) conflict();
          }
        }
      }
    }
  }catch(err){
    if(err instanceof DomainError && err.code!=='validation_error')throw err;
    return invalid('建议参数无效或没有可生效的修改，请核对后重新生成');
  }finally{ctx.db.exec('ROLLBACK TO suggestion_preview; RELEASE suggestion_preview');}
  n.summaryZh=buildCompactSummary(action,p,summary,title||undefined);
  if(action==='task.set_top3' && !summary) n.summaryZh=`${p.pinned===false?'取消重点':'设为重点'} · ${steps.length===1?title.slice(0,16):`${steps.length} 项任务`}（${String(p.date).slice(5)}）`;
  if(action==='task.update' && !summary){
    const date=p.followUpDate||p.dueDate||p.scheduledDate;
    n.summaryZh=`调整任务 · ${String(p.title||title).slice(0,18)}${date?` → ${String(date).slice(5)}`:''}`;
  }
  return {...n,steps,baseline,before};
}
