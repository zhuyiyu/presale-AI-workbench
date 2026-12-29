import type { DatabaseSync } from 'node:sqlite';
import {
  ISOLATED_QUOTE_NOTICE,
  NEWS_QUOTE_FIELDS,
  QUOTE_SOURCE_UNVERIFIED_CODE,
  QUOTE_SOURCE_UNVERIFIED_NOTICE,
  can,
  resolveNewsQuoteContent,
  type Actor,
  type QuoteSourceDescriptor,
  type QuoteSourceEntityType,
} from '@workbench/shared';
import { listVisibleProjects, safeJsonParse } from '../db/repositories.js';

export interface VerifiedQuote {
  quote: string;
  entityType: QuoteSourceEntityType;
  entityId: string;
  projectId: string | null;
  field: string;
  version: number;
  /** 已核实的资讯标题（仅 news 来源由服务端可信记录填入，派发只带该标题与实选片段）。 */
  title?: string;
  /** 供系统提示标注的已核实来源：`${entityType}:${entityId}@${version}#${field}`。 */
  label: string;
}

export type QuoteGuardResult =
  | { action: 'none' }
  | { action: 'neutral'; code: typeof QUOTE_SOURCE_UNVERIFIED_CODE; message: string }
  | { action: 'isolated'; notice: string }
  | { action: 'allow'; verified: VerifiedQuote };

const ENTITY_SPECS: Record<Exclude<QuoteSourceEntityType, 'news'>, { table: string; fields: readonly string[] }> = {
  task: { table: 'tasks', fields: ['title', 'note'] },
  event: { table: 'events', fields: ['title', 'note', 'location'] },
  note: { table: 'notes', fields: ['content'] },
  project: { table: 'projects', fields: ['name', 'client', 'progress_summary', 'next_step'] },
};

function parseSource(raw: unknown): QuoteSourceDescriptor | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const entityType = o.entityType;
  if (
    entityType !== 'task' && entityType !== 'event' && entityType !== 'note' &&
    entityType !== 'project' && entityType !== 'news'
  ) {
    return null;
  }
  const entityId = typeof o.entityId === 'string' ? o.entityId.trim() : '';
  if (!entityId || entityId.length > 128) return null;
  const field = typeof o.field === 'string' ? o.field : '';
  if (!field || field.length > 64) return null;
  const version = o.version;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) return null;
  const projectRaw = o.projectId;
  if (projectRaw !== null && projectRaw !== undefined && typeof projectRaw !== 'string') return null;
  const projectId = typeof projectRaw === 'string' && projectRaw.trim() ? projectRaw.trim() : null;
  return { entityType, entityId, projectId, field, version };
}

/**
 * 划词来源守卫（chat 与 jobs 双入口共用，异步派发前复核复用同一函数）。
 * 判定顺序：权限由调用方先验；目标作用域由调用方先验；此处核验来源真实性、可读性、
 * 真实项目关系、共享可见性、版本与字段选文对应，再按当前策略分流：
 * - 无划词 → none（原流程不受影响）
 * - 缺失/失效/无权/错配/过期 → neutral（422 中性提示，不透露项目存在）
 * - 可核实可见隔离 → isolated（固定提示，零派发）
 * - 可核实普通/无项目来源 → allow（仅注入已核实片段与来源）
 * - 新闻来源（news）须满足当前用户 news.read 可读权限，核验对应 body/translation、内容版本与选文；
 *   新闻无项目隔离，只走 allow 或 neutral（不冒称隔离），派发只带可信标题与选文。
 */
export function resolveQuoteGuard(
  db: DatabaseSync,
  actor: Actor,
  uiContext: { selectedQuote?: string; selectedQuoteSource?: unknown } | null | undefined
): QuoteGuardResult {
  const quote = typeof uiContext?.selectedQuote === 'string' ? uiContext.selectedQuote.trim() : '';
  if (!quote) return { action: 'none' };
  const neutral: QuoteGuardResult = {
    action: 'neutral',
    code: QUOTE_SOURCE_UNVERIFIED_CODE,
    message: QUOTE_SOURCE_UNVERIFIED_NOTICE,
  };
  if (quote.length > 2000) return neutral;
  const source = parseSource(uiContext?.selectedQuoteSource);
  if (!source) return neutral;
  if (source.entityType === 'news') return resolveNewsQuoteGuard(db, actor, source, quote, neutral);
  const spec = ENTITY_SPECS[source.entityType];
  if (!spec.fields.includes(source.field)) return neutral;

  const row = db
    .prepare(`SELECT * FROM ${spec.table} WHERE id = ?`)
    .get(source.entityId) as Record<string, unknown> | undefined;
  if (!row) return neutral;
  if (Number(row.version) !== source.version) return neutral;

  const realProjectId =
    source.entityType === 'project'
      ? String(row.id)
      : typeof row.project_id === 'string' && row.project_id
        ? row.project_id
        : null;
  // 客户端声明的项目归属必须与库内真实归属一致（普通无项目对象须核实为空）。
  if ((source.projectId ?? null) !== realProjectId) return neutral;

  const visibleProjectIds = new Set(
    listVisibleProjects(db, actor, { forGlobalAi: false }).map((p) => p.id)
  );
  const owned = row.owner_id === actor.userId;
  const projectVisible = realProjectId ? visibleProjectIds.has(realProjectId) : false;
  if (!owned && !projectVisible) return neutral;

  let isolated = false;
  if (realProjectId) {
    const project = db
      .prepare('SELECT id, ai_scope_policy FROM projects WHERE id = ?')
      .get(realProjectId) as { id: string; ai_scope_policy: string } | undefined;
    // 项目不可见时无法确认当前策略（含残留成员/共享转私有），一律中性保护，不冒称隔离。
    if (!project || !visibleProjectIds.has(project.id)) return neutral;
    isolated = project.ai_scope_policy === 'isolated';
  }

  const fieldValue = typeof row[source.field] === 'string' ? (row[source.field] as string) : '';
  if (!fieldValue || !fieldValue.includes(quote)) return neutral;
  if (isolated) return { action: 'isolated', notice: ISOLATED_QUOTE_NOTICE };

  return {
    action: 'allow',
    verified: {
      quote,
      entityType: source.entityType,
      entityId: source.entityId,
      projectId: realProjectId,
      field: source.field,
      version: source.version,
      label: `${source.entityType}:${source.entityId}@${source.version}#${source.field}`,
    },
  };
}

/** 新闻选文核验：当前用户 news.read → 无项目归属 → body/translation 白名单 → 内容版本 → 对应字段选文。 */
function resolveNewsQuoteGuard(
  db: DatabaseSync,
  actor: Actor,
  source: QuoteSourceDescriptor,
  quote: string,
  neutral: QuoteGuardResult
): QuoteGuardResult {
  if (!can(actor, 'news.read')) return neutral;
  if (source.projectId !== null) return neutral;
  if (!(NEWS_QUOTE_FIELDS as readonly string[]).includes(source.field)) return neutral;

  const row = db
    .prepare('SELECT data_json, ai_cache_json FROM news_items WHERE id = ?')
    .get(source.entityId) as { data_json: string; ai_cache_json: string } | undefined;
  if (!row) return neutral;
  const content = resolveNewsQuoteContent(
    safeJsonParse<unknown>(row.data_json, null),
    safeJsonParse<unknown>(row.ai_cache_json, null)
  );
  if (content.version !== source.version) return neutral;

  const fieldValue = source.field === 'body' ? content.body : content.translation;
  if (!fieldValue || !fieldValue.includes(quote)) return neutral;

  return {
    action: 'allow',
    verified: {
      quote,
      entityType: 'news',
      entityId: source.entityId,
      projectId: null,
      field: source.field,
      version: content.version,
      title: content.title,
      label: `news:${source.entityId}@${content.version}#${source.field}`,
    },
  };
}
