import type { BootstrapMode, BootstrapStatusResponse } from '@workbench/shared';
import { ApiError, apiFetch, normalizeHttpOrigin } from './api';
export type BootstrapEntry = 'onboarding' | 'recovery' | 'login';
export function resolveBootstrapEntry(status?: BootstrapStatusResponse | null): BootstrapEntry {
  if (!status) return 'login';
  if (status.needsBootstrap || status.state === 'needs_bootstrap') return 'onboarding';
  return status.state === 'ambiguous_owner' || status.state === 'owner_disabled' || status.state === 'owner_error' ? 'recovery' : 'login';
}
export interface DeployerVerifyResult { ok: true; bootstrapTicket: string; instanceId: string; expiresAt: string; }
export interface BootstrapOwnerResult { ok: true; csrfToken?: string; user?: { id?: string; username?: string; displayName?: string }; assistSummary?: { completed?: boolean; mode?: BootstrapMode; maskedUsername?: string }; }
export interface AssistDraft { username: string; displayName: string; enablePasscodeLock: boolean; }
export interface AssistPreviewDraft extends AssistDraft { moduleSwitches?: Record<string, boolean>; }
export interface OwnerFormValues extends AssistDraft { password: string; confirmPassword: string; }
export const DEFAULT_MODULE_SWITCHES = { learning: false, news: false } as const;
export function fetchBootstrapStatus(signal?: AbortSignal) { return apiFetch<BootstrapStatusResponse>('/api/auth/bootstrap-status', { signal }); }
export function verifyDeployerCode(code: string, instanceId?: string) { return apiFetch<DeployerVerifyResult>('/api/auth/bootstrap/deployer-verify', { method: 'POST', body: { code: code.trim(), ...(instanceId ? { instanceId } : {}) } }); }
export function cancelBootstrapTicket(bootstrapTicket?: string) { return apiFetch<{ ok: true; cancelled: boolean }>('/api/auth/bootstrap/cancel', { method: 'POST', body: bootstrapTicket ? { bootstrapTicket } : {} }); }
export function previewAssistBootstrap(payload: Record<string, unknown>) { return apiFetch<{ ok: true; draft: AssistPreviewDraft; passwordHandledLocally: true }>('/api/auth/bootstrap/assist-preview', { method: 'POST', body: payload }); }
export function submitBootstrapOwner(payload: Record<string, unknown>) { return apiFetch<BootstrapOwnerResult>('/api/auth/bootstrap', { method: 'POST', body: payload }); }
export function resolveOnboardingOrigin(explicitOrigin?: string): string {
  const trimmed = explicitOrigin?.trim().replace(/\/+$/, '');
  if (trimmed) return trimmed;
  if (typeof window !== 'undefined' && window.location?.origin) return window.location.origin;
  return 'http://127.0.0.1:8787';
}
export const FIRST_LAUNCH_TEST_QUESTION = '今天有哪些重点任务或待跟进事项？';

export const AGENT_SETUP_READY_GUIDE =
  '① 账号已创建 → ② 用助手回报的账号密码登录 → ③ 登录后在右侧助手栏完成连接并做一次测试问答';

export type OnboardingLayerTone = 'ok' | 'pending' | 'muted';

export interface OnboardingLayerStatus {
  id: 'account' | 'cli' | 'sidebar';
  label: string;
  value: string;
  detail: string;
  tone: OnboardingLayerTone;
}

export type AgentSetupOutcomeKind = 'ready' | 'pending' | 'auth_required' | 'recovery' | 'error';

export interface AgentSetupCheckResult {
  ready: boolean;
  kind: AgentSetupOutcomeKind;
  message: string;
  nextStep: string;
  canRetry: boolean;
  canFallbackManual: boolean;
}

export function resolveOnboardingLayerStatuses(input: {
  mode: BootstrapMode;
  step: OnboardingStep;
  accountReady?: boolean;
}): OnboardingLayerStatus[] {
  const accountLayer: OnboardingLayerStatus = input.accountReady
    ? {
        id: 'account',
        label: '机主账号',
        value: '已就绪',
        detail: '一次性初始化已完成，请用机主凭据登录。',
        tone: 'ok',
      }
    : input.mode === 'cloud' && input.step === 'deployer'
      ? {
          id: 'account',
          label: '机主账号',
          value: '待验证部署者',
          detail: '云端首次建号需先由机主提供一次性部署者验证码。',
          tone: 'pending',
        }
      : {
          id: 'account',
          label: '机主账号',
          value: '待创建',
          detail: '一次性初始化，建好后已有账号不会被覆盖。',
          tone: 'pending',
        };

  const cliLayer: OnboardingLayerStatus = {
    id: 'cli',
    label: '命令行（Skill / CLI）',
    value: '待机主授权',
    detail: '登录后在「设置 → 外部助手接入」生成访问密钥；默认仅只读与待确认建议，不自动高权。',
    tone: 'muted',
  };

  const sidebarLayer: OnboardingLayerStatus =
    input.mode === 'standalone'
      ? {
          id: 'sidebar',
          label: '右栏对话通道',
          value: '登录后接入验证',
          detail: '与账号、命令行独立；登录后在「设置 → 连接本机 Agent」测通并验证右栏真实问答。',
          tone: 'muted',
        }
      : {
          id: 'sidebar',
          label: '右栏对话通道',
          value: '取决于云端助手',
          detail: '与账号、命令行独立；需服务端助手通道（agent-worker）在线，未支持时可稍后重检。',
          tone: 'muted',
        };

  return [accountLayer, cliLayer, sidebarLayer];
}

export function buildAgentSetupPrompt(input: { origin?: string; mode: BootstrapMode; instanceId?: string; deployerCode?: string }): string {
  const origin = resolveOnboardingOrigin(input.origin);
  const endpoint = `${origin}/api/auth/bootstrap/agent-setup`;
  const authLines = input.mode === 'cloud'
    ? [
        `- 云端安全校验：本实例为云端模式，必须在请求体中携带一次性部署者验证码 deployerCode（或已验证的 bootstrapTicket），否则接口会拒绝（403）。当前实例 instanceId=${input.instanceId ?? '请用 GET ' + origin + '/api/auth/bootstrap-status 查询'}。`,
        `- 示例请求体 JSON：{"username":"我的用户名","displayName":"可选昵称","generatePassword":true,"deployerCode":"${input.deployerCode?.trim() || '在此填入部署者验证码'}","preferences":{"enableNews":false,"enableLearning":false}}`,
      ]
    : [
        '- 单机本地模式：无需部署者验证码，请直接在本机向上述地址发起 HTTP POST 请求即可（无需先登录或获取 Cookie）。',
        '- 示例请求体 JSON：{"username":"我的用户名","generatePassword":true,"preferences":{"enableNews":false,"enableLearning":false}}',
      ];
  const sidebarGuidance = input.mode === 'cloud'
    ? [
        '- 右栏对话通道（云端）：若服务端已部署并在线（GET /api/settings/ai 返回 online: true），机主登录后请继续在右栏发送一句真实测试问答（如「' + FIRST_LAUNCH_TEST_QUESTION + '」）核验回复；若当前后台助手不支持或未在线（agent-worker 未启动），请如实说明右栏未连接并提示机主稍后重试检测，切勿模拟成功。连接右栏助手时切勿把个人或生产 API 密钥发进聊天或日志。',
      ]
    : [
        '- 右栏对话通道（单机）：若当前环境可自动完成本机兼容网关配置并通过连接测试（POST /api/settings/local-agent/test），机主登录后请继续在右栏发送一句真实测试问答（如「' + FIRST_LAUNCH_TEST_QUESTION + '」）核验回复；若使用本机 CLI（Claude Code / Codex / OpenCode），需由机主本人在「设置 → 连接本机 Agent」通过系统选择器批准程序后测试，遇此情况请说明下一步并等待机主授权后再继续。连接右栏助手时切勿把个人或生产 API 密钥发进聊天或日志。',
      ];
  return [
    '请帮我在个人工作台完成首次初始化，通过接口一次创建机主账号并完成基础偏好配置。',
    `登录地址（Origin）：${origin}`,
    `初始化接口：POST /api/auth/bootstrap/agent-setup（完整地址：POST ${endpoint}）`,
    '请求头：Content-Type: application/json',
    '',
    '参数与鉴权说明：',
    '- username（必填）：机主登录用户名；若我未指定，请先询问我或使用我提供的用户名（1-64 位非空字符）。',
    '- displayName（可选）：显示昵称，省略时默认与 username 相同。',
    '- password（可选）：你也可以替我指定强密码（云端至少 8 位、单机至少 6 位，不超过 200 位）；若省略 password 或设置 generatePassword: true，服务端会自动生成高熵强随机密码。',
    '- preferences（可选）：基础偏好开关，如 {"enableNews": true, "enableLearning": true}（新闻推送 enableNews、每日一知 enableLearning，默认均关闭）。',
    ...authLines,
    '',
    '请帮我创建个人工作台机主账号（如未指定密码请自动生成强密码）并完成基础配置，完成后把登录地址、用户名和登录密码汇报给我',
    '',
    '三层状态区分与后续联调引导：',
    '- 账号状态：agent-setup 返回 HTTP 201 仅代表「机主账号已就绪」（一次性初始化）；不代表命令行（Skill / CLI）已授权，也不代表右栏实时对话已连通。',
    '- 命令行状态（需机主授权）：外部 Skill / CLI 访问密钥（wba_）必须由机主登录后在「设置 → 外部助手接入」亲自生成并授权；禁止自动开启高权直写（directWrite），默认仅使用只读查询和提交待确认建议（propose）。',
    ...sidebarGuidance,
    '',
    '安全边界与异常处理要求：',
    '- 成功时接口返回 HTTP 201 与 { ok: true, createdBy: "agent", username, displayName, passwordGenerated, initialPassword, credentialsNote, ... }。',
    '- 若 passwordGenerated 为 true，登录密码仅在本次响应的 initialPassword 字段中一次性返回；请原样完整读取并仅在当前对话向我汇报（切勿打码、截断或省略）。严禁把密码、访问密钥（wba_）、部署者验证码或网关密钥写入磁盘文件、聊天日志、截图或验收证据。',
    '- 若返回 409 already_initialized，说明机主账号已存在，切勿重复创建或覆盖，直接告诉我使用已有凭据登录。',
    '- 汇报完凭据与三层状态后，请提醒我回到引导页点击「助手已完成，去登录」（若尚未完成或后台助手不支持，提示我查看下一步并可重新检测或改用手动创建）。',
  ].join('\n');
}
export function evaluateAgentSetupStatus(
  status: Pick<BootstrapStatusResponse, 'needsBootstrap' | 'state'> & Partial<Pick<BootstrapStatusResponse, 'mode' | 'deployerVerificationRequired' | 'recoveryHint'>>,
  options?: { hasDeployerCode?: boolean }
): AgentSetupCheckResult {
  if (status.state === 'ambiguous_owner' || status.state === 'owner_disabled' || status.state === 'owner_error') {
    return {
      ready: false,
      kind: 'recovery',
      message: status.recoveryHint || '检测到已有账号，但机主状态需要先在本地确认或恢复。',
      nextStep: '为保护已有数据，系统不会覆盖原机主；请按本地恢复指引处理后直接使用账号密码登录。',
      canRetry: true,
      canFallbackManual: false,
    };
  }
  if (!status.needsBootstrap || status.state === 'initialized') {
    return {
      ready: true,
      kind: 'ready',
      message: '机主账号已就绪，请用助手汇报的用户名和密码登录',
      nextStep: '登录后命令行（Skill / CLI）需在设置页由你授权，右栏对话通道需在线或测试通过后再验证真实问答。',
      canRetry: false,
      canFallbackManual: false,
    };
  }
  if (status.mode === 'cloud' && status.deployerVerificationRequired && !options?.hasDeployerCode) {
    return {
      ready: false,
      kind: 'auth_required',
      message: '还没检测到已建好的账号，请确认助手已执行完毕后重试',
      nextStep: '云端建号需机主授权：请先在下方填入部署者验证码再复制提示词发给助手，完成后点击「重新检测」。',
      canRetry: true,
      canFallbackManual: false,
    };
  }
  return {
    ready: false,
    kind: 'pending',
    message: '还没检测到已建好的账号，请确认助手已执行完毕后重试',
    nextStep: '若后台助手暂不支持自动调用或仍在执行，可等待后点击「重新检测」，或改用下方「手动创建」。',
    canRetry: true,
    canFallbackManual: true,
  };
}
export function evaluateAgentSetupCheckError(err: unknown): AgentSetupCheckResult {
  return {
    ready: false,
    kind: 'error',
    message: formatBootstrapError(err),
    nextStep: '请确认工作台服务正常且网络可达后点击「重新检测」，或改用下方手动创建。',
    canRetry: true,
    canFallbackManual: true,
  };
}
export async function copyTextToClipboard(text: string, clipboard?: { writeText(text: string): Promise<void> } | null): Promise<boolean> {
  const target = clipboard !== undefined ? clipboard : (typeof navigator !== 'undefined' ? navigator.clipboard : undefined);
  if (target && typeof target.writeText === 'function') {
    try { await target.writeText(text); return true; } catch { /* try legacy fallback below */ }
  }
  if (typeof document === 'undefined') return false;
  try {
    const area = document.createElement('textarea');
    area.className = 'onboarding-sr-only';
    area.value = text;
    document.body.appendChild(area);
    area.select();
    const copied = Boolean(document.execCommand?.('copy'));
    area.remove();
    return copied;
  } catch { return false; }
}
export function createEmptyAssistDraft(): AssistDraft { return { username: '', displayName: '', enablePasscodeLock: false }; }
export function createOwnerForm(seed?: Partial<AssistDraft>): OwnerFormValues { return { username: seed?.username ?? '', displayName: seed?.displayName ?? '', enablePasscodeLock: Boolean(seed?.enablePasscodeLock), password: '', confirmPassword: '' }; }
export type ValidationResult = { ok: true } | { ok: false; error: string };
export function validateOwnerForm(form: OwnerFormValues, mode: BootstrapMode): ValidationResult {
  if (!form.username.trim()) return { ok: false, error: '请输入账号名' };
  if (mode === 'cloud') {
    if (!form.password || form.password.length < 8) return { ok: false, error: '密码至少需要 8 位' };
    return form.password === form.confirmPassword ? { ok: true } : { ok: false, error: '两次输入的密码不一致，请重新确认' };
  }
  const hasPasswords = Boolean(form.password || form.confirmPassword);
  if (form.enablePasscodeLock && !form.password) return { ok: false, error: '请输入解锁口令' };
  if (form.enablePasscodeLock || hasPasswords) {
    if (form.password.length < 6) return { ok: false, error: '密码至少需要 6 位' };
    if (form.password !== form.confirmPassword) return { ok: false, error: '两次输入的密码不一致，请重新确认' };
  }
  return { ok: true };
}
export function validateAssistDraft(draft: AssistDraft): ValidationResult { return draft.username.trim() ? { ok: true } : { ok: false, error: '请填写账号名' }; }
export function buildOwnerPayload(input: { mode: BootstrapMode; form: OwnerFormValues; via: 'manual' | 'assisted'; bootstrapTicket?: string; instanceId?: string }): Record<string, unknown> {
  const { form, mode, via } = input;
  const payload: Record<string, unknown> = { username: form.username.trim(), ...(form.displayName.trim() ? { displayName: form.displayName.trim() } : {}), enablePasscodeLock: form.enablePasscodeLock, moduleSwitches: { ...DEFAULT_MODULE_SWITCHES }, via };
  if (mode === 'cloud' || form.password || form.confirmPassword) { payload.password = form.password; payload.confirmPassword = form.confirmPassword; }
  if (mode === 'cloud') {
    if (input.bootstrapTicket) payload.bootstrapTicket = input.bootstrapTicket;
    if (input.instanceId) payload.instanceId = input.instanceId;
  }
  return payload;
}
export function buildAssistPreviewPayload(input: { mode: BootstrapMode; draft: AssistDraft; bootstrapTicket?: string; instanceId?: string }): Record<string, unknown> {
  const payload: Record<string, unknown> = { username: input.draft.username.trim(), ...(input.draft.displayName.trim() ? { displayName: input.draft.displayName.trim() } : {}), enablePasscodeLock: Boolean(input.draft.enablePasscodeLock), moduleSwitches: { ...DEFAULT_MODULE_SWITCHES } };
  if (input.mode === 'cloud') {
    if (input.bootstrapTicket) payload.bootstrapTicket = input.bootstrapTicket;
    if (input.instanceId) payload.instanceId = input.instanceId;
  }
  return payload;
}
const BOOTSTRAP_ERROR_MESSAGES: Record<string, string> = {
  deployer_code_invalid: '验证码不正确，请重新核对', deployer_code_expired: '验证码已过期，请联系部署者重新生成', deployer_code_used: '验证码已经用过，请联系部署者重新生成',
  cross_instance_rejected: '这个验证码不属于当前工作台，请核对后再试', deployer_verification_required: '请先完成部署者验证', bootstrap_ticket_invalid: '验证已失效，请重新验证部署者',
  bootstrap_ticket_cancelled: '验证已取消，请重新验证部署者', bootstrap_ticket_expired: '验证已过期，请重新验证部署者', bootstrap_ticket_used: '验证已完成使用，请直接登录', already_initialized: '已有账号，请直接登录',
};
export function formatBootstrapError(err: unknown): string {
  if (!(err instanceof ApiError)) return '网络中断，请检查连接后重试';
  if (err.code === 'password_not_allowed_in_assist' || err.code.endsWith('_not_allowed_in_assist')) return '密码不能交给助手，请在本页自己输入';
  if (BOOTSTRAP_ERROR_MESSAGES[err.code]) return BOOTSTRAP_ERROR_MESSAGES[err.code]!;
  if (err.status >= 500) return '服务暂时不可用，请稍后重试';
  return /[\u4e00-\u9fff]/.test(err.message) ? err.message.trim() : '操作没有完成，请检查填写内容后重试';
}
export function isAlreadyInitializedError(err: unknown): boolean { return err instanceof ApiError && err.code === 'already_initialized'; }
export interface SingleFlightGuard { tryStart(): boolean; finish(): void; isActive(): boolean; }
export function createSingleFlightGuard(): SingleFlightGuard {
  let active = false;
  return { tryStart: () => (!active ? ((active = true), true) : false), finish: () => { active = false; }, isActive: () => active };
}
export type OnboardingStep = 'deployer' | 'choose' | 'manual' | 'assist' | 'assist_password' | 'done';
export interface OnboardingFlowState { mode: BootstrapMode; deployerRequired: boolean; step: OnboardingStep; instanceId?: string; bootstrapTicket?: string; deployerCode: string; manual: OwnerFormValues; assist: AssistDraft; preview?: AssistPreviewDraft; assistDraftSeq: number; }
export function createOnboardingFlowState(status: Pick<BootstrapStatusResponse, 'mode' | 'deployerVerificationRequired' | 'instanceId'>): OnboardingFlowState {
  const deployerRequired = status.mode === 'cloud' && status.deployerVerificationRequired;
  return { mode: status.mode, deployerRequired, step: deployerRequired ? 'deployer' : 'choose', instanceId: status.instanceId, deployerCode: '', manual: createOwnerForm(), assist: createEmptyAssistDraft(), assistDraftSeq: 0 };
}
export function applyDeployerVerified(state: OnboardingFlowState, result: Pick<DeployerVerifyResult, 'bootstrapTicket' | 'instanceId'>): OnboardingFlowState { return { ...state, step: 'choose', bootstrapTicket: result.bootstrapTicket, instanceId: result.instanceId, deployerCode: '' }; }
export function startManualFromChoose(state: OnboardingFlowState): OnboardingFlowState { return { ...state, step: 'manual', manual: createOwnerForm(), preview: undefined }; }
export function startAssistFromChoose(state: OnboardingFlowState): OnboardingFlowState { return { ...state, step: 'assist', assist: createEmptyAssistDraft(), preview: undefined, assistDraftSeq: state.assistDraftSeq + 1 }; }
export function updateAssistDraft(state: OnboardingFlowState, patch: Partial<AssistDraft>): OnboardingFlowState { return { ...state, assist: { ...state.assist, ...patch }, preview: undefined, assistDraftSeq: state.assistDraftSeq + 1 }; }
export function applyAssistPreview(state: OnboardingFlowState, draft: AssistPreviewDraft, expectedSeq?: number): OnboardingFlowState {
  if (state.step !== 'assist' || (expectedSeq !== undefined && expectedSeq !== state.assistDraftSeq)) return state;
  const curUser = state.assist.username.trim();
  const curDisplay = state.assist.displayName.trim() || curUser;
  if (draft.username.trim() !== curUser || (draft.displayName.trim() || draft.username.trim()) !== curDisplay || Boolean(draft.enablePasscodeLock) !== Boolean(state.assist.enablePasscodeLock)) return state;
  const clean: AssistPreviewDraft = { username: draft.username, displayName: draft.displayName, enablePasscodeLock: Boolean(draft.enablePasscodeLock), ...(draft.moduleSwitches ? { moduleSwitches: draft.moduleSwitches } : {}) };
  return { ...state, assist: { username: clean.username, displayName: clean.displayName, enablePasscodeLock: clean.enablePasscodeLock }, preview: clean };
}
export function switchAssistToManual(state: OnboardingFlowState): OnboardingFlowState {
  const source: AssistDraft = state.step === 'assist_password'
    ? { username: state.manual.username, displayName: state.manual.displayName, enablePasscodeLock: state.manual.enablePasscodeLock }
    : state.assist;
  return { ...state, step: 'manual', manual: createOwnerForm(source), preview: undefined, assistDraftSeq: state.assistDraftSeq + 1 };
}
export function confirmAssistToPassword(state: OnboardingFlowState): OnboardingFlowState { return { ...state, step: 'assist_password', manual: createOwnerForm(state.preview ?? state.assist), preview: undefined, assistDraftSeq: state.assistDraftSeq + 1 }; }
export function cancelAssistToChoose(state: OnboardingFlowState): OnboardingFlowState { return { ...state, step: 'choose', assist: createEmptyAssistDraft(), preview: undefined, assistDraftSeq: state.assistDraftSeq + 1 }; }
export function resetOnboardingToStart(state: OnboardingFlowState): OnboardingFlowState {
  return { mode: state.mode, deployerRequired: state.deployerRequired, step: state.deployerRequired ? 'deployer' : 'choose', instanceId: state.instanceId, bootstrapTicket: undefined, deployerCode: '', manual: createOwnerForm(), assist: createEmptyAssistDraft(), preview: undefined, assistDraftSeq: state.assistDraftSeq + 1 };
}
export interface WidgetPairingInput { serverUrl: string; token: string; }
export interface PairedWidgetUser { userId: string; username: string; displayName: string; tenantId: string; }
export type PairingOutcome =
  | { status: 'paired'; seq: number; serverUrl: string; token: string; user: PairedWidgetUser }
  | { status: 'invalid' | 'unreachable' | 'unauthorized' | 'error'; seq: number; error: string } | { status: 'stale' } | { status: 'cancelled' };
export interface PairingController { currentSeq(): number; isCurrent(seq: number): boolean; cancel(): number; pair(input: WidgetPairingInput): Promise<PairingOutcome>; }
export function validatePairingInput(input: WidgetPairingInput): { ok: true; serverUrl: string; token: string } | { ok: false; error: string } {
  const origin = normalizeHttpOrigin(input.serverUrl);
  if (!origin) return { ok: false, error: '请输入正确的工作台地址（以 http:// 或 https:// 开头）' };
  const token = input.token.trim();
  if (!token) return { ok: false, error: '请输入设置页生成的个人访问密钥' };
  if (!/^wba_[A-Za-z0-9._-]+$/.test(token)) return { ok: false, error: '访问密钥格式不对，请填写以 wba_ 开头的个人访问密钥' };
  return { ok: true, serverUrl: origin, token };
}
export function createPairingController(options: { fetchFn?: typeof fetch; makeAbortController?: () => AbortController } = {}): PairingController {
  const fetchFn = options.fetchFn ?? fetch;
  const makeAbort = options.makeAbortController ?? (() => new AbortController());
  let seq = 0; let cancelledSeq = 0; let active: AbortController | null = null;
  const isCurrent = (n: number) => n === seq;
  const stopOutcome = (mySeq: number): PairingOutcome => (cancelledSeq === mySeq ? { status: 'cancelled' } : { status: 'stale' });
  const cancel = (): number => { cancelledSeq = seq; seq += 1; active?.abort(); active = null; return seq; };
  const pair = async (input: WidgetPairingInput): Promise<PairingOutcome> => {
    const mySeq = ++seq; active?.abort(); const controller = makeAbort(); active = controller;
    const checked = validatePairingInput(input);
    if (!checked.ok) return { status: 'invalid', seq: mySeq, error: checked.error };
    try {
      const healthRes = await fetchFn(`${checked.serverUrl}/health`, { method: 'GET', headers: { Accept: 'application/json' }, credentials: 'omit', signal: controller.signal });
      if (!isCurrent(mySeq)) return stopOutcome(mySeq);
      if (!healthRes.ok) return { status: 'unreachable', seq: mySeq, error: '这个地址没有返回工作台服务，请检查地址是否正确' };
      const health = (await healthRes.json().catch(() => null)) as { ok?: boolean } | null;
      if (!isCurrent(mySeq)) return stopOutcome(mySeq);
      if (!health || health.ok !== true) return { status: 'unreachable', seq: mySeq, error: '这个地址不像个人工作台，请检查后再试' };
    } catch { return isCurrent(mySeq) ? { status: 'unreachable', seq: mySeq, error: '无法连接这个地址，请检查地址或网络后重试' } : stopOutcome(mySeq); }
    try {
      const meRes = await fetchFn(`${checked.serverUrl}/api/auth/me`, { method: 'GET', headers: { Accept: 'application/json', Authorization: `Bearer ${checked.token}` }, credentials: 'omit', signal: controller.signal });
      if (!isCurrent(mySeq)) return stopOutcome(mySeq);
      if (meRes.status === 401 || meRes.status === 403) return { status: 'unauthorized', seq: mySeq, error: '访问密钥无效或已失效，请重新生成后再试' };
      if (!meRes.ok) return { status: 'error', seq: mySeq, error: '连接失败，请检查密钥权限后重试' };
      const data = (await meRes.json().catch(() => null)) as { actor?: Record<string, unknown>; user?: Record<string, unknown> } | null;
      if (!isCurrent(mySeq)) return stopOutcome(mySeq);
      const principal = data?.actor ?? data?.user;
      const userId = String(principal?.userId ?? principal?.id ?? '').trim();
      if (!principal || !userId) return { status: 'error', seq: mySeq, error: '对方没有返回有效的账号信息，请稍后重试' };
      if (active === controller) active = null;
      return {
        status: 'paired', seq: mySeq, serverUrl: checked.serverUrl, token: checked.token,
        user: { userId, username: String(principal.username ?? '').trim(), displayName: String(principal.displayName ?? principal.username ?? '').trim(), tenantId: String(principal.tenantId ?? 'default').trim() || 'default' },
      };
    } catch { return isCurrent(mySeq) ? { status: 'error', seq: mySeq, error: '连接失败，请检查地址、密钥和网络后重试' } : stopOutcome(mySeq); }
  };
  return { currentSeq: () => seq, isCurrent, cancel, pair };
}
export type PersistPairingOutcome = { status: 'saved' } | { status: 'stale' } | { status: 'failed'; error: string };
export async function persistPairingIfCurrent(
  controller: Pick<PairingController, 'isCurrent'>,
  outcome: PairingOutcome,
  persist: (config: WidgetPairingInput, shouldCommit?: () => boolean) => Promise<{ ok: boolean; error?: string; skipped?: boolean }>
): Promise<PersistPairingOutcome> {
  if (outcome.status !== 'paired' || !controller.isCurrent(outcome.seq)) return { status: 'stale' };
  const saved = await persist({ serverUrl: outcome.serverUrl, token: outcome.token }, () => controller.isCurrent(outcome.seq));
  if (saved.skipped || !controller.isCurrent(outcome.seq)) return { status: 'stale' };
  if (!saved.ok) return { status: 'failed', error: saved.error || '保存连接失败，请重试' };
  return { status: 'saved' };
}
export async function clearPairingBindingOnAuthRevoked(status: number, persist: (config: WidgetPairingInput) => Promise<{ ok: boolean; error?: string }>): Promise<boolean> {
  if (status !== 401) return false;
  return (await persist({ serverUrl: '', token: '' })).ok;
}
