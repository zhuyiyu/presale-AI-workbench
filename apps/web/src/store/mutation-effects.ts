export type RefreshSliceKey =
  | 'inbox'
  | 'projects'
  | 'tasks'
  | 'events'
  | 'notes'
  | 'changes'
  | 'pendingCount'
  | 'me'
  | 'settings'
  | 'aiStatus';

export interface ActionSliceContext {
  loadedSlices?: ReadonlySet<RefreshSliceKey>;
  hasBatchReceipt?: boolean;
  involvesCapture?: boolean;
  settingKey?: string;
}

export function classifyActionSlices(
  actionName: string,
  context: ActionSliceContext = {}
): RefreshSliceKey[] {
  const loaded = context.loadedSlices;
  const out = new Set<RefreshSliceKey>();

  if (actionName === 'inbox.ignore') {
    out.add('inbox');
    return [...out];
  }

  if (
    actionName === 'inbox.confirm' ||
    actionName === 'inbox.update' ||
    actionName === 'inbox.undo'
  ) {
    out.add('inbox');
    out.add('projects');
    out.add('tasks');
    out.add('events');
    if (!loaded || loaded.has('notes')) out.add('notes');
    if (context.hasBatchReceipt || !loaded || loaded.has('changes')) out.add('changes');
    if (context.involvesCapture) out.add('pendingCount');
    return [...out];
  }

  if (actionName === 'user.policy.update_self') {
    out.add('me');
    return [...out];
  }

  if (actionName === 'user.settings.update') {
    out.add('settings');
    if (
      context.settingKey === 'local_agent_config' ||
      context.settingKey === 'aiSlots' ||
      context.settingKey === 'model'
    ) {
      out.add('aiStatus');
    }
    return [...out];
  }

  if (actionName.startsWith('task.')) {
    out.add('tasks');
    if (
      actionName === 'task.schedule' ||
      actionName === 'task.schedule_block' ||
      actionName === 'task.unschedule' ||
      actionName === 'task.move' ||
      actionName === 'task.update' ||
      actionName === 'task.delete' ||
      actionName === 'task.complete' ||
      actionName === 'task.toggle_done' ||
      actionName === 'task.restore'
    ) {
      out.add('events');
    }
    if (actionName === 'task.record_followup' && (!loaded || loaded.has('notes'))) {
      out.add('notes');
    }
    if (context.hasBatchReceipt || loaded?.has('changes')) out.add('changes');
    return [...out];
  }

  if (actionName.startsWith('project.')) {
    out.add('projects');
    if (context.hasBatchReceipt || loaded?.has('changes')) out.add('changes');
    return [...out];
  }

  if (actionName.startsWith('event.') || actionName.startsWith('calendar.')) {
    out.add('events');
    if (context.hasBatchReceipt || loaded?.has('changes')) out.add('changes');
    return [...out];
  }

  if (actionName.startsWith('followup.')) {
    out.add('tasks');
    if (!loaded || loaded.has('notes')) out.add('notes');
    if (context.hasBatchReceipt || loaded?.has('changes')) out.add('changes');
    return [...out];
  }

  if (actionName === 'shutdown.commit') {
    out.add('tasks');
    out.add('events');
    if (!loaded || loaded.has('notes')) out.add('notes');
    if (context.hasBatchReceipt || loaded?.has('changes')) out.add('changes');
    return [...out];
  }

  if (actionName === 'doc.save') {
    if (!loaded || loaded.has('notes')) out.add('notes');
    if (context.hasBatchReceipt || loaded?.has('changes')) out.add('changes');
    return [...out];
  }

  if (actionName.startsWith('note.')) {
    if (!loaded || loaded.has('notes')) out.add('notes');
    if (context.hasBatchReceipt || loaded?.has('changes')) out.add('changes');
    return [...out];
  }

  if (actionName.startsWith('capture.')) {
    out.add('pendingCount');
    if (loaded?.has('inbox')) out.add('inbox');
    return [...out];
  }

  if (actionName.startsWith('inbox.')) {
    out.add('inbox');
    return [...out];
  }

  if (actionName === 'change.undo') {
    out.add('projects');
    out.add('tasks');
    out.add('events');
    if (!loaded || loaded.has('notes')) out.add('notes');
    out.add('changes');
    if (!loaded || loaded.has('inbox')) out.add('inbox');
    return [...out];
  }

  return [...out];
}

export interface MutationRefreshCoordinator {
  refresh(slices: Iterable<RefreshSliceKey>): Promise<Array<{ slice: RefreshSliceKey; ok: boolean; error?: unknown }>>;
  beginBulk(): void;
  collectBulk(slices: Iterable<RefreshSliceKey>): void;
  flushBulk(): Promise<Array<{ slice: RefreshSliceKey; ok: boolean; error?: unknown }>>;
  readonly isBulkActive: boolean;
  trackClientMutation(id: string): void;
  consumeClientMutation(id: string | undefined | null): boolean;
  reset(): void;
}

export function createMutationRefreshCoordinator(options: {
  refreshSlice: (slice: RefreshSliceKey) => Promise<void>;
  getGeneration?: () => number;
  maxTrackedMutations?: number;
}): MutationRefreshCoordinator {
  const maxTracked = options.maxTrackedMutations ?? 200;
  const inFlight = new Map<RefreshSliceKey, Promise<{ ok: boolean; error?: unknown }>>();
  const trailing = new Set<RefreshSliceKey>();
  const pendingBulk = new Set<RefreshSliceKey>();
  const ownMutations = new Set<string>();
  let bulkDepth = 0;

  const getGen = () => (options.getGeneration ? options.getGeneration() : 0);

  const runSingle = async (slice: RefreshSliceKey): Promise<{ slice: RefreshSliceKey; ok: boolean; error?: unknown }> => {
    const startGen = getGen();
    const existing = inFlight.get(slice);
    if (existing) {
      trailing.add(slice);
      const outcome = await existing;
      if (getGen() !== startGen) return { slice, ok: true };
      return { slice, ok: outcome.ok, ...(outcome.ok ? {} : { error: outcome.error }) };
    }

    const promise = (async (): Promise<{ ok: boolean; error?: unknown }> => {
      let lastOk = true;
      let lastError: unknown;
      try {
        await options.refreshSlice(slice);
      } catch (err) {
        lastOk = false;
        lastError = err;
      } finally {
        // Coalesce any number of invalidations during the flight into at most ONE trailing rerun.
        while (trailing.delete(slice)) {
          if (getGen() !== startGen) break;
          try {
            await options.refreshSlice(slice);
            lastOk = true;
            lastError = undefined;
          } catch (err) {
            lastOk = false;
            lastError = err;
          }
        }
        inFlight.delete(slice);
      }
      return { ok: lastOk, error: lastError };
    })();

    inFlight.set(slice, promise);
    const outcome = await promise;
    if (getGen() !== startGen) {
      return { slice, ok: true };
    }
    return outcome.ok ? { slice, ok: true } : { slice, ok: false, error: outcome.error };
  };

  const refresh = async (
    slices: Iterable<RefreshSliceKey>
  ): Promise<Array<{ slice: RefreshSliceKey; ok: boolean; error?: unknown }>> => {
    const unique = [...new Set(slices)];
    if (unique.length === 0) return [];
    const settled = await Promise.allSettled(unique.map((s) => runSingle(s)));
    return settled.map((r, i) =>
      r.status === 'fulfilled'
        ? r.value
        : { slice: unique[i]!, ok: false, error: r.reason }
    );
  };

  return {
    refresh,
    beginBulk() {
      bulkDepth += 1;
    },
    collectBulk(slices) {
      for (const s of slices) pendingBulk.add(s);
    },
    async flushBulk() {
      if (bulkDepth > 0) bulkDepth -= 1;
      if (bulkDepth > 0) return [];
      if (pendingBulk.size === 0) return [];
      const toFlush = [...pendingBulk];
      pendingBulk.clear();
      return refresh(toFlush);
    },
    get isBulkActive() {
      return bulkDepth > 0;
    },
    trackClientMutation(id: string) {
      if (!id) return;
      if (ownMutations.has(id)) ownMutations.delete(id);
      ownMutations.add(id);
      while (ownMutations.size > maxTracked) {
        const oldest = ownMutations.values().next().value;
        if (oldest === undefined) break;
        ownMutations.delete(oldest);
      }
    },
    consumeClientMutation(id) {
      if (!id) return false;
      return ownMutations.delete(id);
    },
    reset() {
      trailing.clear();
      pendingBulk.clear();
      ownMutations.clear();
      bulkDepth = 0;
    },
  };
}
