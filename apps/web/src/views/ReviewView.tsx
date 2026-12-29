import React, { useEffect, useMemo, useRef, useState } from 'react';
import { EffortLedgerCard } from '../components/EffortLedgerCard';
import { MarkdownView } from '../components/MarkdownView';
import { VoiceTextarea } from '../components/VoiceInput';
import { addDaysYmdLocal, apiFetch, todayYmdLocal } from '../lib/api';
import {
  REVIEW_HANDOFF_SOURCE_LABELS,
  buildReviewAiHandoff,
  probeReviewAiAvailability,
} from '../lib/review-ai-handoff';
import { useWorkbench } from '../store/useWorkbenchStore';

type ReviewMode = 'week' | 'month';

interface ReviewRange {
  startYmd: string;
  endYmd: string;
  label: string;
  docKey: string;
}

interface Bucket {
  label: string;
  done: number;
  added: number;
}

interface HealthRow {
  key: string;
  kind: 'danger' | 'warn';
  action: 'project' | 'task';
  id: string;
  title: string;
  meta: string;
}

const WEEKDAY_LABELS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

// Pure SVG fills (presentation attributes, not inline styles → CSP safe)
const FILL_DONE = '#f05a24';
const FILL_ADDED = '#2c5282';
const FILL_ZERO = '#e4e4e0';

function ymdToUtc(ymd: string): Date {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y || 1970, (m || 1) - 1, d || 1));
}

function mondayOf(ymd: string): string {
  const dow = (ymdToUtc(ymd).getUTCDay() + 6) % 7; // Monday = 0
  return addDaysYmdLocal(ymd, -dow);
}

function isoWeekDocKey(ymd: string): string {
  const date = ymdToUtc(ymd);
  const dayNum = (date.getUTCDay() + 6) % 7; // Monday = 0
  // ISO week-numbering year is determined by the Thursday of the current week.
  date.setUTCDate(date.getUTCDate() + 3 - dayNum);
  const isoYear = date.getUTCFullYear();
  const jan4 = new Date(Date.UTC(isoYear, 0, 4));
  const jan4Day = (jan4.getUTCDay() + 6) % 7;
  const week1Monday = new Date(Date.UTC(isoYear, 0, 4 - jan4Day));
  const week = Math.floor((date.getTime() - week1Monday.getTime()) / (7 * 86400000)) + 1;
  const ww = String(week).padStart(2, '0');
  return `review:week:${isoYear}-W${ww}`;
}

function daysInMonth(year: number, month1: number): number {
  return new Date(Date.UTC(year, month1, 0)).getUTCDate();
}

function computeRange(mode: ReviewMode, offset: number, today: string): ReviewRange {
  if (mode === 'week') {
    const start = addDaysYmdLocal(mondayOf(today), offset * 7);
    const end = addDaysYmdLocal(start, 6);
    return {
      startYmd: start,
      endYmd: end,
      label: `${start} ~ ${end}`,
      docKey: `review:week:${start}`,
    };
  }
  const [ty, tm] = today.split('-').map(Number);
  const idx = (ty || 1970) * 12 + ((tm || 1) - 1) + offset;
  const y = Math.floor(idx / 12);
  const m = (idx % 12) + 1;
  const mm = String(m).padStart(2, '0');
  const start = `${y}-${mm}-01`;
  const end = `${y}-${mm}-${String(daysInMonth(y, m)).padStart(2, '0')}`;
  return {
    startYmd: start,
    endYmd: end,
    label: `${y}年${m}月`,
    docKey: `review:month:${y}-${mm}`,
  };
}

function dayOf(value: string | null | undefined): string {
  return (value ?? '').slice(0, 10);
}

function shortDate(ymd: string): string {
  return ymd.length >= 10 ? ymd.slice(5, 10) : ymd;
}

function isProjectClosed(p: { status: string }): boolean {
  return p.status === 'archived' || p.status === 'done' || p.status === 'completed';
}

function daysBetween(fromYmd: string, toYmd: string): number {
  return Math.floor((ymdToUtc(toYmd).getTime() - ymdToUtc(fromYmd).getTime()) / 86400000);
}

function priorityRank(p: string): number {
  if (p === '高') return 0;
  if (p === '中') return 1;
  if (p === '低') return 2;
  return 3;
}

export function resolveReviewCopyPayload(opts: {
  reviewEditMode: boolean;
  draft: string | null;
  savedMarkdown: string;
  templateMarkdown: string;
}): { text: string; label: string } {
  const fallback = opts.savedMarkdown || opts.templateMarkdown;
  const text = opts.draft ?? fallback;
  if (opts.reviewEditMode) {
    return { text, label: '编辑中的复盘草稿' };
  }
  const hasUnsavedDraft = opts.draft !== null && opts.draft !== opts.savedMarkdown;
  return {
    text,
    label: hasUnsavedDraft ? '当前复盘草稿' : '当前复盘正文',
  };
}

async function writeTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback to execCommand below when clipboard API is blocked
    }
  }
  if (typeof document === 'undefined') return false;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.className = 'sr-only';
  document.body.appendChild(textarea);
  textarea.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

export function ReviewView() {
  const {
    projects,
    tasks,
    settings,
    globalModal,
    setActiveView,
    locateEntity,
    reviewEditMode,
    setReviewEditMode,
    runAction,
    showToast,
    actor,
    refreshAiStatus,
    setAssistantOpen,
    setAssistantDraftPrefill,
    setFocusedEntity,
    reviewLocateTarget,
    consumeReviewLocateTarget,
  } = useWorkbench();
  const today = todayYmdLocal();

  const [mode, setMode] = useState<ReviewMode>('week');
  const [offset, setOffset] = useState(0);
  const [locateHighlightNonce, setLocateHighlightNonce] = useState<number | null>(null);
  const locateHighlight = locateHighlightNonce !== null;
  const consumedLocateNonceRef = useRef<number | null>(null);
  const [savedMarkdown, setSavedMarkdown] = useState('');
  const [draft, setDraft] = useState<string | null>(null);
  const [docVersion, setDocVersion] = useState(0);
  const [generating, setGenerating] = useState(false);
  const [handoffNotice, setHandoffNotice] = useState<{
    tone: 'success' | 'error';
    message: string;
  } | null>(null);
  const handoffSeqRef = useRef(0);

  const range = useMemo(() => computeRange(mode, offset, today), [mode, offset, today]);
  const latestKeyRef = useRef(range.docKey);
  latestKeyRef.current = range.docKey;
  const periodWord = mode === 'week' ? '周' : '月';

  useEffect(() => {
    if (!reviewLocateTarget || consumedLocateNonceRef.current === reviewLocateTarget.nonce) return;
    consumedLocateNonceRef.current = reviewLocateTarget.nonce;
    if (reviewLocateTarget.mode === 'week' && reviewLocateTarget.dateYmd) {
      setMode('week');
      setOffset(Math.round(daysBetween(mondayOf(today), reviewLocateTarget.dateYmd) / 7));
    } else if (reviewLocateTarget.mode === 'month' && reviewLocateTarget.dateYmd) {
      const [y, m] = reviewLocateTarget.dateYmd.split('-').map(Number);
      const [ty, tm] = today.split('-').map(Number);
      setMode('month');
      setOffset((y || 1970) * 12 + (m || 1) - ((ty || 1970) * 12 + (tm || 1)));
    }
    setLocateHighlightNonce(reviewLocateTarget.nonce);
    consumeReviewLocateTarget(reviewLocateTarget.nonce);
  }, [reviewLocateTarget, today, consumeReviewLocateTarget]);

  useEffect(() => {
    if (locateHighlightNonce === null) return;
    const scrollTimer = window.setTimeout(() => {
      document.querySelector('.review-period-nav')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }, 80);
    const clearTimer = window.setTimeout(() => setLocateHighlightNonce(null), 2400);
    return () => {
      window.clearTimeout(scrollTimer);
      window.clearTimeout(clearTimer);
    };
  }, [locateHighlightNonce]);

  const reminders = (settings.reminders as Record<string, unknown> | undefined) ?? {};
  const staleDays = Number(reminders.staleDays ?? 7);

  // The Topbar「下班总结」modal is owned by TodayView: hand it over cleanly.
  useEffect(() => {
    if (globalModal === 'eod_summary') {
      setActiveView('today');
    }
  }, [globalModal, setActiveView]);

  // Load persisted review doc; always reset edit mode on period / mode change and on leaving the view.
  useEffect(() => {
    setReviewEditMode(false);
    setDraft(null);
    setSavedMarkdown('');
    setDocVersion(0);
    setHandoffNotice(null);
    let active = true;
    void (async () => {
      try {
        const res = await apiFetch<{ version: number; markdown: string }>(
          `/api/documents?projectId=${encodeURIComponent(range.docKey)}`
        );
        if (!active) return;
        if (!res.markdown && mode === 'week') {
          // Step 2 fallback compatibility: read legacy ISO week key review:week:YYYY-Www
          const legacyKey = isoWeekDocKey(range.startYmd);
          const legacy = await apiFetch<{ version: number; markdown: string }>(
            `/api/documents?projectId=${encodeURIComponent(legacyKey)}`
          ).catch(() => null);
          if (!active) return;
          if (legacy?.markdown) {
            // Keep docVersion at 0 so saving creates a fresh version under the canonical key.
            setDocVersion(0);
            setSavedMarkdown(legacy.markdown);
            return;
          }
        }
        setDocVersion(res.version ?? 0);
        setSavedMarkdown(res.markdown ?? '');
      } catch {
        // ignore: falls back to statistical template
      }
    })();
    return () => {
      active = false;
      handoffSeqRef.current += 1;
      setReviewEditMode(false);
    };
  }, [range.docKey, range.startYmd, mode, setReviewEditMode]);

  // ---- Metrics ----
  const inRange = (ymd: string) => ymd >= range.startYmd && ymd <= range.endYmd;
  const doneTasks = useMemo(
    () => tasks.filter((t) => t.status === 'done' && inRange(dayOf(t.completed_at || t.updated_at))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tasks, range.startYmd, range.endYmd]
  );
  const addedTasks = useMemo(
    () => tasks.filter((t) => inRange(dayOf(t.created_at))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tasks, range.startYmd, range.endYmd]
  );
  const openTasks = tasks.filter((t) => t.status !== 'done' && t.status !== 'cancelled');
  const activeProjects = projects.filter((p) => !isProjectClosed(p));
  const waitingCount = tasks.filter((t) => t.status === 'waiting').length;

  const isolatedIds = useMemo(
    () => new Set(projects.filter((p) => p.ai_scope_policy === 'isolated').map((p) => p.id)),
    [projects]
  );

  const healthData = useMemo(() => {
    const rows: HealthRow[] = [];
    for (const p of projects) {
      if (!p || isProjectClosed(p) || isolatedIds.has(p.id)) continue;
      const updated = dayOf(p.updated_at || p.created_at);
      const idle = updated ? daysBetween(updated, today) : 0;
      if (updated && idle > staleDays) {
        rows.push({
          key: `project:${p.id}`,
          kind: 'warn',
          action: 'project',
          id: p.id,
          title: p.name || '未命名项目',
          meta: `停滞 ${idle} 天`,
        });
      } else if (p.due_date && p.due_date < today) {
        rows.push({
          key: `project:${p.id}`,
          kind: 'danger',
          action: 'project',
          id: p.id,
          title: p.name || '未命名项目',
          meta: `项目逾期 ${shortDate(p.due_date)}`,
        });
      }
    }
    const overdueTasks = tasks
      .filter(
        (t) =>
          t &&
          t.status !== 'done' &&
          t.status !== 'cancelled' &&
          !(t.project_id && isolatedIds.has(t.project_id)) &&
          Boolean(t.due_date) &&
          t.due_date < today
      )
      .sort((a, b) => {
        if (a.due_date !== b.due_date) return a.due_date < b.due_date ? -1 : 1;
        if (priorityRank(a.priority) !== priorityRank(b.priority)) {
          return priorityRank(a.priority) - priorityRank(b.priority);
        }
        return String(a.created_at || '').localeCompare(String(b.created_at || ''));
      });
    for (const t of overdueTasks.slice(0, 6)) {
      const diff = daysBetween(t.due_date, today);
      rows.push({
        key: `task:${t.id}`,
        kind: 'danger',
        action: 'task',
        id: t.id,
        title: t.title || '未命名任务',
        meta: diff === 1 ? '逾期 昨天' : `逾期 ${shortDate(t.due_date)}`,
      });
    }
    return {
      rows: rows.slice(0, 8),
      totalAlerts: rows.length,
      skippedPrivate: isolatedIds.size,
    };
  }, [projects, tasks, today, staleDays, isolatedIds]);

  // ---- Dual bar chart buckets (V2.5 cadence) ----
  const buckets = useMemo<Bucket[]>(() => {
    if (mode === 'week') {
      return WEEKDAY_LABELS.map((label, i) => {
        const ymd = addDaysYmdLocal(range.startYmd, i);
        return {
          label: ymd === today ? '今天' : label,
          done: doneTasks.filter((t) => dayOf(t.completed_at || t.updated_at) === ymd).length,
          added: addedTasks.filter((t) => dayOf(t.created_at) === ymd).length,
        };
      });
    }
    const [y, m] = range.startYmd.split('-').map(Number);
    const total = daysInMonth(y || 1970, m || 1);
    const weeks = Math.ceil(Math.max(28, total) / 7);
    const out: Bucket[] = Array.from({ length: weeks }, (_, i) => ({
      label: `第${i + 1}周`,
      done: 0,
      added: 0,
    }));
    const bucketIdx = (ymd: string) =>
      Math.min(weeks - 1, Math.floor((Number(ymd.slice(8, 10)) - 1) / 7));
    for (const t of doneTasks) out[bucketIdx(dayOf(t.completed_at || t.updated_at))]!.done += 1;
    for (const t of addedTasks) out[bucketIdx(dayOf(t.created_at))]!.added += 1;
    return out;
  }, [mode, range.startYmd, doneTasks, addedTasks, today]);

  const chart = useMemo(() => {
    const w = 520;
    const h = 158;
    const padL = 30;
    const padR = 14;
    const padT = 16;
    const padB = 28;
    const innerW = w - padL - padR;
    const innerH = h - padT - padB;
    const rawMax = buckets.reduce((m, b) => Math.max(m, b.done, b.added), 0);
    const maxVal = rawMax <= 4 ? 4 : rawMax <= 10 ? 10 : Math.ceil(rawMax / 5) * 5;
    const step = innerW / Math.max(1, buckets.length);
    const barW = Math.min(20, Math.max(10, step * 0.3));
    const bars = buckets.map((b, idx) => {
      const cx = padL + step * idx + step / 2;
      const hDone = b.done > 0 ? Math.max(4, Math.round((b.done / maxVal) * innerH)) : 2;
      const hAdded = b.added > 0 ? Math.max(4, Math.round((b.added / maxVal) * innerH)) : 2;
      return {
        ...b,
        cx,
        hDone,
        hAdded,
        yDone: padT + innerH - hDone,
        yAdded: padT + innerH - hAdded,
      };
    });
    const gridLines = [0, 0.5, 1].map((ratio) => ({
      ratio,
      y: Math.round(padT + innerH * (1 - ratio)),
      val: Math.round(maxVal * ratio),
    }));
    return { w, h, padL, padR, innerH, barW, bars, gridLines };
  }, [buckets]);

  // ---- Statistical template (used when no saved doc / as AI fallback) ----
  const templateMarkdown = useMemo(() => {
    const projectName = (id: string | null) => projects.find((p) => p.id === id)?.name ?? '';
    const lines: string[] = [];
    lines.push(`# ${periodWord}报复盘（${range.startYmd} ~ ${range.endYmd}）`, '');
    lines.push(`## 一、本${periodWord}完成事项`, '');
    if (doneTasks.length === 0) lines.push('- 本期暂无已完成任务记录。');
    for (const t of doneTasks.slice(0, 20)) {
      const pn = projectName(t.project_id);
      lines.push(`- [x] ${t.title}${pn ? `（${pn}）` : ''} · ${dayOf(t.completed_at || t.updated_at)}`);
    }
    lines.push('', '## 二、项目进展', '');
    if (activeProjects.length === 0) lines.push('- 暂无活跃项目。');
    for (const p of activeProjects.slice(0, 12)) {
      lines.push(
        `- **${p.name}**【${p.stage || '未设阶段'}】：${p.progress_summary || '暂无进展记录'}${
          p.next_step ? `；下一步：${p.next_step}` : ''
        }`
      );
    }
    lines.push('', '## 三、遗留任务', '');
    const leftovers = openTasks.slice(0, 12);
    if (leftovers.length === 0) lines.push('- 暂无遗留任务。');
    for (const t of leftovers) {
      lines.push(`- [ ] ${t.title}${t.due_date ? ` · 截止 ${t.due_date.slice(0, 10)}` : ''}`);
    }
    lines.push('', '## 四、风险与健康告警', '');
    if (healthData.rows.length === 0) lines.push('- 当前无项目健康告警。');
    for (const a of healthData.rows.slice(0, 10)) {
      lines.push(`- ${a.title}：${a.meta}`);
    }
    return lines.join('\n');
  }, [periodWord, range.startYmd, range.endYmd, doneTasks, activeProjects, openTasks, healthData, projects]);

  const content = draft ?? (savedMarkdown || templateMarkdown);
  const dirty = draft !== null && draft !== savedMarkdown;

  const switchMode = (next: ReviewMode) => {
    if (next === mode) return;
    setMode(next);
    setOffset(0);
  };

  const handleGenerate = async () => {
    setGenerating(true);
    try {
      const res = await apiFetch<{
        markdown?: string;
        draft?: string;
        source?: string;
        ai?: boolean;
        aiUsed?: boolean;
        usedAi?: boolean;
        fallback?: boolean;
      }>('/api/workspace/review-generate', {
        method: 'POST',
        body: {
          mode: mode === 'week' ? 'weekly' : 'monthly',
          startYmd: range.startYmd,
          endYmd: range.endYmd,
        },
      });
      const text = res.markdown ?? res.draft ?? '';
      if (!text) throw new Error('生成结果为空');
      setDraft(text);
      setReviewEditMode(false);
      const usedAi =
        res.ai === true || res.aiUsed === true || res.usedAi === true || res.source === 'ai';
      showToast(
        usedAi
          ? 'AI 已生成复盘草稿，确认后请点击「保存复盘」'
          : '助手暂不可用，已按统计模板生成草稿（未使用 AI），确认后请保存'
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : '生成复盘草稿失败', 'error');
    } finally {
      setGenerating(false);
    }
  };

  const handleHandoffToAi = async () => {
    const handoff = buildReviewAiHandoff({
      mode,
      periodKey: range.docKey,
      periodLabel: range.label,
      startYmd: range.startYmd,
      endYmd: range.endYmd,
      liveEditorText: reviewEditMode ? (draft ?? content) : null,
      draftCache: reviewEditMode ? null : draft,
      savedMarkdown,
      generatedMarkdown: templateMarkdown,
    });
    if (!handoff.ok) {
      setHandoffNotice({ tone: 'error', message: handoff.message });
      showToast(handoff.message, 'error');
      return;
    }
    const reqSeq = ++handoffSeqRef.current, reqKey = range.docKey;
    const isCurrent = () => handoffSeqRef.current === reqSeq && latestKeyRef.current === reqKey;
    const fetchModels = (signal: AbortSignal) => apiFetch<{ online?: boolean; canChat?: boolean }>('/api/ai/models', { signal });
    const probed = await probeReviewAiAvailability(fetchModels, {
      chatAllowed: actor?.aiPolicy?.chat !== false, timeoutMs: 3500, isCurrent,
    });
    if (probed.stale || !isCurrent()) return;
    void refreshAiStatus();
    if (!probed.available) {
      setHandoffNotice({ tone: 'error', message: probed.message });
      showToast(probed.message, 'error');
      return;
    }
    setAssistantDraftPrefill(handoff.prompt);
    setFocusedEntity({ type: 'review', id: range.docKey });
    setAssistantOpen(true);
    const notice = `已将${REVIEW_HANDOFF_SOURCE_LABELS[handoff.source]}填入右侧助手草稿，可补充问题后发送；当前复盘内容未改动。`;
    setHandoffNotice({ tone: 'success', message: notice });
    showToast('已填入右侧助手草稿，可补充问题后发送');
  };

  const handleCopy = async () => {
    const payload = resolveReviewCopyPayload({
      reviewEditMode,
      draft,
      savedMarkdown,
      templateMarkdown,
    });
    if (!payload.text.trim()) {
      showToast('暂无可复制内容');
      return;
    }
    const ok = await writeTextToClipboard(payload.text);
    if (ok) {
      showToast(`已复制${payload.label}`);
    } else {
      showToast('复制失败，请手动选中复制', 'error');
    }
  };

  const handleSave = async () => {
    const res = await runAction<{ document: { version: number } }>(
      'doc.save',
      { projectId: range.docKey, markdown: content, baseVersion: docVersion },
      { toastMessage: '复盘已保存' }
    );
    setDocVersion(res.data.document.version);
    setSavedMarkdown(content);
    setDraft(null);
    setReviewEditMode(false);
  };

  return (
    <div className="review-page section-stack">
      {/* Top bar: mode switch + period navigation */}
      <div className="review-topbar toolbar">
        <div className="segmented" role="tablist" aria-label="复盘周期">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'week'}
            className={`seg-btn${mode === 'week' ? ' active' : ''}`}
            onClick={() => switchMode('week')}
          >
            每周复盘
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'month'}
            className={`seg-btn${mode === 'month' ? ' active' : ''}`}
            onClick={() => switchMode('month')}
          >
            每月分析
          </button>
        </div>
        <div className={`review-period-nav toolbar-group${locateHighlight ? ' pulse-highlight' : ''}`} data-review-locate={locateHighlight ? 'true' : undefined}>
          <button type="button" className="btn small ghost" onClick={() => setOffset((o) => o - 1)}>
            ← 上一{periodWord}
          </button>
          <span className="period-label mono">{range.label}</span>
          <button type="button" className="btn small ghost" onClick={() => setOffset((o) => o + 1)}>
            下一{periodWord} →
          </button>
          {offset !== 0 ? (
            <button type="button" className="btn small ghost" onClick={() => setOffset(0)}>
              回到当前
            </button>
          ) : null}
        </div>
      </div>
      {locateHighlight ? (
        <div className="muted small" role="status" data-review-locate-status="true">
          已定位复盘周期：{range.label} · {mode === 'week' ? '每周复盘' : '每月分析'}
        </div>
      ) : null}

      {/* 4 KPI stat cards */}
      <div className="review-stats-grid stats-row">
        <div className="stat-card review-stat-card warn">
          <div className="stat-value">{doneTasks.length}</div>
          <div className="stat-label">{mode === 'week' ? '本周完成任务' : '本月完成任务'}</div>
        </div>
        <div className="stat-card review-stat-card info">
          <div className="stat-value">{addedTasks.length}</div>
          <div className="stat-label">{mode === 'week' ? '本周新增任务' : '本月新增任务'}</div>
        </div>
        <div className={`stat-card review-stat-card${waitingCount ? ' amber' : ''}`}>
          <div className="stat-value">{waitingCount}</div>
          <div className="stat-label">当前等待阻塞项</div>
        </div>
        <div className={`stat-card review-stat-card${healthData.totalAlerts ? ' danger' : ''}`}>
          <div className="stat-value">{healthData.totalAlerts}</div>
          <div className="stat-label">待处理健康告警</div>
        </div>
      </div>

      {/* Cadence chart + health list */}
      <div className="review-charts-grid chart-row">
        <section className="card card-pad review-panel">
          <div className="card-head">
            <h2>完成与新增节奏</h2>
            <div className="review-legend toolbar-group">
              <span className="review-legend-item">
                <i className="review-swatch is-done legend-dot review-bar-done" aria-hidden="true" />
                完成
              </span>
              <span className="review-legend-item">
                <i className="review-swatch is-added legend-dot review-bar-added" aria-hidden="true" />
                新增
              </span>
            </div>
          </div>
          <div className="review-chart-box">
            <svg
              className="review-chart-svg chart-svg-bars"
              viewBox={`0 0 ${chart.w} ${chart.h}`}
              role="img"
              aria-label="任务完成与新增节奏柱状图"
            >
              {chart.gridLines.map((g) => (
                <g key={g.ratio}>
                  <line
                    x1={chart.padL}
                    y1={g.y}
                    x2={chart.w - chart.padR}
                    y2={g.y}
                    className="review-chart-grid chart-grid-line"
                  />
                  <text
                    x={chart.padL - 7}
                    y={g.y + 3.5}
                    textAnchor="end"
                    className="review-chart-axis chart-axis-text"
                  >
                    {g.val}
                  </text>
                </g>
              ))}
              {chart.bars.map((b) => (
                <g key={b.label}>
                  <rect
                    x={(b.cx - chart.barW - 2.5).toFixed(1)}
                    y={b.yDone}
                    width={chart.barW.toFixed(1)}
                    height={b.hDone}
                    rx="2"
                    fill={b.done > 0 ? FILL_DONE : FILL_ZERO}
                    className={`review-bar-done${b.done === 0 ? ' is-zero' : ''}`}
                  >
                    <title>{`${b.label} 完成 ${b.done} 项`}</title>
                  </rect>
                  <rect
                    x={(b.cx + 2.5).toFixed(1)}
                    y={b.yAdded}
                    width={chart.barW.toFixed(1)}
                    height={b.hAdded}
                    rx="2"
                    fill={b.added > 0 ? FILL_ADDED : FILL_ZERO}
                    className={`review-bar-added${b.added === 0 ? ' is-zero' : ''}`}
                  >
                    <title>{`${b.label} 新增 ${b.added} 项`}</title>
                  </rect>
                  <text
                    x={b.cx.toFixed(1)}
                    y={chart.h - 7}
                    textAnchor="middle"
                    className="review-chart-label chart-axis-text"
                  >
                    {b.label}
                  </text>
                </g>
              ))}
            </svg>
          </div>
        </section>

        <section className="card card-pad review-panel">
          <div className="card-head">
            <h2>项目健康排查</h2>
            <span className="muted small">
              {healthData.skippedPrivate ? '已跳过隐私隔离项目' : '实时状态快照'}
            </span>
          </div>
          <div className="review-health-list health-list">
            {healthData.rows.length === 0 ? (
              <div className="section-empty">暂无停滞或逾期项目</div>
            ) : (
              healthData.rows.map((r) => (
                <div
                  key={r.key}
                  className="review-health-row health-row clickable-title"
                  role="button"
                  tabIndex={0}
                  onClick={() => locateEntity(r.action === 'project' ? 'project' : 'task', r.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      locateEntity(r.action === 'project' ? 'project' : 'task', r.id);
                    }
                  }}
                >
                  <span
                    className={`health-dot ${r.kind === 'danger' ? 'is-danger' : 'is-warn'}`}
                    aria-hidden="true"
                  />
                  <span className="review-health-title task-body">{r.title}</span>
                  <span className="review-health-meta mono muted small">{r.meta}</span>
                </div>
              ))
            )}
          </div>
        </section>
      </div>

      {/* Markdown review draft */}
      <section className="card card-pad review-draft-card">
        <div className="card-head">
          <div className="card-head-left">
            <h2>{mode === 'week' ? '本周复盘正文' : '本月复盘正文'}</h2>
            <span className="muted small tabular-nums">
              {savedMarkdown ? `已保存 v${docVersion}` : '按实时数据预览'}
              {dirty ? ' · 有未保存修改' : ''}
            </span>
          </div>
          <div className="review-draft-actions toolbar-group">
            <button
              type="button"
              className="btn small ghost"
              disabled={generating}
              onClick={() => void handleGenerate()}
            >
              {generating ? '生成中…' : '刷新复盘'}
            </button>
            <button
              type="button"
              className="btn small ghost review-ai-handoff-btn"
              data-action="review-ai-handoff"
              title="把当前复盘草稿引用到右侧助手（不会自动发送）"
              onClick={() => void handleHandoffToAi()}
            >
              交给 AI
            </button>
            {reviewEditMode ? (
              <button type="button" className="btn small ghost" onClick={() => setReviewEditMode(false)}>
                返回预览
              </button>
            ) : (
              <button
                type="button"
                className="btn small ghost"
                onClick={() => {
                  setDraft(content);
                  setReviewEditMode(true);
                }}
              >
                编辑
              </button>
            )}
            <button
              type="button"
              className="btn small ghost review-copy-btn"
              data-action="review-copy"
              title={reviewEditMode ? '复制当前编辑中的复盘草稿' : '复制当前复盘正文'}
              onClick={() => void handleCopy()}
            >
              复制
            </button>
            <button type="button" className="btn small primary" onClick={() => void handleSave()}>
              保存复盘
            </button>
          </div>
        </div>

        {reviewEditMode ? (
          <VoiceTextarea
            className="review-editor"
            rows={11}
            value={draft ?? content}
            onChange={(nextVal) => setDraft(nextVal)}
            placeholder="在这里修改复盘内容…"
            spellCheck={false}
            aria-label="复盘正文编辑"
          />
        ) : (
          <MarkdownView
            markdown={content}
            className="review-md-preview"
            emptyText="暂无复盘内容"
          />
        )}
        <div className="review-draft-foot muted small">
          内容取自本地记录，未记工时不推测占比。
        </div>
        {handoffNotice ? (
          <div
            className="review-draft-foot muted small"
            role="status"
            aria-live="polite"
            data-review-ai-status={handoffNotice.tone}
          >
            {handoffNotice.message}
          </div>
        ) : null}
      </section>

      {/* M7: Zero-timer Effort Ledger */}
      <EffortLedgerCard period={mode} date={range.startYmd} />
    </div>
  );
}
