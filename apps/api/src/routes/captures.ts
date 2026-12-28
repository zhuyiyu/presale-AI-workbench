import { Hono } from 'hono';
import type { DatabaseSync } from 'node:sqlite';
import {
  can,
  parseNaturalLanguageSchedule,
  type Actor,
  type CaptureItem,
} from '@workbench/shared';
import type { ActionEngine } from '../actions/engine.js';
import {
  filterAndDedupeAiSuggestions,
  type SuggestionDraft,
} from '../ai/context-builder.js';
import { assessChangeImpact } from '../ai/intelligence.js';
import type { RelayBridge } from '../ai/relay-bridge.js';
import { computeCalendarFreeSlots } from '../ai/scheduler-assist.js';
import type { AuthEnv } from '../auth/middleware.js';
import { refreshActorFromDb } from '../auth/service.js';
import { createRelayAuthorizer, resolveEffectiveModelFromChannel } from './workspace-shared.js';
import {
  DomainError,
  listUserCaptures,
  listVisibleProjects,
  safeJsonParse,
  type DbCaptureRow,
  type DbProjectRow,
} from '../db/repositories.js';

function mapCaptureRow(row: DbCaptureRow): CaptureItem {
  return {
    id: row.id,
    ownerId: row.owner_id,
    content: row.content,
    source: row.source,
    status: row.status,
    attachments: safeJsonParse<Array<Record<string, unknown>>>(row.attachments_json, []),
    aiSuggestionId: row.ai_suggestion_id || '',
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function addDaysYmd(ymd: string, delta: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  if (!y || !m || !d) return ymd;
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function matchProjectFromText(content: string, projects: DbProjectRow[]): DbProjectRow | null {
  const lower = content.toLowerCase();
  for (const p of projects) {
    if (p.name && lower.includes(p.name.toLowerCase())) return p;
    if (p.client && p.client.length >= 2 && lower.includes(p.client.toLowerCase())) return p;
  }
  return null;
}

function heuristicTriageCapture(
  capture: DbCaptureRow,
  projects: DbProjectRow[],
  todayYmd: string
): SuggestionDraft {
  const text = capture.content.trim();
  const matchedProject = matchProjectFromText(text, projects);
  const projectId = matchedProject ? matchedProject.id : null;

  // 1. Check if it looks like a timed meeting / calendar event
  const nl = parseNaturalLanguageSchedule(text, new Date(`${todayYmd}T09:00:00Z`));
  const hasMeetingKeyword = /(开会|会议|对齐|评审|同步会|电话|约|面谈|汇报|沟通)/.test(text);
  if (nl && nl.startDate && (nl.startTime || hasMeetingKeyword)) {
    return {
      actionName: 'event.create',
      projectId,
      payload: {
        title: (nl.title || text).slice(0, 120),
        startDate: nl.startDate,
        endDate: nl.endDate || nl.startDate,
        startTime: nl.startTime || '',
        endTime: nl.endTime || '',
        allDay: Boolean(nl.allDay && !nl.startTime),
        projectId,
        category: hasMeetingKeyword ? 'meeting' : 'work',
        note: text,
      },
      summaryZh: `将捕获转为日程「${(nl.title || text).slice(0, 32)}」（${nl.startDate}${nl.startTime ? ` ${nl.startTime}` : ''}）`,
    };
  }

  // 2. Check if it looks like a waiting / follow-up item
  const waitMatch = text.match(/(?:等|催|等待|跟进)([^\s，,。；;]{1,12})/);
  if (waitMatch && /(报价|回复|反馈|资料|审批|确认|合同|方案)/.test(text)) {
    const contact = waitMatch[1]!.replace(/(的|给|发|回).*$/, '').trim();
    const role = /(厂商|供应商|售前)/.test(text)
      ? 'vendor'
      : /(客户|甲方)/.test(text)
        ? 'client'
        : /(领导|总|审批)/.test(text)
          ? 'leader'
          : 'colleague';
    const followUpDate = nl?.startDate || addDaysYmd(todayYmd, 2);
    return {
      actionName: 'task.create',
      projectId,
      payload: {
        title: text.slice(0, 120),
        projectId,
        status: 'waiting',
        waitingFor: contact || '外部反馈',
        waitContact: contact,
        waitContactRole: role,
        followUpDate,
        priority: '中',
        note: `来自快速捕获：${text}`,
      },
      summaryZh: `将捕获转为等待事项「${text.slice(0, 32)}」（对接：${contact || '待补充'}，跟进 ${followUpDate}）`,
    };
  }

  // 3. Check if it looks like a pure note / inspiration
  if (/(灵感|想法|记录|备忘|总结|笔记|摘录|观点|随手记)/.test(text) && !nl?.startDate) {
    return {
      actionName: 'note.create',
      projectId,
      payload: {
        projectId,
        category: '灵感备忘',
        content: text,
        pinned: false,
      },
      summaryZh: `将捕获整理为随手记「${text.slice(0, 32)}」`,
    };
  }

  // 4. Default to actionable task
  return {
    actionName: 'task.create',
    projectId,
    payload: {
      title: (nl?.title || text).slice(0, 120),
      projectId,
      status: 'todo',
      priority: /(紧急|马上|今天|立刻|高优|重要)/.test(text) ? '高' : '中',
      dueDate: nl?.startDate || '',
      note: `来自快速捕获：${text}`,
    },
    summaryZh: `将捕获转为任务「${(nl?.title || text).slice(0, 32)}」`,
  };
}

function parseJsonArrayFromReply(raw: string): Array<Record<string, unknown>> | null {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1] : raw) ?? '';
  const start = candidate.indexOf('[');
  const end = candidate.lastIndexOf(']');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    if (Array.isArray(parsed)) {
      return parsed.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object' && !Array.isArray(x)));
    }
  } catch {
    return null;
  }
  return null;
}

export interface CreateCaptureRoutesOptions {
  db: DatabaseSync;
  actionEngine: ActionEngine;
  relayBridge?: RelayBridge;
}

export function createCaptureRoutes(options: CreateCaptureRoutesOptions): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  const { db, actionEngine, relayBridge } = options;

  app.get('/', (c) => {
    const actor = c.get('actor');
    const status = c.req.query('status') ?? undefined;
    const limitRaw = Number(c.req.query('limit') ?? 50);
    const rows = listUserCaptures(db, actor.userId, {
      status,
      limit: Number.isFinite(limitRaw) ? limitRaw : 50,
    });
    const pendingCount = (
      db
        .prepare("SELECT COUNT(*) AS n FROM captures WHERE owner_id = ? AND status = 'pending'")
        .get(actor.userId) as { n: number }
    ).n;
    return c.json({
      ok: true,
      pendingCount: Number(pendingCount),
      captures: rows.map(mapCaptureRow),
    });
  });

  app.post('/', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body.content !== 'string' || !body.content.trim()) {
      return c.json({ ok: false, code: 'validation_error', error: '捕获内容不能为空' }, 400);
    }
    try {
      const via = actor.authType === 'token' ? 'cli' : 'web';
      const res = actionEngine.execute({
        actionName: 'capture.create',
        actor,
        via,
        payload: {
          content: body.content.trim(),
          source: typeof body.source === 'string' ? body.source : 'web',
          attachments: Array.isArray(body.attachments) ? body.attachments : [],
        },
      });
      const row = res.data.capture as DbCaptureRow;
      return c.json({
        ok: true,
        batchId: res.batchId,
        capture: mapCaptureRow(row),
      });
    } catch (err) {
      if (err instanceof DomainError) {
        return c.json({ ok: false, code: err.code, error: err.message }, err.status as 400);
      }
      throw err;
    }
  });

  app.post('/triage', async (c) => {
    const actor = c.get('actor');
    if (!can(actor, 'note.update')) {
      return c.json(
        { ok: false, code: 'forbidden', error: '当前账号或令牌无权分拣捕获' },
        403
      );
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      captureIds?: string[];
      limit?: number;
    };
    const limit = Math.max(1, Math.min(20, Math.floor(body.limit ?? 10)));
    const todayYmd = new Date().toISOString().slice(0, 10);

    let pending = listUserCaptures(db, actor.userId, { status: 'pending', limit: 50 });
    if (Array.isArray(body.captureIds) && body.captureIds.length > 0) {
      const idSet = new Set(body.captureIds);
      pending = pending.filter((cap) => idSet.has(cap.id));
    }
    pending = pending.slice(0, limit);

    if (pending.length === 0) {
      return c.json({ ok: true, triagedCount: 0, suggestions: [], source: 'empty' });
    }

    // Strictly non-isolated active projects for AI triage
    const activeProjects = listVisibleProjects(db, actor, { forGlobalAi: true }).filter(
      (p) => p.status !== 'archived' && p.ai_scope_policy !== 'isolated'
    );
    const allowedProjectIds = new Set(activeProjects.map((p) => p.id));

    const freeSlots = computeCalendarFreeSlots(db, actor, {
      from: todayYmd,
      to: addDaysYmd(todayYmd, 3),
      minMinutes: 30,
      forGlobalAi: true,
    }).freeSlots.slice(0, 8);

    const rejected = new Set<string>();
    const draftByCaptureId = new Map<string, SuggestionDraft>();
    let triageSource: 'ai' | 'heuristic' = 'heuristic';

    let usedAiPath = false;
    let resolvedFinalModel: string | undefined;
    let captureAuthorize: ReturnType<typeof createRelayAuthorizer> | null = null;

    if (can(actor, 'ai.chat') && relayBridge && relayBridge.isOnline(actor)) {
      usedAiPath = true;
      captureAuthorize = createRelayAuthorizer({
        db,
        actor,
        sessionId: c.get('sessionId'),
        scopeId: 'capture:triage',
        projectIds: activeProjects.map((p) => p.id),
        requiredPermission: 'note.update',
      });
      const preAuth = captureAuthorize({ skipModelCheck: true, stage: 'dispatch' });
      if (!preAuth.ok) {
        const err = preAuth.error;
        if (err instanceof DomainError) {
          return c.json({ ok: false, code: err.code, error: err.message }, err.status as 403);
        }
        return c.json({ ok: false, code: 'forbidden', error: '账号状态或权限已变更' }, 403);
      }
      const liveActor = preAuth.actor ?? actor;
      const { model: finalModel } = resolveEffectiveModelFromChannel(relayBridge, liveActor);
      resolvedFinalModel = finalModel;
      const modelAuth = captureAuthorize({ model: finalModel, stage: 'dispatch' });
      if (!modelAuth.ok) {
        const err = modelAuth.error;
        if (err instanceof DomainError) {
          return c.json({ ok: false, code: err.code, error: err.message }, err.status as 403);
        }
        return c.json({ ok: false, code: 'model_not_allowed', error: '当前账号无权使用所选模型' }, 403);
      }
      try {
        const prompt = [
          `今天日期：${todayYmd}`,
          `可选项目（严禁编造其他 projectId）：${activeProjects.map((p) => `${p.id}:${p.name}(${p.client || '无客户'})`).join('；') || '无'}`,
          `近期空闲时段：${freeSlots.map((s) => `${s.date} ${s.start}-${s.end}`).join('；') || '无'}`,
          '请将以下每条原始捕获拆解为 1 条工作台建议，只输出 JSON 数组，每项格式：',
          '{"captureId":"...","actionName":"task.create|event.create|note.create","projectId":null,"payload":{...},"summaryZh":"一句话精炼摘要（≤36字）"}',
          'payload 字段契约（严格使用以下字段名，禁止自造字段）：',
          '- task.create：{"title":"...","dueDate":"YYYY-MM-DD","priority":"高|中|低","note":"..."}（等待他人时加 "status":"waiting" 及 waitingFor/waitContact/waitContactRole/followUpDate）',
          '- event.create：{"title":"...","date":"YYYY-MM-DD","startTime":"HH:MM","endTime":"HH:MM","allDay":false,"location":"...","note":"..."}（严禁使用 startAt/endAt 或 ISO 时间戳）',
          '- note.create：{"content":"...","category":"work|meeting|idea|other"}',
          '文案要求：任务 title 用简短动宾短语（8–18字），严禁把日期/进度/括号长解释塞进标题，补充说明写进 note；summaryZh 只写动作和核心对象。',
          '若为等待他人反馈请用 task.create 且 status:"waiting"、填 waitingFor/waitContact/waitContactRole/followUpDate。',
          `待分拣捕获：\n${JSON.stringify(pending.map((p) => ({ captureId: p.id, content: p.content, source: p.source })))}`,
        ].join('\n');

        const reply = await relayBridge.ask({
          actor: liveActor,
          scopeId: 'capture:triage',
          ...(finalModel ? { model: finalModel } : {}),
          authorize: captureAuthorize,
          messages: [
            {
              role: 'system',
              content:
                '你是个人工作台极速捕获分拣助手。只输出合法 JSON 数组，不要多余解释，不编造项目 ID。',
            },
            { role: 'user', content: prompt },
          ],
          timeoutMs: 20_000,
        });
        const postAuth = captureAuthorize({ model: finalModel, stage: 'accept' });
        if (!postAuth.ok) {
          throw postAuth.error ?? new DomainError(403, 'forbidden', '账号状态或授权已变更，分拣结果未写入');
        }

        const items = parseJsonArrayFromReply(reply);
        if (items && items.length > 0) {
          const validActions = new Set(['task.create', 'event.create', 'note.create']);
          for (const item of items) {
            const capId = typeof item.captureId === 'string' ? item.captureId : '';
            const actionName = typeof item.actionName === 'string' ? item.actionName : '';
            const payload =
              item.payload && typeof item.payload === 'object' && !Array.isArray(item.payload)
                ? { ...(item.payload as Record<string, unknown>) }
                : null;
            if (!capId || !validActions.has(actionName) || !payload) { rejected.add(capId); continue; }
            const rawPid =
              typeof item.projectId === 'string' && allowedProjectIds.has(item.projectId)
                ? item.projectId
                : typeof payload.projectId === 'string' && allowedProjectIds.has(payload.projectId)
                  ? payload.projectId
                  : null;
            if((item.projectId && item.projectId!==rawPid)||(payload.projectId && payload.projectId!==rawPid)) { rejected.add(capId); console.warn('分拣建议引用了不可用项目'); continue; }
            payload.projectId = rawPid;
            draftByCaptureId.set(capId, {
              actionName,
              projectId: rawPid,
              payload,
              summaryZh:
                typeof item.summaryZh === 'string' && item.summaryZh.trim()
                  ? item.summaryZh.trim()
                  : `整理捕获项`,
            });
          }
          if (draftByCaptureId.size > 0) {
            triageSource = 'ai';
          }
        }
      } catch (err) {
        if (err instanceof DomainError && (err.status === 403 || err.code === 'forbidden' || err.code === 'model_not_allowed' || err.code === 'version_conflict')) {
          return c.json(
            { ok: false, code: err.code === 'version_conflict' ? 'forbidden' : err.code, error: err.message },
            403
          );
        }
        // Fall back to deterministic heuristic triage
      }
    }

    // Pre-write live-actor re-authorization gate:
    // - If this request entered the AI inference path, require ai.chat + resolved model + note.update.
    // - If this request was pure local heuristic from the start, only verify live subject + business permissions.
    let writeActor: Actor;
    if (usedAiPath && captureAuthorize) {
      const preWriteAuth = captureAuthorize({ model: resolvedFinalModel, stage: 'accept' });
      if (!preWriteAuth.ok) {
        const err = preWriteAuth.error;
        if (err instanceof DomainError) {
          return c.json({ ok: false, code: err.code, error: err.message }, err.status as 403);
        }
        return c.json({ ok: false, code: 'forbidden', error: '账号状态或权限已变更，未执行分拣写入' }, 403);
      }
      writeActor = preWriteAuth.actor ?? actor;
    } else {
      const liveActor = refreshActorFromDb(db, actor, c.get('sessionId'));
      if (!liveActor) {
        return c.json({ ok: false, code: 'forbidden', error: '账号状态或凭据已变更，未执行分拣写入' }, 403);
      }
      writeActor = liveActor;
    }
    if (!can(writeActor, 'note.update') || !can(writeActor, 'inbox.propose')) {
      return c.json({ ok: false, code: 'forbidden', error: '当前账号或令牌无权写入分拣建议' }, 403);
    }

    // Fill any missing captures with heuristic triage and run impact check when timed
    const draftsWithCapture: Array<{ capture: DbCaptureRow; draft: SuggestionDraft }> = [];
    for (const cap of pending) {
      if(rejected.has(cap.id)) continue;
      let draft = draftByCaptureId.get(cap.id);
      if (!draft) {
        draft = heuristicTriageCapture(cap, activeProjects, todayYmd);
      }
      if (draft.actionName === 'event.create' || draft.payload.scheduledDate || draft.payload.dueDate) {
        const impact = assessChangeImpact(db, writeActor, {
          action: draft.actionName,
          payload: draft.payload,
          todayYmd,
        });
        if (impact.hasRisks) {
          draft = {
            ...draft,
            summaryZh: `${draft.summaryZh || '整理捕获'}（提示：${impact.summaryZh}）`,
          };
        }
      }
      draftsWithCapture.push({ capture: cap, draft });
    }

    const deduped = filterAndDedupeAiSuggestions(
      db,
      writeActor,
      draftsWithCapture.map((x) => x.draft),
      { isGlobalScope: true }
    );
    const dedupedSet = new Set(deduped.map((d) => `${d.actionName}|${JSON.stringify(d.payload)}`));

    const createdSuggestions: unknown[] = [];
    const triagedIds: string[] = [];

    try {
      const roundId = `capture_${Date.now().toString(36)}`;
      for (const { capture, draft } of draftsWithCapture) {
        const fp = `${draft.actionName}|${JSON.stringify(draft.payload)}`;
        let suggestionId = '';
        if (!dedupedSet.delete(fp)) continue;
        {
          try {
            const proposeRes = actionEngine.execute({
              actionName: 'inbox.propose',
              actor: writeActor,
              via: 'system',
              trustedSource: { via: 'capture_triage', captureId: capture.id, mode: triageSource, roundId, order: createdSuggestions.length },
              payload: {
                projectId: draft.projectId ?? null,
                targetAction: draft.actionName,
                payload: draft.payload,
                summaryZh: draft.summaryZh || `捕获分拣 · ${capture.content.slice(0, 24)}`,
              },
            });
            const sugg = proposeRes.data.suggestion as { id?: string } | undefined;
            suggestionId = sugg?.id ?? '';
            createdSuggestions.push(sugg);
          } catch (err) {
            console.warn('分拣建议校验失败，保留待分拣状态');
            continue;
          }
        }
        actionEngine.execute({
          actionName: 'capture.update_status',
          actor: writeActor,
          via: 'system',
          payload: {
            id: capture.id,
            status: 'triaged',
            aiSuggestionId: suggestionId,
          },
        });
        triagedIds.push(capture.id);
      }
    } catch (err) {
      if (err instanceof DomainError) {
        return c.json({ ok: false, code: err.code, error: err.message }, err.status as 400);
      }
      throw err;
    }

    return c.json({
      ok: true,
      source: triageSource,
      triagedCount: triagedIds.length,
      skippedCount:pending.length-triagedIds.length,
      ...(pending.length>triagedIds.length?{message:'部分捕获未能生成有效建议，已保留待分拣状态'}:{}),
      triagedIds,
      suggestions: createdSuggestions,
    });
  });

  return app;
}
