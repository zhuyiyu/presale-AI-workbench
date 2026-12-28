import type { DatabaseSync } from 'node:sqlite';
import {
  type ActionVia,
  type Actor,
  type ChangeBatchEntry,
  type Permission,
  type ProjectRole,
  type ResourceContext,
} from '@workbench/shared';
import type { LocalAgentBridge } from '../ai/local-agent-bridge.js';
import type { RelayBridge } from '../ai/relay-bridge.js';
import type { WorkbenchEdition } from '../auth/middleware.js';
import {
  defaultPolicyEvaluator,
  type PolicyEvaluator,
} from '../extensions/contracts.js';
import {
  DomainError,
  getProjectAudienceUserIds,
  getProjectMemberRole,
  type DbProjectRow,
} from '../db/repositories.js';

export interface ActionExecutionContext {
  db: DatabaseSync;
  actor: Actor;
  via: ActionVia;
  trustedSource?: Record<string,unknown>;
  ts: string;
  baseVersion?: number;
  edition?: WorkbenchEdition;
  policyEvaluator?: PolicyEvaluator;
  localAgentBridge?: LocalAgentBridge;
  relayBridge?: RelayBridge;
  assertCan: (permission: Permission, resourceContext?: ResourceContext) => void;
  dispatchSubAction?: (
    actionName: string,
    payload: Record<string, unknown>,
    baseVersion?: number
  ) => ActionExecutionOutput;
}

export interface ActionExecutionOutput {
  data: Record<string, unknown>;
  entityType: ChangeBatchEntry['entityType'];
  entityId: string;
  projectId: string | null;
  summaryZh: string;
  entries: ChangeBatchEntry[];
  recipients: string[];
  recordChangeBatch?: boolean;
  onCommit?: () => void;
}

export type ActionHandler = (
  ctx: ActionExecutionContext,
  payload: Record<string, unknown>
) => ActionExecutionOutput;

export function toPlainRow<T extends Record<string, unknown>>(row: T): T {
  return { ...row };
}

export function resolveProjectContext(
  db: DatabaseSync,
  actor: Actor,
  projectId: string | null | undefined
): { project: DbProjectRow | null; memberRole: ProjectRole | null } {
  if (!projectId) return { project: null, memberRole: null };
  const project = db
    .prepare('SELECT * FROM projects WHERE id = ?')
    .get(projectId) as DbProjectRow | undefined;
  if (!project) return { project: null, memberRole: null };
  const memberRole = getProjectMemberRole(db, project.id, actor.userId);
  return { project, memberRole };
}

export function assertMove(ctx:ActionExecutionContext, owner:string, from:string|null, to:string|null|undefined) {
  if(to===undefined || to===from) return;
  if(owner!==ctx.actor.userId) throw new DomainError(403,'forbidden','仅所有者可移动记录');
  if(to!==null){
    const {project}=resolveProjectContext(ctx.db,ctx.actor,to);
    if(!project || project.owner_id!==owner) throw new DomainError(403,'forbidden','不能移入其他账号的项目');
  }
}

export function assertCan(
  actor: Actor,
  perm: Permission,
  ctx?: ResourceContext,
  policyEvaluator?: PolicyEvaluator
): void {
  const evaluator = policyEvaluator ?? defaultPolicyEvaluator;
  if (!evaluator.can(actor, perm, ctx)) {
    throw new DomainError(403, 'forbidden', '当前账号无权执行此操作');
  }
}

export function assertVersion(
  expected: number | undefined,
  actual: number,
  label: string
): void {
  if (expected !== undefined && expected !== actual) {
    throw new DomainError(
      409,
      'version_conflict',
      '数据已被更新，请刷新后重试',
      { label, expected, actual }
    );
  }
}

export function projectRecipients(
  db: DatabaseSync,
  ownerId: string,
  projectId: string | null
): string[] {
  if (!projectId) return [ownerId];
  return [...new Set([ownerId, ...getProjectAudienceUserIds(db, projectId)])];
}
