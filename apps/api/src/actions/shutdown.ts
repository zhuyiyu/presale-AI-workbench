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

function extractFocusItemId(item: unknown): string {
  if (typeof item === 'string') return item.trim();
  if (item && typeof item === 'object' && !Array.isArray(item)) {
    const obj = item as Record<string, unknown>;
    if (typeof obj.taskId === 'string') return obj.taskId.trim();
    if (typeof obj.task_id === 'string') return obj.task_id.trim();
    if (typeof obj.id === 'string') return obj.id.trim();
  }
  return '';
}

function isLockedFocusItem(item: unknown): boolean {
  return Boolean(
    item &&
      typeof item === 'object' &&
      !Array.isArray(item) &&
      (item as Record<string, unknown>).locked === true
  );
}

function parseFocusSetting(raw: unknown): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(raw ?? '{}'));
    if (typeof parsed === 'string') parsed = JSON.parse(parsed);
  } catch {
    throw new DomainError(409, 'version_conflict', '请先核对重点设置');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new DomainError(409, 'version_conflict', '请先核对重点设置');
  }
  return parsed as Record<string, unknown>;
}

function mutateFocusDay(
  focus: Record<string, unknown>,
  day: string,
  removeIds: Set<string>,
  addIds: string[]
): boolean {
  const rawGroup = focus[day];
  if (rawGroup === undefined) {
    if (addIds.length === 0) return false;
    focus[day] = { items: addIds.map((taskId) => ({ taskId, locked: false })) };
    return true;
  }

  if (Array.isArray(rawGroup)) {
    for (const item of rawGroup) {
      const id = extractFocusItemId(item);
      if (id && removeIds.has(id) && isLockedFocusItem(item)) {
        throw new DomainError(409, 'version_conflict', '重点已锁定，请先解锁');
      }
    }
    const kept = rawGroup.filter((item) => {
      const id = extractFocusItemId(item);
      return !id || !removeIds.has(id);
    });
    const removedAny = kept.length !== rawGroup.length;
    const seen = new Set(kept.map(extractFocusItemId).filter(Boolean));
    let addedAny = false;
    const nextItems = [...kept];
    for (const id of addIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      nextItems.push({ taskId: id, locked: false });
      addedAny = true;
    }
    if (!removedAny && !addedAny) return false;
    focus[day] = { items: nextItems };
    return true;
  }

  if (!rawGroup || typeof rawGroup !== 'object') {
    throw new DomainError(409, 'version_conflict', '请先核对重点设置');
  }

  const groupObj = rawGroup as Record<string, unknown>;
  const hadItems = Array.isArray(groupObj.items);
  const hadPinned = Array.isArray(groupObj.pinned);
  const origItems = hadItems ? (groupObj.items as unknown[]) : [];
  const origPinned = hadPinned ? (groupObj.pinned as unknown[]) : [];

  for (const item of [...origItems, ...origPinned]) {
    const id = extractFocusItemId(item);
    if (id && removeIds.has(id) && isLockedFocusItem(item)) {
      throw new DomainError(409, 'version_conflict', '重点已锁定，请先解锁');
    }
  }

  const nextItems = origItems.filter((item) => {
    const id = extractFocusItemId(item);
    return !id || !removeIds.has(id);
  });
  const nextPinned = origPinned.filter((item) => {
    const id = extractFocusItemId(item);
    return !id || !removeIds.has(id);
  });
  const removedAny = nextItems.length !== origItems.length || nextPinned.length !== origPinned.length;

  const seen = new Set<string>();
  for (const item of [...nextItems, ...nextPinned]) {
    const id = extractFocusItemId(item);
    if (id) seen.add(id);
  }
  let addedAny = false;
  for (const id of addIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    nextItems.push({ taskId: id, locked: false });
    addedAny = true;
  }

  if (!removedAny && !addedAny) return false;
  const nextGroup: Record<string, unknown> = { ...groupObj };
  if (hadItems || addedAny) nextGroup.items = nextItems;
  if (hadPinned) nextGroup.pinned = nextPinned;
  focus[day] = nextGroup;
  return true;
}

export const shutdownActionHandlers: Record<string, ActionHandler> = {
  'shutdown.commit': (ctx, payload) => {
    ctx.assertCan('task.update', { ownerId: ctx.actor.userId });
    const parsed = ShutdownCommitSchema.safeParse(payload);
    if (!parsed.success) throw new DomainError(400, 'validation_error', parsed.error.message);
    const d = parsed.data;
    const today = d.date ?? ctx.ts.slice(0, 10);
    const tomorrow = d.tomorrowDate ?? nextDayYmd(today);
    const uniqueTomorrowTop3Ids = [...new Set(d.tomorrowTop3Ids)];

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

    const getCurrentPinnedTop3Date = (taskId: string): string => {
      const row = ctx.db
        .prepare('SELECT pinned_top3_date FROM tasks WHERE id = ?')
        .get(taskId) as { pinned_top3_date?: string } | undefined;
      return typeof row?.pinned_top3_date === 'string' ? row.pinned_top3_date : '';
    };

    const removedFromTomorrowFocus = new Set<string>();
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
        const currentPinned = getCurrentPinnedTop3Date(taskId);
        if (currentPinned && currentPinned !== tomorrow) {
          patch.pinnedTop3Date = '';
        }
      } else if (disp.action === 'reschedule') {
        if (disp.dueDate) patch.dueDate = disp.dueDate;
        if (disp.scheduledDate !== undefined) patch.scheduledDate = disp.scheduledDate;
        const staysTomorrow = disp.dueDate === tomorrow || disp.scheduledDate === tomorrow;
        if (staysTomorrow) {
          const currentPinned = getCurrentPinnedTop3Date(taskId);
          if (currentPinned && currentPinned !== tomorrow) {
            patch.pinnedTop3Date = '';
          }
        } else {
          patch.pinnedTop3Date = '';
          removedFromTomorrowFocus.add(taskId);
        }
      } else if (disp.action === 'to_waiting') {
        const waitingFor = (disp.waitingFor ?? '').trim();
        if (!waitingFor) {
          throw new DomainError(400, 'validation_error', '转为等待需要填写等待对象');
        }
        patch.status = 'waiting';
        patch.waitingFor = waitingFor;
        if (disp.followUpDate !== undefined) patch.followUpDate = disp.followUpDate;
        patch.pinnedTop3Date = '';
        removedFromTomorrowFocus.add(taskId);
      } else if (disp.action === 'done' || disp.action === 'complete') {
        patch.status = 'done';
        patch.completedAt = ctx.ts;
        if (getCurrentPinnedTop3Date(taskId) === tomorrow) {
          patch.pinnedTop3Date = '';
        }
        removedFromTomorrowFocus.add(taskId);
      } else if (disp.action === 'cancel') {
        patch.status = 'cancelled';
        patch.pinnedTop3Date = '';
        removedFromTomorrowFocus.add(taskId);
      } else {
        patch.pinnedTop3Date = '';
        patch.scheduledDate = '';
        patch.scheduledStart = '';
        patch.scheduledEnd = '';
        removedFromTomorrowFocus.add(taskId);
      }
      updatedTasks += 1;
    }

    for (const taskId of uniqueTomorrowTop3Ids) {
      if (removedFromTomorrowFocus.has(taskId)) {
        throw new DomainError(400, 'validation_error', '转等待、放弃或已完成的任务不能设为明日重点');
      }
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

    const beforeFocusRow = ctx.db
      .prepare("SELECT * FROM user_settings WHERE user_id = ? AND setting_key = 'focus'")
      .get(ctx.actor.userId) as Record<string, unknown> | undefined;
    const beforeFocusPlain = beforeFocusRow ? { ...beforeFocusRow } : null;
    const needsFocusCoordination =
      removedFromTomorrowFocus.size > 0 || uniqueTomorrowTop3Ids.length > 0;
    const focusDoc = needsFocusCoordination
      ? parseFocusSetting(beforeFocusPlain?.value_json)
      : null;
    const upsertFocus = (valueJson: string) => {
      ctx.db
        .prepare(
          `INSERT INTO user_settings(user_id, setting_key, value_json, updated_at)
           VALUES (?, 'focus', ?, ?)
           ON CONFLICT(user_id, setting_key) DO UPDATE SET
             value_json = excluded.value_json,
             updated_at = excluded.updated_at`
        )
        .run(ctx.actor.userId, valueJson, ctx.ts);
    };

    const newTop3Set = new Set(uniqueTomorrowTop3Ids);
    const releasePatches: Record<string, unknown>[] = [];
    const addTop3Patches: Record<string, unknown>[] = [];
    for (const [taskId, patch] of mergedTaskPatches.entries()) {
      if (newTop3Set.has(taskId)) addTop3Patches.push(patch);
      else releasePatches.push(patch);
    }

    // Pass 1: Release affected task slots and target-day focus settings BEFORE validating new additions.
    for (const patch of releasePatches) {
      const out = taskActionHandlers['task.update']!(ctx, patch);
      allEntries.push(...out.entries);
      for (const r of out.recipients) recipientSet.add(r);
    }
    let focusTouched = false;
    if (focusDoc && removedFromTomorrowFocus.size > 0) {
      if (mutateFocusDay(focusDoc, tomorrow, removedFromTomorrowFocus, [])) {
        focusTouched = true;
        upsertFocus(JSON.stringify(focusDoc));
      }
    }

    // Pass 2: Validate and apply new tomorrow TOP3 pins, then persist ordered focus projection.
    for (const patch of addTop3Patches) {
      const out = taskActionHandlers['task.update']!(ctx, patch);
      allEntries.push(...out.entries);
      for (const r of out.recipients) recipientSet.add(r);
    }
    if (focusDoc && uniqueTomorrowTop3Ids.length > 0) {
      if (mutateFocusDay(focusDoc, tomorrow, new Set(), uniqueTomorrowTop3Ids)) {
        focusTouched = true;
        upsertFocus(JSON.stringify(focusDoc));
      }
    }
    if (focusDoc && focusTouched) {
      const finalJson = JSON.stringify(focusDoc);
      const beforeJson =
        beforeFocusPlain && typeof beforeFocusPlain.value_json === 'string'
          ? beforeFocusPlain.value_json
          : null;
      if (beforeJson !== finalJson) {
        allEntries.push({
          entityType: 'settings',
          entityId: `${ctx.actor.userId}:focus`,
          op: beforeFocusPlain ? 'update' : 'create',
          beforeVersion: 0,
          afterVersion: 1,
          beforeRow: beforeFocusPlain,
          afterRow: {
            user_id: ctx.actor.userId,
            setting_key: 'focus',
            value_json: finalJson,
            updated_at: ctx.ts,
          },
        });
      }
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
