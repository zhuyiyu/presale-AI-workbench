/**
 * Synthetic legacy connectors fixture for isolated tests.
 * Implements the minimal syncOnce(db, cfg) contract used by the state projection:
 * - calendar: parses VEVENT blocks (or adapter.listEvents), dedupes by id, reports counts
 * - siyuan: reports sanitized failure details or adapter-provided success counts
 */

function parseIcsEvents(icalText) {
  const events = [];
  const text = typeof icalText === 'string' ? icalText : '';
  const blocks = text.split('BEGIN:VEVENT').slice(1);
  for (const block of blocks) {
    const body = block.split('END:VEVENT')[0] ?? '';
    const field = (name) => {
      const match = new RegExp(`^${name}[^:\\r\\n]*:(.+)$`, 'm').exec(body);
      return match && match[1] ? match[1].trim() : '';
    };
    const uid = field('UID');
    if (!uid) continue;
    const dtStart = field('DTSTART');
    const dtEnd = field('DTEND');
    const dateMatch = /^(\d{4})(\d{2})(\d{2})/.exec(dtStart);
    const date = dateMatch
      ? `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}`
      : new Date().toISOString().slice(0, 10);
    const startMatch = /T(\d{2})(\d{2})/.exec(dtStart);
    const endMatch = /T(\d{2})(\d{2})/.exec(dtEnd);
    const start = startMatch ? `${startMatch[1]}:${startMatch[2]}` : '';
    const end = endMatch ? `${endMatch[1]}:${endMatch[2]}` : '';
    events.push({
      id: `ext_ical_${uid}`,
      uid,
      projectId: '',
      title: field('SUMMARY') || '未命名日程',
      date,
      endDate: date,
      start: start || date,
      end: end || date,
      allDay: !start,
      note: field('DESCRIPTION'),
      readOnly: true,
    });
  }
  return events;
}

export async function syncOnce(db, cfg = {}) {
  const row = db.prepare('SELECT revision, data FROM app_state WHERE id = 1').get();
  const state = row
    ? JSON.parse(row.data)
    : { revision: 0, projects: [], tasks: [], events: [], notes: [], inbox: [], settings: {} };
  if (!Array.isArray(state.events)) state.events = [];
  const result = {};

  if (cfg.calendar && cfg.calendar.enabled) {
    const adapter = cfg.calendar.adapter;
    if (adapter && adapter.fail) {
      throw new Error(`synthetic calendar adapter failure: ${adapter.message || 'disabled'}`);
    }
    const source = cfg.calendar.source === 'feishu' ? 'feishu' : 'ical';
    let incoming;
    if (adapter && typeof adapter.listEvents === 'function') {
      incoming = await adapter.listEvents({ source });
    } else {
      incoming = parseIcsEvents(cfg.calendar.icalText);
    }
    const existingIds = new Set(state.events.map((e) => e && e.id).filter(Boolean));
    let imported = 0;
    let deduped = 0;
    for (const item of Array.isArray(incoming) ? incoming : []) {
      if (!item || typeof item !== 'object') continue;
      const id = item.id || `ext_${source}_${item.uid || ''}`;
      if (!id || existingIds.has(id)) {
        if (id) deduped += 1;
        continue;
      }
      existingIds.add(id);
      state.events.push({
        id,
        projectId: item.projectId || '',
        title: item.title || '未命名日程',
        date: item.date || item.startDate || '',
        endDate: item.endDate || item.date || item.startDate || '',
        start: item.start || item.startTime || item.date || '',
        end: item.end || item.endTime || item.date || '',
        allDay: Boolean(item.allDay),
        note: item.note || '',
        source,
        readOnly: true,
      });
      imported += 1;
    }
    result.calendar = { imported, deduped, errors: 0, error: null };
  }

  if (cfg.siyuan && cfg.siyuan.enabled) {
    const adapter = cfg.siyuan.adapter;
    if (adapter && adapter.fail) {
      const tokenPart = cfg.siyuan.token ? `token=${cfg.siyuan.token}` : 'token=missing';
      result.siyuan = {
        enabled: true,
        error: `synthetic siyuan failure ${tokenPart} at /opt/example/private/siyuan.json`,
      };
    } else if (adapter && typeof adapter.sync === 'function') {
      const adapterResult = await adapter.sync(cfg.siyuan);
      result.siyuan = { enabled: true, ...(adapterResult || {}) };
    } else {
      result.siyuan = {
        enabled: true,
        documents: { created: 0, pushed: 0, pulled: 0, errors: 0, conflicts: 0 },
        notes: { created: 0, pushed: 0, pulled: 0, errors: 0, conflicts: 0 },
        pendingRetries: 0,
        error: null,
      };
    }
  }

  state.revision = (Number(state.revision) || 0) + 1;
  const serialized = JSON.stringify(state);
  if (row) {
    db.prepare('UPDATE app_state SET revision = ?, data = ? WHERE id = 1').run(state.revision, serialized);
  } else {
    db.prepare('INSERT INTO app_state (id, revision, data) VALUES (1, ?, ?)').run(state.revision, serialized);
  }
  return result;
}
