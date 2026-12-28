import React, { useEffect, useState } from 'react';

export interface AssistantJobProgressProps {
  jobId: string;
  stage: string;
  detail: string;
  round: number;
  startedAt: string;
  elapsedMs: number;
  stopping?: boolean;
  onStop?: () => void;
}

/**
 * Isolated 1-second elapsed timer for active AI jobs so the parent AssistantPanel
 * never re-renders or scrolls on every clock tick.
 */
export function AssistantJobProgress({
  jobId,
  stage,
  detail,
  round,
  startedAt,
  elapsedMs,
  stopping = false,
  onStop,
}: AssistantJobProgressProps) {
  const [nowTick, setNowTick] = useState(() => Date.now());

  useEffect(() => {
    setNowTick(Date.now());
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [jobId]);

  const parsedStart = Date.parse(startedAt);
  const elapsedFromStart = Number.isFinite(parsedStart)
    ? Math.max(0, Math.floor((nowTick - parsedStart) / 1000))
    : 0;
  const elapsedSec = Math.max(elapsedFromStart, Math.floor((elapsedMs || 0) / 1000));

  return (
    <div
      className="chat-job-progress"
      role="status"
      data-ai-job-progress="true"
      data-ai-job-stage={stage}
      data-job-id={jobId}
      data-job-stopping={stopping ? 'true' : 'false'}
    >
      <div className="chat-job-progress-main">
        <span className="chat-thinking-dot" aria-hidden="true" />
        <div className="chat-job-progress-text">
          <span className="chat-job-progress-detail">
            {stopping ? '正在停止…' : detail || '正在排队等待个人 Agent…'}
          </span>
          <span className="chat-job-progress-meta" aria-live="off">
            {round > 1 ? `第 ${round} 轮 · ` : ''}已等待 {elapsedSec} 秒
          </span>
        </div>
      </div>
      {onStop ? (
        <button
          type="button"
          className="btn btn-sm chat-job-stop"
          data-job-stop="true"
          disabled={stopping}
          onClick={onStop}
        >
          {stopping ? '正在停止…' : '停止'}
        </button>
      ) : null}
    </div>
  );
}
