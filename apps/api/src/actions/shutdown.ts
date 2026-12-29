import { z } from 'zod';
import type { ChangeBatchEntry } from '@workbench/shared';
import { DomainError } from '../db/repositories.js';
import { noteActionHandlers } from './notes.js';
import { taskActionHandlers } from './tasks.js';
import type { ActionHandler } from './types.js';

const TaskDispositionSchema = z.object({
  taskId: z.string().min(1).optional(),
  id: z.string().min(1).optional(),
  action: z.enum([
    'postpone_tomorrow',
    'defer_tomorrow',
    'reschedule',
    'to_waiting',
    'done',
    'complete',
    'drop_today',
    'drop',
    'cancel',
    'keep',
    'keep_today',
  ]),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  waitingFor: z.string().max(200).optional(),
  followUpDate: z.union([z.literal(''), z.string().regex(/^\d{4}-\d{2}-\d{2}$/)]).optional(),
  scheduledDate: z.string().optional(),
  baseVersion: z.number().int().min(1).optional(),
});

const ProgressNoteSchema = z.object({
  projectId: z.string().nullable().default(null),
  content: z.string().min(1).max(4000),
  category: z.string().default('进展沉淀'),
});

const TomorrowBlockSchema = z.object({
  taskId: z.string().min(1),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  start: z.string().regex(/^\d{2}:\d{2}$/),
  end: z.string().regex(/^\d{2}:\d{2}$/),
});

export const ShutdownCommitSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  tomorrowDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  taskDispositions: z.array(TaskDispositionSchema).default([]),
  decisions: z.array(TaskDispositionSchema).default([]),
  progressNotes: z.array(ProgressNoteSchema).default([]),
  tomorrowTop3Ids: z.array(z.string().min(1)).max(3).default([]),
  tomorrowBlocks: z.array(TomorrowBlockSchema).default([]),
});

function nextDayYmd(ymd: string): string {
  const [y, m, d] = ymd.split('-').map(Number);
  if (!y || !m || !d) return ymd;
  const dt = new Date(Date.UTC(y, m - 1, d + 1));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

export const shutdownActionHandlers: Record<string, ActionHandler> = {
  'shutdown.commit': (ctx, payload) => {
    ctx.assertCan('task.update', { ownerId: ctx.actor.userId });
    const parsed = ShutdownCommitSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const today = d.date ?? ctx.ts.slice(0, 10);
    const tomorrow = d.tomorrowDate ?? nextDayYmd(today);

    const allEntries: ChangeBatchEntry[] = [];
    const recipientSet = new Set<string>([ctx.actor.userId]);
    let updatedTasks = 0;
    let createdNotes = 0;
    let pinnedTop3 = 0;
    let scheduledBlocks = 0;

    // Merge all task-level mutations (disposition + tomorrow TOP3 + tomorrow block) per taskId
    // so each task gets at most one ChangeBatchEntry and inbox.undo can revert cleanly in one shot.
    const mergedTaskPatches = new Map<string, Record<string, unknown>>();
    const ensurePatch = (taskId: string): Record<string, unknown> => {
      let patch = mergedTaskPatches.get(taskId);
      if (!patch) {
        patch = { id: taskId };
        mergedTaskPatches.set(taskId, patch);
      }
      return patch;
    };

    for (const disp of [...d.taskDispositions, ...d.decisions]) {
      const taskId = disp.taskId ?? disp.id;
      if (!taskId) {
        throw new DomainError(400, 'validation_error', '任务处置项缺少 taskId');
      }
      if (disp.action === 'keep' || disp.action === 'keep_today') continue;
      const patch = ensurePatch(taskId);
      if (disp.baseVersion !== undefined) patch.baseVersion = disp.baseVersion;
      if (disp.action === 'postpone_tomorrow' || disp.action === 'defer_tomorrow') {
        patch.dueDate = tomorrow;
        patch.pinnedTop3Date = '';
      } else if (disp.action === 'reschedule') {
        if (disp.dueDate) patch.dueDate = disp.dueDate;
        if (disp.scheduledDate !== undefined) patch.scheduledDate = disp.scheduledDate;
        patch.pinnedTop3Date = '';
      } else if (disp.action === 'to_waiting') {
        const waitingFor = (disp.waitingFor ?? '').trim();
        if (!waitingFor) {
          throw new DomainError(400, 'validation_error', '转为等待需要填写等待对象');
        }
        patch.status = 'waiting';
        patch.waitingFor = waitingFor;
        if (disp.followUpDate !== undefined) patch.followUpDate = disp.followUpDate;
        patch.pinnedTop3Date = '';
      } else if (disp.action === 'done' || disp.action === 'complete') {
        patch.status = 'done';
        patch.completedAt = ctx.ts;
      } else if (disp.action === 'cancel') {
        patch.status = 'cancelled';
        patch.pinnedTop3Date = '';
      } else {
        patch.pinnedTop3Date = '';
        patch.scheduledDate = '';
        patch.scheduledStart = '';
        patch.scheduledEnd = '';
      }
      updatedTasks += 1;
    }

    for (const taskId of d.tomorrowTop3Ids) {
      const patch = ensurePatch(taskId);
      patch.pinnedTop3Date = tomorrow;
      pinnedTop3 += 1;
    }

    for (const block of d.tomorrowBlocks) {
      const patch = ensurePatch(block.taskId);
      patch.scheduledDate = block.date;
      patch.scheduledStart = block.start;
      patch.scheduledEnd = block.end;
      scheduledBlocks += 1;
    }

    for (const patch of mergedTaskPatches.values()) {
      const out = taskActionHandlers['task.update']!(ctx, patch);
      allEntries.push(...out.entries);
      for (const r of out.recipients) recipientSet.add(r);
    }

    // 2. Append confirmed daily progress notes
    for (const note of d.progressNotes) {
      if (!note.content.trim()) continue;
      const out = noteActionHandlers['note.create']!(ctx, {
        projectId: note.projectId,
        category: note.category || '进展沉淀',
        content: note.content.trim(),
        pinned: false,
      });
      createdNotes += 1;
      allEntries.push(...out.entries);
      for (const r of out.recipients) recipientSet.add(r);
    }

    return {
      data: {
        date: today,
        tomorrowDate: tomorrow,
        updatedTasks,
        createdNotes,
        pinnedTop3,
        scheduledBlocks,
        totalEntries: allEntries.length,
      },
      entityType: 'task',
      entityId: `shutdown:${today}`,
      projectId: null,
      summaryZh: `下班收口完成（清账 ${updatedTasks} 项、沉淀 ${createdNotes} 条进展、明日 TOP3 ${pinnedTop3} 项、排块 ${scheduledBlocks} 段）`,
      entries: allEntries,
      recipients: [...recipientSet],
      recordChangeBatch: allEntries.length > 0,
    };
  },
};
