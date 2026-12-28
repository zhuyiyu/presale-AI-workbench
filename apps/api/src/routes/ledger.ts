import { Hono } from 'hono';
import type { DatabaseSync } from 'node:sqlite';
import {
  can,
  isChinaWorkday,
  timeToMinutesShared,
  type Actor,
  type EffortLedger,
  type EffortLedgerProjectShare,
} from '@workbench/shared';
import type { RelayBridge } from '../ai/relay-bridge.js';
import { computeCalendarFreeSlots, readUserScheduleConfig } from '../ai/scheduler-assist.js';
import type { AuthEnv } from '../auth/middleware.js';
import { DomainError, listVisibleProjects, listVisibleTasks } from '../db/repositories.js';
import { queryCalendarRange } from './calendar.js';
import { prepareRelayBypass, relayPolicyErrorBody } from './workspace-shared.js';

const MEETING_TITLE_RE = /(会|会议|评审|对齐|沟通|访谈|站会|同步|面试|汇报|电话|call|sync|meeting)/i;
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function addDaysYmd(ymd: string, delta: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  if (!y || !m || !d) return ymd;
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

function diffDaysYmd(fromYmd: string, toYmd: string): number {
  const a = Date.parse(`${fromYmd}T00:00:00Z`);
  const b = Date.parse(`${toYmd}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((b - a) / 86_400_000);
}

function resolvePeriodRange(period: 'week' | 'month', anchorDate: string): { startDate: string; endDate: string } {
  const [y, m, d] = anchorDate.split('-').map(Number);
  if (!y || !m || !d) {
    return { startDate: anchorDate, endDate: anchorDate };
  }
  if (period === 'month') {
    const first = new Date(Date.UTC(y, m - 1, 1));
    const last = new Date(Date.UTC(y, m, 0));
    return {
      startDate: `${first.getUTCFullYear()}-${pad2(first.getUTCMonth() + 1)}-${pad2(first.getUTCDate())}`,
      endDate: `${last.getUTCFullYear()}-${pad2(last.getUTCMonth() + 1)}-${pad2(last.getUTCDate())}`,
    };
  }
  // Week: Monday .. Sunday containing anchorDate
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dow = dt.getUTCDay(); // 0=Sun..6=Sat
  const offsetToMon = dow === 0 ? -6 : 1 - dow;
  const mon = addDaysYmd(anchorDate, offsetToMon);
  const sun = addDaysYmd(mon, 6);
  return { startDate: mon, endDate: sun };
}

/**
 * Deterministic, zero-timer Effort Ledger calculator (M7).
 * Strictly excludes ai_scope_policy = 'isolated' projects so private projects never leak into analytics/advice.
 */
export function computeEffortLedger(
  db: DatabaseSync,
  actor: Actor,
  options: { period?: 'week' | 'month'; date?: string } = {}
): EffortLedger {
  const period = options.period === 'month' ? 'month' : 'week';
  const anchorDate =
    options.date && YMD_RE.test(options.date) ? options.date : new Date().toISOString().slice(0, 10);
  const { startDate, endDate } = resolvePeriodRange(period, anchorDate);

  const isolatedIds = new Set(
    listVisibleProjects(db, actor, { forGlobalAi: false })
      .filter((p) => p.ai_scope_policy === 'isolated')
      .map((p) => p.id)
  );
  const visibleProjects = listVisibleProjects(db, actor, { forGlobalAi: true }).filter(
    (p) => !isolatedIds.has(p.id)
  );
  const projectMap = new Map(visibleProjects.map((p) => [p.id, p]));
  const visibleTasks = listVisibleTasks(db, actor, { forGlobalAi: true }).filter(
    (t) => !t.project_id || !isolatedIds.has(t.project_id)
  );

  const shares = new Map<
    string,
    { projectId: string | null; projectName: string; minutes: number; estimatedMinutes: number }
  >();
  const addMinutes = (projectId: string | null, minutes: number, isEstimated = false) => {
    if (minutes <= 0) return;
    if (projectId && isolatedIds.has(projectId)) return;
    const key = projectId ?? '__unassigned__';
    let bucket = shares.get(key);
    if (!bucket) {
      bucket = {
        projectId,
        projectName: projectId ? projectMap.get(projectId)?.name ?? '关联项目' : '日常与通用事务',
        minutes: 0,
        estimatedMinutes: 0,
      };
      shares.set(key, bucket);
    }
    bucket.minutes += minutes;
    if (isEstimated) bucket.estimatedMinutes += minutes;
  };

  let scheduledBlockMinutes = 0;
  let calendarMeetingMinutes = 0;
  let calendarDeepWorkMinutes = 0;
  let estimatedTaskMinutes = 0;
  const timedTaskIds = new Set<string>();

  // 1. Scheduled task time blocks in [startDate, endDate]
  for (const t of visibleTasks) {
    if (!t.scheduled_date || t.scheduled_date < startDate || t.scheduled_date > endDate) continue;
    if (!t.scheduled_start) continue;
    const s = timeToMinutesShared(t.scheduled_start);
    if (s < 0) continue;
    const eRaw = t.scheduled_end ? timeToMinutesShared(t.scheduled_end) : s + 60;
    const dur = eRaw > s ? eRaw - s : 60;
    scheduledBlockMinutes += dur;
    timedTaskIds.add(t.id);
    addMinutes(t.project_id, dur, false);
  }

  // 2. Calendar events (non-isolated, non-allDay, excluding task_block)
  const range = queryCalendarRange(db, actor, startDate, endDate, { forGlobalAi: true });
  let totalMeetings = 0;
  for (const ev of range.events) {
    if (ev.projectId && isolatedIds.has(ev.projectId)) continue;
    if (ev.allDay || !ev.startTime) continue;
    const s = timeToMinutesShared(ev.startTime);
    if (s < 0) continue;
    const eRaw = ev.endTime ? timeToMinutesShared(ev.endTime) : s + 60;
    const dur = eRaw > s ? eRaw - s : 60;
    const isMeeting = ev.category === 'meeting' || MEETING_TITLE_RE.test(ev.title);
    if (isMeeting) {
      calendarMeetingMinutes += dur;
      totalMeetings += 1;
    } else {
      calendarDeepWorkMinutes += dur;
    }
    addMinutes(ev.projectId, dur, false);
  }

  // 3. Completed tasks without timed scheduled blocks (estimated minutes or 30m default)
  let plannedCount = 0;
  let firefightingCount = 0;
  for (const t of visibleTasks) {
    const doneDay = (t.completed_at || '').slice(0, 10);
    const inRangeByDone = t.status === 'done' && doneDay >= startDate && doneDay <= endDate;
    const inRangeBySchedule =
      Boolean(t.scheduled_date) && t.scheduled_date >= startDate && t.scheduled_date <= endDate;
    const inRangeByDue = Boolean(t.due_date) && t.due_date >= startDate && t.due_date <= endDate;

    if (inRangeByDone && !timedTaskIds.has(t.id)) {
      const est = Number(t.estimated_minutes ?? 0) > 0 ? Number(t.estimated_minutes) : 30;
      estimatedTaskMinutes += est;
      addMinutes(t.project_id, est, true);
    }

    if (inRangeByDone || inRangeBySchedule || inRangeByDue) {
      const createdDay = (t.created_at || '').slice(0, 10);
      const targetDay = t.due_date || doneDay || t.scheduled_date;
      const span =
        createdDay && targetDay && YMD_RE.test(createdDay) && YMD_RE.test(targetDay)
          ? diffDaysYmd(createdDay, targetDay)
          : 2;
      if (span <= 1) {
        firefightingCount += 1;
      } else {
        plannedCount += 1;
      }
    }
  }

  const totalMinutes =
    scheduledBlockMinutes + calendarMeetingMinutes + calendarDeepWorkMinutes + estimatedTaskMinutes;
  const totalHours = Math.round((totalMinutes / 60) * 10) / 10;

  const projectShares: EffortLedgerProjectShare[] = [...shares.values()]
    .sort((a, b) => b.minutes - a.minutes)
    .map((b) => ({
      projectId: b.projectId,
      projectName: b.projectName,
      minutes: b.minutes,
      hours: Math.round((b.minutes / 60) * 10) / 10,
      sharePct: totalMinutes > 0 ? Math.round((b.minutes / totalMinutes) * 100) : 0,
      estimatedMinutes: b.estimatedMinutes,
    }));

  const totalClassified = plannedCount + firefightingCount;
  const plannedPct = totalClassified > 0 ? Math.round((plannedCount / totalClassified) * 100) : 100;
  const firefightingPct = totalClassified > 0 ? 100 - plannedPct : 0;

  // Fragmentation: count working days and continuous >=90m focus blocks
  const { holidayOverrides } = readUserScheduleConfig(db, actor.userId);
  let workingDays = 0;
  let deepFocusBlocks90m = 0;
  let cursor = startDate;
  let guard = 0;
  while (cursor <= endDate && guard < 35) {
    if (isChinaWorkday(cursor, holidayOverrides)) {
      workingDays += 1;
    }
    cursor = addDaysYmd(cursor, 1);
    guard += 1;
  }

  // Compute >=90m focus blocks in 14-day chunks across the period
  let chunkStart = startDate;
  let chunkGuard = 0;
  while (chunkStart <= endDate && chunkGuard < 4) {
    const chunkEndCandidate = addDaysYmd(chunkStart, 13);
    const chunkEnd = chunkEndCandidate < endDate ? chunkEndCandidate : endDate;
    const slots = computeCalendarFreeSlots(db, actor, {
      from: chunkStart,
      to: chunkEnd,
      minMinutes: 90,
      forGlobalAi: true,
    });
    deepFocusBlocks90m += slots.freeSlots.length;
    chunkStart = addDaysYmd(chunkEnd, 1);
    chunkGuard += 1;
  }

  const denomDays = Math.max(1, workingDays);
  const hasEstimatedData = estimatedTaskMinutes > 0;

  return {
    period,
    startDate,
    endDate,
    totalMinutes,
    totalHours,
    scheduledBlockMinutes,
    calendarMeetingMinutes,
    calendarDeepWorkMinutes,
    estimatedTaskMinutes,
    hasEstimatedData,
    estimationDisclaimer: hasEstimatedData
      ? `含估算口径：其中 ${Math.round((estimatedTaskMinutes / 60) * 10) / 10} 小时来自未排具体时段的已完成任务（按预计时长或默认 30 分钟/项估算）。`
      : '全部统计均来自已排任务时间块与日历日程的精确时长。',
    projectShares,
    plannedVsFirefighting: {
      plannedCount,
      firefightingCount,
      plannedPct,
      firefightingPct,
    },
    fragmentation: {
      workingDays,
      totalMeetings,
      avgDailyMeetings: Math.round((totalMeetings / denomDays) * 10) / 10,
      deepFocusBlocks90m,
      avgDailyDeepBlocks: Math.round((deepFocusBlocks90m / denomDays) * 10) / 10,
    },
  };
}

function buildFallbackLedgerAdvice(ledger: EffortLedger): string[] {
  const tips: string[] = [];
  if (ledger.plannedVsFirefighting.firefightingPct >= 35) {
    tips.push(
      `本周期临时救火任务占比达 ${ledger.plannedVsFirefighting.firefightingPct}%，建议每天下午预留 60 分钟缓冲时段，避免临发需求直接打穿重点任务。`
    );
  } else {
    tips.push(
      `计划内推进占比 ${ledger.plannedVsFirefighting.plannedPct}%，节奏较稳，建议继续在每日下班收口时提前锁定次日 TOP 3。`
    );
  }

  if (ledger.fragmentation.avgDailyMeetings >= 2.5 || ledger.fragmentation.avgDailyDeepBlocks < 1.5) {
    tips.push(
      `日均会议 ${ledger.fragmentation.avgDailyMeetings} 场、连续 ≥90 分钟深度块仅 ${ledger.fragmentation.avgDailyDeepBlocks} 个/天，建议把常规沟通尽量合并到下午同一时段，守住上午整块深度执行时间。`
    );
  } else {
    tips.push(
      `当前日均拥有 ${ledger.fragmentation.avgDailyDeepBlocks} 个 ≥90 分钟深度专注块，可把高优先级项目交付物优先排入上午空闲块。`
    );
  }

  const top = ledger.projectShares[0];
  if (top) {
    tips.push(
      `精力最集中的方向是「${top.projectName}」（${top.hours}h，占 ${top.sharePct}%），复盘时可核对产出进度是否与投入比例匹配，避免隐性消耗。`
    );
  } else {
    tips.push('本周期尚未记录足够的时间块，建议在日历中为重点任务拖拽排块，后续精力账本将更精准。');
  }
  return tips.slice(0, 3);
}

export interface CreateLedgerRoutesOptions {
  db: DatabaseSync;
  relayBridge?: RelayBridge;
}

export function createLedgerRoutes(options: CreateLedgerRoutesOptions): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  const { db, relayBridge } = options;

  app.get('/effort-ledger', (c) => {
    const actor = c.get('actor');
    const period = c.req.query('period') === 'month' ? 'month' : 'week';
    const date = c.req.query('date') ?? undefined;
    const ledger = computeEffortLedger(db, actor, { period, date });
    return c.json({ ok: true, ledger });
  });

  app.post('/effort-ledger/advice', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as {
      period?: 'week' | 'month';
      date?: string;
    };
    const ledger = computeEffortLedger(db, actor, {
      period: body.period === 'month' ? 'month' : 'week',
      date: body.date,
    });
    const fallbackTips = buildFallbackLedgerAdvice(ledger);

    if (can(actor, 'ai.chat') && relayBridge && relayBridge.isOnline(actor)) {
      const bypass = prepareRelayBypass({
        db, actor, relayBridge, sessionId: c.get('sessionId'), scopeId: 'review:effort-ledger',
        projectIds: ledger.projectShares.slice(0, 5).map((p) => p.projectId).filter((id): id is string => typeof id === 'string' && id.trim().length > 0),
      });
      if (!bypass.ok) return c.json(bypass.body, bypass.status);
      const { actor: liveActor, model: finalModel, authorize: ledgerAuthorize } = bypass;
      try {
        const reply = await relayBridge.ask({
          actor: liveActor,
          scopeId: 'review:effort-ledger',
          ...(finalModel ? { model: finalModel } : {}),
          authorize: ledgerAuthorize,
          messages: [
            {
              role: 'system',
              content:
                '你是个人工作台时间与精力复盘顾问。根据给定的客观统计数据，输出 3 条具体、可落地的中文排期优化建议。每条不超过 60 字，不要空话套话，不要输出内部 ID，用换行分隔 3 条即可。',
            },
            {
              role: 'user',
              content: JSON.stringify({
                period: ledger.period,
                range: `${ledger.startDate} ~ ${ledger.endDate}`,
                totalHours: ledger.totalHours,
                topProjects: ledger.projectShares.slice(0, 5).map((p) => ({
                  name: p.projectName,
                  hours: p.hours,
                  sharePct: p.sharePct,
                })),
                plannedVsFirefighting: ledger.plannedVsFirefighting,
                fragmentation: ledger.fragmentation,
              }),
            },
          ],
          timeoutMs: 15_000,
        });
        const postAuth = ledgerAuthorize({ model: finalModel, stage: 'accept' });
        if (!postAuth.ok) {
          throw postAuth.error ?? new DomainError(403, 'forbidden', '账号状态或授权已变更');
        }
        const lines = reply
          .split('\n')
          .map((l) => l.replace(/^[\s\-*•\d.、()（）]+/, '').trim())
          .filter((l) => l.length >= 8)
          .slice(0, 3);
        if (lines.length > 0) {
          return c.json({ ok: true, source: 'ai', advice: lines, ledger });
        }
      } catch (err) {
        const denied = relayPolicyErrorBody(err);
        if (denied) return c.json(denied, 403);
        // Degrade to deterministic advice
      }
    }

    return c.json({ ok: true, source: 'deterministic', advice: fallbackTips, ledger });
  });

  return app;
}
