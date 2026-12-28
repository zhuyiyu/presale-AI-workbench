import { prepareSuggestion,safePending } from './suggestion-guard.js';
import type { DatabaseSync } from 'node:sqlite';
import {
  ACTION_CONTRACTS,
  hasDirectWriteCredential,
  type ActionContractMeta,
  type ActionVia,
  type Actor,
  type ResourceContext,
} from '@workbench/shared';
import { generateId, sha256Hex } from '../auth/crypto.js';
import type { WorkbenchEdition } from '../auth/middleware.js';
import type { LocalAgentBridge } from '../ai/local-agent-bridge.js';
import type { RelayBridge } from '../ai/relay-bridge.js';
import { nowIso, withImmediateTransaction } from '../db/client.js';
import { DomainError, getProjectMemberRole, safeJsonParse } from '../db/repositories.js';
import {
  defaultPolicyEvaluator,
  type PolicyEvaluator,
} from '../extensions/contracts.js';
import { SseHub, type SseMutationEvent } from '../sse/hub.js';
import { userSelfServiceActionHandlers } from './admin.js';
import { captureActionHandlers } from './captures.js';
import { documentActionHandlers } from './documents.js';
import { eventActionHandlers } from './events.js';
import { inboxActionHandlers } from './inbox.js';
import { noteActionHandlers } from './notes.js';
import { projectActionHandlers } from './projects.js';
import { shutdownActionHandlers } from './shutdown.js';
import { syncFocus, taskActionHandlers } from './tasks.js';
import {
  assertCan,
  type ActionExecutionOutput,
  type ActionExecutionContext,
  type ActionHandler,
} from './types.js';

export interface ExecuteActionRequest {
  actionName: string;
  actor: Actor;
  payload: Record<string, unknown>;
  via?: ActionVia;
  idempotencyKey?: string;
  clientMutationId?: string;
  expectedActorUserId?: string;
  baseVersion?: number;
  dryRun?: boolean;
  aiDirect?:boolean;
  trustedSource?: Record<string,unknown>;
}

export interface ExecuteActionResult<T = Record<string, unknown>> {
  ok: true;
  actionName: string;
  batchId?: string;
  replayed?: boolean;
  dryRun?: boolean;
  data: T;
}

const BASE_HANDLERS: Record<string, ActionHandler> = {
  ...projectActionHandlers,
  ...taskActionHandlers,
  ...eventActionHandlers,
  ...noteActionHandlers,
  ...captureActionHandlers,
  ...shutdownActionHandlers,
  ...documentActionHandlers,
  ...inboxActionHandlers,
  ...userSelfServiceActionHandlers,
};

export interface ActionEngineOptions {
  edition?: WorkbenchEdition;
  extraHandlers?: Record<string, ActionHandler>;
  policyEvaluator?: PolicyEvaluator;
  localAgentBridge?: LocalAgentBridge;
  relayBridge?: RelayBridge;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

/**
 * Shared idempotency-key extraction for action routes. A key present in the JSON body
 * (including empty/whitespace strings) takes precedence; otherwise the Idempotency-Key
 * or X-Idempotency-Key header is used. Presence is preserved so token creation can reject
 * any idempotent replay before permission/cache handling.
 */
export function extractIdempotencyKey(input: {
  rawBody: unknown;
  idempotencyHeader?: string;
  xIdempotencyHeader?: string;
}): string | undefined {
  const record =
    input.rawBody && typeof input.rawBody === 'object' && !Array.isArray(input.rawBody)
      ? (input.rawBody as Record<string, unknown>)
      : {};
  if (Object.prototype.hasOwnProperty.call(record, 'idempotencyKey')) {
    const value = record.idempotencyKey;
    if (value === undefined) return undefined;
    if (value === null) return '';
    return typeof value === 'string' ? value : String(value);
  }
  if (input.idempotencyHeader !== undefined) return input.idempotencyHeader;
  if (input.xIdempotencyHeader !== undefined) return input.xIdempotencyHeader;
  return undefined;
}

function projectResourceContext(
  db: DatabaseSync,
  actor: Actor,
  projectId: string
): ResourceContext {
  const project = db
    .prepare('SELECT owner_id, visibility, ai_scope_policy FROM projects WHERE id = ?')
    .get(projectId) as
    | { owner_id: string; visibility: 'private' | 'shared'; ai_scope_policy: 'normal' | 'isolated' }
    | undefined;
  if (!project) {
    throw new DomainError(404, 'not_found', '关联项目不存在或已删除');
  }
  return {
    ownerId: project.owner_id,
    projectOwnerId: project.owner_id,
    projectVisibility: project.visibility,
    projectMemberRole: getProjectMemberRole(db, projectId, actor.userId),
    projectAiScopePolicy: project.ai_scope_policy,
  };
}

/**
 * Before replaying a cached idempotent response, re-check current actor permissions and
 * resource ownership/existence so permission downgrades or deleted resources cannot
 * return stale sensitive results.
 */
function computeTaskUpdateFields(payload: Record<string, unknown>): string[] {
  return Object.keys(payload).filter(
    (key) =>
      key !== 'id' &&
      key !== 'baseVersion' &&
      payload[key] !== undefined
  );
}

function replayTaskUpdateFields(
  subActionName: string,
  subPayload: Record<string, unknown>
): string[] | undefined {
  if (subActionName === 'task.update') return computeTaskUpdateFields(subPayload);
  if (subActionName === 'task.set_top3') return ['pinnedTop3Date'];
  if (subActionName === 'task.schedule_block') {
    return ['scheduledDate', 'scheduledStart', 'scheduledEnd'];
  }
  if (subActionName === 'task.toggle_done') return ['status', 'completedAt'];
  if (subActionName === 'task.postpone') return ['dueDate', 'followUpDate', 'scheduledDate'];
  if (subActionName === 'task.to_waiting') return ['status', 'waitingFor', 'followUpDate'];
  if (subActionName === 'task.record_followup') {
    return ['followUpDate', 'followUpCount', 'lastFollowedUpAt'];
  }
  return undefined;
}

function replayEntityPermission(
  kind: 'project' | 'task' | 'event' | 'note' | 'capture',
  subActionName: string,
  subActionPermission: Parameters<typeof assertCan>[1]
): Parameters<typeof assertCan>[1] {
  if (subActionName.startsWith(`${kind}.`)) return subActionPermission;
  if (kind === 'project') return 'project.create';
  if (kind === 'task') return 'task.create';
  if (kind === 'event') return 'event.create';
  if (kind === 'note') return 'note.create';
  return 'capture.create';
}

function collectReplayEntities(
  source: Record<string, unknown>,
  out: Array<{ kind: 'project' | 'task' | 'event' | 'note' | 'capture'; id: string }>
): void {
  const singular = ['project', 'task', 'event', 'note', 'capture'] as const;
  for (const kind of singular) {
    const entity = source[kind];
    if (entity && typeof entity === 'object' && !Array.isArray(entity)) {
      const id = (entity as Record<string, unknown>).id;
      if (typeof id === 'string' && id) out.push({ kind, id });
    }
  }
  const plural: Array<[
    string,
    'project' | 'task' | 'event' | 'note' | 'capture',
  ]> = [
    ['projects', 'project'],
    ['tasks', 'task'],
    ['events', 'event'],
    ['notes', 'note'],
    ['captures', 'capture'],
  ];
  for (const [key, kind] of plural) {
    const list = source[key];
    if (Array.isArray(list)) {
      for (const entity of list) {
        if (entity && typeof entity === 'object' && !Array.isArray(entity)) {
          const id = (entity as Record<string, unknown>).id;
          if (typeof id === 'string' && id) out.push({ kind, id });
        }
      }
    }
  }
  const applied = source.applied;
  if (applied && typeof applied === 'object' && !Array.isArray(applied)) {
    collectReplayEntities(applied as Record<string, unknown>, out);
  }
}

function resolveReplaySubAction(
  db: DatabaseSync,
  actor: Actor,
  actionName: string,
  contractPermission: Parameters<typeof assertCan>[1],
  payload: Record<string, unknown>
): {
  subActionName: string;
  subActionPermission: Parameters<typeof assertCan>[1];
  updateFields?: string[];
} {
  if (actionName !== 'inbox.confirm') {
    return {
      subActionName: actionName,
      subActionPermission: contractPermission,
      updateFields:
        actionName.startsWith('task.') ? replayTaskUpdateFields(actionName, payload) : undefined,
    };
  }
  const suggestionId = typeof payload.id === 'string' ? payload.id : '';
  const row = suggestionId
    ? (db
        .prepare('SELECT action_name, payload_json FROM inbox_suggestions WHERE id = ? AND user_id = ?')
        .get(suggestionId, actor.userId) as
        | { action_name: string; payload_json: string }
        | undefined)
    : undefined;
  if (!row) throw new DomainError(404, 'not_found', '建议不存在或已处理');
  const subContract = ACTION_CONTRACTS[row.action_name];
  if (!subContract) {
    throw new DomainError(404, 'not_found', `未知操作：${row.action_name}`);
  }
  const subPayload = safeJsonParse<Record<string, unknown>>(row.payload_json, {});
  return {
    subActionName: row.action_name,
    subActionPermission: subContract.permission,
    updateFields: row.action_name.startsWith('task.')
      ? replayTaskUpdateFields(row.action_name, subPayload)
      : undefined,
  };
}

function revalidateReplayResultResources(
  db: DatabaseSync,
  actor: Actor,
  actionName: string,
  contractPermission: Parameters<typeof assertCan>[1],
  payload: Record<string, unknown>,
  parsed: ExecuteActionResult,
  assert: (permission: Parameters<typeof assertCan>[1], ctx?: ResourceContext) => void
): void {
  const data = parsed.data && typeof parsed.data === 'object' ? parsed.data : null;
  if (!data) return;
  const entities: Array<{
    kind: 'project' | 'task' | 'event' | 'note' | 'capture';
    id: string;
  }> = [];
  collectReplayEntities(data as Record<string, unknown>, entities);
  if (entities.length === 0) return;
  const subAction = resolveReplaySubAction(
    db,
    actor,
    actionName,
    contractPermission,
    payload
  );
  // Re-check the actual nested sub-action permission (e.g. inbox.confirm applying task.update).
  assert(subAction.subActionPermission);
  const seen = new Set<string>();
  for (const entity of entities) {
    const entityKey = `${entity.kind}:${entity.id}`;
    if (seen.has(entityKey)) continue;
    seen.add(entityKey);
    const permission = replayEntityPermission(
      entity.kind,
      subAction.subActionName,
      subAction.subActionPermission
    );
    if (entity.kind === 'project') {
      const row = db
        .prepare('SELECT owner_id, visibility, ai_scope_policy FROM projects WHERE id = ?')
        .get(entity.id) as
        | { owner_id: string; visibility: 'private' | 'shared'; ai_scope_policy: 'normal' | 'isolated' }
        | undefined;
      if (!row) throw new DomainError(404, 'not_found', '关联项目不存在或已删除');
      assert(permission, {
        ownerId: row.owner_id,
        projectOwnerId: row.owner_id,
        projectVisibility: row.visibility,
        projectMemberRole: getProjectMemberRole(db, entity.id, actor.userId),
        projectAiScopePolicy: row.ai_scope_policy,
      });
      continue;
    }
    if (entity.kind === 'task' || entity.kind === 'event' || entity.kind === 'note') {
      const table = entity.kind === 'task' ? 'tasks' : entity.kind === 'event' ? 'events' : 'notes';
      const row = db
        .prepare(`SELECT owner_id, project_id FROM ${table} WHERE id = ?`)
        .get(entity.id) as { owner_id: string; project_id: string | null } | undefined;
      if (!row) throw new DomainError(404, 'not_found', '关联记录不存在或已删除');
      const ctx: ResourceContext = row.project_id
        ? projectResourceContext(db, actor, row.project_id)
        : { ownerId: row.owner_id };
      if (entity.kind === 'task' && subAction.updateFields) {
        ctx.updateFields = subAction.updateFields;
      }
      assert(permission, ctx);
      continue;
    }
    const row = db
      .prepare('SELECT owner_id FROM captures WHERE id = ?')
      .get(entity.id) as { owner_id: string } | undefined;
    if (!row) throw new DomainError(404, 'not_found', '关联记录不存在或已删除');
    assert(permission, { ownerId: row.owner_id });
  }
}

function revalidateCachedReplay(
  db: DatabaseSync,
  actor: Actor,
  actionName: string,
  payload: Record<string, unknown>,
  policyEvaluator: PolicyEvaluator,
  assert: (permission: Parameters<typeof assertCan>[1], ctx?: ResourceContext) => void,
  parsed?: ExecuteActionResult
): void {
  const contract = ACTION_CONTRACTS[actionName];
  if (!contract) throw new DomainError(404, 'not_found', `未知操作：${actionName}`);

  assert(contract.permission);

  const payloadUserId = typeof payload.userId === 'string' ? payload.userId : '';
  if (actionName.startsWith('admin.') && payloadUserId) {
    const target = db
      .prepare('SELECT id, role FROM users WHERE id = ?')
      .get(payloadUserId) as { id: string; role: Actor['role'] } | undefined;
    if (!target) throw new DomainError(404, 'not_found', '目标账号不存在');
    assert(contract.permission, {
      targetUserId: target.id,
      targetUserRole: target.role,
    });
  }

  const projectIdCandidates: string[] = [];
  if (typeof payload.projectId === 'string' && payload.projectId) {
    projectIdCandidates.push(payload.projectId);
  }
  if (actionName.startsWith('project.') && actionName !== 'project.create') {
    if (typeof payload.id === 'string' && payload.id) projectIdCandidates.push(payload.id);
  }
  for (const pid of new Set(projectIdCandidates)) {
    assert(contract.permission, projectResourceContext(db, actor, pid));
  }

  if (typeof payload.id === 'string' && payload.id) {
    const id = payload.id;
    if (actionName.startsWith('task.')) {
      const row = db
        .prepare('SELECT owner_id, project_id FROM tasks WHERE id = ?')
        .get(id) as { owner_id: string; project_id: string | null } | undefined;
      if (!row) throw new DomainError(404, 'not_found', '任务不存在或已删除');
      const taskCtx: ResourceContext = row.project_id
        ? projectResourceContext(db, actor, row.project_id)
        : { ownerId: row.owner_id };
      if (actionName === 'task.update') {
        taskCtx.updateFields = computeTaskUpdateFields(payload);
      }
      assert(contract.permission, taskCtx);
    } else if (actionName.startsWith('event.')) {
      const row = db
        .prepare('SELECT owner_id, project_id FROM events WHERE id = ?')
        .get(id) as { owner_id: string; project_id: string | null } | undefined;
      if (!row) throw new DomainError(404, 'not_found', '日程不存在或已删除');
      assert(
        contract.permission,
        row.project_id
          ? projectResourceContext(db, actor, row.project_id)
          : { ownerId: row.owner_id }
      );
    } else if (actionName.startsWith('note.')) {
      const row = db
        .prepare('SELECT owner_id, project_id FROM notes WHERE id = ?')
        .get(id) as { owner_id: string; project_id: string | null } | undefined;
      if (!row) throw new DomainError(404, 'not_found', '随手记不存在或已删除');
      assert(
        contract.permission,
        row.project_id
          ? projectResourceContext(db, actor, row.project_id)
          : { ownerId: row.owner_id }
      );
    } else if (actionName.startsWith('inbox.')) {
      const row = db
        .prepare('SELECT user_id FROM inbox_suggestions WHERE id = ?')
        .get(id) as { user_id: string } | undefined;
      if (!row || row.user_id !== actor.userId) {
        throw new DomainError(404, 'not_found', '建议不存在或已处理');
      }
    }
  }

  if (actionName === 'inbox.undo' && typeof payload.batchId === 'string' && payload.batchId) {
    const row = db
      .prepare('SELECT user_id FROM change_batches WHERE id = ?')
      .get(payload.batchId) as { user_id: string } | undefined;
    if (!row || row.user_id !== actor.userId) {
      throw new DomainError(404, 'not_found', '变更批次不存在');
    }
  }

  if (actionName === 'user.token.revoke' && typeof payload.tokenId === 'string' && payload.tokenId) {
    const row = db
      .prepare('SELECT user_id FROM api_tokens WHERE id = ?')
      .get(payload.tokenId) as { user_id: string } | undefined;
    if (!row || row.user_id !== actor.userId) {
      throw new DomainError(404, 'not_found', '访问密钥不存在');
    }
  }

  if (actionName.startsWith('capture.') && typeof payload.id === 'string' && payload.id) {
    const row = db
      .prepare('SELECT owner_id FROM captures WHERE id = ?')
      .get(payload.id) as { owner_id: string } | undefined;
    if (!row) throw new DomainError(404, 'not_found', '记录不存在或已删除');
    assert(contract.permission, { ownerId: row.owner_id });
  }

  if (parsed) {
    revalidateReplayResultResources(
      db,
      actor,
      actionName,
      contract.permission,
      payload,
      parsed,
      assert
    );
  }
}

class DryRunAbort extends Error {
  constructor(readonly preview: ExecuteActionResult) {
    super('DRY_RUN_ABORT');
  }
}

export class ActionEngine {
  private readonly handlers: Record<string, ActionHandler>;
  private readonly edition: WorkbenchEdition;
  private readonly policyEvaluator: PolicyEvaluator;
  private readonly localAgentBridge?: LocalAgentBridge;
  private readonly relayBridge?: RelayBridge;

  constructor(
    private readonly db: DatabaseSync,
    private readonly sseHub: SseHub,
    options: ActionEngineOptions = {}
  ) {
    this.edition = options.edition ?? 'personal';
    this.policyEvaluator = options.policyEvaluator ?? defaultPolicyEvaluator;
    this.localAgentBridge = options.localAgentBridge;
    this.relayBridge = options.relayBridge;
    this.handlers = { ...BASE_HANDLERS, ...(options.extraHandlers ?? {}) };
  }

  getEdition(): WorkbenchEdition {
    return this.edition;
  }

  listContracts(): ActionContractMeta[] {
    return Object.values(ACTION_CONTRACTS).filter((contract) =>
      Boolean(this.handlers[contract.name])
    );
  }

  execute(req: ExecuteActionRequest): ExecuteActionResult {
    const contract = ACTION_CONTRACTS[req.actionName];
    const handler = this.handlers[req.actionName];
    if (req.actionName.startsWith('admin.') && !handler) {
      throw new DomainError(
        501,
        'enterprise_edition_required',
        '当前为个人版，未启用企业账号管理动作'
      );
    }
    if (!contract || !handler) {
      throw new DomainError(404, 'not_found', `未知操作：${req.actionName}`);
    }

    const via: ActionVia = req.actor.authType === 'token' ? 'cli' : (req.via ?? 'web');

    // Token issuance never supports idempotent replay. Reject by key PRESENCE (including
    // empty/whitespace values and header-provided keys) before any permission or cache lookup.
    if (req.actionName === 'user.token.create' && req.idempotencyKey !== undefined) {
      throw new DomainError(
        400,
        'validation_error',
        '签发访问密钥不支持幂等键重放，请刷新后重新签发'
      );
    }

    // Direct-write gate for external Agent CLI (Iron Rule 17 / Q2):
    // token credential × admin limit (permission/scope is enforced by the handler's assertCan).
    if (
      (via === 'cli' || req.actor.authType === 'token') &&
      contract.requiresDirectWriteForCli &&
      !hasDirectWriteCredential(req.actor)
    ) {
      if (!req.dryRun) {
        this.recordAuditOutsideTx(
          req.actor.userId,
          via,
          req.actionName,
          '',
          '',
          false,
          '直写未开启，请改走 inbox.propose',
          { code: 'direct_write_disabled' }
        );
      }
      throw new DomainError(
        403,
        'direct_write_disabled',
        '未开启直接写入，请先提交待确认建议'
      );
    }

    const fingerprint = sha256Hex(
      `${req.actionName}:${stableStringify(req.payload)}:${req.baseVersion ?? ''}`
    );

    if (req.expectedActorUserId && req.expectedActorUserId !== req.actor.userId) {
      throw new DomainError(403, 'forbidden', '请求绑定的账号与当前登录账号不一致');
    }

    let pendingBroadcast: { recipients: string[]; event: SseMutationEvent } | null = null;
    const postCommitHooks: Array<() => void> = [];

    const runDispatch = (
      actionName: string,
      payload: Record<string, unknown>,
      ts: string,
      baseVersion?: number
    ): ActionExecutionOutput => {
      const h = this.handlers[actionName];
      if (!h) throw new DomainError(404, 'not_found', `未知操作：${actionName}`);
      const context:ActionExecutionContext={
          db: this.db,
          actor: req.actor,
          trustedSource: req.trustedSource,
          via,
          ts,
          baseVersion,
          edition: this.edition,
          policyEvaluator: this.policyEvaluator,
          localAgentBridge: this.localAgentBridge,
          relayBridge: this.relayBridge,
          assertCan: (permission, resourceContext) =>
            assertCan(req.actor, permission, resourceContext, this.policyEvaluator),
          dispatchSubAction: (subName, subPayload, subBaseVersion) =>
            runDispatch(subName, subPayload, ts, subBaseVersion),
        };
      const out = req.aiDirect
        ? (() => {
            const draft = prepareSuggestion(context, actionName, payload, null, '');
            if (draft.steps.length !== 1 || draft.actionName !== actionName || draft.payload.status === 'archived' || draft.payload.aiScopePolicy || draft.payload.visibility) {
              throw new DomainError(403, 'forbidden', '此操作需确认');
            }
            return h(context, draft.payload);
          })()
        : h(context, payload);
      if (out.onCommit) {
        postCommitHooks.push(out.onCommit);
      }
      return out;
    };

    try {
      const txResult = withImmediateTransaction(this.db, (): ExecuteActionResult => {
        // Step 1: Idempotency key check
        if (req.idempotencyKey && !req.dryRun) {
          const existingKey = this.db
            .prepare(
              `SELECT action_name, fingerprint, response_json
               FROM idempotency_keys
               WHERE user_id = ? AND idempotency_key = ?`
            )
            .get(req.actor.userId, req.idempotencyKey) as
            | { action_name: string; fingerprint: string; response_json: string }
            | undefined;

          if (existingKey) {
            if (existingKey.fingerprint !== fingerprint) {
              throw new DomainError(
                409,
                'idempotency_conflict',
                '重复请求参数不一致，请刷新后重试'
              );
            }
            const parsed = JSON.parse(existingKey.response_json) as ExecuteActionResult;
            revalidateCachedReplay(
              this.db,
              req.actor,
              req.actionName,
              req.payload,
              this.policyEvaluator,
              (permission, resourceContext) =>
                assertCan(req.actor, permission, resourceContext, this.policyEvaluator),
              parsed
            );
            if(req.actionName==='inbox.propose'){
              const row=parsed.data.suggestion as {action_name:string;payload_json:string;project_id:string|null;created_at?:string;source_json?:string};
              if(!row||!safePending(this.db,req.actor.userId,row,{suggestionYmd:row.created_at?.slice(0,10)||new Date().toISOString().slice(0,10)})) throw new DomainError(403,'forbidden','建议目标已不可用');
            }
            return { ...parsed, replayed: true };
          }
        }

        // Step 2–4: Permission, Zod validation, optimistic lock, mutation
        const ts = nowIso();
        const output = runDispatch(req.actionName, req.payload, ts, req.baseVersion);

        if(req.actionName==='inbox.confirm'||req.aiDirect) syncFocus(this.db,req.actor.userId,ts,output.entries);
        if (req.dryRun) {
          throw new DryRunAbort({
            ok: true,
            actionName: req.actionName,
            dryRun: true,
            data: output.data,
          });
        }

        let batchId: string | undefined;

        if (output.recordChangeBatch !== false && output.entries.length > 0) {
          batchId = generateId('bat');
          this.db
            .prepare(
              `INSERT INTO change_batches (
                 id, user_id, project_id, action_name, via, entries_json, summary_zh, created_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              batchId,
              req.actor.userId,
              output.projectId,
              req.actionName,
              via,
              JSON.stringify(output.entries),
              output.summaryZh,
              ts
            );
        }

        // Bind the originating inbox suggestion to this change batch inside source_json so
        // inbox.undo can mark exactly that suggestion as 'undone' without a schema change.
        if (req.actionName === 'inbox.confirm' && batchId) {
          const suggested = output.data.suggestion;
          const suggestion =
            suggested && typeof suggested === 'object' && !Array.isArray(suggested)
              ? (suggested as Record<string, unknown>)
              : null;
          const suggestionId = suggestion && typeof suggestion.id === 'string' ? suggestion.id : '';
          if (suggestionId) {
            const row = this.db
              .prepare('SELECT source_json FROM inbox_suggestions WHERE id = ? AND user_id = ?')
              .get(suggestionId, req.actor.userId) as { source_json: string } | undefined;
            if (row) {
              const parsed = safeJsonParse<Record<string, unknown>>(row.source_json, {});
              const existing =
                parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
              this.db
                .prepare(
                  'UPDATE inbox_suggestions SET source_json = ? WHERE id = ? AND user_id = ?'
                )
                .run(
                  JSON.stringify({ ...existing, changeBatchId: batchId }),
                  suggestionId,
                  req.actor.userId
                );
            }
          }
        }

        this.db
          .prepare(
            `INSERT INTO audit_logs (
               actor_id, via, action_name, target_type, target_id, ok, summary_zh, detail_json, created_at
             ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`
          )
          .run(
            req.actor.userId,
            via,
            req.actionName,
            output.entityType,
            output.entityId,
            output.summaryZh,
            JSON.stringify({ batchId: batchId ?? null }),
            ts
          );

        const response: ExecuteActionResult = {
          ok: true,
          actionName: req.actionName,
          ...(batchId ? { batchId } : {}),
          data: output.data,
        };

        if (req.idempotencyKey) {
          this.db
            .prepare(
              `INSERT INTO idempotency_keys (
                 user_id, idempotency_key, action_name, fingerprint, response_json, created_at
               ) VALUES (?, ?, ?, ?, ?, ?)`
            )
            .run(
              req.actor.userId,
              req.idempotencyKey,
              req.actionName,
              fingerprint,
              JSON.stringify(response),
              ts
            );
        }

        pendingBroadcast = {
          recipients: output.recipients,
          event: {
            type: 'mutation',
            actionName: req.actionName,
            batchId,
            ...(req.clientMutationId ? { clientMutationId: req.clientMutationId } : {}),
            entityType: output.entityType,
            entityId: output.entityId,
            projectId: output.projectId,
            actorId: req.actor.userId,
            timestamp: ts,
          },
        };

        return response;
      });

      // Step 5: Run post-commit hooks & broadcast SSE strictly after SQLite COMMIT succeeds
      if (!txResult.replayed) {
        for (const hook of postCommitHooks) {
          hook();
        }
      }
      if (pendingBroadcast && !txResult.replayed) {
        const b = pendingBroadcast as { recipients: string[]; event: SseMutationEvent };
        this.sseHub.broadcastToUsers(b.recipients, b.event);
      }

      return txResult;
    } catch (err) {
      if (err instanceof DryRunAbort) {
        return err.preview;
      }
      throw err;
    }
  }

  private recordAuditOutsideTx(
    actorId: string,
    via: ActionVia,
    actionName: string,
    targetType: string,
    targetId: string,
    ok: boolean,
    summaryZh: string,
    detail: Record<string, unknown>
  ): void {
    this.db
      .prepare(
        `INSERT INTO audit_logs (
           actor_id, via, action_name, target_type, target_id, ok, summary_zh, detail_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        actorId,
        via,
        actionName,
        targetType,
        targetId,
        ok ? 1 : 0,
        summaryZh,
        JSON.stringify(detail),
        nowIso()
      );
  }
}

export function createActionEngine(
  db: DatabaseSync,
  sseHub: SseHub,
  options: ActionEngineOptions = {}
): ActionEngine {
  return new ActionEngine(db, sseHub, options);
}
