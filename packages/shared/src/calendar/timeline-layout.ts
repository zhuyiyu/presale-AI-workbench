import { timeToMinutesShared } from './cn-holidays.js';

export interface TimelineLayoutInputItem {
  id: string;
  kind: 'event' | 'task_block';
  startTime: string;
  endTime: string;
  allDay: boolean;
}

export interface TimelineLayoutOptions {
  /** Maximum visible concurrent lanes per day column (1..4). Default 2. */
  maxVisibleLanes?: number;
  /** Maximum lanes reserved for all-day task blocks (0..maxVisibleLanes). Default 1. */
  maxAllDayTaskLanes?: number;
}

export interface PositionedTimelineEntry<T extends TimelineLayoutInputItem> {
  item: T;
  startSlot: number;
  endSlot: number;
  spanSlots: number;
  lane: number;
  laneCount: number;
  isAllDayTask: boolean;
}

export interface TimelineOverflowCluster<T extends TimelineLayoutInputItem> {
  id: string;
  startSlot: number;
  endSlot: number;
  overflowCount: number;
  overflowItems: T[];
  /** ALL items (visible + overflow) intersecting [startSlot, endSlot). */
  allItems: T[];
}

export interface DayTimelineLayoutResult<T extends TimelineLayoutInputItem> {
  visible: PositionedTimelineEntry<T>[];
  overflowClusters: TimelineOverflowCluster<T>[];
  overflowAllDayTasks: T[];
}

interface RawEntry<T extends TimelineLayoutInputItem> {
  item: T;
  startSlot: number;
  endSlot: number;
  spanSlots: number;
  isAllDayTask: boolean;
}

interface LaneEntry<T extends TimelineLayoutInputItem> extends RawEntry<T> {
  lane: number;
}

const ALL_DAY_START_SLOT = 0;
const ALL_DAY_END_SLOT = 96;
const ALL_DAY_SPAN_SLOTS = 96;

function compareEntries<T extends TimelineLayoutInputItem>(
  a: RawEntry<T>,
  b: RawEntry<T>
): number {
  if (a.isAllDayTask !== b.isAllDayTask) return a.isAllDayTask ? -1 : 1;
  if (a.startSlot !== b.startSlot) return a.startSlot - b.startSlot;
  if (a.spanSlots !== b.spanSlots) return b.spanSlots - a.spanSlots;
  if (a.item.id === b.item.id) return 0;
  return a.item.id < b.item.id ? -1 : 1;
}

/**
 * Generic, zero-DOM day timeline layout:
 * - Keeps all-day task blocks in a quota-protected sticky lane (default 1).
 * - Greedily assigns timed items to up to `maxVisibleLanes` lanes.
 * - Computes equal-width laneCount per connected overlap component so concurrent items never overlap.
 * - Packs overflow items into merged clusters with all intersecting items exposed for a +N modal.
 */
export function layoutDayTimelineItems<T extends TimelineLayoutInputItem>(
  items: readonly T[],
  options?: TimelineLayoutOptions
): DayTimelineLayoutResult<T> {
  const maxVisibleLanes = Math.max(1, Math.min(4, options?.maxVisibleLanes ?? 2));
  const maxAllDayTaskLanes = Math.max(
    0,
    Math.min(maxVisibleLanes, options?.maxAllDayTaskLanes ?? 1)
  );

  const allDayTasks = items.filter((it) => it.kind === 'task_block' && it.allDay);
  const timedItems = items.filter((it) => !it.allDay && Boolean(it.startTime));

  const visibleAllDayTaskItems = allDayTasks.slice(0, maxAllDayTaskLanes);
  const overflowAllDayTasks = allDayTasks.slice(maxAllDayTaskLanes);

  const entries: RawEntry<T>[] = [];

  for (const item of visibleAllDayTaskItems) {
    entries.push({
      item,
      startSlot: ALL_DAY_START_SLOT,
      endSlot: ALL_DAY_END_SLOT,
      spanSlots: ALL_DAY_SPAN_SLOTS,
      isAllDayTask: true,
    });
  }

  for (const item of timedItems) {
    const startMinRaw = timeToMinutesShared(item.startTime);
    const startMin = startMinRaw >= 0 ? startMinRaw : 9 * 60;
    const rawEnd = item.endTime ? timeToMinutesShared(item.endTime) : -1;
    const endMin = rawEnd > startMin ? rawEnd : Math.min(24 * 60, startMin + 60);
    const startSlot = Math.max(0, Math.min(95, Math.floor(startMin / 15)));
    const endSlot = Math.max(startSlot + 1, Math.min(96, Math.ceil(endMin / 15)));
    entries.push({
      item,
      startSlot,
      endSlot,
      spanSlots: Math.max(1, endSlot - startSlot),
      isAllDayTask: false,
    });
  }

  entries.sort(compareEntries);

  // Greedy lane assignment capped at maxVisibleLanes.
  const laneEnds: number[] = [];
  const prelimVisible: LaneEntry<T>[] = [];
  const overflowEntries: RawEntry<T>[] = [];

  for (const entry of entries) {
    let lane = -1;
    for (let i = 0; i < laneEnds.length; i += 1) {
      if (laneEnds[i]! <= entry.startSlot) {
        lane = i;
        laneEnds[i] = entry.endSlot;
        break;
      }
    }
    if (lane === -1 && laneEnds.length < maxVisibleLanes) {
      lane = laneEnds.length;
      laneEnds.push(entry.endSlot);
    }
    if (lane === -1) {
      overflowEntries.push(entry);
    } else {
      prelimVisible.push({ ...entry, lane });
    }
  }

  // Connected overlap components among visible entries -> equal-width laneCount.
  const count = prelimVisible.length;
  const compOf = new Array<number>(count).fill(-1);
  let compCount = 0;
  for (let i = 0; i < count; i += 1) {
    if (compOf[i] !== -1) continue;
    const stack = [i];
    compOf[i] = compCount;
    while (stack.length > 0) {
      const curIdx = stack.pop()!;
      const cur = prelimVisible[curIdx]!;
      for (let j = 0; j < count; j += 1) {
        if (compOf[j] !== -1) continue;
        const other = prelimVisible[j]!;
        if (cur.startSlot < other.endSlot && other.startSlot < cur.endSlot) {
          compOf[j] = compCount;
          stack.push(j);
        }
      }
    }
    compCount += 1;
  }

  const compMaxLane = new Array<number>(compCount).fill(0);
  for (let i = 0; i < count; i += 1) {
    const c = compOf[i]!;
    const lane = prelimVisible[i]!.lane;
    if (lane > compMaxLane[c]!) compMaxLane[c] = lane;
  }

  const visible: PositionedTimelineEntry<T>[] = prelimVisible.map((entry, idx) => {
    const c = compOf[idx]!;
    return {
      item: entry.item,
      startSlot: entry.startSlot,
      endSlot: entry.endSlot,
      spanSlots: entry.spanSlots,
      lane: entry.lane,
      laneCount: Math.min(maxVisibleLanes, compMaxLane[c]! + 1),
      isAllDayTask: entry.isAllDayTask,
    };
  });

  // Cluster overflow entries whose intervals overlap.
  const sortedOverflow = [...overflowEntries].sort(
    (a, b) =>
      a.startSlot - b.startSlot ||
      b.endSlot - a.endSlot ||
      compareEntries(a, b)
  );
  const clusters: Array<{ startSlot: number; endSlot: number; entries: RawEntry<T>[] }> = [];
  for (const entry of sortedOverflow) {
    const last = clusters[clusters.length - 1];
    if (last && entry.startSlot < last.endSlot) {
      if (entry.endSlot > last.endSlot) last.endSlot = entry.endSlot;
      last.entries.push(entry);
    } else {
      clusters.push({
        startSlot: entry.startSlot,
        endSlot: entry.endSlot,
        entries: [entry],
      });
    }
  }

  const allLaneEntries: RawEntry<T>[] = [...prelimVisible, ...overflowEntries];
  const overflowClusters: TimelineOverflowCluster<T>[] = clusters.map((cluster) => {
    const intersecting = allLaneEntries
      .filter((entry) => entry.startSlot < cluster.endSlot && entry.endSlot > cluster.startSlot)
      .sort(compareEntries);
    const seen = new Set<string>();
    const allItems: T[] = [];
    for (const entry of intersecting) {
      if (seen.has(entry.item.id)) continue;
      seen.add(entry.item.id);
      allItems.push(entry.item);
    }
    return {
      id: `overflow-${cluster.startSlot}-${cluster.endSlot}`,
      startSlot: cluster.startSlot,
      endSlot: cluster.endSlot,
      overflowCount: cluster.entries.length,
      overflowItems: cluster.entries.map((entry) => entry.item),
      allItems,
    };
  });

  return {
    visible,
    overflowClusters,
    overflowAllDayTasks,
  };
}
