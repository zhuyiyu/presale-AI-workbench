import React, { useEffect, useState } from 'react';
import type { EffortLedger } from '@workbench/shared';
import { apiFetch } from '../lib/api';
import { useWorkbench } from '../store/useWorkbenchStore';

interface EffortLedgerCardProps {
  period: 'week' | 'month';
  date: string;
}

export function EffortLedgerCard({ period, date }: EffortLedgerCardProps) {
  const { showToast } = useWorkbench();
  const [ledger, setLedger] = useState<EffortLedger | null>(null);
  const [loading, setLoading] = useState(true);
  const [advice, setAdvice] = useState<string[]>([]);
  const [adviceLoading, setAdviceLoading] = useState(false);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setAdvice([]);
    void apiFetch<{ ok: true; ledger: EffortLedger }>(
      `/api/review/effort-ledger?period=${period}&date=${encodeURIComponent(date)}`
    )
      .then((res) => {
        if (active) setLedger(res.ledger);
      })
      .catch(() => {
        if (active) setLedger(null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [date, period]);

  const handleGenerateAdvice = async () => {
    if (adviceLoading) return;
    setAdviceLoading(true);
    try {
      const res = await apiFetch<{ ok: true; advice: string[] }>('/api/review/effort-ledger/advice', {
        method: 'POST',
        body: { period, date },
      });
      setAdvice(res.advice ?? []);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '生成排期建议失败', 'error');
    } finally {
      setAdviceLoading(false);
    }
  };

  return (
    <section className="card card-pad v31-ledger-card" aria-label="免打卡精力去向账本">
      <div className="card-head">
        <div>
          <h2>精力去向账本（免打卡自动归因）</h2>
          <p className="muted small">
            汇总日程与任务记录，不含隐私隔离项目
          </p>
        </div>
        <button
          type="button"
          className="btn btn-sm"
          disabled={adviceLoading || loading || !ledger}
          onClick={() => void handleGenerateAdvice()}
        >
          {adviceLoading ? '分析中…' : '生成排期优化建议'}
        </button>
      </div>

      {loading ? (
        <div className="muted small">正在核算本周期精力分布…</div>
      ) : !ledger ? (
        <div className="muted small">暂无精力账本数据。</div>
      ) : (
        <>
          <div className="v31-ledger-kpis">
            <div className="v31-ledger-kpi">
              <div className="v31-ledger-kpi-label">总投入工时</div>
              <div className="v31-ledger-kpi-val">{ledger.totalHours} h</div>
            </div>
            <div className="v31-ledger-kpi">
              <div className="v31-ledger-kpi-label">计划内 / 临时救火</div>
              <div className="v31-ledger-kpi-val">
                {ledger.plannedVsFirefighting.plannedPct}% / {ledger.plannedVsFirefighting.firefightingPct}%
              </div>
            </div>
            <div className="v31-ledger-kpi">
              <div className="v31-ledger-kpi-label">日均会议数</div>
              <div className="v31-ledger-kpi-val">{ledger.fragmentation.avgDailyMeetings} 场</div>
            </div>
            <div className="v31-ledger-kpi">
              <div className="v31-ledger-kpi-label">日均 ≥90m 专注块</div>
              <div className="v31-ledger-kpi-val">{ledger.fragmentation.avgDailyDeepBlocks} 个</div>
            </div>
          </div>

          <div className="v31-ledger-bars">
            {ledger.projectShares.length === 0 ? (
              <div className="muted small">本周期暂无时间记录</div>
            ) : (
              ledger.projectShares.slice(0, 6).map((share, idx) => {
                const widthPct = Math.max(2, Math.min(100, share.sharePct));
                return (
                  <div key={share.projectId ?? 'unassigned'} className="v31-ledger-bar-row">
                    <div className="v31-ledger-bar-meta">
                      <span>{share.projectName}</span>
                      <span className="tabular-nums">
                        {share.hours} h（{share.sharePct}%）
                      </span>
                    </div>
                    <svg
                      className="v31-ledger-svg-bar"
                      viewBox="0 0 100 8"
                      preserveAspectRatio="none"
                      aria-hidden="true"
                    >
                      <rect className="v31-ledger-track" x="0" y="0" width="100" height="8" rx="3" />
                      <rect
                        className={`v31-ledger-fill ${idx === 0 ? 'is-top' : ''}`}
                        x="0"
                        y="0"
                        width={widthPct}
                        height="8"
                        rx="3"
                      />
                    </svg>
                  </div>
                );
              })
            )}
          </div>

          <div className="v31-ledger-disclaimer">{ledger.estimationDisclaimer}</div>

          {advice.length > 0 ? (
            <ol className="v31-advice-list">
              {advice.map((tip, idx) => (
                <li key={idx}>{tip}</li>
              ))}
            </ol>
          ) : null}
        </>
      )}
    </section>
  );
}
