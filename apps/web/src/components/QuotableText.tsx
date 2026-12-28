import React from 'react';
import type { QuoteSourceDescriptor } from '@workbench/shared';
import { quoteBodyAttrs } from '../lib/selection-quote';

export interface QuotableTextProps extends QuoteSourceDescriptor {
  as?: 'span' | 'div' | 'p'; className?: string; title?: string; children?: React.ReactNode;
}
/** 统一可引用正文登记组件：仅包裹最小正文范围并显式声明稳定元数据；隔离策略不在此声明，由内存授权项目映射裁定。 */
export function QuotableText({ as: Tag = 'span', className, title, children, ...registration }: QuotableTextProps): React.ReactElement {
  const { entityType, entityId, projectId, field, version } = registration;
  return <Tag className={className} title={title} {...quoteBodyAttrs({ entityType, entityId, projectId, field, version })}>{children}</Tag>;
}
