import { Hono } from 'hono';
import type { DatabaseSync } from 'node:sqlite';
import { can } from '@workbench/shared';
import type { RelayBridge } from '../ai/relay-bridge.js';
import type { AuthEnv } from '../auth/middleware.js';
import {
  DomainError,
  listVisibleProjects,
  listVisibleTasks,
  type DbTaskRow,
} from '../db/repositories.js';
import { prepareRelayBypass, relayPolicyErrorBody } from './workspace-shared.js';

function diffDaysYmd(fromYmd: string, toYmd: string): number {
  const a = Date.parse(`${fromYmd}T00:00:00Z`);
  const b = Date.parse(`${toYmd}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((b - a) / 86_400_000);
}

function buildTemplateFollowupDraft(params: {
  title: string;
  contact: string;
  role: string;
  projectName: string;
  followUpCount: number;
  waitingFor: string;
}): string {
  const contact = params.contact || '您好';
  const greeting =
    params.role === 'client'
      ? `${contact}您好，`
      : params.role === 'leader'
        ? `${contact}好，`
        : params.role === 'vendor'
          ? `${contact}你好，`
          : params.role === 'colleague'
            ? `${contact}，`
            : `${contact}你好，`;

  const scope = params.projectName ? `「${params.projectName}」这边` : '这边';
  const topic = params.waitingFor || params.title;
  const countNote =
    params.followUpCount >= 2
      ? '咱们这个事项卡得稍微久了点，'
      : params.followUpCount === 1
        ? '再同步跟进一下，'
        : '';

  if (params.role === 'client') {
    return `${greeting}${countNote}想跟您确认一下${scope}「${topic}」目前的进展，方便的话麻烦您回复一下大概时间，我们好配合安排后续节点，谢谢！`;
  }
  if (params.role === 'vendor') {
    return `${greeting}${countNote}${scope}「${topic}」目前进度怎么样了？烦请今天给个明确的反馈时间，我们这边等着衔接下一步。`;
  }
  if (params.role === 'leader') {
    return `${greeting}${countNote}汇报同步一下，${scope}「${topic}」目前在等您的确认意见，方便时请指示，我们收到后马上推进。`;
  }
  return `${greeting}${countNote}问下${scope}「${topic}」现在进度如何？大概什么时候能给到，我这边好排一下后续衔接。`;
}

export interface CreateFollowupRoutesOptions {
  db: DatabaseSync;
  relayBridge?: RelayBridge;
}

export function createFollowupRoutes(options: CreateFollowupRoutesOptions): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  const { db, relayBridge } = options;

  app.get('/', (c) => {
    const actor = c.get('actor');
    const today = c.req.query('date') ?? new Date().toISOString().slice(0, 10);
    const forGlobalAi = actor.authType === 'token' || c.req.query('globalAi') === '1';

    const projects = listVisibleProjects(db, actor, { forGlobalAi });
    const projectMap = new Map(projects.map((p) => [p.id, p]));
    const tasks = listVisibleTasks(db, actor, { forGlobalAi }).filter(
      (t: DbTaskRow) => t.status === 'waiting'
    );

    const items = tasks
      .map((t) => {
        const followDate = t.follow_up_date || '';
        const overdueDays =
          followDate && followDate < today ? Math.max(1, diffDaysYmd(followDate, today)) : 0;
        const isDueToday = Boolean(followDate && followDate === today);
        const refDate = (t.last_followed_up_at || t.updated_at || t.created_at).slice(0, 10);
        const waitDays = refDate ? Math.max(0, diffDaysYmd(refDate, today)) : 0;
        const proj = t.project_id ? projectMap.get(t.project_id) : undefined;
        return {
          id: t.id,
          projectId: t.project_id,
          projectName: proj?.name ?? '',
          title: t.title,
          priority: t.priority,
          waitingFor: t.waiting_for,
          waitContact: t.wait_contact || t.waiting_for || '',
          waitContactRole: t.wait_contact_role || 'other',
          followUpDate: followDate,
          followUpCount: Number(t.follow_up_count ?? 0),
          lastFollowedUpAt: t.last_followed_up_at || '',
          overdueDays,
          isDueToday,
          isDue: !followDate || followDate <= today,
          waitDays,
          version: t.version,
        };
      })
      .sort((a, b) => {
        if (a.overdueDays !== b.overdueDays) return b.overdueDays - a.overdueDays;
        if (a.isDueToday !== b.isDueToday) return a.isDueToday ? -1 : 1;
        return (a.followUpDate || '9999-12-31').localeCompare(b.followUpDate || '9999-12-31');
      });

    return c.json({
      ok: true,
      today,
      dueCount: items.filter((i) => i.isDue).length,
      overdueCount: items.filter((i) => i.overdueDays > 0).length,
      items,
    });
  });

  app.post('/:taskId/draft', async (c) => {
    const actor = c.get('actor');
    const taskId = c.req.param('taskId');
    const body = (await c.req.json().catch(() => ({}))) as { tone?: string };
    const forGlobalAi = actor.authType === 'token';

    const projects = listVisibleProjects(db, actor, { forGlobalAi });
    const projectMap = new Map(projects.map((p) => [p.id, p]));
    const task = listVisibleTasks(db, actor, { forGlobalAi }).find((t) => t.id === taskId);
    if (!task) {
      return c.json(
        { ok: false, code: 'not_found', error: '等待事项不存在或无权访问' },
        404
      );
    }

    const proj = task.project_id ? projectMap.get(task.project_id) : undefined;
    const isIsolatedProject = proj?.ai_scope_policy === 'isolated';
    const contact = (task.wait_contact || task.waiting_for || '').trim();
    const role = task.wait_contact_role || 'other';
    const followUpCount = Number(task.follow_up_count ?? 0);
    const projectName = proj?.name ?? '';

    const templateDraft = buildTemplateFollowupDraft({
      title: task.title,
      contact,
      role,
      projectName,
      followUpCount,
      waitingFor: task.waiting_for,
    });

    // Privacy guard: never send isolated project content to external/global AI channel
    if (!isIsolatedProject && can(actor, 'ai.chat') && relayBridge && relayBridge.isOnline(actor)) {
      const bypass = prepareRelayBypass({
        db, actor, relayBridge, sessionId: c.get('sessionId'), scopeId: 'followup:draft', projectIds: task.project_id ? [task.project_id] : [],
      });
      if (!bypass.ok) return c.json(bypass.body, bypass.status);
      const { actor: liveActor, model: finalModel, authorize: followupAuthorize } = bypass;
      try {
        const roleLabel =
          role === 'client'
            ? '客户（礼貌专业）'
            : role === 'vendor'
              ? '厂商/供应商（明确节点与时限）'
              : role === 'leader'
                ? '上级领导（简明汇报+请示确认）'
                : role === 'colleague'
                  ? '内部同事（直接友好）'
                  : '一般对接人（得体简洁）';

        const aiDraft = (
          await relayBridge.ask({
            actor: liveActor,
            scopeId: 'followup:draft',
            ...(finalModel ? { model: finalModel } : {}),
            authorize: followupAuthorize,
            messages: [
              {
                role: 'system',
                content:
                  '你帮用户起草一条可直接发在飞书或微信的中文催办消息。要求：1）1~2句话，总字数不超过90字；2）自然口语，绝不使用“综上所述”“温馨提示”“我希望这封邮件找到你”“特此提醒”等AI套话；3）不出现任何任务ID或英文编号；4）只输出消息正文。',
              },
              {
                role: 'user',
                content: [
                  `事项：${task.title}`,
                  projectName ? `关联项目：${projectName}` : '',
                  contact ? `对接人：${contact}` : '',
                  `对接人角色与语气：${roleLabel}${body.tone ? `（额外要求：${body.tone}）` : ''}`,
                  task.waiting_for ? `等待内容：${task.waiting_for}` : '',
                  `此前已催办次数：${followUpCount} 次`,
                ]
                  .filter(Boolean)
                  .join('\n'),
              },
            ],
            timeoutMs: 12_000,
          })
        ).trim();
        const postAuth = followupAuthorize({ model: finalModel, stage: 'accept' });
        if (!postAuth.ok) {
          throw postAuth.error ?? new DomainError(403, 'forbidden', '账号状态或授权已变更');
        }

        if (aiDraft && aiDraft.length >= 6 && aiDraft.length <= 240) {
          return c.json({
            ok: true,
            taskId: task.id,
            draft: aiDraft,
            source: 'ai',
            contact,
            role,
            followUpCount,
          });
        }
      } catch (err) {
        const denied = relayPolicyErrorBody(err);
        if (denied) return c.json(denied, 403);
        // Degrade smoothly to deterministic template
      }
    }

    return c.json({
      ok: true,
      taskId: task.id,
      draft: templateDraft,
      source: 'template',
      contact,
      role,
      followUpCount,
    });
  });

  return app;
}
