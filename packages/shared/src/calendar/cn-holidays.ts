/**
 * China statutory holidays, makeup workdays, and work-schedule preferences.
 * Built-in tables cover the 2026 & 2027 State Council announcements; callers may
 * pass per-user overrides (e.g. from user_settings) to extend or correct dates.
 */

export interface HolidayOverrides {
  holidays?: Record<string, string>;
  workdays?: Record<string, string>;
}

export type DayBadgeKind = 'holiday' | 'workday';

export interface DayBadge {
  kind: DayBadgeKind;
  label: '休' | '班';
  name: string;
}

export interface WorkSchedulePrefs {
  workStart: string;
  workEnd: string;
  lunchEnabled: boolean;
  lunchStart: string;
  lunchEnd: string;
}

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function isValidYmd(ymd: string): boolean {
  const match = YMD_RE.exec(ymd);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

function buildYmdRange(start: string, end: string): string[] {
  const dates: string[] = [];
  const [sy, sm, sd] = start.split('-').map(Number);
  const [ey, em, ed] = end.split('-').map(Number);
  if (!sy || !sm || !sd || !ey || !em || !ed) return dates;
  const cursor = new Date(Date.UTC(sy, sm - 1, sd));
  const last = new Date(Date.UTC(ey, em - 1, ed));
  while (cursor.getTime() <= last.getTime()) {
    const y = cursor.getUTCFullYear();
    const m = pad2(cursor.getUTCMonth() + 1);
    const d = pad2(cursor.getUTCDate());
    dates.push(`${y}-${m}-${d}`);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates;
}

function buildLabelMap(
  ranges: ReadonlyArray<readonly [start: string, end: string, label: string]>,
  singles: ReadonlyArray<readonly [ymd: string, label: string]>
): Readonly<Record<string, string>> {
  const map: Record<string, string> = {};
  for (const [start, end, label] of ranges) {
    for (const ymd of buildYmdRange(start, end)) {
      map[ymd] = label;
    }
  }
  for (const [ymd, label] of singles) {
    map[ymd] = label;
  }
  return Object.freeze(map);
}

/** Built-in China statutory holidays (2026 & 2027), date -> holiday name. */
export const CN_STATUTORY_HOLIDAYS: Readonly<Record<string, string>> = buildLabelMap(
  [
    // 2026
    ['2026-01-01', '2026-01-03', '元旦'],
    ['2026-02-15', '2026-02-23', '春节'],
    ['2026-04-04', '2026-04-06', '清明节'],
    ['2026-05-01', '2026-05-05', '劳动节'],
    ['2026-06-19', '2026-06-21', '端午节'],
    ['2026-09-25', '2026-09-27', '中秋节'],
    ['2026-10-01', '2026-10-07', '国庆节'],
    // 2027
    ['2027-01-01', '2027-01-03', '元旦'],
    ['2027-02-05', '2027-02-12', '春节'],
    ['2027-04-03', '2027-04-05', '清明节'],
    ['2027-05-01', '2027-05-05', '劳动节'],
    ['2027-06-09', '2027-06-11', '端午节'],
    ['2027-09-15', '2027-09-17', '中秋节'],
    ['2027-10-01', '2027-10-07', '国庆节'],
  ],
  []
);

/** Built-in China makeup workdays (调休补班), date -> makeup name. */
export const CN_MAKEUP_WORKDAYS: Readonly<Record<string, string>> = buildLabelMap(
  [],
  [
    // 2026
    ['2026-01-04', '元旦补班'],
    ['2026-02-14', '春节补班'],
    ['2026-02-28', '春节补班'],
    ['2026-05-09', '劳动节补班'],
    ['2026-09-20', '国庆节补班'],
    ['2026-10-10', '国庆节补班'],
    // 2027
    ['2027-01-31', '春节补班'],
    ['2027-02-14', '春节补班'],
    ['2027-04-25', '劳动节补班'],
    ['2027-05-08', '劳动节补班'],
    ['2027-06-12', '端午节补班'],
    ['2027-09-18', '中秋节补班'],
    ['2027-09-26', '国庆节补班'],
    ['2027-10-09', '国庆节补班'],
  ]
);

function hasOwn(record: Record<string, string> | undefined | null, key: string): boolean {
  return !!record && Object.prototype.hasOwnProperty.call(record, key);
}

function normalizeDateLabels(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [rawKey, rawValue] of Object.entries(raw as Record<string, unknown>)) {
    const ymd = rawKey.trim();
    if (!isValidYmd(ymd) || typeof rawValue !== 'string') continue;
    const label = rawValue.trim();
    if (!label) continue;
    out[ymd] = label;
  }
  return out;
}

export function normalizeHolidayOverrides(raw: unknown): HolidayOverrides {
  const out: HolidayOverrides = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const src = raw as Record<string, unknown>;
  const holidays = normalizeDateLabels(src.holidays);
  const workdays = normalizeDateLabels(src.workdays);
  if (Object.keys(holidays).length > 0) out.holidays = holidays;
  if (Object.keys(workdays).length > 0) out.workdays = workdays;
  return out;
}

/**
 * Returns whether `ymd` (YYYY-MM-DD) is a working day in China:
 * user overrides -> built-in makeup workdays/holidays -> Mon–Fri weekday.
 */
export function isChinaWorkday(ymd: string, overrides?: HolidayOverrides): boolean {
  const key = typeof ymd === 'string' ? ymd.trim() : '';
  if (!isValidYmd(key)) return false;
  if (hasOwn(overrides?.workdays, key)) return true;
  if (hasOwn(overrides?.holidays, key)) return false;
  if (hasOwn(CN_MAKEUP_WORKDAYS, key)) return true;
  if (hasOwn(CN_STATUTORY_HOLIDAYS, key)) return false;
  const day = new Date(`${key}T00:00:00Z`).getUTCDay();
  return day >= 1 && day <= 5;
}

/**
 * Returns a calendar badge for statutory holidays / makeup workdays / overrides.
 * Normal weekends and normal weekdays return `null`.
 */
export function getDayBadge(ymd: string, overrides?: HolidayOverrides): DayBadge | null {
  const key = typeof ymd === 'string' ? ymd.trim() : '';
  if (!isValidYmd(key)) return null;

  if (hasOwn(overrides?.workdays, key)) {
    const raw = overrides?.workdays?.[key];
    const name = typeof raw === 'string' && raw.trim() ? raw.trim() : '补班';
    return { kind: 'workday', label: '班', name };
  }
  if (hasOwn(overrides?.holidays, key)) {
    const raw = overrides?.holidays?.[key];
    const name = typeof raw === 'string' && raw.trim() ? raw.trim() : '节假日';
    return { kind: 'holiday', label: '休', name };
  }
  if (hasOwn(CN_MAKEUP_WORKDAYS, key)) {
    return { kind: 'workday', label: '班', name: CN_MAKEUP_WORKDAYS[key] ?? '补班' };
  }
  if (hasOwn(CN_STATUTORY_HOLIDAYS, key)) {
    return { kind: 'holiday', label: '休', name: CN_STATUTORY_HOLIDAYS[key] ?? '节假日' };
  }
  return null;
}

export const DEFAULT_WORK_SCHEDULE: Readonly<WorkSchedulePrefs> = Object.freeze({
  workStart: '09:00',
  workEnd: '18:00',
  lunchEnabled: true,
  lunchStart: '12:00',
  lunchEnd: '13:30',
});

const TIME_RE = /^(\d{1,2}):(\d{2})$/;

function parseTimeMinutes(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = TIME_RE.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return hours * 60 + minutes;
}

function formatMinutes(totalMinutes: number): string {
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${pad2(hours)}:${pad2(minutes)}`;
}

/** Parses HH:MM into minutes since midnight, or -1 when invalid. */
export function timeToMinutesShared(hhmm: string): number {
  return parseTimeMinutes(hhmm) ?? -1;
}

/** Maps HH:MM onto a 15-minute slot index in 0..96 (0 = 00:00, 96 = 24:00). */
export function slotFromTime(hhmm: string): number {
  const minutes = timeToMinutesShared(hhmm);
  if (minutes < 0) return 0;
  return Math.max(0, Math.min(96, Math.round(minutes / 15)));
}

export function normalizeWorkSchedulePrefs(raw: unknown): WorkSchedulePrefs {
  const src =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const defaults = DEFAULT_WORK_SCHEDULE;

  const startMin = parseTimeMinutes(src.workStart);
  const endMin = parseTimeMinutes(src.workEnd);
  let workStart = startMin !== null ? formatMinutes(startMin) : defaults.workStart;
  let workEnd = endMin !== null ? formatMinutes(endMin) : defaults.workEnd;
  if (timeToMinutesShared(workEnd) <= timeToMinutesShared(workStart)) {
    workStart = defaults.workStart;
    workEnd = defaults.workEnd;
  }

  const lunchStartMin = parseTimeMinutes(src.lunchStart);
  const lunchEndMin = parseTimeMinutes(src.lunchEnd);
  let lunchStart = lunchStartMin !== null ? formatMinutes(lunchStartMin) : defaults.lunchStart;
  let lunchEnd = lunchEndMin !== null ? formatMinutes(lunchEndMin) : defaults.lunchEnd;
  if (timeToMinutesShared(lunchEnd) <= timeToMinutesShared(lunchStart)) {
    lunchStart = defaults.lunchStart;
    lunchEnd = defaults.lunchEnd;
  }

  const lunchEnabled =
    typeof src.lunchEnabled === 'boolean' ? src.lunchEnabled : defaults.lunchEnabled;

  return { workStart, workEnd, lunchEnabled, lunchStart, lunchEnd };
}

export interface PatrolPrefs {
  morningEnabled: boolean;
  morningTime: string; // HH:MM, default '09:00'
  eodEnabled: boolean;
  eodTime: string; // HH:MM, default '17:45'
}

export const DEFAULT_PATROL_PREFS: Readonly<PatrolPrefs> = Object.freeze({
  morningEnabled: true,
  morningTime: '09:00',
  eodEnabled: true,
  eodTime: '17:45',
});

export function normalizePatrolPrefs(raw: unknown): PatrolPrefs {
  const src =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const defaults = DEFAULT_PATROL_PREFS;
  const morningMin = parseTimeMinutes(src.morningTime);
  const eodMin = parseTimeMinutes(src.eodTime);

  return {
    morningEnabled:
      typeof src.morningEnabled === 'boolean' ? src.morningEnabled : defaults.morningEnabled,
    morningTime: morningMin !== null ? formatMinutes(morningMin) : defaults.morningTime,
    eodEnabled: typeof src.eodEnabled === 'boolean' ? src.eodEnabled : defaults.eodEnabled,
    eodTime: eodMin !== null ? formatMinutes(eodMin) : defaults.eodTime,
  };
}

/**
 * Whether the 60-minute block starting at `hour` overlaps the configured work window.
 * Lunch breaks are exposed separately via `getLunchSlotRange`.
 */
export function isHourWorking(hour: number, prefs: WorkSchedulePrefs): boolean {
  if (!Number.isFinite(hour)) return false;
  const startMin = timeToMinutesShared(prefs.workStart);
  const endMin = timeToMinutesShared(prefs.workEnd);
  if (startMin < 0 || endMin < 0 || endMin <= startMin) return false;
  const blockStart = hour * 60;
  const blockEnd = blockStart + 60;
  return blockStart < endMin && blockEnd > startMin;
}

/** Returns the 15-minute slot range blocked by lunch, or null when lunch is disabled. */
export function getLunchSlotRange(
  prefs: WorkSchedulePrefs
): { startSlot: number; spanSlots: number } | null {
  if (!prefs.lunchEnabled) return null;
  const startMin = timeToMinutesShared(prefs.lunchStart);
  const endMin = timeToMinutesShared(prefs.lunchEnd);
  if (startMin < 0 || endMin < 0 || endMin <= startMin) return null;
  const startSlot = Math.max(0, Math.min(95, Math.floor(startMin / 15)));
  const endSlot = Math.max(startSlot + 1, Math.min(96, Math.ceil(endMin / 15)));
  return { startSlot, spanSlots: endSlot - startSlot };
}
