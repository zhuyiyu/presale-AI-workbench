import React, { useCallback } from 'react';
import { renderMarkdownToHtml } from '@workbench/shared';

interface MarkdownViewProps {
  markdown: string;
  emptyText?: string;
  className?: string;
}

export function MarkdownView({
  markdown,
  emptyText = '暂无内容',
  className = '',
}: MarkdownViewProps) {
  const html = markdown.trim() ? renderMarkdownToHtml(markdown) : '';

  const handleClick = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    const btn = target?.closest('[data-md-copy-code]') as HTMLButtonElement | null;
    if (!btn) return;
    const pre = btn.closest('.md-code-wrap')?.querySelector('code');
    if (pre?.textContent && navigator.clipboard) {
      void navigator.clipboard.writeText(pre.textContent).then(() => {
        btn.textContent = '已复制';
        setTimeout(() => {
          btn.textContent = '复制';
        }, 1600);
      });
    }
  }, []);

  if (!html) {
    return <div className={`empty-state ${className}`}>{emptyText}</div>;
  }

  return (
    <div
      className={`md-body ${className}`}
      onClick={handleClick}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
