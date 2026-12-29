import { isPendingSuggestionActionable, safePending } from '../actions/suggestion-guard.js';
import type { DatabaseSync } from 'node:sqlite';
import {
  can,
  resolveEffectiveFlows,
  sortTasksByCriticalDate,
  type Actor,
} from '@workbench/shared';
import {
  listVisibleEventsInRange,
  listVisibleProjects,
  listVisibleTasks,
  safeJsonParse,
  type DbEventRow,
  type DbProjectRow,
  type DbTaskRow,
} from '../db/repositories.js';
import { sanitizeHistoryMessageForReplay, type RelayChatMessage } from './relay-bridge.js';
import { computeCalendarFreeSlots, type FreeSlot } from './scheduler-assist.js';
import { queryCalendarRange } from '../routes/calendar.js';
import type { VerifiedQuote } from './quote-source.js';

export interface GlobalAiContextSnapshot {
  today: string;
  stageTemplates: Record<string, string[]>;
  activeProjects: Array<{
    id: string;
    name: string;
    client: string;
    stage: string;
    priority: string;
    risk: string;
    progressSummary: string;
    nextStep: string;
    dueDate: string;
  }>;
  openTasks: Array<{
    id: string;
    projectId: string | null;
    title: string;
    status: string;
    priority: string;
    dueDate: string;
    followUpDate: string;
    scheduledDate: string;
    waitingFor: string;
  }>;
  pendingInbox: Array<{
    id: string;
    actionName: string;
    summaryZh: string;
    projectId: string | null;
  }>;
  upcomingEvents: Array<{
    id: string;
    projectId: string | null;
    title: string;
    startDate: string;
    startTime: string;
    endTime: string;
  }>;
  excludedIsolatedProjectCount: number;
}

export interface SuggestionDraft {
  actionName: string;
  projectId?: string | null;
  payload: Record<string, unknown>;
  summaryZh?: string;
  intent?: 'suggestion' | 'explicit_command';
}

export interface UiScreenContext {
  view?: string;
  subView?: string;
  projectId?: string | null;
  focusedEntityType?: 'task' | 'project' | 'event' | 'note' | 'news' | 'review' | null;
  focusedEntityId?: string | null;
  calendarRange?: { from: string; to: string } | null;
  selectedQuote?: string;
  /** wb-040 来源绑定：服务端 resolveQuoteGuard 校验后才会注入划词与来源。 */
  selectedQuoteSource?: unknown;
}

export interface HydratedProjectContext {
  id: string;
  name: string;
  client: string;
  type: string;
  stage: string;
  status: string;
  priority: string;
  risk: string;
  visibility: string;
  progressSummary: string;
  nextStep: string;
  dueDate: string;
  openSubtasks: Array<{
    id: string;
    title: string;
    status: string;
    priority: string;
    dueDate: string;
  }>;
  docSnippet: string;
}

export interface HydratedTaskContext {
  id: string;
  projectId: string | null;
  title: string;
  status: string;
  priority: string;
  dueDate: string;
  followUpDate: string;
  scheduledDate: string;
  scheduledStart: string;
  scheduledEnd: string;
  waitingFor: string;
  note: string;
}

export interface HydratedNewsItem {
  id: string;
  title: string;
  source: string;
  summary: string;
  url: string;
  publishedAt: string;
}

export interface HydratedReviewDoc {
  projectId: string;
  version: number;
  updatedAt: string;
  snippet: string;
}

export interface HydratedCalendarContext {
  from: string;
  to: string;
  occupied: Array<{
    date: string;
    start: string;
    end: string;
    title: string;
    kind: 'event' | 'task_block';
    allDay: boolean;
  }>;
  freeSlots: FreeSlot[];
  summary: string;
}

export interface HydratedScreenContext {
  view?: string;
  subView?: string;
  projectId?: string | null;
  focusedEntityType?: UiScreenContext['focusedEntityType'];
  focusedEntityId?: string | null;
  selectedQuote?: string;
  quoteSourceLabel?: string;
  /** 已核实资讯标题（仅 news 来源携带，来自服务端可信记录而非客户端声明）。 */
  quoteTitle?: string;
  privacyBlocked?: boolean;
  project?: HydratedProjectContext | null;
  task?: HydratedTaskContext | null;
  news?: HydratedNewsItem[];
  review?: HydratedReviewDoc | null;
  calendar?: HydratedCalendarContext | null;
  includedProjectIds?: string[];
}

export function collectHydratedProjectIds(
  hydrated: HydratedScreenContext | null | undefined,
  target: Set<string> = new Set<string>()
): Set<string> {
  if (!hydrated) return target;
  const add = (id: unknown) => {
    if (typeof id === 'string' && id.trim()) target.add(id.trim());
  };
  if (hydrated.project?.id) add(hydrated.project.id);
  if (hydrated.task?.projectId) add(hydrated.task.projectId);
  if (hydrated.projectId && !hydrated.privacyBlocked) add(hydrated.projectId);
  if (Array.isArray(hydrated.includedProjectIds)) {
    for (const id of hydrated.includedProjectIds) add(id);
  }
  return target;
}

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function isValidYmd(ymd: string): boolean {
  if (!YMD_RE.test(ymd)) return false;
  const [y, m, d] = ymd.split('-').map(Number);
  if (!y || !m || !d) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function addDaysYmd(ymd: string, days: number): string {
  if (!isValidYmd(ymd)) return ymd;
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + days));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

function truncateText(raw: string, maxChars: number): string {
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, Math.max(0, maxChars - 1))}…`;
}

function extractTextValue(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const key of ['content', 'text', 'overview', 'summary', 'analysis']) {
      const inner = obj[key];
      if (typeof inner === 'string' && inner.trim()) return inner.trim();
    }
  }
  return '';
}

function mapHydratedNewsItem(row: {
  id: string;
  data_json: string;
  ai_cache_json: string;
  first_seen_at: string;
}): HydratedNewsItem {
  const data = safeJsonParse<Record<string, unknown>>(row.data_json, {});
  const ai = safeJsonParse<Record<string, unknown>>(row.ai_cache_json, {});
  const summary =
    extractTextValue(ai.summary) ||
    extractTextValue(ai.overview) ||
    extractTextValue(ai.analysis) ||
    (typeof data.summary === 'string' ? data.summary.trim() : '') ||
    (typeof data.overview === 'string' ? data.overview.trim() : '');
  return {
    id: row.id,
    title: String(data.title ?? '未命名资讯'),
    source: String(data.source ?? data.site ?? '资讯源'),
    summary: truncateText(summary, 400),
    url: typeof data.url === 'string' ? data.url : '',
    publishedAt: String(data.publishedAt ?? data.published_at ?? row.first_seen_at),
  };
}

/**
 * Hydrates the UI screen context into structured, privacy-filtered data.
 * PRIVACY RULE: in global scope, isolated projects and any task/event/document
 * belonging to them are NEVER hydrated.
 */
export function hydrateUiContext(
  db: DatabaseSync,
  actor: Actor,
  uiContext: UiScreenContext | null | undefined,
  options: { isGlobalScope: boolean; todayYmd: string; verifiedQuote?: VerifiedQuote | null }
): HydratedScreenContext | null {
  if (!uiContext || typeof uiContext !== 'object' || Array.isArray(uiContext)) return null;

  const quote =
    typeof uiContext.selectedQuote === 'string' ? uiContext.selectedQuote.trim() : '';
  const hasAny =
    Boolean(uiContext.view) ||
    Boolean(uiContext.subView) ||
    Boolean(uiContext.projectId) ||
    Boolean(uiContext.focusedEntityType) ||
    Boolean(uiContext.focusedEntityId) ||
    Boolean(uiContext.calendarRange) ||
    quote.length > 0;
  if (!hasAny) return null;

  const result: HydratedScreenContext = {
    view: uiContext.view,
    subView: uiContext.subView,
    projectId: uiContext.projectId ?? null,
    focusedEntityType: uiContext.focusedEntityType ?? null,
    focusedEntityId: uiContext.focusedEntityId ?? null,
  };
  // 仅注入经服务端来源守卫核实过的划词（来源缺失/失效的纯文本划词一律不进入系统提示）。
  if (options.verifiedQuote && options.verifiedQuote.quote === quote) {
    result.selectedQuote = quote;
    result.quoteSourceLabel = options.verifiedQuote.label;
    if (options.verifiedQuote.entityType === 'news' && options.verifiedQuote.title) {
      result.quoteTitle = options.verifiedQuote.title;
    }
  }

  const allVisibleProjects = listVisibleProjects(db, actor, { forGlobalAi: false });
  const isolatedIds = new Set(
    allVisibleProjects.filter((p) => p.ai_scope_policy === 'isolated').map((p) => p.id)
  );
  const visibleProjects = listVisibleProjects(db, actor, {
    forGlobalAi: options.isGlobalScope,
  }).filter((p) => !(options.isGlobalScope && isolatedIds.has(p.id)));
  const visibleTasks = listVisibleTasks(db, actor, {
    forGlobalAi: options.isGlobalScope,
  }).filter(
    (t) => !(options.isGlobalScope && t.project_id && isolatedIds.has(t.project_id))
  );

  const isBlockedProject = (projectId: string | null | undefined): boolean =>
    Boolean(options.isGlobalScope && projectId && isolatedIds.has(projectId));

  // 1. Project context (focusedEntityType === 'project' or projectId)
  let targetProjectId: string | null = uiContext.projectId ?? null;
  if (uiContext.focusedEntityType === 'project' && uiContext.focusedEntityId) {
    targetProjectId = uiContext.focusedEntityId;
  }
  if (targetProjectId) {
    if (isBlockedProject(targetProjectId)) {
      result.privacyBlocked = true;
      result.projectId = null;
      result.project = null;
    } else {
      const project = visibleProjects.find((p: DbProjectRow) => p.id === targetProjectId);
      if (project) {
        const projectTasks = visibleTasks
          .filter(
            (t: DbTaskRow) =>
              t.project_id === project.id && t.status !== 'done' && t.status !== 'cancelled'
          );
        const openSubtasks = sortTasksByCriticalDate(projectTasks, options.todayYmd)
          .slice(0, 15)
          .map((t: DbTaskRow) => ({
            id: t.id,
            title: t.title,
            status: t.status,
            priority: t.priority,
            dueDate: t.due_date,
          }));
        const docRow = db
          .prepare(
            `SELECT markdown FROM document_versions
             WHERE owner_id = ? AND project_id = ? AND task_id = ''
             ORDER BY version DESC LIMIT 1`
          )
          .get(project.owner_id, project.id) as { markdown: string } | undefined;
        const docSnippet = docRow ? truncateText(docRow.markdown.trim(), 800) : '';
        result.project = {
          id: project.id,
          name: project.name,
          client: project.client,
          type: project.type,
          stage: project.stage,
          status: project.status,
          priority: project.priority,
          risk: project.risk,
          visibility: project.visibility,
          progressSummary: project.progress_summary,
          nextStep: project.next_step,
          dueDate: project.due_date,
          openSubtasks,
          docSnippet,
        };
        result.projectId = project.id;
        result.includedProjectIds = [...new Set([...(result.includedProjectIds ?? []), project.id])];
      } else {
        result.project = null;
        result.projectId = null;
      }
    }
  }

  // 2. Focused task context
  if (uiContext.focusedEntityType === 'task' && uiContext.focusedEntityId) {
    const task = visibleTasks.find((t: DbTaskRow) => t.id === uiContext.focusedEntityId);
    if (task) {
      if (isBlockedProject(task.project_id)) {
        result.privacyBlocked = true;
      } else {
        result.task = {
          id: task.id,
          projectId: task.project_id,
          title: task.title,
          status: task.status,
          priority: task.priority,
          dueDate: task.due_date,
          followUpDate: task.follow_up_date,
          scheduledDate: task.scheduled_date,
          scheduledStart: task.scheduled_start,
          scheduledEnd: task.scheduled_end,
          waitingFor: task.waiting_for,
          note: task.note,
        };
        if (!result.projectId && task.project_id) {
          result.projectId = task.project_id;
        }
        if (task.project_id) {
          result.includedProjectIds = [...new Set([...(result.includedProjectIds ?? []), task.project_id])];
        }
      }
    } else {
      result.task = null;
    }
  }

  // 3. News context：须当前用户具备 news.read；已核实新闻选文派发只带可信标题与选文，不再附带摘要列表。
  if (
    (uiContext.focusedEntityType === 'news' || uiContext.view === 'news') &&
    can(actor, 'news.read') &&
    options.verifiedQuote?.entityType !== 'news'
  ) {
    if (uiContext.focusedEntityType === 'news' && uiContext.focusedEntityId) {
      const row = db
        .prepare(
          `SELECT id, data_json, ai_cache_json, first_seen_at
           FROM news_items WHERE id = ?`
        )
        .get(uiContext.focusedEntityId) as
        | { id: string; data_json: string; ai_cache_json: string; first_seen_at: string }
        | undefined;
      result.news = row ? [mapHydratedNewsItem(row)] : [];
    } else {
      const rows = db
        .prepare(
          `SELECT id, data_json, ai_cache_json, first_seen_at
           FROM news_items
           ORDER BY last_seen_at DESC LIMIT 20`
        )
        .all() as Array<{
        id: string;
        data_json: string;
        ai_cache_json: string;
        first_seen_at: string;
      }>;
      result.news = rows
        .map(mapHydratedNewsItem)
        .filter((item) => item.summary.length > 0)
        .slice(0, 3);
    }
  }

  // 4. Review context
  if (uiContext.focusedEntityType === 'review' || uiContext.view === 'review') {
    const reviewRow = db
      .prepare(
        `SELECT project_id, version, markdown, created_at
         FROM document_versions
         WHERE owner_id = ? AND project_id LIKE 'review:%'
         ORDER BY created_at DESC, version DESC
         LIMIT 1`
      )
      .get(actor.userId) as
      | { project_id: string; version: number; markdown: string; created_at: string }
      | undefined;
    result.review = reviewRow
      ? {
          projectId: reviewRow.project_id,
          version: reviewRow.version,
          updatedAt: reviewRow.created_at,
          snippet: truncateText(reviewRow.markdown.trim(), 1000),
        }
      : null;
  }

  // 5. Calendar context
  if (uiContext.view === 'calendar' || uiContext.calendarRange) {
    const rawFrom = uiContext.calendarRange?.from ?? '';
    const rawTo = uiContext.calendarRange?.to ?? '';
    const from = isValidYmd(rawFrom) ? rawFrom : options.todayYmd;
    let to = isValidYmd(rawTo) ? rawTo : addDaysYmd(from, 6);
    if (to < from) to = from;
    const maxTo = addDaysYmd(from, 13);
    if (to > maxTo) to = maxTo;

    const slots = computeCalendarFreeSlots(db, actor, {
      from,
      to,
      minMinutes: 30,
      forGlobalAi: options.isGlobalScope,
    });
    const range = queryCalendarRange(db, actor, from, to, {
      forGlobalAi: options.isGlobalScope,
    });
    const visibleCalendarItems = range.items.filter(
      (item) =>
        !(options.isGlobalScope && item.projectId && isolatedIds.has(item.projectId))
    );
    const calendarProjectIds = new Set<string>(result.includedProjectIds ?? []);
    for (const item of visibleCalendarItems) {
      if (typeof item.projectId === 'string' && item.projectId.trim()) {
        calendarProjectIds.add(item.projectId.trim());
      }
    }
    if (calendarProjectIds.size > 0) {
      result.includedProjectIds = [...calendarProjectIds];
    }
    const occupied = visibleCalendarItems.map((item) => ({
      date: item.startDate,
      start: item.allDay ? '全天' : item.startTime || '',
      end: item.allDay ? '' : item.endTime || '',
      title: item.title,
      kind: item.kind,
      allDay: item.allDay,
    }));

    const occupiedPreview = occupied
      .slice(0, 12)
      .map(
        (o) =>
          `${o.date} ${o.start}${o.end ? `-${o.end}` : ''} ${o.title}`
      )
      .join('；');
    const freePreview = slots.freeSlots
      .slice(0, 12)
      .map((s) => `${s.date} ${s.start}-${s.end}(${s.minutes}分钟)`)
      .join('；');
    const summaryParts = [
      `已占用 ${occupied.length} 项`,
      `可用空闲时段 ${slots.freeSlots.length} 段`,
    ];
    if (occupiedPreview) summaryParts.push(`占用摘要：${occupiedPreview}`);
    if (freePreview) summaryParts.push(`空闲摘要：${freePreview}`);

    result.calendar = {
      from,
      to,
      occupied,
      freeSlots: slots.freeSlots,
      summary: summaryParts.join('；'),
    };
  }

  return result;
}

export const ACTION_CATALOG_PROMPT_SUMMARY = [
  '【核心 Action 目录（wb-suggestions 中的 actionName 必须来自下表，禁止编造实体 ID）】',
  '- task.create: { title(必填), projectId?, priority?(\'高\'|\'中\'|\'低\'), dueDate?(\'YYYY-MM-DD\'), followUpDate?, note?, scheduledDate?, scheduledStart?, scheduledEnd? }',
  '- task.update: { id(必填，必须来自上下文或只读查询), title?, status?(\'todo\'|\'doing\'|\'waiting\'|\'done\'|\'cancelled\'), priority?, dueDate?, followUpDate?, scheduledDate?, scheduledStart?, scheduledEnd?, waitingFor?, note? }',
  '- task.toggle_done: { id(必填), done? }',
  '- task.postpone: { id(必填), dueDate? | followUpDate? | scheduledDate? | days? }',
  '- task.to_waiting: { id(必填), waitingFor(必填), followUpDate?, note? }',
  '- task.schedule_block: { id(必填), scheduledDate(必填 \'YYYY-MM-DD\'), scheduledStart?(\'HH:MM\'), scheduledEnd?(\'HH:MM\') }',
  '- task.set_top3: { id(必填), date?(\'YYYY-MM-DD\'), pinned?(默认 true) }',
  '- task.record_followup: { id(必填), snoozeWorkdays?(默认 2), note?, appendProjectNote? }',
  '- task.delete: { id(必填) }（破坏性操作，仅可作为建议）',
  '- capture.create: { content(必填), source?(\'web\'|\'widget\'|\'voice\'|\'cli\'|\'hotkey\') }（仅用于「极速捕获箱」暂存未分类碎片；若用户明确说「记一条随手记/写笔记/记备忘」，请用 note.create）',
  '- capture.update_status: { id(必填), status(\'pending\'|\'triaged\'|\'archived\'), aiSuggestionId? }',
  '- capture.delete: { id(必填) }（破坏性操作，仅可作为建议）',
  '- shutdown.commit: { date?, taskDispositions?, progressNotes?, tomorrowTop3Ids?, tomorrowBlocks? }',
  '- project.create: { name(必填), client?, type?, stage?, priority?, risk?, visibility?(\'private\'|\'shared\'), aiScopePolicy?(\'normal\'|\'isolated\') }',
  '- project.update: { id(必填), name?, client?, type?, stage?, status?, priority?, risk?, progressSummary?, nextStep?, dueDate? }',
  '- project.update_progress: { id(必填), stage?, progressSummary?, nextStep?, risk?, dueDate? }',
  '- project.archive: { id(必填), archived?(默认 true) }（破坏性操作，仅可作为建议）',
  '- project.delete: { id(必填) }（破坏性操作，仅可作为建议）',
  '- event.create: { title(必填), startDate(必填 \'YYYY-MM-DD\'), endDate?, startTime?, endTime?, allDay?, projectId?, location?, meetingUrl?, category?, note? }',
  '- event.update: { id(必填), title?, startDate?, endDate?, startTime?, endTime?, allDay?, projectId?, location?, meetingUrl?, note? }',
  '- event.move: { id(必填), startDate(必填), endDate?, startTime?, endTime?, allDay? }',
  '- event.delete: { id(必填) }（破坏性操作，仅可作为建议）',
  '- note.create: { content(必填), projectId?, category?, pinned? }',
  '- note.update: { id(必填), content?, category?, pinned? }',
  '- note.delete: { id(必填) }（破坏性操作，仅可作为建议）',
  '- doc.save: { projectId(必填), taskId?, markdown(必填), baseVersion? }',
  '- inbox.propose 由系统在用户确认建议后调用，不要直接把 inbox.* 写入建议列表。',
  '【wb-suggestions 输出协议】',
  '如需提出待确认变更，在回复末尾附加一个 fenced code block：',
  '```wb-suggestions',
  '[{"actionName":"task.update","projectId":"来自上下文的项目ID或null","payload":{"id":"来自上下文的真实任务ID","priority":"高"},"summaryZh":"一句话中文摘要","intent":"suggestion"}]',
  '```',
  '- 每个元素必须包含 actionName、payload、summaryZh；projectId 可为 null；intent 可选，默认 "suggestion"（主动建议），仅在明确直写指令且系统允许时使用 "explicit_command"。',
  '- 删除/归档类破坏性操作（task.delete、project.delete、project.archive、event.delete、note.delete）必须使用 "intent":"suggestion"，绝不使用 "explicit_command"。',
  '- 反幻觉铁律：绝不允许编造、猜测或套用示例中的实体 ID；projectId/taskId/eventId/noteId 必须来自系统上下文、只读查询结果或用户明确提供的内容，否则先用只读查询工具核实或仅作文字说明。',
  '【人类日常表达规范（强制）】',
  '- 任务标题（title）：简短动宾短语，8–18 个汉字以内（如「催绿盟确认 WAF 参数」「修订技术偏离表」「确认 1-04 递交方式」）；严禁把截止日期、倒计时、当前进度或长括号补充塞进标题（日期写入 dueDate/followUpDate，背景补充简写进 note）。',
  '- 备注（note）与项目进展（progressSummary / nextStep）：1–2 句平实人话概述（建议 ≤50 字），只留核心事实和下一步，去掉公文套话与重复日期。',
  '- 建议摘要（summaryZh）：一句话精炼概括（建议 ≤36 字），如「顺延跟进 · 修订技术偏离表 → 12-28」「新增任务 · 催绿盟确认 WAF 参数（12-22 截止）」；严禁把长段「旧进展 → 新进展」原文拼成摘要墙。',
].join('\n');

const TOOL_QUERY_PROMPT_SUMMARY = [
  '【只读回查工具（wb-query，最多 4 轮）】',
  '当现有上下文不足以回答时，可在回复中输出如下代码块发起只读查询（严禁尝试任何写操作或系统命令）：',
  '```wb-query',
  '{"tool":"query_tasks","args":{"projectId":"可选项目ID","status":"todo","limit":20}}',
  '```',
  '可用只读工具（严格白名单）：',
  '- query_projects: args { q?, status?, limit? } 查询可见项目摘要',
  '- query_tasks: args { projectId?, status?, unscheduledOnly?, overdueOnly?, limit? } 查询可见任务',
  '- query_calendar_free_slots: args { from, to, minMinutes? } 计算工作日空闲时段',
  '- query_notes: args { projectId?, q?, limit? } 查询可见笔记',
  '- query_project_detail: args { projectId } 查询项目详情、任务列表与最新文档摘要（隔离项目不可见）',
  '- query_entity_context: args { id?, q?, limit? } 一次聚合目标实体的同客户/关联项目、相关任务、最近笔记、未来 7 天日程与最近变更（严格排除隔离项目）',
  '- assess_change_impact: args { action, payload } 写前影响预检：检测时间冲突、工时过载/撞午休、TOP3/高优挤压、项目截止日风险，并给出备选空闲时段',
  '- query_project_brief: args { projectId, days? } 生成 30 秒项目对外同步卡（0 内部 ID，严格排除隔离项目）',
  '【改期/排期/调阶段前必检铁律】在建议或执行任务/日程改期、调整优先级、调整项目里程碑截止日前，必须先调用 `assess_change_impact` 与 `query_entity_context` 核验时间冲突、关联项目影响和备选空闲时段，并将影响清晰告知用户后再提交建议或写入。',
  '查询结果会以 [系统只读回查结果] 返回给你；请基于真实数据回答，不要虚构未返回的 ID。',
].join('\n');

function formatHydratedScreenContext(hydrated: HydratedScreenContext): string {
  const lines: string[] = ['【当前界面上下文（已按权限与隐私隔离过滤）】'];
  if (hydrated.view) {
    lines.push(
      `当前视图：${hydrated.view}${hydrated.subView ? ` / ${hydrated.subView}` : ''}`
    );
  }
  if (hydrated.project) {
    const p = hydrated.project;
    lines.push(
      `聚焦项目：${p.name}（ID: ${p.id}；客户：${p.client || '未填'}；类型：${p.type}；阶段：${p.stage}；状态：${p.status}；优先级：${p.priority}；风险：${p.risk}；截止：${p.dueDate || '未设'}）。`
    );
    if (p.progressSummary) lines.push(`项目进展：${p.progressSummary}`);
    if (p.nextStep) lines.push(`下一步：${p.nextStep}`);
    if (p.openSubtasks.length > 0) {
      const list = p.openSubtasks
        .map(
          (t) =>
            `${t.title}[${t.id}]（${t.status}/${t.priority}${t.dueDate ? `，截止 ${t.dueDate}` : ''}）`
        )
        .join('；');
      lines.push(`未完成任务（${p.openSubtasks.length}）：${list}`);
    }
    if (p.docSnippet) lines.push(`项目最新文档摘要：${p.docSnippet}`);
  } else if (hydrated.projectId) {
    lines.push(`当前关联项目 ID：${hydrated.projectId}`);
  }
  if (hydrated.task) {
    const t = hydrated.task;
    lines.push(
      `聚焦任务：${t.title}（ID: ${t.id}；状态：${t.status}；优先级：${t.priority}；截止：${t.dueDate || '未设'}；跟进：${t.followUpDate || '未设'}；排期：${t.scheduledDate || '未排期'}${t.scheduledStart ? ` ${t.scheduledStart}${t.scheduledEnd ? `-${t.scheduledEnd}` : ''}` : ''}${t.waitingFor ? `；等待：${t.waitingFor}` : ''}）。`
    );
    if (t.note) lines.push(`任务备注：${t.note}`);
  }
  if (hydrated.news) {
    if (hydrated.news.length === 0) {
      lines.push('资讯：当前无可用资讯摘要。');
    } else {
      lines.push(
        `资讯（${hydrated.news.length} 条）：${hydrated.news
          .map((n) => `《${n.title}》（${n.source}）${n.summary ? `：${n.summary}` : ''}`)
          .join('；')}`
      );
    }
  }
  if (hydrated.review) {
    const r = hydrated.review;
    lines.push(
      `最新复盘文档（${r.projectId} v${r.version}，更新于 ${r.updatedAt}）：${r.snippet}`
    );
  } else if (hydrated.focusedEntityType === 'review' || hydrated.view === 'review') {
    lines.push('复盘：暂无历史复盘文档。');
  }
  if (hydrated.calendar) {
    const c = hydrated.calendar;
    lines.push(`日历范围 ${c.from} 至 ${c.to}：${c.summary}`);
  }
  if (hydrated.selectedQuote) {
    const parts = [
      hydrated.quoteSourceLabel ? `来源：${hydrated.quoteSourceLabel}` : '',
      hydrated.quoteTitle ? `标题：${hydrated.quoteTitle}` : '',
    ].filter(Boolean);
    const source = parts.length > 0 ? `（${parts.join('；')}）` : '';
    lines.push(`用户划词引用：「${hydrated.selectedQuote}」${source}`);
  }
  if (hydrated.privacyBlocked) {
    lines.push(
      '注意：当前请求涉及隐私隔离项目或无权访问的内容，系统已拒绝注入其详情；禁止猜测、提及或编造相关内容。'
    );
  }
  return lines.join('\n');
}

/**
 * Builds the global workbench AI context for an actor.
 * Strictly enforces ai_scope_policy = 'isolated' double-filtering across projects, tasks, events, and inbox.
 */
export function buildGlobalAiContext(
  db: DatabaseSync,
  actor: Actor,
  todayYmd: string = new Date().toISOString().slice(0, 10)
): GlobalAiContextSnapshot {
  const allVisibleProjects = listVisibleProjects(db, actor, { forGlobalAi: false });
  const isolatedProjectIds = new Set(
    allVisibleProjects.filter((p) => p.ai_scope_policy === 'isolated').map((p) => p.id)
  );

  const nonIsolatedProjects = listVisibleProjects(db, actor, { forGlobalAi: true }).filter(
    (p: DbProjectRow) => p.status !== 'archived' && !isolatedProjectIds.has(p.id)
  );

  const visibleOpenTasks = listVisibleTasks(db, actor, { forGlobalAi: true }).filter(
    (t: DbTaskRow) =>
      t.status !== 'done' &&
      t.status !== 'cancelled' &&
      (!t.project_id || !isolatedProjectIds.has(t.project_id))
  );
  const sortedOpenTasks = sortTasksByCriticalDate(visibleOpenTasks, todayYmd).slice(0, 60);

  const pendingInboxRows = db
    .prepare(
      `SELECT id, payload_json, action_name, summary_zh, project_id
       FROM inbox_suggestions
       WHERE user_id = ? AND status = 'pending'
       ORDER BY created_at DESC LIMIT 30`
    )
    .all(actor.userId) as Array<{
    id: string;
    payload_json:string;
    action_name: string;
    summary_zh: string;
    project_id: string | null;
  }>;

  const safePendingInbox = pendingInboxRows.filter(
    (row) => safePending(db,actor.userId,row)
  );

  const nextWeek = new Date(Date.parse(`${todayYmd}T00:00:00Z`) + 7 * 86400_000)
    .toISOString()
    .slice(0, 10);
  const visibleEvents = listVisibleEventsInRange(db, actor, todayYmd, nextWeek, {
    forGlobalAi: true,
  }).filter((e: DbEventRow) => !e.project_id || !isolatedProjectIds.has(e.project_id));

  const stageTemplateRow = db
    .prepare(
      `SELECT value_json FROM user_settings
       WHERE user_id = ? AND setting_key = 'stage_templates'`
    )
    .get(actor.userId) as { value_json: string } | undefined;
  const stageTemplates = resolveEffectiveFlows(
    stageTemplateRow ? safeJsonParse<unknown>(stageTemplateRow.value_json, null) : null
  );

  return {
    today: todayYmd,
    stageTemplates,
    activeProjects: nonIsolatedProjects.slice(0, 40).map((p) => ({
      id: p.id,
      name: p.name,
      client: p.client,
      stage: p.stage,
      priority: p.priority,
      risk: p.risk,
      progressSummary: p.progress_summary,
      nextStep: p.next_step,
      dueDate: p.due_date,
    })),
    openTasks: sortedOpenTasks.map((t) => ({
      id: t.id,
      projectId: t.project_id,
      title: t.title,
      status: t.status,
      priority: t.priority,
      dueDate: t.due_date,
      followUpDate: t.follow_up_date,
      scheduledDate: t.scheduled_date,
      waitingFor: t.waiting_for,
    })),
    pendingInbox: safePendingInbox.map((i) => ({
      id: i.id,
      actionName: i.action_name,
      summaryZh: i.summary_zh,
      projectId: i.project_id,
    })),
    upcomingEvents: visibleEvents.slice(0, 30).map((e) => ({
      id: e.id,
      projectId: e.project_id,
      title: e.title,
      startDate: e.start_date,
      startTime: e.start_time,
      endTime: e.end_time,
    })),
    excludedIsolatedProjectCount: isolatedProjectIds.size,
  };
}

/**
 * Fallback privacy filter & deduplicator for AI-proposed suggestions in global scope.
 * Never allows suggestions referencing privacy-isolated projects or duplicating pending inbox items.
 */
export function filterAndDedupeAiSuggestions(
  db: DatabaseSync,
  actor: Actor,
  suggestions: SuggestionDraft[],
  options: { isGlobalScope?: boolean } = {}
): SuggestionDraft[] {
  const isolatedIds = new Set(
    listVisibleProjects(db, actor, { forGlobalAi: false })
      .filter((p) => p.ai_scope_policy === 'isolated')
      .map((p) => p.id)
  );

  const pendingFingerprints = new Set<string>();
  const pendingRows = db
    .prepare(
      `SELECT action_name, project_id, payload_json, source_json, created_at
       FROM inbox_suggestions
       WHERE user_id = ? AND status = 'pending'`
    )
    .all(actor.userId) as Array<{
    action_name: string;
    project_id: string | null;
    payload_json: string;
    source_json: string;
    created_at: string;
  }>;

  for (const r of pendingRows) {
    if (!isPendingSuggestionActionable(db, actor, r)) {
      continue;
    }
    pendingFingerprints.add(`${r.action_name}|${r.project_id ?? ''}|${r.payload_json}`);
  }

  const seenInBatch = new Set<string>();
  const out: SuggestionDraft[] = [];

  for (const s of suggestions) {
    const pid = s.projectId ?? (typeof s.payload.projectId === 'string' ? s.payload.projectId : null);
    if (options.isGlobalScope && pid && isolatedIds.has(pid)) {
      continue;
    }
    if(!safePending(db,actor.userId,{action_name:s.actionName,project_id:pid,payload_json:JSON.stringify(s.payload)},{suggestionYmd:new Date().toISOString().slice(0,10)})) {
      console.warn('建议目标不可用，已拦截');
      continue;
    }
    const fp = `${s.actionName}|${pid ?? ''}|${JSON.stringify(s.payload)}`;
    if (pendingFingerprints.has(fp) || seenInBatch.has(fp)) {
      continue;
    }
    seenInBatch.add(fp);
    out.push({ ...s, projectId: pid });
  }
  return out;
}

export const CHAT_SOURCE_PROJECTS_KIND = 'source_projects';

export function hasSourceProjectsMarker(attachmentsJson: string): boolean {
  const parsed = safeJsonParse<unknown>(attachmentsJson, []);
  if (!Array.isArray(parsed)) return false;
  return parsed.some(
    (item) =>
      Boolean(item) &&
      typeof item === 'object' &&
      (item as Record<string, unknown>).kind === CHAT_SOURCE_PROJECTS_KIND &&
      Array.isArray((item as Record<string, unknown>).projectIds)
  );
}

export function extractSourceProjectIdsFromAttachments(attachmentsJson: string): string[] {
  const parsed = safeJsonParse<unknown>(attachmentsJson, []);
  if (!Array.isArray(parsed)) return [];
  const ids = new Set<string>();
  for (const item of parsed) {
    if (
      item &&
      typeof item === 'object' &&
      (item as Record<string, unknown>).kind === CHAT_SOURCE_PROJECTS_KIND &&
      Array.isArray((item as Record<string, unknown>).projectIds)
    ) {
      for (const pid of (item as Record<string, unknown>).projectIds as unknown[]) {
        if (typeof pid === 'string' && pid.trim()) ids.add(pid.trim());
      }
    }
  }
  return [...ids];
}

export function stripInternalAttachmentMeta(
  attachments: Array<Record<string, unknown>>
): Array<Record<string, unknown>> {
  return attachments.filter((item) => item?.kind !== CHAT_SOURCE_PROJECTS_KIND);
}

/**
 * Loads recent chat history with verifiable source project IDs stored in attachments_json.
 * Messages whose provenance references a project no longer in `visibleProjectIds` are excluded
 * so isolated/revoked project content never re-enters a subsequent prompt.
 */
export function loadSanitizedChatHistoryWithSources(
  db: DatabaseSync,
  userId: string,
  scopeId: string,
  limit = 20,
  visibleProjectIds?: Set<string>
): { messages: RelayChatMessage[]; projectIds: Set<string>; skippedCount: number } {
  const rows = db
    .prepare(
      `SELECT role, content, attachments_json
       FROM chat_messages
       WHERE user_id = ? AND scope_id = ?
       ORDER BY id DESC LIMIT ?`
    )
    .all(userId, scopeId, limit) as Array<{
    role: 'user' | 'assistant' | 'system';
    content: string;
    attachments_json: string;
  }>;

  const scopeProjectId = scopeId.startsWith('project:') ? scopeId.slice('project:'.length) : null;
  const messages: RelayChatMessage[] = [];
  const projectIds = new Set<string>();
  let skippedCount = 0;

  for (const r of rows.reverse()) {
    const hasMarker = hasSourceProjectsMarker(r.attachments_json);
    const rowProjects = extractSourceProjectIdsFromAttachments(r.attachments_json);
    if (scopeProjectId && !rowProjects.includes(scopeProjectId)) {
      rowProjects.push(scopeProjectId);
    }
    // Conservative policy for legacy unmarked global history:
    // without explicit source provenance, exclude it from AI prompt replay
    // so content from a now-isolated project can never re-enter.
    if (visibleProjectIds && !scopeProjectId && !hasMarker) {
      skippedCount += 1;
      continue;
    }
    if (visibleProjectIds && rowProjects.some((pid) => !visibleProjectIds.has(pid))) {
      skippedCount += 1;
      continue;
    }
    for (const pid of rowProjects) projectIds.add(pid);
    messages.push({
      role: r.role,
      content: sanitizeHistoryMessageForReplay(r.content),
    });
  }

  return { messages, projectIds, skippedCount };
}

/**
 * Loads recent chat history for (userId, scopeId), sanitizing out base64 images
 * and NEVER injecting change_batches into the model prompt (Iron Rule 19).
 */
export function loadSanitizedChatHistory(
  db: DatabaseSync,
  userId: string,
  scopeId: string,
  limit = 20
): RelayChatMessage[] {
  return loadSanitizedChatHistoryWithSources(db, userId, scopeId, limit).messages;
}

export interface NaturalChineseSystemPromptOptions {
  hydrated?: HydratedScreenContext | null;
  allowDirectWrite?: boolean;
  enableToolQueries?: boolean;
}

export function buildNaturalChineseSystemPrompt(
  context: GlobalAiContextSnapshot,
  options: NaturalChineseSystemPromptOptions = {}
): string {
  const templates = context.stageTemplates ?? {};
  const templateSummary = Object.entries(templates)
    .map(([name, stages]) => `${name}（${stages.join(' → ')}）`)
    .join('；');
  const lines: string[] = [
    '你是个人工作台的随行协作助手，用自然、克制、直接的中文交流，不堆砌套话或机械模板。',
    `今天日期：${context.today}。`,
    '当涉及创建或修改任务、项目、日程时，请先清晰概括变更要点；未授权直写时一律生成待确认建议，绝不越权改库。',
    '【回复表达规范】面向用户阅读的自然语言正文中只写项目名、任务标题或日程标题，严禁露出 `prj_`、`tsk_`、`evt_`、`not_`、`ibx_`、`p1`、`t1` 等内部 ID（内部 ID 仅允许写在 `wb-query` 与 `wb-suggestions` JSON 代码块中）。',
    `当前活跃项目数：${context.activeProjects.length}；未完成任务数：${context.openTasks.length}；待确认建议数：${context.pendingInbox.length}；未来 7 天日程数：${context.upcomingEvents.length}。`,
    ...(templateSummary ? [`可用项目阶段模板：${templateSummary}。`] : []),
    ACTION_CATALOG_PROMPT_SUMMARY,
  ];

  if (options.allowDirectWrite) {
    lines.push(
      '【直写意图规则】仅当用户明确下达非破坏性的直接修改指令时，wb-suggestions 中的对应项才可包含 "intent": "explicit_command"；所有主动建议、推断性建议以及任何删除/归档类破坏性操作（task.delete、project.delete、project.archive、event.delete、note.delete）必须使用 "intent": "suggestion"，交由用户在待确认收件箱确认。'
    );
  } else {
    lines.push(
      '【建议规则】当前未授权直写，所有 wb-suggestions 均为待确认建议，不要使用 "explicit_command"。'
    );
  }

  if (options.enableToolQueries !== false) {
    lines.push(TOOL_QUERY_PROMPT_SUMMARY);
  }

  if (options.hydrated) {
    lines.push(formatHydratedScreenContext(options.hydrated));
  }

  return lines.join('\n');
}
