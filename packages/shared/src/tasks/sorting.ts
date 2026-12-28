/**
 * Unified Task Sorting & Grouping (Iron Rule 15):
 * - criticalDate = min(due_date, follow_up_date) (empty values ignored)
 * - Order: overdue first -> nearest date -> same-day priority (高 > 中 > 低) -> undated last
 * - Grouping: byTime (overdue / today / thisWeek / later / unscheduled) & byProject
 */

export interface SortableTaskLike {
  id: string;
  projectId?: string | null;
  project_id?: string | null;
  title: string;
  status: string;
  priority: string;
  dueDate?: string;
  due_date?: string;
  followUpDate?: string;
  follow_up_date?: string;
  scheduledDate?: string;
  scheduled_date?: string;
  updatedAt?: string;
  updated_at?: string;
}

const PRIORITY_RANK: Record<string, number> = {
  '高': 0,
  high: 0,
  p0: 0,
  p1: 0,
  '中': 1,
  medium: 1,
  p2: 1,
  '低': 2,
  low: 2,
  p3: 2,
};

function priorityWeight(priority: string | undefined): number {
  if (!priority) return 1;
  const key = priority.trim().toLowerCase();
  return PRIORITY_RANK[priority.trim()] ?? PRIORITY_RANK[key] ?? 1;
}

function getDue(t: SortableTaskLike): string {
  return (t.dueDate ?? t.due_date ?? '').trim();
}

function getFollowUp(t: SortableTaskLike): string {
  return (t.followUpDate ?? t.follow_up_date ?? '').trim();
}

function getProjectId(t: SortableTaskLike): string | null {
  return (t.projectId ?? t.project_id ?? null) || null;
}

export function computeCriticalDate(task: SortableTaskLike): string {
  const due = getDue(task);
  const followUp = getFollowUp(task);
  if (due && followUp) {
    return due <= followUp ? due : followUp;
  }
  return due || followUp || '';
}

function addDaysYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  if (!y || !m || !d) return ymd;
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export function endOfWeekYmd(todayYmd: string): string {
  const [y, m, d] = todayYmd.split('-').map(Number);
  if (!y || !m || !d) return todayYmd;
  const dt = new Date(Date.UTC(y, m - 1, d));
  const day = dt.getUTCDay(); // 0=Sun, 1=Mon..6=Sat
  const daysToSunday = day === 0 ? 0 : 7 - day;
  return addDaysYmd(todayYmd, daysToSunday);
}

export function sortTasksByCriticalDate<T extends SortableTaskLike>(
  tasks: readonly T[],
  todayYmd: string
): T[] {
  return [...tasks].sort((a, b) => {
    const aDone = a.status === 'done' || a.status === 'cancelled';
    const bDone = b.status === 'done' || b.status === 'cancelled';
    if (aDone !== bDone) return aDone ? 1 : -1;

    const ca = computeCriticalDate(a);
    const cb = computeCriticalDate(b);

    const aHas = ca.length > 0;
    const bHas = cb.length > 0;
    if (aHas !== bHas) return aHas ? -1 : 1;

    if (aHas && bHas) {
      const aOverdue = ca < todayYmd;
      const bOverdue = cb < todayYmd;
      if (aOverdue !== bOverdue) return aOverdue ? -1 : 1;
      if (ca !== cb) return ca < cb ? -1 : 1;
    }

    const pa = priorityWeight(a.priority);
    const pb = priorityWeight(b.priority);
    if (pa !== pb) return pa - pb;

    return a.id.localeCompare(b.id);
  });
}

export interface TaskTimeGroups<T extends SortableTaskLike> {
  overdue: T[];
  today: T[];
  thisWeek: T[];
  later: T[];
  unscheduled: T[];
}

export function groupTasksByTime<T extends SortableTaskLike>(
  tasks: readonly T[],
  todayYmd: string
): TaskTimeGroups<T> {
  const sorted = sortTasksByCriticalDate(tasks, todayYmd);
  const weekEnd = endOfWeekYmd(todayYmd);
  const groups: TaskTimeGroups<T> = {
    overdue: [],
    today: [],
    thisWeek: [],
    later: [],
    unscheduled: [],
  };

  for (const t of sorted) {
    const cd = computeCriticalDate(t);
    if (!cd) {
      groups.unscheduled.push(t);
    } else if (cd < todayYmd) {
      groups.overdue.push(t);
    } else if (cd === todayYmd) {
      groups.today.push(t);
    } else if (cd <= weekEnd) {
      groups.thisWeek.push(t);
    } else {
      groups.later.push(t);
    }
  }
  return groups;
}

export interface TaskProjectGroup<T extends SortableTaskLike> {
  projectId: string | null;
  projectName: string;
  tasks: T[];
}

export function groupTasksByProject<T extends SortableTaskLike>(
  tasks: readonly T[],
  todayYmd: string,
  projectNameMap: ReadonlyMap<string, string> | Record<string, string> = {}
): Array<TaskProjectGroup<T>> {
  const sorted = sortTasksByCriticalDate(tasks, todayYmd);
  const map = new Map<string, TaskProjectGroup<T>>();

  const getName = (pid: string | null): string => {
    if (!pid) return '未关联项目';
    if (projectNameMap instanceof Map) return projectNameMap.get(pid) ?? pid;
    return (projectNameMap as Record<string, string>)[pid] ?? pid;
  };

  for (const t of sorted) {
    const pid = getProjectId(t);
    const key = pid ?? '__none__';
    let bucket = map.get(key);
    if (!bucket) {
      bucket = { projectId: pid, projectName: getName(pid), tasks: [] };
      map.set(key, bucket);
    }
    bucket.tasks.push(t);
  }

  return [...map.values()].sort((a, b) => {
    if (a.projectId === null && b.projectId !== null) return 1;
    if (a.projectId !== null && b.projectId === null) return -1;
    return a.projectName.localeCompare(b.projectName, 'zh-Hans-CN');
  });
}
