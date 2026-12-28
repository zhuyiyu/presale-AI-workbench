import type { Hono } from 'hono';
import type { DatabaseSync } from 'node:sqlite';
import { can, type Actor } from '@workbench/shared';
import type { AuthEnv } from '../auth/middleware.js';
import {
  DomainError,
  listVisibleEventsInRange,
  listVisibleProjects,
  listVisibleTasks,
} from '../db/repositories.js';
import {
  getVisibleNotes,
  isPlainObject,
  prepareRelayBypass,
  relayIsOnline,
  relayPolicyErrorBody,
  requestedCapabilityFor,
  todayYmd,
  truncateText,
  type WorkspaceRoutesOptions,
} from './workspace-shared.js';

function ymdOf(isoOrYmd: string): string {
  return isoOrYmd ? isoOrYmd.slice(0, 10) : '';
}

function inDateRange(ymd: string, startYmd: string, endYmd: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(ymd) && ymd >= startYmd && ymd <= endYmd;
}

function buildReviewTemplateMarkdown(
  db: DatabaseSync,
  actor: Actor,
  mode: 'weekly' | 'monthly',
  startYmd: string,
  endYmd: string
): string {
  const allVisibleProjects = listVisibleProjects(db, actor, { forGlobalAi: false });
  const isolatedIds = new Set(
    allVisibleProjects.filter((p) => p.ai_scope_policy === 'isolated').map((p) => p.id)
  );
  const nonIsolatedProjects = listVisibleProjects(db, actor, { forGlobalAi: true }).filter(
    (p) => p.ai_scope_policy !== 'isolated' && !isolatedIds.has(p.id)
  );
  const nonIsolatedProjectIds = new Set(nonIsolatedProjects.map((p) => p.id));
  const projectNameById = new Map(nonIsolatedProjects.map((p) => [p.id, p.name]));

  const allTasks = listVisibleTasks(db, actor, { forGlobalAi: true }).filter((t) => {
    if (t.project_id === null) return true;
    return !isolatedIds.has(t.project_id) && nonIsolatedProjectIds.has(t.project_id);
  });
  const tasksInRange = allTasks.filter((t) => {
    const dates = [
      t.due_date,
      t.follow_up_date,
      t.scheduled_date,
      ymdOf(t.completed_at),
      ymdOf(t.updated_at),
      ymdOf(t.created_at),
    ];
    if (dates.some((d) => inDateRange(d, startYmd, endYmd))) return true;
    const open = t.status !== 'done' && t.status !== 'cancelled';
    return open && !t.due_date && !t.follow_up_date && !t.scheduled_date;
  });

  const eventsInRange = listVisibleEventsInRange(db, actor, startYmd, endYmd, {
    forGlobalAi: true,
  }).filter(
    (e) =>
      e.project_id === null ||
      (!isolatedIds.has(e.project_id) && nonIsolatedProjectIds.has(e.project_id))
  );

  const notesInRange = getVisibleNotes(db, actor).filter((n) => {
    if (
      n.project_id &&
      (isolatedIds.has(n.project_id) || !nonIsolatedProjectIds.has(n.project_id))
    ) {
      return false;
    }
    return (
      inDateRange(ymdOf(n.created_at), startYmd, endYmd) ||
      inDateRange(ymdOf(n.updated_at), startYmd, endYmd)
    );
  });

  const activeProjectIds = new Set<string>();
  for (const t of tasksInRange) if (t.project_id) activeProjectIds.add(t.project_id);
  for (const e of eventsInRange) if (e.project_id) activeProjectIds.add(e.project_id);
  for (const n of notesInRange) if (n.project_id) activeProjectIds.add(n.project_id);

  const projectsInScope = nonIsolatedProjects.filter((p) => {
    if (p.status !== 'archived') return true;
    if (activeProjectIds.has(p.id)) return true;
    return (
      inDateRange(ymdOf(p.updated_at), startYmd, endYmd) ||
      inDateRange(ymdOf(p.created_at), startYmd, endYmd) ||
      inDateRange(p.due_date, startYmd, endYmd)
    );
  });

  const today = todayYmd();
  const doneTasks = tasksInRange.filter((t) => t.status === 'done');
  const openTasks = tasksInRange.filter((t) => t.status !== 'done' && t.status !== 'cancelled');
  const waitingTasks = openTasks.filter((t) => t.status === 'waiting');
  const overdueTasks = openTasks.filter((t) => t.due_date && t.due_date < today);

  const scopeLabel = mode === 'monthly' ? '月度复盘' : '周度复盘';
  const lines: string[] = [`# ${scopeLabel}（${startYmd} ~ ${endYmd}）`, ''];

  lines.push('## 一、总体概览', '');
  lines.push(`- 涉及项目：${projectsInScope.length} 个（仅统计非隐私隔离项目）`);
  lines.push(
    `- 任务统计：共 ${tasksInRange.length} 项，已完成 ${doneTasks.length} 项，待推进 ${
      openTasks.length - waitingTasks.length
    } 项，等待中 ${waitingTasks.length} 项，逾期 ${overdueTasks.length} 项`
  );
  lines.push(`- 日程记录：${eventsInRange.length} 项；笔记沉淀：${notesInRange.length} 条`);

  lines.push('', '## 二、项目进展', '');
  if (projectsInScope.length === 0) {
    lines.push('（本周期暂无项目记录）', '');
  } else {
    for (const p of projectsInScope) {
      const pTasks = tasksInRange.filter((t) => t.project_id === p.id);
      const pDone = pTasks.filter((t) => t.status === 'done').length;
      lines.push(`### ${p.name}`, '');
      lines.push(`- 客户：${p.client || '未填写'}；阶段：${p.stage}；优先级：${p.priority}；风险：${p.risk}`);
      lines.push(`- 当前进展：${p.progress_summary || '暂无更新'}`);
      lines.push(`- 下一步：${p.next_step || '待补充'}`);
      lines.push(`- 任务：已完成 ${pDone} / 共 ${pTasks.length} 项`);
      if (p.due_date) lines.push(`- 截止日期：${p.due_date}`);
      lines.push('');
    }
  }

  lines.push('## 三、关键成果', '');
  if (doneTasks.length === 0) {
    lines.push('- （本周期暂无已完成任务）');
  } else {
    for (const t of doneTasks) {
      const proj = t.project_id ? projectNameById.get(t.project_id) ?? '项目' : '独立任务';
      lines.push(
        `- ${t.title}（${proj}${t.completed_at ? `，完成于 ${ymdOf(t.completed_at)}` : ''}）`
      );
    }
  }

  lines.push('', '## 四、风险与等待', '');
  const riskLines: string[] = [];
  for (const t of waitingTasks) {
    const proj = t.project_id ? ` · ${projectNameById.get(t.project_id) ?? ''}` : ' · 独立任务';
    riskLines.push(
      `- 等待中：${t.title}${t.waiting_for ? `（等待：${t.waiting_for}）` : ''}${proj}`
    );
  }
  for (const t of overdueTasks) {
    riskLines.push(`- 逾期任务：${t.title}（截止 ${t.due_date}）`);
  }
  for (const p of projectsInScope.filter((p) => p.risk === '高')) {
    riskLines.push(`- 高风险项目：${p.name}${p.next_step ? `（下一步：${p.next_step}）` : ''}`);
  }
  if (riskLines.length === 0) lines.push('- 暂无显著风险或等待项');
  else lines.push(...riskLines);

  lines.push('', '## 五、日程与会议', '');
  if (eventsInRange.length === 0) {
    lines.push('- （本周期暂无日程）');
  } else {
    for (const e of eventsInRange) {
      const proj = e.project_id ? ` · ${projectNameById.get(e.project_id) ?? ''}` : '';
      lines.push(`- ${e.start_date}${e.start_time ? ` ${e.start_time}` : ''} ${e.title}${proj}`);
    }
  }

  lines.push('', '## 六、笔记沉淀', '');
  if (notesInRange.length === 0) {
    lines.push('- （本周期暂无笔记）');
  } else {
    for (const n of notesInRange) {
      const snippet = truncateText(n.content.replace(/\s+/g, ' ').trim(), 200);
      const proj = n.project_id
        ? ` · ${projectNameById.get(n.project_id) ?? ''}`
        : ' · 独立笔记';
      lines.push(`- [${n.category}] ${snippet}${proj}`);
    }
  }

  lines.push('', '## 七、下阶段计划', '');
  const planLines: string[] = [];
  for (const p of projectsInScope) {
    if (p.next_step) planLines.push(`- ${p.name}：${p.next_step}`);
  }
  for (const t of openTasks.filter((t) => t.priority === '高' && t.status !== 'waiting').slice(0, 10)) {
    planLines.push(`- 重点推进任务：${t.title}${t.due_date ? `（截止 ${t.due_date}）` : ''}`);
  }
  if (planLines.length === 0) lines.push('- 结合项目进展与遗留任务补充下阶段计划');
  else lines.push(...planLines);

  lines.push('');
  return lines.join('\n');
}

// Review AI draft generation (strictly excludes ai_scope_policy = 'isolated')
export function registerWorkspaceReviewRoutes(
  app: Hono<AuthEnv>,
  options: WorkspaceRoutesOptions
): void {
  const { db, relayBridge } = options;

  // Review AI draft generation (strictly excludes ai_scope_policy = 'isolated')
  app.post('/workspace/review-generate', async (c) => {
    const actor = c.get('actor');
    if (!can(actor, 'project.read')) {
      return c.json({ ok: false, code: 'forbidden', error: 'Review permission denied' }, 403);
    }
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!isPlainObject(body)) {
      return c.json({ ok: false, code: 'validation_error', error: '请求体必须是 JSON 对象' }, 400);
    }
    const modeRaw = body.mode === undefined || body.mode === null || body.mode === '' ? 'weekly' : body.mode;
    if (modeRaw !== 'weekly' && modeRaw !== 'monthly') {
      return c.json({ ok: false, code: 'validation_error', error: 'mode 必须是 weekly 或 monthly' }, 400);
    }
    const mode: 'weekly' | 'monthly' = modeRaw;
    const startYmd = typeof body.startYmd === 'string' ? body.startYmd.trim() : '';
    const endYmd = typeof body.endYmd === 'string' ? body.endYmd.trim() : '';
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(startYmd) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(endYmd) ||
      startYmd > endYmd
    ) {
      return c.json(
        { ok: false, code: 'validation_error', error: 'startYmd 与 endYmd 必须是合法的 YYYY-MM-DD 区间' },
        400
      );
    }

    const templateMarkdown = buildReviewTemplateMarkdown(db, actor, mode, startYmd, endYmd);
    const online = relayIsOnline(relayBridge, actor);
    if (online && can(actor, 'ai.chat')) {
      const bypass = prepareRelayBypass({
        db, actor, relayBridge, sessionId: c.get('sessionId'), scopeId: `review:${mode}:${startYmd}:${endYmd}`,
        projectIds: listVisibleProjects(db, actor, { forGlobalAi: true }).map((p) => p.id),
      });
      if (!bypass.ok) return c.json(bypass.body, bypass.status);
      const { actor: liveActor, model: finalModel, authorize: reviewAuthorize } = bypass;
      try {
        const replyRaw = await relayBridge!.ask({
          actor: liveActor,
          scopeId: `review:${mode}:${startYmd}:${endYmd}`,
          ...(finalModel ? { model: finalModel } : {}),
          authorize: reviewAuthorize,
          requestedCapability: requestedCapabilityFor(liveActor),
          timeoutMs: 35_000,
          messages: [
            {
              role: 'system',
              content:
                '你是个人工作台的复盘助手。请基于用户提供的本地统计草稿，用简体中文整理一份结构清晰、真实克制的 Markdown 复盘报告，保留关键数据、项目名称与待办事项，不要编造未提供的信息，也不要添加任何未在草稿中出现的内容。只输出 Markdown 正文。',
            },
            { role: 'user', content: templateMarkdown },
          ],
        });
        const postAuth = reviewAuthorize({ model: finalModel, stage: 'accept' });
        if (!postAuth.ok) {
          throw postAuth.error ?? new DomainError(403, 'forbidden', '账号状态或授权已变更');
        }
        const markdown = replyRaw.trim() || templateMarkdown;
        return c.json({ ok: true, source: 'ai', relayOnline: true, markdown });
      } catch (err) {
        const denied = relayPolicyErrorBody(err);
        if (denied) return c.json(denied, 403);
        const msg = err instanceof Error ? err.message : 'AI 润色失败';
        return c.json({
          ok: true,
          source: 'template',
          relayOnline: false,
          markdown: templateMarkdown,
          warning: msg,
        });
      }
    }
    return c.json({ ok: true, source: 'template', relayOnline: false, markdown: templateMarkdown });
  });
}
