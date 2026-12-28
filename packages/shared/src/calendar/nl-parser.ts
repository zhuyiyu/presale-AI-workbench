import * as chrono from 'chrono-node';
import * as rruleNs from 'rrule';

const defaultKey = 'default';
const rruleAny = rruleNs as unknown as Record<string, unknown>;
const rruleMod = (rruleAny[defaultKey] ?? rruleNs) as typeof rruleNs;
const { RRule, rrulestr } = rruleMod;

export interface ParsedNaturalSchedule {
  title: string;
  startDate: string;
  endDate: string;
  startTime: string;
  endTime: string;
  allDay: boolean;
  rrule: string;
  matchedText: string;
  confidence: 'high' | 'medium' | 'low';
}

const WEEKDAY_MAP: Record<string, { rrule: string; jsDay: number }> = {
  '一': { rrule: 'MO', jsDay: 1 },
  '二': { rrule: 'TU', jsDay: 2 },
  '三': { rrule: 'WE', jsDay: 3 },
  '四': { rrule: 'TH', jsDay: 4 },
  '五': { rrule: 'FR', jsDay: 5 },
  '六': { rrule: 'SA', jsDay: 6 },
  '日': { rrule: 'SU', jsDay: 0 },
  '天': { rrule: 'SU', jsDay: 0 },
};

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatDateLocal(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function formatTime(hour: number, minute: number): string {
  return `${pad2(hour)}:${pad2(minute)}`;
}

function addMinutes(hour: number, minute: number, delta: number): { hour: number; minute: number } {
  const total = Math.min(23 * 60 + 59, hour * 60 + minute + delta);
  return { hour: Math.floor(total / 60), minute: total % 60 };
}

function addDays(base: Date, days: number): Date {
  const copy = new Date(base.getTime());
  copy.setDate(copy.getDate() + days);
  return copy;
}

function nextWeekdayDate(refDate: Date, targetJsDay: number, forceNextWeek: boolean): Date {
  const currentDay = refDate.getDay();
  if (forceNextWeek) {
    // Next calendar week (Monday-based): days until next Monday + offset
    const daysSinceMon = (currentDay + 6) % 7;
    const nextMondayOffset = 7 - daysSinceMon;
    const targetFromMon = (targetJsDay + 6) % 7;
    return addDays(refDate, nextMondayOffset + targetFromMon);
  }
  let diff = (targetJsDay - currentDay + 7) % 7;
  if (diff === 0) diff = 0; // Today if it matches
  return addDays(refDate, diff);
}

interface RecurrenceMatch {
  rrule: string;
  matched: string;
  strippedText: string;
  inferredStartDate?: Date;
}

function extractChineseRecurrence(input: string, refDate: Date): RecurrenceMatch {
  // 1. 每个工作日 / 每工作日
  let m = input.match(/每(?:个)?工作日/);
  if (m) {
    return {
      rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR',
      matched: m[0],
      strippedText: input.replace(m[0], ' '),
    };
  }

  // 2. 每天 / 每日
  m = input.match(/每[天日]/);
  if (m) {
    return {
      rrule: 'FREQ=DAILY',
      matched: m[0],
      strippedText: input.replace(m[0], ' '),
    };
  }

  // 3. 每周X / 每星期X / 每礼拜X (supports multiple like 每周一三五)
  m = input.match(/每(?:周|星期|礼拜)([一二三四五六日天](?:[、,，和与]?[一二三四五六日天])*)/);
  if (m && m[1]) {
    const chars = m[1].replace(/[、,，和与]/g, '').split('');
    const days: string[] = [];
    let firstJsDay: number | undefined;
    for (const ch of chars) {
      const info = WEEKDAY_MAP[ch];
      if (info && !days.includes(info.rrule)) {
        days.push(info.rrule);
        if (firstJsDay === undefined) firstJsDay = info.jsDay;
      }
    }
    if (days.length > 0) {
      return {
        rrule: `FREQ=WEEKLY;BYDAY=${days.join(',')}`,
        matched: m[0],
        strippedText: input.replace(m[0], ' '),
        inferredStartDate:
          firstJsDay !== undefined ? nextWeekdayDate(refDate, firstJsDay, false) : undefined,
      };
    }
  }

  // 4. 每月N号 / 每月N日
  m = input.match(/每月(\d{1,2})[号日]/);
  if (m && m[1]) {
    const dom = Number(m[1]);
    if (dom >= 1 && dom <= 31) {
      const candidate = new Date(refDate.getFullYear(), refDate.getMonth(), dom);
      if (candidate < new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate())) {
        candidate.setMonth(candidate.getMonth() + 1);
      }
      return {
        rrule: `FREQ=MONTHLY;BYMONTHDAY=${dom}`,
        matched: m[0],
        strippedText: input.replace(m[0], ' '),
        inferredStartDate: candidate,
      };
    }
  }

  return { rrule: '', matched: '', strippedText: input };
}

function cleanTitle(raw: string): string {
  return raw
    .replace(/^[\s,，、：:；;到至\-~]+/, '')
    .replace(/[\s,，、：:；;\-~]+$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Parses Chinese/English natural-language schedule expressions into a structured draft.
 * Combines chrono-node (zh.hans) with Chinese recurrence (rrule) and afternoon/time-range corrections.
 */
export function parseNaturalLanguageSchedule(
  input: string,
  referenceDate: Date = new Date()
): ParsedNaturalSchedule {
  const original = input.trim();
  if (!original) {
    const today = formatDateLocal(referenceDate);
    return {
      title: '',
      startDate: today,
      endDate: today,
      startTime: '',
      endTime: '',
      allDay: true,
      rrule: '',
      matchedText: '',
      confidence: 'low',
    };
  }

  // Detect explicit "全天" marker
  const hasExplicitAllDay = /全天/.test(original);
  const recurrence = extractChineseRecurrence(original, referenceDate);
  let working = recurrence.strippedText;
  if (hasExplicitAllDay) {
    working = working.replace(/全天/g, ' ');
  }

  // Handle "大后天" and "下周X" which chrono.zh.hans occasionally misses or shifts
  let customDateOverride: Date | null = null;
  let customDateMatched = '';

  const daHouTianMatch = working.match(/大后天/);
  if (daHouTianMatch) {
    customDateOverride = addDays(referenceDate, 3);
    customDateMatched = daHouTianMatch[0];
    working = working.replace(daHouTianMatch[0], ' ');
  } else {
    const nextWeekMatch = working.match(/下(?:周|星期|礼拜)([一二三四五六日天])/);
    if (nextWeekMatch && nextWeekMatch[1]) {
      const info = WEEKDAY_MAP[nextWeekMatch[1]];
      if (info) {
        customDateOverride = nextWeekdayDate(referenceDate, info.jsDay, true);
        customDateMatched = nextWeekMatch[0];
        working = working.replace(nextWeekMatch[0], ' ');
      }
    }
  }

  // Handle explicit numeric time range like "14:00-15:30" or "09:30到11:00"
  const explicitRangeMatch = working.match(
    /(上午|早上|早晨|中午|下午|傍晚|晚上)?\s*(\d{1,2})[:：](\d{2})\s*(?:[-~～到至])\s*(上午|早上|早晨|中午|下午|傍晚|晚上)?\s*(\d{1,2})[:：](\d{2})/
  );

  // Run chrono.zh.hans on working text
  const results = chrono.zh.hans.parse(working, referenceDate, { forwardDate: true });
  const first = results[0];

  let startDateObj: Date =
    customDateOverride ?? recurrence.inferredStartDate ?? new Date(referenceDate.getTime());
  let endDateObj: Date = new Date(startDateObj.getTime());
  let startTime = '';
  let endTime = '';
  let allDay = true;
  let matchedFragments: string[] = [];

  if (recurrence.matched) matchedFragments.push(recurrence.matched);
  if (customDateMatched) matchedFragments.push(customDateMatched);

  let remainder = working;

  if (first) {
    const startComp = first.start;
    const endComp = first.end;

    const hasDatePart =
      startComp.isCertain('year') ||
      startComp.isCertain('month') ||
      startComp.isCertain('day') ||
      startComp.isCertain('weekday');

    if (hasDatePart && !customDateOverride) {
      const d = startComp.date();
      startDateObj = new Date(d.getFullYear(), d.getMonth(), d.getDate());
      endDateObj = new Date(startDateObj.getTime());
    }

    if (endComp && (endComp.isCertain('day') || endComp.isCertain('month'))) {
      const ed = endComp.date();
      endDateObj = new Date(ed.getFullYear(), ed.getMonth(), ed.getDate());
      if (endDateObj < startDateObj) {
        endDateObj = new Date(startDateObj.getTime());
      }
    }

    if (!hasExplicitAllDay && startComp.isCertain('hour')) {
      let sh = startComp.get('hour') ?? 0;
      const sm = startComp.get('minute') ?? 0;
      const sMeridiem = startComp.get('meridiem'); // 1 = PM

      // Fix "晚上/下午" if chrono didn't add 12
      if (/(下午|傍晚|晚上)/.test(first.text) && sh >= 1 && sh <= 11) {
        sh += 12;
      }

      startTime = formatTime(sh, sm);
      allDay = false;

      if (endComp && endComp.isCertain('hour')) {
        let eh = endComp.get('hour') ?? sh;
        const em = endComp.get('minute') ?? 0;
        const eMeridiemCertain = endComp.isCertain('meridiem');

        // Key fix for Chinese "下午2点到4点": chrono parses end as hour=4 without PM meridiem
        if (!eMeridiemCertain && (sMeridiem === 1 || sh >= 12) && eh >= 1 && eh < 12 && eh + 12 >= sh) {
          eh += 12;
        }
        endTime = formatTime(eh, em);
      } else {
        const endCalc = addMinutes(sh, sm, 60);
        endTime = formatTime(endCalc.hour, endCalc.minute);
      }
    }

    matchedFragments.push(first.text);
    remainder =
      working.slice(0, first.index) + ' ' + working.slice(first.index + first.text.length);
  }

  // Fallback/override for explicit HH:MM-HH:MM range if chrono missed end time
  if (explicitRangeMatch && !hasExplicitAllDay) {
    const [, p1, shStr, smStr, p2, ehStr, emStr] = explicitRangeMatch;
    let sh = Number(shStr);
    const sm = Number(smStr);
    let eh = Number(ehStr);
    const em = Number(emStr);

    if (p1 && /(下午|傍晚|晚上)/.test(p1) && sh >= 1 && sh <= 11) sh += 12;
    if (p2 && /(下午|傍晚|晚上)/.test(p2) && eh >= 1 && eh <= 11) eh += 12;
    else if (!p2 && sh >= 12 && eh >= 1 && eh < 12 && eh + 12 >= sh) eh += 12;

    startTime = formatTime(sh, sm);
    endTime = formatTime(eh, em);
    allDay = false;
    if (!matchedFragments.includes(explicitRangeMatch[0])) {
      matchedFragments.push(explicitRangeMatch[0]);
    }
    remainder = remainder.replace(explicitRangeMatch[0], ' ');
    // Strip any leftover relative day / time-of-day word that chrono didn't absorb before HH:MM-HH:MM
    const leftoverDay = remainder.match(/(今天|今日|明天|明日|后天|今晚|明早|明晚)/);
    if (leftoverDay) {
      if (!customDateOverride) {
        if (leftoverDay[1] === '明天' || leftoverDay[1] === '明日' || leftoverDay[1] === '明早' || leftoverDay[1] === '明晚') {
          startDateObj = addDays(referenceDate, 1);
          endDateObj = new Date(startDateObj.getTime());
        } else if (leftoverDay[1] === '后天') {
          startDateObj = addDays(referenceDate, 2);
          endDateObj = new Date(startDateObj.getTime());
        } else {
          startDateObj = new Date(referenceDate.getFullYear(), referenceDate.getMonth(), referenceDate.getDate());
          endDateObj = new Date(startDateObj.getTime());
        }
      }
      remainder = remainder.replace(leftoverDay[0], ' ');
      matchedFragments.push(leftoverDay[0]);
    }
    remainder = remainder.replace(/^\s*(上午|早上|早晨|中午|下午|傍晚|晚上)\s*/, ' ');
  }

  const title = cleanTitle(remainder) || original;
  const matchedText = matchedFragments.join(' ').trim();
  const confidence: 'high' | 'medium' | 'low' =
    matchedText.length > 0 ? (startTime || recurrence.rrule || hasExplicitAllDay ? 'high' : 'medium') : 'low';

  return {
    title,
    startDate: formatDateLocal(startDateObj),
    endDate: formatDateLocal(endDateObj),
    startTime: allDay ? '' : startTime,
    endTime: allDay ? '' : endTime,
    allDay,
    rrule: recurrence.rrule,
    matchedText,
    confidence,
  };
}

/**
 * Expands an RFC5545 RRULE string into YYYY-MM-DD occurrence dates falling inside [rangeFrom, rangeTo].
 */
export function expandRRuleInRange(
  rruleText: string,
  dtStartDate: string,
  rangeFrom: string,
  rangeTo: string
): string[] {
  if (!rruleText.trim()) return [];
  const [sy, sm, sd] = dtStartDate.split('-').map(Number);
  const [fy, fm, fd] = rangeFrom.split('-').map(Number);
  const [ty, tm, td] = rangeTo.split('-').map(Number);
  if (!sy || !sm || !sd || !fy || !fm || !fd || !ty || !tm || !td) return [];

  const dtstart = new Date(Date.UTC(sy, sm - 1, sd, 0, 0, 0));
  const fromUtc = new Date(Date.UTC(fy, fm - 1, fd, 0, 0, 0));
  const toUtc = new Date(Date.UTC(ty, tm - 1, td, 23, 59, 59));

  const normalized = rruleText.trim().replace(/^RRULE:/i, '');
  const parsed = rrulestr(`RRULE:${normalized}`, { dtstart });
  const rule = parsed instanceof RRule ? parsed : parsed;
  const occurrences = rule.between(fromUtc, toUtc, true);

  return occurrences.map((d) => {
    const y = d.getUTCFullYear();
    const m = pad2(d.getUTCMonth() + 1);
    const day = pad2(d.getUTCDate());
    return `${y}-${m}-${day}`;
  });
}
