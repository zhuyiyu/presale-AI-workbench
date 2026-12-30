import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { accessSync, constants as fsConstants, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Actor } from '@workbench/shared';
import {
  CLI_AGENT_MODES,
  CLI_DRIVER_REGISTRY,
  type CliAgentMode,
  type CliDriverDefinition,
} from '../../../../plugins/local-agent/drivers.mjs';
import { nowIso } from '../db/client.js';
import { resolveStandaloneOwner } from '../auth/service.js';
import { DomainError, safeJsonParse } from '../db/repositories.js';
import type {
  RelayCatalog,
  RelayCatalogModel,
  RelayChatMessage,
  RelayConnectedAgent,
} from './relay-bridge.js';

export { CLI_AGENT_MODES, CLI_DRIVER_REGISTRY, type CliAgentMode, type CliDriverDefinition };
export type LocalAgentMode = 'disabled' | 'openai_compat' | CliAgentMode;

export interface LocalAgentConfig {
  mode: LocalAgentMode;
  name: string;
  endpoint: string;
  model: string;
  localToken: string;
  cliBin: string;
}

export interface PublicLocalAgentConfig {
  mode: LocalAgentMode;
  name: string;
  endpoint: string;
  model: string;
  hasLocalToken: boolean;
  cliBin: string;
}

export const DEFAULT_LOCAL_AGENT_CONFIG: LocalAgentConfig = {
  mode: 'disabled',
  name: '',
  endpoint: '',
  model: '',
  localToken: '',
  cliBin: '',
};

const LOCAL_AGENT_MODES = new Set<LocalAgentMode>([
  'disabled',
  'openai_compat',
  'cli_claude',
  'cli_codex',
  'cli_opencode',
]);

const CLI_CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const CLI_SHELL_METACHARS_RE = /[;&|`$<>^%!"]/;
const OPENCODE_MODEL_RE = /^[A-Za-z0-9._:/-]{1,120}$/;
const IMAGE_DATA_URL_GLOBAL_RE = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g;

export function computeLocalConfigFingerprint(cfg: LocalAgentConfig): string {
  const tokenHash = cfg.localToken
    ? createHash('sha256').update(cfg.localToken).digest('hex').slice(0, 16)
    : '';
  const payload = JSON.stringify([
    cfg.mode,
    cfg.name.trim(),
    cfg.endpoint.trim(),
    cfg.model.trim(),
    cfg.cliBin.trim(),
    tokenHash,
  ]);
  return createHash('sha256').update(payload).digest('hex');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export interface OutboundUrlPolicy {
  allowLoopbackHttp?: boolean;
  allowedHosts?: string[];
  allowPrivateNetwork?: boolean;
}

export type OutboundUrlValidation =
  | { ok: true; normalized: string }
  | { ok: false; reason: string };

export interface LocalAgentTestExecution {
  command: string;
  args: string[];
}

export interface LocalAgentDeploymentPolicy {
  mode: 'disabled' | 'standalone' | 'cloud-fixed' | 'test';
  ownerUserId?: string;
  fixedEndpoint?: string;
  fixedModel?: string;
  allowLoopbackHttp?: boolean;
  allowedOutboundHosts?: string[];
  testCliExecution?: LocalAgentTestExecution;
  allowCli?: boolean;
  localCliDisabled?: boolean;
}

export function isLocalCliDisabled(policy?: LocalAgentDeploymentPolicy): boolean {
  return policy?.localCliDisabled === true || process.env.WB_DISABLE_LOCAL_CLI === '1';
}

export const DISABLED_LOCAL_AGENT_POLICY: LocalAgentDeploymentPolicy = Object.freeze({
  mode: 'disabled',
});

export interface LocalAgentAccessDecision {
  allowed: boolean;
  reason: string;
  ownerUserId: string | null;
  policy: LocalAgentDeploymentPolicy;
  allowCli: boolean;
}

function isLoopbackHostname(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  return false;
}

function isSyntheticReservedHost(host: string): boolean {
  const h = host.toLowerCase();
  return (
    h === 'example.com' ||
    h.endsWith('.example.com') ||
    h.endsWith('.example') ||
    h.endsWith('.test') ||
    h.endsWith('.invalid') ||
    h.endsWith('.localhost')
  );
}

function isPrivateOrReservedIp(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const family = isIP(host);
  if (family === 4) {
    const parts = host.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = parts as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a >= 224) return true;
    return false;
  }
  if (family === 6) {
    if (host === '::1' || host === '::') return true;
    if (host.startsWith('fe8') || host.startsWith('fe9') || host.startsWith('fea') || host.startsWith('feb')) {
      return true;
    }
    if (host.startsWith('fc') || host.startsWith('fd')) return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host);
    if (mapped) return isPrivateOrReservedIp(mapped[1]!);
    return false;
  }
  return false;
}

function hostAllowedByPolicy(hostname: string, port: string, policy: OutboundUrlPolicy): boolean {
  const list = (policy.allowedHosts ?? [])
    .map((entry) => String(entry).trim().toLowerCase())
    .filter(Boolean);
  if (list.length === 0) return false;
  const bare = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const withPort = port ? `${bare}:${port}` : bare;
  return list.some((normalized) => normalized === bare || normalized === withPort);
}

function isLoopbackAddress(rawAddress: string): boolean {
  const address = rawAddress.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const family = isIP(address);
  if (family === 4) return address.startsWith('127.');
  if (family === 6) {
    if (address === '::1') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(address);
    if (mapped) return isLoopbackAddress(mapped[1]!);
  }
  return false;
}

/**
 * Validates and normalizes an outbound gateway/STT endpoint URL.
 * Defaults to HTTPS; HTTP is only allowed for explicitly approved loopback hosts.
 * Rejects embedded credentials, fragments, query strings, and private/link-local IPs.
 */
export function validateOutboundUrl(
  raw: unknown,
  policy: OutboundUrlPolicy = {},
  options: { stripTrailingSlash?: boolean } = {}
): OutboundUrlValidation {
  if (typeof raw !== 'string') {
    return { ok: false, reason: '端点地址必须是字符串' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, reason: '请填写端点地址' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: '端点地址格式无效，请填写 http:// 或 https:// 地址' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: '端点地址仅支持 http:// 或 https://' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: '端点地址不能包含用户名或密码' };
  }
  if (parsed.hash) {
    return { ok: false, reason: '端点地址不能包含片段（#）' };
  }
  if (parsed.search) {
    return { ok: false, reason: '端点地址不能包含查询参数或密钥查询串' };
  }
  if (!parsed.hostname) {
    return { ok: false, reason: '端点地址缺少主机名' };
  }
  const hostname = parsed.hostname.toLowerCase();
  const loopback = isLoopbackHostname(hostname);
  // Fail-closed: the deployment target allowlist is mandatory for every destination,
  // including loopback hosts. allowLoopbackHttp only relaxes the HTTP protocol rule and
  // can never bypass the allowlist.
  const allowlist = (policy.allowedHosts ?? []).filter((entry) => String(entry).trim());
  if (allowlist.length === 0) {
    return { ok: false, reason: '出站允许名单为空，已拒绝未批准的目标' };
  }
  if (!hostAllowedByPolicy(hostname, parsed.port, policy)) {
    return { ok: false, reason: '端点主机不在当前部署允许的目标列表中' };
  }
  if (loopback) {
    if (parsed.protocol === 'http:' && policy.allowLoopbackHttp !== true) {
      return { ok: false, reason: '本机回环 HTTP 端点需显式批准' };
    }
  } else {
    if (parsed.protocol !== 'https:') {
      return { ok: false, reason: '默认仅支持 HTTPS，HTTP 仅限显式批准的本机回环地址' };
    }
    if (
      isIP(hostname.replace(/^\[|\]$/g, '')) !== 0 &&
      isPrivateOrReservedIp(hostname) &&
      policy.allowPrivateNetwork !== true
    ) {
      return { ok: false, reason: '不允许访问未批准的内网或链路本地地址' };
    }
  }
  let normalized = parsed.toString();
  if (options.stripTrailingSlash) {
    normalized = normalized.replace(/\/+$/, '') || `${parsed.protocol}//${parsed.host}`;
  }
  return { ok: true, normalized };
}

export type ResolvedOutboundValidation =
  | { ok: true; normalized: string; resolvedAddresses: string[] }
  | { ok: false; reason: string };

export interface ResolvedOutboundOptions {
  stripTrailingSlash?: boolean;
  lookupTimeoutMs?: number;
  signal?: AbortSignal;
  lookupFn?: (host: string) => Promise<Array<{ address: string; family: number }>>;
}

/**
 * Fail-closed async DNS validation. Resolves the hostname once and returns the validated IPs
 * so callers can pin the actual HTTP/HTTPS connection to them (no second DNS lookup / rebinding).
 * DNS failure, empty answers, or timeout always reject.
 */
export async function validateOutboundUrlResolved(
  raw: unknown,
  policy: OutboundUrlPolicy = {},
  options: ResolvedOutboundOptions = {}
): Promise<ResolvedOutboundValidation> {
  const basic = validateOutboundUrl(raw, policy, options);
  if (!basic.ok) return basic;
  const parsed = new URL(basic.normalized);
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const loopback = isLoopbackHostname(host);
  if (isIP(host) !== 0) {
    return { ok: true, normalized: basic.normalized, resolvedAddresses: [host] };
  }

  const timeoutMs = Math.max(1, options.lookupTimeoutMs ?? 1500);
  if (options.signal?.aborted) {
    return { ok: false, reason: '端点主机解析已取消' };
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  let onAbort: (() => void) | null = null;
  let records: Array<{ address: string; family: number }>;
  try {
    const lookupFn =
      options.lookupFn ??
      ((target: string) => lookup(target, { all: true, verbatim: true }));
    records = await Promise.race([
      lookupFn(host),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('dns_timeout')), timeoutMs);
        if (options.signal) {
          onAbort = () => reject(new Error('dns_aborted'));
          options.signal.addEventListener('abort', onAbort, { once: true });
        }
      }),
    ]);
  } catch {
    return {
      ok: false,
      reason: options.signal?.aborted ? '端点主机解析已取消' : '端点主机解析失败，已拒绝连接',
    };
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort && options.signal) {
      options.signal.removeEventListener('abort', onAbort);
    }
  }

  if (!Array.isArray(records) || records.length === 0) {
    return { ok: false, reason: '端点主机解析失败，已拒绝连接' };
  }
  const resolvedAddresses: string[] = [];
  for (const record of records) {
    const address = typeof record?.address === 'string' ? record.address.trim() : '';
    if (!address || isIP(address) === 0) {
      return { ok: false, reason: '端点主机解析结果无效，已拒绝连接' };
    }
    if (loopback) {
      // localhost / loopback hostnames must resolve exclusively to loopback addresses;
      // any non-loopback answer is treated as DNS hijacking / rebinding and rejected.
      if (!isLoopbackAddress(address)) {
        return { ok: false, reason: '本机回环主机解析到非回环地址，已拒绝连接' };
      }
    } else if (
      isPrivateOrReservedIp(address) &&
      policy.allowPrivateNetwork !== true
    ) {
      return { ok: false, reason: '端点主机解析到未批准的内网或链路本地地址' };
    }
    if (!resolvedAddresses.includes(address)) resolvedAddresses.push(address);
  }
  if (resolvedAddresses.length === 0) {
    return { ok: false, reason: '端点主机解析失败，已拒绝连接' };
  }
  return { ok: true, normalized: basic.normalized, resolvedAddresses };
}

function stripIpBrackets(address: string): string {
  return address.trim().replace(/^\[|\]$/g, '');
}

export interface PinnedOutboundRequestInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array | FormData | null;
  signal?: AbortSignal;
}

async function serializePinnedBody(
  body: PinnedOutboundRequestInit['body'],
  headers: Record<string, string>
): Promise<Buffer | null> {
  if (body === undefined || body === null) return null;
  if (body instanceof FormData) {
    const encoded = new Response(body);
    const contentType = encoded.headers.get('content-type');
    if (contentType && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = contentType;
    }
    return Buffer.from(await encoded.arrayBuffer());
  }
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  return Buffer.from(body);
}

/**
 * Performs one HTTP/HTTPS request pinned to an already validated IP address.
 * - Connects to the resolved IP directly (no second DNS lookup).
 * - Preserves the original Host header and HTTPS SNI/certificate verification (servername).
 * - Rejects redirects (equivalent to redirect: 'error').
 */
export async function fetchPinnedOutbound(
  normalizedUrl: string,
  init: PinnedOutboundRequestInit,
  resolvedAddresses: string[]
): Promise<Response> {
  const parsed = new URL(normalizedUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('unsupported_protocol');
  }
  const addresses = resolvedAddresses.map(stripIpBrackets).filter(Boolean);
  if (addresses.length === 0) throw new Error('dns_pin_missing');

  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(init.headers ?? {})) {
    if (key.toLowerCase() === 'host') continue;
    headers[key] = value;
  }
  const bodyBuffer = await serializePinnedBody(init.body, headers);
  headers.Host = parsed.host;
  if (bodyBuffer) headers['Content-Length'] = String(bodyBuffer.length);

  const originalHost = stripIpBrackets(parsed.hostname);
  const method = (init.method ?? 'GET').toUpperCase();
  let lastError: unknown = new Error('connection_failed');

  for (const address of addresses) {
    if (init.signal?.aborted) {
      const abortErr = new Error('aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    // Only connection-establishment failures before any request bytes can be written may
    // retry the next validated address. Once the socket connects (or a response arrives),
    // any error/timeout/disconnect fails immediately so POST requests are never re-sent.
    let requestDispatched = false;
    try {
      const response = await new Promise<Response>((resolve, reject) => {
        let settled = false;
        const fail = (err: unknown) => {
          if (settled) return;
          settled = true;
          reject(err);
        };
        const succeed = (res: Response) => {
          if (settled) return;
          settled = true;
          resolve(res);
        };
        const requestFn = parsed.protocol === 'https:' ? httpsRequest : httpRequest;
        let req: ReturnType<typeof httpRequest>;
        try {
          req = requestFn(
            {
              protocol: parsed.protocol,
              hostname: address,
              port: parsed.port ? Number(parsed.port) : undefined,
              path: `${parsed.pathname}${parsed.search}`,
              method,
              headers,
              ...(parsed.protocol === 'https:' && isIP(originalHost) === 0
                ? { servername: originalHost }
                : {}),
              rejectUnauthorized: true,
              agent: false,
              signal: init.signal,
            },
            (res) => {
              requestDispatched = true;
              const status = res.statusCode ?? 0;
              if (status >= 300 && status < 400) {
                res.resume();
                fail(new Error('redirect_blocked'));
                return;
              }
              const chunks: Buffer[] = [];
              let total = 0;
              const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
              res.on('data', (chunk: Buffer) => {
                total += chunk.length;
                if (total > MAX_RESPONSE_BYTES) {
                  res.destroy();
                  fail(new Error('response_too_large'));
                  return;
                }
                chunks.push(Buffer.from(chunk));
              });
              res.on('error', fail);
              res.on('end', () => {
                if (settled) return;
                const outHeaders = new Headers();
                for (const [key, value] of Object.entries(res.headers)) {
                  if (Array.isArray(value)) {
                    for (const v of value) outHeaders.append(key, v);
                  } else if (value !== undefined) {
                    outHeaders.set(key, String(value));
                  }
                }
                const statusCode = status || 502;
                const nullBody = statusCode === 204 || statusCode === 205 || statusCode === 304;
                succeed(
                  new Response(nullBody ? null : Buffer.concat(chunks), {
                    status: statusCode,
                    statusText: res.statusMessage ?? '',
                    headers: outHeaders,
                  })
                );
              });
            }
          );
        } catch (err) {
          fail(err);
          return;
        }
        req.on('socket', (socket) => {
          socket.once('connect', () => {
            requestDispatched = true;
          });
          socket.once('secureConnect', () => {
            requestDispatched = true;
          });
        });
        req.on('error', fail);
        if (bodyBuffer) req.write(bodyBuffer);
        req.end();
      });
      return response;
    } catch (err) {
      lastError = err;
      const message = err instanceof Error ? err.message : '';
      const name = err instanceof Error ? err.name : '';
      if (
        name === 'AbortError' ||
        name === 'TimeoutError' ||
        message === 'redirect_blocked' ||
        message === 'response_too_large' ||
        /aborted|timeout/i.test(message)
      ) {
        throw err;
      }
      if (requestDispatched) throw err;
      if (init.signal?.aborted) {
        const abortErr = new Error('aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
    }
  }
  throw lastError;
}

export function toOutboundUrlPolicy(policy: LocalAgentDeploymentPolicy): OutboundUrlPolicy {
  const explicitHosts = (policy.allowedOutboundHosts ?? [])
    .map((host) => String(host).trim())
    .filter(Boolean);
  // Standalone desktop and test deployments explicitly opt into loopback HTTP; give them a
  // loopback-only default allowlist when no explicit hosts are configured. Cloud modes never
  // receive a default allowlist and remain fail-closed.
  const defaultLoopbackHosts =
    (policy.mode === 'standalone' || policy.mode === 'test') &&
    policy.allowLoopbackHttp === true &&
    explicitHosts.length === 0;
  return {
    allowLoopbackHttp: Boolean(policy.allowLoopbackHttp),
    allowedHosts: defaultLoopbackHosts
      ? ['127.0.0.1', 'localhost', '::1']
      : explicitHosts.length > 0
        ? explicitHosts
        : policy.allowedOutboundHosts,
  };
}

export function resolveDefaultLocalAgentDeploymentPolicy(options: {
  standaloneDesktop?: boolean;
  bindHost?: string;
  env?: NodeJS.ProcessEnv;
}): LocalAgentDeploymentPolicy {
  const env = options.env ?? process.env;
  const bindHost = (options.bindHost ?? '127.0.0.1').trim().toLowerCase();
  const loopbackBind =
    bindHost === '127.0.0.1' || bindHost === 'localhost' || bindHost === '::1' || bindHost === '[::1]';
  if (options.standaloneDesktop === true && loopbackBind) {
    const localCliDisabled = env.WB_DISABLE_LOCAL_CLI === '1';
    // CLI execution stays OFF by default until a native-picker path is explicitly approved
    // via POST /api/internal/local-agent-path (and WB_DISABLE_LOCAL_CLI is not set).
    return { mode: 'standalone', allowLoopbackHttp: true, allowCli: false, localCliDisabled };
  }
  const owner = (env.WB_LOCAL_AGENT_OWNER_USER_ID ?? '').trim();
  const endpoint = (env.WB_LOCAL_AGENT_ENDPOINT ?? '').trim();
  const allowedHosts = (env.WB_OUTBOUND_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const allowLoopback = env.WB_ALLOW_INSECURE_LOOPBACK_HTTP === '1';
  if (owner && endpoint) {
    return {
      mode: 'cloud-fixed',
      ownerUserId: owner,
      fixedEndpoint: endpoint,
      allowLoopbackHttp: allowLoopback,
      allowCli: false,
      allowedOutboundHosts: allowedHosts.length > 0 ? allowedHosts : undefined,
    };
  }
  return {
    mode: 'disabled',
    allowLoopbackHttp: allowLoopback,
    allowedOutboundHosts: allowedHosts.length > 0 ? allowedHosts : undefined,
  };
}

export function isCliAgentMode(mode: LocalAgentMode): mode is CliAgentMode {
  return mode === 'cli_claude' || mode === 'cli_codex' || mode === 'cli_opencode';
}

function defaultNameForMode(mode: LocalAgentMode): string {
  switch (mode) {
    case 'openai_compat':
      return '本地 Agent 网关';
    case 'cli_claude':
    case 'cli_codex':
    case 'cli_opencode':
      return CLI_DRIVER_REGISTRY[mode].displayName;
    default:
      return '';
  }
}

function sanitizeApprovedCliDisplayName(
  driverId: CliAgentMode,
  rawDisplayName: string,
  executablePath: string
): string {
  const cleanName = rawDisplayName.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80);
  return !cleanName || /[\\/]/.test(cleanName) || cleanName.includes(executablePath)
    ? defaultNameForMode(driverId)
    : cleanName;
}

function driverLabelForMode(mode: LocalAgentMode): string {
  switch (mode) {
    case 'openai_compat':
      return 'local-openai-compat';
    case 'cli_claude':
    case 'cli_codex':
    case 'cli_opencode':
      return CLI_DRIVER_REGISTRY[mode].driverLabel;
    default:
      return '';
  }
}

function defaultModelForMode(mode: LocalAgentMode): string {
  switch (mode) {
    case 'openai_compat':
      return 'local-agent';
    // Keep the historical catalog model IDs for claude/codex for API compatibility.
    case 'cli_claude':
      return 'cli-claude';
    case 'cli_codex':
      return 'cli-codex';
    case 'cli_opencode':
      return CLI_DRIVER_REGISTRY.cli_opencode.defaultModel;
    default:
      return '';
  }
}

function isConfigConfigured(
  cfg: LocalAgentConfig,
  policy: LocalAgentDeploymentPolicy = DISABLED_LOCAL_AGENT_POLICY,
  outboundPolicy: OutboundUrlPolicy = toOutboundUrlPolicy(policy),
  hasApprovedDriver = false
): boolean {
  if (cfg.mode === 'openai_compat') {
    return validateOutboundUrl(cfg.endpoint, outboundPolicy).ok;
  }
  if (isCliAgentMode(cfg.mode)) {
    if (isLocalCliDisabled(policy)) return false;
    if (policy.mode === 'cloud-fixed' || policy.mode === 'disabled') return false;
    return hasApprovedDriver;
  }
  return false;
}

function buildConnectedAgent(
  cfg: LocalAgentConfig,
  approvedDisplayName?: string | null
): RelayConnectedAgent {
  return {
    name: cfg.name || approvedDisplayName || defaultNameForMode(cfg.mode),
    driver: driverLabelForMode(cfg.mode),
    version: 'local',
  };
}

const FORBIDDEN_WEB_CLI_PATH_FIELDS = ['cliBin', 'binaryPath', 'command'] as const;

export function assertNoCustomCliPathInput(raw: unknown): void {
  const stack: unknown[] = [raw];
  const seen = new Set<object>();
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    if (isPlainObject(cur)) {
      for (const field of FORBIDDEN_WEB_CLI_PATH_FIELDS) {
        const val = cur[field];
        if (val !== undefined && val !== null && val !== '') {
          throw new DomainError(
            403,
            'forbidden',
            '禁止通过网页自由指定本机可执行路径，请通过桌面原生选择器批准'
          );
        }
      }
    }
    for (const child of Object.values(cur)) {
      if (child && typeof child === 'object') stack.push(child);
    }
  }
}

export function assertApprovedCliModeForBridge(
  bridge: LocalAgentBridge,
  decision: LocalAgentAccessDecision,
  mode: LocalAgentMode
): void {
  if (isCliAgentMode(mode) && (!decision.allowCli || !bridge.hasApprovedCli(mode))) {
    throw new DomainError(403, 'forbidden', '当前部署不允许本机 CLI 桥接或该程序尚未批准');
  }
}

export function normalizeLocalAgentConfig(
  raw: unknown,
  existing?: LocalAgentConfig,
  outboundPolicy: OutboundUrlPolicy = {}
): LocalAgentConfig {
  const base: LocalAgentConfig = existing
    ? { ...existing }
    : { ...DEFAULT_LOCAL_AGENT_CONFIG };

  if (!isPlainObject(raw)) {
    return base;
  }

  let mode: LocalAgentMode = base.mode;
  if (raw.mode !== undefined) {
    if (typeof raw.mode !== 'string' || !LOCAL_AGENT_MODES.has(raw.mode as LocalAgentMode)) {
      throw new DomainError(
        400,
        'validation_error',
        '本地 Agent 模式无效，仅支持 disabled、openai_compat、cli_claude、cli_codex、cli_opencode'
      );
    }
    mode = raw.mode as LocalAgentMode;
  }

  let name = base.name;
  if (raw.name !== undefined) {
    name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 80) : '';
  }

  let endpoint = base.endpoint;
  let endpointExplicitlyCleared = false;
  if (raw.endpoint !== undefined) {
    if (typeof raw.endpoint !== 'string') {
      throw new DomainError(400, 'validation_error', '本地 Agent 端点地址必须是字符串');
    }
    endpoint = raw.endpoint.trim();
    endpointExplicitlyCleared = endpoint === '';
  }
  const legacyEmptyOpenAiBase = base.mode === 'openai_compat' && !base.endpoint;
  if (endpoint) {
    const checked = validateOutboundUrl(endpoint, outboundPolicy);
    if (!checked.ok) {
      throw new DomainError(400, 'validation_error', `本地 Agent 端点地址无效：${checked.reason}`);
    }
    endpoint = checked.normalized;
  } else if (mode === 'openai_compat' && !endpointExplicitlyCleared && !legacyEmptyOpenAiBase) {
    throw new DomainError(
      400,
      'validation_error',
      '请填写本地 Agent 网关的 http:// 或 https:// 端点地址'
    );
  }

  let model = base.model;
  if (raw.model !== undefined) {
    model = typeof raw.model === 'string' ? raw.model.trim() : '';
  }
  if (mode === 'cli_opencode') {
    if (model && !OPENCODE_MODEL_RE.test(model)) {
      throw new DomainError(400, 'validation_error', '模型名称包含非法字符');
    }
  } else {
    model = model.slice(0, 120);
  }

  let cliBin = base.cliBin;
  if (raw.cliBin !== undefined) {
    if (raw.cliBin === null) {
      cliBin = '';
    } else if (typeof raw.cliBin !== 'string') {
      throw new DomainError(400, 'validation_error', '本地 CLI 路径必须是字符串');
    } else {
      const trimmed = raw.cliBin.trim();
      if (CLI_CONTROL_CHARS_RE.test(trimmed) || CLI_SHELL_METACHARS_RE.test(trimmed)) {
        throw new DomainError(
          400,
          'validation_error',
          '本地 CLI 路径包含非法字符（禁止换行或 Shell 控制字符）'
        );
      }
      cliBin = trimmed.slice(0, 240);
    }
  }

  let localToken = base.localToken;
  if (raw.clearLocalToken === true) {
    localToken = '';
  } else if (typeof raw.localToken === 'string') {
    localToken = raw.localToken.trim();
  } else if (raw.localToken !== undefined && raw.localToken !== null) {
    throw new DomainError(400, 'validation_error', '本地网关令牌必须是字符串');
  }

  // Compute the final normalized target first; reusing a stored token is only valid when
  // BOTH the previously stored address and the new address are valid and identical.
  // Any other transition with a stored token requires a fresh token or explicit clear;
  // disabling the bridge or clearing the bound address immediately drops any unbound token.
  const baseChecked = base.endpoint
    ? validateOutboundUrl(base.endpoint, outboundPolicy)
    : null;
  const hasNewToken =
    typeof raw.localToken === 'string' && raw.localToken.trim() !== '';
  const explicitClear = raw.clearLocalToken === true;
  const bothAddressesValidAndEqual = Boolean(
    base.endpoint &&
      endpoint &&
      baseChecked &&
      baseChecked.ok &&
      baseChecked.normalized === endpoint
  );
  if (
    base.localToken &&
    !explicitClear &&
    !hasNewToken &&
    endpoint &&
    !bothAddressesValidAndEqual
  ) {
    throw new DomainError(
      400,
      'validation_error',
      '网关地址已变更，请重新填写本地网关令牌'
    );
  }
  if (mode !== 'openai_compat' || !endpoint) {
    localToken = '';
  }

  return { mode, name, endpoint, model, localToken, cliBin };
}

/**
 * Public projection of local agent config. NEVER includes localToken plaintext or server CLI path.
 */
export function toPublicLocalAgentConfig(
  cfg: LocalAgentConfig,
  approvedDisplayName?: string | null
): PublicLocalAgentConfig {
  return {
    mode: cfg.mode,
    name: cfg.name || approvedDisplayName || '',
    endpoint: cfg.endpoint,
    model: cfg.model,
    hasLocalToken: Boolean(cfg.localToken),
    cliBin: '',
  };
}

export function disabledPublicLocalAgentConfig(): PublicLocalAgentConfig {
  return {
    mode: 'disabled',
    name: '',
    endpoint: '',
    model: '',
    hasLocalToken: false,
    cliBin: '',
  };
}

export interface ResolvedCliInvocation {
  command: string;
  args: string[];
  useStdin: boolean;
  viaCmd: boolean;
  windowsHide: boolean;
}

function validateCliBinPath(rawBin: string): string {
  const bin = typeof rawBin === 'string' ? rawBin.trim() : '';
  if (!bin) {
    throw new DomainError(400, 'validation_error', '本地 CLI 路径无效');
  }
  if (CLI_CONTROL_CHARS_RE.test(bin) || CLI_SHELL_METACHARS_RE.test(bin)) {
    throw new DomainError(
      400,
      'validation_error',
      '本地 CLI 路径包含非法字符（禁止换行或 Shell 控制字符）'
    );
  }
  return bin;
}

function isExecutableCliPath(rawBin: string): boolean {
  try {
    const bin = validateCliBinPath(rawBin);
    if (!isAbsolute(bin) && !/^[A-Za-z]:[\\/]/.test(bin)) return false;
    if (!statSync(bin).isFile()) return false;
    accessSync(bin, process.platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function validateCliModel(mode: CliAgentMode, rawModel: unknown): string {
  if (mode !== 'cli_opencode') return '';
  if (rawModel === undefined || rawModel === null) return '';
  if (typeof rawModel !== 'string') {
    throw new DomainError(400, 'validation_error', '模型名称包含非法字符');
  }
  const model = rawModel.trim();
  if (!model) return '';
  if (!OPENCODE_MODEL_RE.test(model)) {
    throw new DomainError(400, 'validation_error', '模型名称包含非法字符');
  }
  return model;
}

function joinWindowsPath(dir: string, file: string): string {
  const normalizedDir = dir.replace(/[\\/]+$/, '');
  if (!normalizedDir) return file;
  return `${normalizedDir}\\${file}`;
}

function resolveWindowsBatchOrExe(
  bin: string,
  pathEnv: string,
  existsFn: (p: string) => boolean
): { resolvedBin: string; isBatch: boolean } {
  const lower = bin.toLowerCase();
  if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
    return { resolvedBin: bin, isBatch: true };
  }
  if (lower.endsWith('.exe') || lower.endsWith('.com')) {
    return { resolvedBin: bin, isBatch: false };
  }

  const hasSeparator = /[\\/]/.test(bin);
  const lastSep = Math.max(bin.lastIndexOf('\\'), bin.lastIndexOf('/'));
  const baseName = lastSep >= 0 ? bin.slice(lastSep + 1) : bin;
  if (baseName.includes('.')) {
    // Explicit binary with a non-batch extension (e.g. .mjs/.ps1): run directly.
    return { resolvedBin: bin, isBatch: false };
  }

  if (hasSeparator) {
    const exePath = `${bin}.exe`;
    if (existsFn(exePath)) return { resolvedBin: exePath, isBatch: false };
    const cmdPath = `${bin}.cmd`;
    if (existsFn(cmdPath)) return { resolvedBin: cmdPath, isBatch: true };
    const batPath = `${bin}.bat`;
    if (existsFn(batPath)) return { resolvedBin: batPath, isBatch: true };
    return { resolvedBin: bin, isBatch: false };
  }

  for (const rawDir of pathEnv.split(';')) {
    let dir = rawDir.trim();
    if (dir.startsWith('"') && dir.endsWith('"') && dir.length >= 2) {
      dir = dir.slice(1, -1).trim();
    }
    if (!dir) continue;
    const exeCandidate = joinWindowsPath(dir, `${bin}.exe`);
    if (existsFn(exeCandidate)) return { resolvedBin: exeCandidate, isBatch: false };
    const cmdCandidate = joinWindowsPath(dir, `${bin}.cmd`);
    if (existsFn(cmdCandidate)) return { resolvedBin: cmdCandidate, isBatch: true };
    const batCandidate = joinWindowsPath(dir, `${bin}.bat`);
    if (existsFn(batCandidate)) return { resolvedBin: batCandidate, isBatch: true };
  }

  return { resolvedBin: bin, isBatch: false };
}

/**
 * Pure, unit-testable CLI invocation resolver. Prevents shell injection on all platforms and
 * safely routes Windows .cmd/.bat shims through cmd.exe with prompts delivered via stdin only.
 */
export function resolveCliInvocation(options: {
  mode: CliAgentMode;
  cliBin: string;
  model?: string;
  prompt: string;
  platform?: NodeJS.Platform;
  pathEnv?: string;
  comSpec?: string;
  existsFn?: (p: string) => boolean;
}): ResolvedCliInvocation {
  const driver = CLI_DRIVER_REGISTRY[options.mode];
  if (!driver) {
    throw new DomainError(400, 'validation_error', '本地 CLI 模式无效');
  }
  const bin = validateCliBinPath(options.cliBin);
  const model = validateCliModel(options.mode, options.model);
  const platform = options.platform ?? process.platform;

  if (platform === 'win32') {
    const existsFn = options.existsFn ?? existsSync;
    const pathEnv =
      options.pathEnv !== undefined
        ? options.pathEnv
        : process.env.PATH ?? process.env.Path ?? '';
    const { resolvedBin, isBatch } = resolveWindowsBatchOrExe(bin, pathEnv, existsFn);

    if (isBatch) {
      const safeResolvedBin = validateCliBinPath(resolvedBin);
      const comSpec =
        (options.comSpec && options.comSpec.trim()) ||
        process.env.ComSpec ||
        process.env.COMSPEC ||
        'cmd.exe';
      return {
        command: comSpec,
        args: ['/d', '/s', '/c', safeResolvedBin, ...driver.buildStdinArgs(model)],
        useStdin: true,
        viaCmd: true,
        windowsHide: true,
      };
    }

    return {
      command: resolvedBin,
      args: driver.buildStdinArgs(model),
      useStdin: true,
      viaCmd: false,
      windowsHide: true,
    };
  }

  return {
    command: bin,
    args: driver.buildStdinArgs(model),
    useStdin: true,
    viaCmd: false,
    windowsHide: true,
  };
}

export function buildSpawnArgsForInvocation(
  invocation: ResolvedCliInvocation
): { args: string[]; windowsVerbatimArguments: boolean } {
  if (!invocation.viaCmd) {
    return { args: invocation.args, windowsVerbatimArguments: false };
  }
  if (
    invocation.args.length < 4 ||
    invocation.args[0] !== '/d' ||
    invocation.args[1] !== '/s' ||
    invocation.args[2] !== '/c'
  ) {
    throw new DomainError(400, 'validation_error', '本地 CLI 调用参数无效');
  }
  const targetBin = validateCliBinPath(invocation.args[3]!);
  const restArgs = invocation.args.slice(4);
  for (const arg of restArgs) {
    if (CLI_CONTROL_CHARS_RE.test(arg) || CLI_SHELL_METACHARS_RE.test(arg) || /\s/.test(arg)) {
      throw new DomainError(400, 'validation_error', '本地 CLI 调用参数包含非法字符');
    }
  }
  const inner = [`"${targetBin}"`, ...restArgs].join(' ');
  return {
    args: ['/d', '/s', '/c', `"${inner}"`],
    windowsVerbatimArguments: true,
  };
}

function parseStoredConfig(rawJson: string): LocalAgentConfig {
  let parsed: unknown = safeJsonParse<unknown>(rawJson, null);
  if (typeof parsed === 'string') {
    parsed = safeJsonParse<unknown>(parsed, null);
  }
  if (!isPlainObject(parsed)) {
    return { ...DEFAULT_LOCAL_AGENT_CONFIG };
  }
  // Reading stored configs must not apply deployment outbound allowlists (those are enforced
  // on save/test/use); otherwise switching policy would silently drop stored configs.
  let storedHost: string[] = [];
  if (typeof parsed.endpoint === 'string' && parsed.endpoint.trim()) {
    try {
      storedHost = [new URL(parsed.endpoint.trim()).host];
    } catch {
      storedHost = [];
    }
  }
  try {
    const normalized = normalizeLocalAgentConfig(parsed, DEFAULT_LOCAL_AGENT_CONFIG, {
      allowLoopbackHttp: true,
      allowPrivateNetwork: true,
      allowedHosts: storedHost,
    });
    if (normalized.mode === 'openai_compat' && !normalized.endpoint) {
      return { ...DEFAULT_LOCAL_AGENT_CONFIG };
    }
    return normalized;
  } catch {
    // Corrupted/legacy config degrades safely to disabled instead of breaking API routes.
    return { ...DEFAULT_LOCAL_AGENT_CONFIG };
  }
}

function findDefaultOwnerUserId(db: DatabaseSync): string | null {
  const row = db
    .prepare(
      `SELECT id FROM users
       WHERE role = 'super_admin' AND status = 'active'
       ORDER BY created_at ASC LIMIT 1`
    )
    .get() as { id: string } | undefined;
  return row?.id ?? null;
}

function readLocalAgentConfigState(
  db: DatabaseSync,
  userId?: string | null
): { config: LocalAgentConfig; hasStoredConfig: boolean } {
  // Never fall back to the earliest super_admin here: callers must pass the already-resolved
  // deployment owner (decision.ownerUserId). A missing owner fails closed as disabled.
  const targetUserId = typeof userId === 'string' ? userId.trim() : '';
  if (!targetUserId) {
    return { config: { ...DEFAULT_LOCAL_AGENT_CONFIG }, hasStoredConfig: false };
  }
  const row = db
    .prepare(
      `SELECT value_json FROM user_settings
       WHERE user_id = ? AND setting_key = 'local_agent_config'`
    )
    .get(targetUserId) as { value_json: string } | undefined;
  if (!row) {
    return { config: { ...DEFAULT_LOCAL_AGENT_CONFIG }, hasStoredConfig: false };
  }
  return { config: parseStoredConfig(row.value_json), hasStoredConfig: true };
}

export function readLocalAgentConfig(db: DatabaseSync, userId?: string): LocalAgentConfig {
  return readLocalAgentConfigState(db, userId).config;
}

export interface LocalAgentAskOptions {
  userId?: string;
  actor?: Actor;
  messages: RelayChatMessage[];
  model?: string;
  reasoning?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface LocalAgentTestResult {
  ok: boolean;
  reply?: string;
  latencyMs: number;
  agent?: RelayConnectedAgent | null;
  error?: string;
}

function extractOpenAiContent(data: unknown): string {
  if (!isPlainObject(data)) return '';
  const choices = data.choices;
  if (!Array.isArray(choices) || choices.length === 0) return '';
  const first = choices[0];
  if (!isPlainObject(first)) return '';
  const message = first.message;
  if (!isPlainObject(message)) return '';
  const content = message.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (isPlainObject(part) && typeof part.text === 'string') return part.text;
        return '';
      })
      .join('')
      .trim();
  }
  return '';
}

function sanitizeCliText(text: string): string {
  return text.replace(IMAGE_DATA_URL_GLOBAL_RE, '[图片]');
}

function stripAnsiCodes(text: string): string {
  return text
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b[@-_]/g, '');
}

function buildCliPrompt(messages: RelayChatMessage[]): string {
  const roleLabels: Record<RelayChatMessage['role'], string> = {
    system: '[系统]',
    user: '[用户]',
    assistant: '[助手]',
  };
  const parts: string[] = [];
  for (const message of messages) {
    let text = '';
    if (typeof message.content === 'string') {
      text = sanitizeCliText(message.content);
    } else if (Array.isArray(message.content)) {
      const segments: string[] = [];
      for (const part of message.content) {
        if (part.type === 'text') segments.push(sanitizeCliText(part.text));
        else if (part.type === 'image_url') segments.push('[图片]');
      }
      text = segments.join('\n');
    }
    if (text.trim()) {
      parts.push(`${roleLabels[message.role] ?? message.role}:\n${text.trim()}`);
    }
  }
  return parts.join('\n\n');
}

function effectiveConfigForPolicy(
  cfg: LocalAgentConfig,
  policy: LocalAgentDeploymentPolicy,
  outboundPolicy: OutboundUrlPolicy = toOutboundUrlPolicy(policy),
  hasStoredConfig = false,
  hasApprovedDriver = false,
  approvedDisplayName?: string | null
): LocalAgentConfig {
  if (policy.mode === 'disabled') {
    return { ...DEFAULT_LOCAL_AGENT_CONFIG };
  }
  if (policy.mode === 'cloud-fixed') {
    // An explicitly stored disabled config must stay disabled (no network calls). Only a
    // never-saved default config adopts the deployment's fixed endpoint automatically.
    if (hasStoredConfig && cfg.mode === 'disabled') {
      return { ...DEFAULT_LOCAL_AGENT_CONFIG };
    }
    if (!policy.fixedEndpoint) return { ...DEFAULT_LOCAL_AGENT_CONFIG };
    const fixedPolicy = outboundPolicy;
    const fixedChecked = validateOutboundUrl(policy.fixedEndpoint, fixedPolicy);
    if (!fixedChecked.ok) return { ...DEFAULT_LOCAL_AGENT_CONFIG };
    const storedEndpoint = cfg.endpoint
      ? validateOutboundUrl(cfg.endpoint, fixedPolicy)
      : null;
    const sameTarget = Boolean(
      storedEndpoint && storedEndpoint.ok && storedEndpoint.normalized === fixedChecked.normalized
    );
    return {
      mode: 'openai_compat',
      name: cfg.name,
      endpoint: fixedChecked.normalized,
      model: cfg.model || policy.fixedModel || '',
      localToken: sameTarget ? cfg.localToken : '',
      cliBin: '',
    };
  }
  if (isCliAgentMode(cfg.mode)) {
    if (isLocalCliDisabled(policy) || !hasApprovedDriver) {
      return { ...DEFAULT_LOCAL_AGENT_CONFIG };
    }
    return {
      ...cfg,
      name: cfg.name || approvedDisplayName || '',
      cliBin: '',
    };
  }
  return cfg;
}

function sanitizeLocalAgentErrorMessage(err: unknown): string {
  if (err instanceof DomainError) {
    return err.message.replace(/(?:[A-Za-z]:\\|\/)[^\s'"]+/g, '[路径已隐藏]').slice(0, 200);
  }
  return '本地 Agent 连接测试失败';
}

function buildCliChildEnv(): NodeJS.ProcessEnv {
  const keys = [
    'PATH',
    'HOME',
    'USERPROFILE',
    'TMPDIR',
    'TMP',
    'TEMP',
    'LANG',
    'LC_ALL',
    'SYSTEMROOT',
    'COMSPEC',
    'PATHEXT',
    'APPDATA',
    'LOCALAPPDATA',
    'XDG_RUNTIME_DIR',
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const key of keys) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function classifyCliStderr(rawStderr: string): string {
  const lower = rawStderr.toLowerCase();
  if (!lower.trim()) return '';
  if (/unauthorized|forbidden|401|403|api[_ -]?key|auth|login|credential/.test(lower)) {
    return '鉴权失败';
  }
  if (/rate[_ -]?limit|429|quota|insufficient/.test(lower)) {
    return '触发限流或配额不足';
  }
  if (/timeout|timed out|etimedout/.test(lower)) {
    return '请求超时';
  }
  if (/econnrefused|enotfound|network|connection/.test(lower)) {
    return '网络连接失败';
  }
  if (/not found|enoent|permission denied|eacces/.test(lower)) {
    return '可执行文件不可用或无权限';
  }
  return '';
}

function killChildProcessTree(
  child: ReturnType<typeof spawn>,
  onError?: (msg: string) => void
): Promise<void> {
  const pid = child.pid;
  if (!pid || pid <= 0) {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
    return Promise.resolve();
  }
  if (process.platform === 'win32') {
    return new Promise<void>((resolveKill) => {
      try {
        const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
          shell: false,
          windowsHide: true,
          stdio: 'ignore',
        });
        let fellBack = false;
        const fallbackKill = (reason: string) => {
          if (fellBack) return;
          fellBack = true;
          onError?.(reason);
          try {
            child.kill('SIGKILL');
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code !== 'ESRCH') onError?.(`SIGKILL fallback failed: ${err instanceof Error ? err.message : String(err)}`);
          }
          resolveKill();
        };
        killer.on('error', (err) => fallbackKill(`taskkill error: ${err.message}`));
        killer.on('close', (code) => {
          if (code !== 0) fallbackKill(`taskkill exited with code ${String(code)}`);
          else resolveKill();
        });
      } catch (err) {
        onError?.(`taskkill spawn error: ${err instanceof Error ? err.message : String(err)}`);
        try {
          child.kill('SIGKILL');
        } catch (killErr) {
          const code = (killErr as NodeJS.ErrnoException)?.code;
          if (code !== 'ESRCH') {
            onError?.(`SIGKILL fallback failed: ${killErr instanceof Error ? killErr.message : String(killErr)}`);
          }
        }
        resolveKill();
      }
    });
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ESRCH') {
      onError?.(`POSIX group SIGTERM failed (${pid}): ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      child.kill('SIGTERM');
    } catch (childErr) {
      const cCode = (childErr as NodeJS.ErrnoException)?.code;
      if (cCode !== 'ESRCH') {
        onError?.(`Child SIGTERM failed (${pid}): ${childErr instanceof Error ? childErr.message : String(childErr)}`);
      }
    }
  }
  return new Promise<void>((resolveKill) => {
    const killTimer = setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'ESRCH') {
          onError?.(`POSIX group SIGKILL failed (${pid}): ${err instanceof Error ? err.message : String(err)}`);
        }
        try {
          child.kill('SIGKILL');
        } catch (childErr) {
          const cCode = (childErr as NodeJS.ErrnoException)?.code;
          if (cCode !== 'ESRCH') {
            onError?.(`Child SIGKILL failed (${pid}): ${childErr instanceof Error ? childErr.message : String(childErr)}`);
          }
        }
      }
      resolveKill();
    }, 500);
    // Tracked by pendingExecutions so drain() waits until the group SIGKILL actually fires.
    void killTimer;
  });
}

const APP_SETTINGS_CLI_APPROVALS_KEY = 'local_agent_cli_approvals';
const APP_SETTINGS_VERIFICATION_KEY = 'local_agent_verification_state';

export interface LocalAgentChannelStatusNotice {
  ownerUserId: string | null;
  source: 'local';
  online: boolean;
  reason: string;
}

export class LocalAgentBridge {
  private readonly db: DatabaseSync;
  private readonly policy: LocalAgentDeploymentPolicy;
  private readonly outboundPolicyOverride?: OutboundUrlPolicy;
  private readonly verifiedByUser = new Map<string, { fingerprint: string; verifiedAt: number }>();
  private readonly verificationEpochByUser = new Map<string, number>();
  private globalVerificationEpoch = 0;
  private readonly cleanupErrors: string[] = [];
  private readonly pendingExecutions = new Set<Promise<void>>();
  private readonly activeControllers = new Set<AbortController>();
  private readonly approvedCliDrivers = new Map<CliAgentMode, { executablePath: string; displayName: string; args?: string[] }>();
  private channelStatusListener: ((notice: LocalAgentChannelStatusNotice) => void) | null = null;

  constructor(
    db: DatabaseSync,
    policy: LocalAgentDeploymentPolicy = DISABLED_LOCAL_AGENT_POLICY,
    outboundPolicyOverride?: OutboundUrlPolicy
  ) {
    this.db = db;
    this.policy = policy;
    this.outboundPolicyOverride = outboundPolicyOverride;
    this.ensureAppSettingsTable();
    this.loadPersistentState();
    if (
      policy.allowCli === true &&
      policy.testCliExecution &&
      policy.mode !== 'cloud-fixed' &&
      policy.mode !== 'disabled'
    ) {
      for (const driverId of CLI_AGENT_MODES) {
        this.approveCliDriver(
          {
            driverId,
            executablePath: policy.testCliExecution.command,
            displayName: defaultNameForMode(driverId),
            args: policy.testCliExecution.args,
          },
          false
        );
      }
    }
  }

  approveCliDriver(
    input: { driverId: CliAgentMode; executablePath: string; displayName: string; args?: string[] },
    persist = true
  ): void {
    const safeDisplayName = sanitizeApprovedCliDisplayName(
      input.driverId,
      input.displayName,
      input.executablePath
    );
    this.approvedCliDrivers.set(input.driverId, {
      executablePath: input.executablePath,
      displayName: safeDisplayName,
      args: input.args,
    });
    this.clearAllVerifications(persist);
    if (persist) this.persistApprovedCliDrivers();
  }

  clearApprovedCliDriver(driverId?: CliAgentMode): void {
    if (driverId) this.approvedCliDrivers.delete(driverId);
    else this.approvedCliDrivers.clear();
    this.clearAllVerifications();
    this.persistApprovedCliDrivers();
  }

  listApprovedCliDrivers(): Array<{ driverId: CliAgentMode; displayName: string }> {
    return [...this.approvedCliDrivers.entries()].map(([driverId, entry]) => ({
      driverId,
      displayName: entry.displayName,
    }));
  }

  private isApprovedCliExecutable(mode: CliAgentMode): boolean {
    const approved = this.approvedCliDrivers.get(mode);
    return Boolean(approved && isExecutableCliPath(approved.executablePath));
  }

  getApprovedCliDisplayName(driverId: CliAgentMode): string | null {
    return this.isApprovedCliExecutable(driverId) ? (this.approvedCliDrivers.get(driverId)?.displayName ?? null) : null;
  }

  hasApprovedCli(mode: CliAgentMode): boolean {
    if (isLocalCliDisabled(this.policy) || this.policy.mode === 'cloud-fixed' || this.policy.mode === 'disabled') return false;
    return this.isApprovedCliExecutable(mode);
  }

  private resolveCliExecution(mode: CliAgentMode): LocalAgentTestExecution | null {
    if (isLocalCliDisabled(this.policy) || this.policy.mode === 'cloud-fixed' || this.policy.mode === 'disabled') return null;
    if (!this.isApprovedCliExecutable(mode)) return null;
    const approved = this.approvedCliDrivers.get(mode)!;
    return { command: approved.executablePath, args: approved.args ?? [] };
  }

  private hasAnyCliAllowed(): boolean {
    if (isLocalCliDisabled(this.policy) || this.policy.mode === 'cloud-fixed' || this.policy.mode === 'disabled') return false;
    return [...this.approvedCliDrivers.keys()].some((mode) => this.isApprovedCliExecutable(mode));
  }

  private isCfgConfigured(cfg: LocalAgentConfig): boolean {
    const hasApproved = isCliAgentMode(cfg.mode) ? this.hasApprovedCli(cfg.mode) : false;
    return isConfigConfigured(cfg, this.policy, this.outboundPolicy(), hasApproved);
  }

  private trackExecution<T>(promise: Promise<T>): Promise<T> {
    const tracked = promise.then(
      () => undefined,
      () => undefined
    );
    this.pendingExecutions.add(tracked);
    void tracked.finally(() => {
      this.pendingExecutions.delete(tracked);
    });
    return promise;
  }

  cancelAll(): void {
    for (const controller of [...this.activeControllers]) {
      try {
        controller.abort();
      } catch {
        // ignore
      }
    }
  }

  async drain(timeoutMs = 5_000): Promise<{ pending: number; drained: boolean; errors: string[] }> {
    const pending = this.pendingExecutions.size;
    if (pending === 0) {
      const errors = this.cleanupErrors.splice(0);
      return { pending: 0, drained: true, errors };
    }
    let timedOut = false;
    await Promise.race([
      Promise.allSettled([...this.pendingExecutions]),
      new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          timedOut = true;
          resolve();
        }, Math.max(100, timeoutMs));
        t.unref?.();
      }),
    ]);
    const errors = this.cleanupErrors.splice(0);
    return { pending: this.pendingExecutions.size, drained: !timedOut && this.pendingExecutions.size === 0, errors };
  }

  getResolvedSnapshot(actor: Actor): {
    configured: boolean;
    config: LocalAgentConfig;
    verified: boolean;
    fingerprint: string | null;
    catalog: RelayCatalog;
    connectedAgent: RelayConnectedAgent | null;
  } {
    const decision = this.evaluateActor(actor);
    const cfg = this.getConfigForActor(actor);
    const configured = decision.allowed && this.isCfgConfigured(cfg);
    const fingerprint = configured ? computeLocalConfigFingerprint(cfg) : null;
    let verified = false;
    if (configured && decision.ownerUserId && fingerprint) {
      const entry = this.verifiedByUser.get(decision.ownerUserId);
      if (entry) {
        const expired =
          !this.usesStandalonePersistence() &&
          Date.now() - entry.verifiedAt > 15 * 60_000;
        if (entry.fingerprint !== fingerprint || expired) {
          this.verifiedByUser.delete(decision.ownerUserId);
          this.persistVerificationState();
        } else {
          verified = true;
        }
      }
    }
    const connectedAgent = configured ? buildConnectedAgent(cfg) : null;
    const defaultModel = cfg.model || defaultModelForMode(cfg.mode);
    const catalog: RelayCatalog = configured
      ? {
          defaultModel,
          models: defaultModel
            ? [{ id: defaultModel, label: cfg.model || connectedAgent?.name || defaultModel, group: 'local' }]
            : [],
          updatedAt: '',
          agent: connectedAgent,
        }
      : { defaultModel: '', models: [], updatedAt: '', agent: null };
    return { configured, config: cfg, verified, fingerprint, catalog, connectedAgent };
  }

  getConfigFingerprintForActor(actor: Actor): string | null {
    const cfg = this.getConfigForActor(actor);
    if (!this.isCfgConfigured(cfg)) return null;
    return computeLocalConfigFingerprint(cfg);
  }

  isVerifiedForActor(actor: Actor, windowMs = 15 * 60_000): boolean {
    const decision = this.evaluateActor(actor);
    if (!decision.allowed || !decision.ownerUserId) return false;
    const cfg = this.getConfigForActor(actor);
    if (!this.isCfgConfigured(cfg)) return false;
    const entry = this.verifiedByUser.get(decision.ownerUserId);
    if (!entry) return false;
    if (entry.fingerprint !== computeLocalConfigFingerprint(cfg)) {
      this.verifiedByUser.delete(decision.ownerUserId);
      this.persistVerificationState();
      return false;
    }
    if (!this.usesStandalonePersistence() && Date.now() - entry.verifiedAt > windowMs) {
      this.verifiedByUser.delete(decision.ownerUserId);
      this.persistVerificationState();
      return false;
    }
    return true;
  }

  recordVerification(userId: string, cfg: LocalAgentConfig): void {
    const ownerUserId = userId.trim();
    if (!ownerUserId) return;
    this.verifiedByUser.set(ownerUserId, {
      fingerprint: computeLocalConfigFingerprint(cfg),
      verifiedAt: Date.now(),
    });
    this.persistVerificationState();
  }

  clearVerification(userId?: string): void {
    if (!userId) {
      this.globalVerificationEpoch += 1;
      this.verifiedByUser.clear();
      this.persistVerificationState();
      return;
    }
    const key = userId.trim();
    this.verificationEpochByUser.set(key, (this.verificationEpochByUser.get(key) ?? 0) + 1);
    this.verifiedByUser.delete(key);
    this.persistVerificationState();
  }

  clearAllVerifications(persist = true): void {
    this.globalVerificationEpoch += 1;
    this.verifiedByUser.clear();
    if (persist) this.persistVerificationState();
  }

  setChannelStatusListener(listener: ((notice: LocalAgentChannelStatusNotice) => void) | null): void {
    this.channelStatusListener = listener;
  }

  private notifyChannelOnline(ownerUserId: string | null, reason: string): void {
    if (!this.channelStatusListener) return;
    try {
      this.channelStatusListener({
        ownerUserId,
        source: 'local',
        online: true,
        reason,
      });
    } catch {
      // Observer failures must never break local agent operations.
    }
  }

  private usesStandalonePersistence(): boolean {
    return this.policy.mode === 'standalone' || this.policy.mode === 'test';
  }

  private ensureAppSettingsTable(): void {
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS app_settings (
        setting_key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL
      )`
    );
  }

  private readAppSettingsValue(key: string): unknown {
    if (!this.usesStandalonePersistence()) return null;
    this.ensureAppSettingsTable();
    const row = this.db
      .prepare('SELECT value_json FROM app_settings WHERE setting_key = ?')
      .get(key) as { value_json: string } | undefined;
    return row ? safeJsonParse<unknown>(row.value_json, null) : null;
  }

  private writeAppSettingsValue(key: string, value: unknown | null): void {
    if (!this.usesStandalonePersistence()) return;
    this.ensureAppSettingsTable();
    if (value === null) {
      this.db.prepare('DELETE FROM app_settings WHERE setting_key = ?').run(key);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO app_settings (setting_key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(setting_key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`
      )
      .run(key, JSON.stringify(value), nowIso());
  }

  private loadPersistentState(): void {
    if (!this.usesStandalonePersistence()) return;
    const rawApprovals = this.readAppSettingsValue(APP_SETTINGS_CLI_APPROVALS_KEY);
    if (isPlainObject(rawApprovals) && Array.isArray(rawApprovals.drivers)) {
      for (const item of rawApprovals.drivers) {
        if (!isPlainObject(item)) continue;
        const driverId = typeof item.driverId === 'string' ? item.driverId : '';
        if (!(CLI_AGENT_MODES as readonly string[]).includes(driverId)) continue;
        const executablePath =
          typeof item.executablePath === 'string' ? item.executablePath.trim() : '';
        if (executablePath.length > 1024 || !isExecutableCliPath(executablePath)) continue;
        const rawName = typeof item.displayName === 'string' ? item.displayName : '';
        const args =
          Array.isArray(item.args) && item.args.every((arg): arg is string => typeof arg === 'string')
            ? item.args.slice(0, 32)
            : undefined;
        this.approvedCliDrivers.set(driverId as CliAgentMode, {
          executablePath,
          displayName: sanitizeApprovedCliDisplayName(
            driverId as CliAgentMode,
            rawName,
            executablePath
          ),
          ...(args ? { args } : {}),
        });
      }
    }
    const rawVerification = this.readAppSettingsValue(APP_SETTINGS_VERIFICATION_KEY);
    if (isPlainObject(rawVerification) && isPlainObject(rawVerification.entries)) {
      for (const [userId, entry] of Object.entries(rawVerification.entries)) {
        const cleanUserId = userId.trim();
        if (!cleanUserId || !isPlainObject(entry)) continue;
        const fingerprint = typeof entry.fingerprint === 'string' ? entry.fingerprint : '';
        const verifiedAt =
          typeof entry.verifiedAt === 'number' && Number.isFinite(entry.verifiedAt)
            ? entry.verifiedAt
            : 0;
        if (!/^[0-9a-f]{64}$/.test(fingerprint) || verifiedAt <= 0) continue;
        this.verifiedByUser.set(cleanUserId, { fingerprint, verifiedAt });
      }
    }
    const invalidVerification = [...this.verifiedByUser.keys()].filter((userId) => {
      const cfg = readLocalAgentConfigState(this.db, userId).config;
      return isCliAgentMode(cfg.mode) && !this.isApprovedCliExecutable(cfg.mode);
    });
    for (const userId of invalidVerification) this.verifiedByUser.delete(userId);
    if (invalidVerification.length > 0) this.persistVerificationState();
  }

  private persistApprovedCliDrivers(): void {
    if (!this.usesStandalonePersistence()) return;
    const drivers = [...this.approvedCliDrivers.entries()].map(([driverId, entry]) => ({
      driverId,
      executablePath: entry.executablePath,
      displayName: entry.displayName,
      ...(entry.args ? { args: entry.args } : {}),
    }));
    this.writeAppSettingsValue(
      APP_SETTINGS_CLI_APPROVALS_KEY,
      drivers.length > 0 ? { version: 1, drivers } : null
    );
  }

  private persistVerificationState(): void {
    if (!this.usesStandalonePersistence()) return;
    const entries: Record<string, { fingerprint: string; verifiedAt: number }> = {};
    for (const [userId, entry] of this.verifiedByUser.entries()) {
      entries[userId] = { fingerprint: entry.fingerprint, verifiedAt: entry.verifiedAt };
    }
    this.writeAppSettingsValue(
      APP_SETTINGS_VERIFICATION_KEY,
      Object.keys(entries).length > 0 ? { version: 1, entries } : null
    );
  }

  getPolicy(): LocalAgentDeploymentPolicy {
    return this.policy;
  }

  resolveOwnerUserId(): string | null {
    const configured = this.policy.ownerUserId?.trim();
    if (this.policy.mode === 'cloud-fixed') {
      // Cloud-fixed requires an explicit, existing, active owner. The earliest-admin default
      // fallback is intentionally limited to standalone/desktop and test deployments.
      if (!configured) return null;
      const row = this.db
        .prepare(`SELECT id FROM users WHERE id = ? AND status = 'active'`)
        .get(configured) as { id: string } | undefined;
      return row?.id ?? null;
    }
    if (configured) return configured;
    if (this.policy.mode === 'standalone') {
      const owner = resolveStandaloneOwner(this.db, { autoBindUnique: false });
      return owner.status === 'bound' ? owner.user.id : null;
    }
    return findDefaultOwnerUserId(this.db);
  }

  evaluateActor(actor: Actor): LocalAgentAccessDecision {
    const ownerUserId = this.resolveOwnerUserId();
    const base = { ownerUserId, policy: this.policy };
    if (this.policy.mode === 'disabled') {
      return { ...base, allowed: false, reason: 'disabled', allowCli: false };
    }
    if (this.policy.mode === 'cloud-fixed') {
      const fixed = validateOutboundUrl(
        this.policy.fixedEndpoint ?? '',
        this.outboundPolicy()
      );
      if (!this.policy.fixedEndpoint || !fixed.ok) {
        return { ...base, allowed: false, reason: 'fixed_endpoint_invalid', allowCli: false };
      }
    }
    if (!ownerUserId) {
      return { ...base, allowed: false, reason: 'no_owner', allowCli: false };
    }
    if (actor.userId !== ownerUserId) {
      return { ...base, allowed: false, reason: 'not_owner', allowCli: false };
    }
    if (actor.status !== 'active') {
      return { ...base, allowed: false, reason: 'inactive', allowCli: false };
    }
    if (this.policy.mode === 'standalone' && actor.desktopAuth !== true) {
      return { ...base, allowed: false, reason: 'desktop_auth_required', allowCli: false };
    }
    if (actor.authType === 'token' && !(actor.tokenScopes ?? []).includes('full')) {
      return { ...base, allowed: false, reason: 'restricted_token', allowCli: false };
    }
    const allowCli = this.hasAnyCliAllowed();
    return { ...base, allowed: true, reason: 'ok', allowCli };
  }

  evaluateUserId(userId?: string): LocalAgentAccessDecision {
    const ownerUserId = this.resolveOwnerUserId();
    const base = { ownerUserId, policy: this.policy };
    if (this.policy.mode === 'disabled') {
      return { ...base, allowed: false, reason: 'disabled', allowCli: false };
    }
    if (this.policy.mode === 'cloud-fixed') {
      const fixed = validateOutboundUrl(
        this.policy.fixedEndpoint ?? '',
        this.outboundPolicy()
      );
      if (!this.policy.fixedEndpoint || !fixed.ok) {
        return { ...base, allowed: false, reason: 'fixed_endpoint_invalid', allowCli: false };
      }
    }
    if (!ownerUserId) {
      return { ...base, allowed: false, reason: 'no_owner', allowCli: false };
    }
    if (userId && userId !== ownerUserId) {
      return { ...base, allowed: false, reason: 'not_owner', allowCli: false };
    }
    if (this.policy.mode === 'standalone') {
      // Production standalone bridge requires a real desktop auth context; a bare userId is not enough.
      return { ...base, allowed: false, reason: 'desktop_auth_required', allowCli: false };
    }
    const allowCli = this.hasAnyCliAllowed();
    return { ...base, allowed: true, reason: 'ok', allowCli };
  }

  outboundPolicy(): OutboundUrlPolicy {
    return this.outboundPolicyOverride ?? toOutboundUrlPolicy(this.policy);
  }

  private resolveEffectiveConfig(ownerUserId: string): LocalAgentConfig {
    const state = readLocalAgentConfigState(this.db, ownerUserId);
    const mode = state.config.mode;
    const hasApproved = isCliAgentMode(mode) && this.hasApprovedCli(mode);
    const approvedName = hasApproved && isCliAgentMode(mode) ? this.getApprovedCliDisplayName(mode) : null;
    return effectiveConfigForPolicy(
      state.config,
      this.policy,
      this.outboundPolicy(),
      state.hasStoredConfig,
      hasApproved,
      approvedName
    );
  }

  getConfigForActor(actor: Actor): LocalAgentConfig {
    const decision = this.evaluateActor(actor);
    if (!decision.allowed || !decision.ownerUserId) return { ...DEFAULT_LOCAL_AGENT_CONFIG };
    return this.resolveEffectiveConfig(decision.ownerUserId);
  }

  getConfig(userId?: string): LocalAgentConfig {
    const decision = this.evaluateUserId(userId);
    if (!decision.allowed || !decision.ownerUserId) return { ...DEFAULT_LOCAL_AGENT_CONFIG };
    return this.resolveEffectiveConfig(decision.ownerUserId);
  }

  isConfigured(userIdOrActor?: string | Actor): boolean {
    if (userIdOrActor && typeof userIdOrActor === 'object') {
      const decision = this.evaluateActor(userIdOrActor);
      if (!decision.allowed || !decision.ownerUserId) return false;
      return this.isCfgConfigured(this.getConfigForActor(userIdOrActor));
    }
    const decision = this.evaluateUserId(userIdOrActor);
    if (!decision.allowed || !decision.ownerUserId) return false;
    return this.isCfgConfigured(this.getConfig(decision.ownerUserId));
  }

  getConnectedAgent(userIdOrActor?: string | Actor): RelayConnectedAgent | null {
    const cfg =
      userIdOrActor && typeof userIdOrActor === 'object'
        ? this.getConfigForActor(userIdOrActor)
        : this.getConfig(userIdOrActor);
    if (!this.isCfgConfigured(cfg)) return null;
    return buildConnectedAgent(cfg);
  }

  getCatalog(userIdOrActor?: string | Actor): RelayCatalog {
    const cfg =
      userIdOrActor && typeof userIdOrActor === 'object'
        ? this.getConfigForActor(userIdOrActor)
        : this.getConfig(userIdOrActor);
    const configured = this.isCfgConfigured(cfg);
    const defaultModel = cfg.model || defaultModelForMode(cfg.mode);
    const models: RelayCatalogModel[] = [];
    if (configured && defaultModel) {
      models.push({
        id: defaultModel,
        label: `${cfg.name || defaultNameForMode(cfg.mode)} · ${defaultModel}`,
        group: '本地 Agent',
        tags: ['local'],
      });
    }
    return {
      defaultModel,
      models,
      updatedAt: nowIso(),
      agent: this.getConnectedAgent(userIdOrActor),
    };
  }

  async ask(options: LocalAgentAskOptions): Promise<string> {
    const decision = options.actor
      ? this.evaluateActor(options.actor)
      : this.evaluateUserId(options.userId);
    if (!decision.ownerUserId) {
      throw new DomainError(503, 'local_agent_unavailable', '本地 Agent 尚未配置或已停用');
    }
    if (!decision.allowed) {
      throw new DomainError(403, 'forbidden', '当前部署或账号无权使用本机 Agent 桥接');
    }
    const cfg = options.actor
      ? this.getConfigForActor(options.actor)
      : this.getConfig(decision.ownerUserId);
    const ownerUserId = decision.ownerUserId;
    const startGlobalEpoch = this.globalVerificationEpoch;
    const startUserEpoch = this.verificationEpochByUser.get(ownerUserId) ?? 0;
    const startFp = this.isCfgConfigured(cfg)
      ? computeLocalConfigFingerprint(cfg)
      : null;
    const isEpochCurrent = () =>
      this.globalVerificationEpoch === startGlobalEpoch &&
      (this.verificationEpochByUser.get(ownerUserId) ?? 0) === startUserEpoch &&
      startFp !== null;
    return this.trackExecution(
      (async () => {
        try {
          const reply = await this.askWithConfig(cfg, options);
          if (isEpochCurrent()) {
            const currentCfg = options.actor
              ? this.getConfigForActor(options.actor)
              : this.getConfig(ownerUserId);
            if (
              this.isCfgConfigured(currentCfg) &&
              computeLocalConfigFingerprint(currentCfg) === startFp
            ) {
              this.recordVerification(ownerUserId, cfg);
            }
          }
          return reply;
        } catch (err) {
          if (isEpochCurrent()) {
            const currentCfg = options.actor
              ? this.getConfigForActor(options.actor)
              : this.getConfig(ownerUserId);
            if (
              this.isCfgConfigured(currentCfg) &&
              computeLocalConfigFingerprint(currentCfg) === startFp
            ) {
              this.clearVerification(ownerUserId);
            }
          }
          throw err;
        }
      })()
    );
  }

  private async askWithConfig(
    cfg: LocalAgentConfig,
    options: Omit<LocalAgentAskOptions, 'userId'>
  ): Promise<string> {
    if (!this.isCfgConfigured(cfg)) {
      throw new DomainError(503, 'local_agent_unavailable', '本地 Agent 尚未配置或已停用');
    }
    if (options.signal?.aborted) {
      throw new DomainError(409, 'cancelled', '已手动停止');
    }
    const timeoutMs = Math.max(1, Math.min(options.timeoutMs ?? 60_000, 120_000));
    if (cfg.mode === 'openai_compat') {
      return this.askOpenAiCompat(cfg, options, timeoutMs);
    }
    if (isCliAgentMode(cfg.mode)) {
      return this.askCli(cfg, options, timeoutMs, cfg.mode);
    }
    throw new DomainError(503, 'local_agent_unavailable', '本地 Agent 尚未配置或已停用');
  }

  private async askOpenAiCompat(
    cfg: LocalAgentConfig,
    options: Omit<LocalAgentAskOptions, 'userId'>,
    timeoutMs: number
  ): Promise<string> {
    const controller = new AbortController();
    this.activeControllers.add(controller);
    const timeoutTimer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
    const onExternalAbort = () => controller.abort(new Error('cancelled'));
    if (options.signal) {
      if (options.signal.aborted) {
        clearTimeout(timeoutTimer);
        this.activeControllers.delete(controller);
        throw new DomainError(409, 'cancelled', '已手动停止');
      }
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    try {
      const checked = await validateOutboundUrlResolved(cfg.endpoint, this.outboundPolicy(), {
        lookupTimeoutMs: Math.min(1500, Math.max(1, timeoutMs)),
        signal: controller.signal,
      });
      if (controller.signal.aborted) {
        if (options.signal?.aborted) throw new DomainError(409, 'cancelled', '已手动停止');
        throw new DomainError(502, 'ai_failed', '本地 Agent 网关请求超时');
      }
      if (!checked.ok) {
        throw new DomainError(400, 'validation_error', `本地 Agent 端点地址无效：${checked.reason}`);
      }
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (cfg.localToken) {
        headers.Authorization = `Bearer ${cfg.localToken}`;
      }
      const body = {
        model: options.model || cfg.model || 'default',
        messages: options.messages,
        stream: false,
        ...(options.reasoning ? { reasoning_effort: options.reasoning } : {}),
      };

      const res = await fetchPinnedOutbound(
        checked.normalized,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: controller.signal,
        },
        checked.resolvedAddresses
      );
      if (!res.ok) {
        throw new DomainError(
          502,
          'ai_failed',
          `本地 Agent 网关返回错误 (HTTP ${res.status})`
        );
      }

      const data = (await res.json().catch(() => null)) as unknown;
      if (controller.signal.aborted) {
        if (options.signal?.aborted) throw new DomainError(409, 'cancelled', '已手动停止');
        throw new DomainError(502, 'ai_failed', '本地 Agent 网关请求超时');
      }
      const content = extractOpenAiContent(data);
      if (!content) {
        throw new DomainError(502, 'ai_failed', '本地 Agent 网关未返回有效内容');
      }
      return content;
    } catch (err) {
      if (err instanceof DomainError) throw err;
      if (options.signal?.aborted) {
        throw new DomainError(409, 'cancelled', '已手动停止');
      }
      const isTimeout =
        controller.signal.aborted ||
        (err instanceof Error &&
          (err.name === 'TimeoutError' ||
            err.name === 'AbortError' ||
            /aborted|timeout/i.test(err.message)));
      throw new DomainError(
        502,
        'ai_failed',
        isTimeout ? '本地 Agent 网关请求超时' : '无法连接本地 Agent 网关，请检查端点地址与本地服务是否启动'
      );
    } finally {
      clearTimeout(timeoutTimer);
      options.signal?.removeEventListener('abort', onExternalAbort);
      this.activeControllers.delete(controller);
    }
  }

  private async askCli(
    cfg: LocalAgentConfig,
    options: Omit<LocalAgentAskOptions, 'userId'>,
    timeoutMs: number,
    mode: CliAgentMode
  ): Promise<string> {
    const cliExec = this.resolveCliExecution(mode);
    if (!cliExec) {
      throw new DomainError(403, 'forbidden', '当前部署不允许本机 CLI 桥接');
    }
    const prompt = buildCliPrompt(options.messages);
    if (!prompt.trim()) {
      throw new DomainError(400, 'validation_error', '本地 CLI 提示词不能为空');
    }
    const driver = CLI_DRIVER_REGISTRY[mode];
    const virtualDefault = defaultModelForMode(mode);
    let model = (options.model || cfg.model || '').trim();
    if (model === virtualDefault && cfg.model !== model) {
      model = '';
    }
    // Only an explicitly approved native-picker path or injected trusted test descriptor may spawn.
    // User-supplied cliBin values are never resolved or executed from web/API requests.
    const invocation: ResolvedCliInvocation =
      process.platform === 'win32' &&
      cliExec.args.length === 0 &&
      /\.(cmd|bat)$/i.test(cliExec.command)
        ? resolveCliInvocation({ mode, cliBin: cliExec.command, model, prompt })
        : {
            command: cliExec.command,
            args: [...cliExec.args, ...driver.buildStdinArgs(model)],
            useStdin: true,
            viaCmd: false,
            windowsHide: true,
          };

    const controller = new AbortController();
    this.activeControllers.add(controller);
    const onExternalAbort = () => controller.abort();
    if (options.signal) {
      if (options.signal.aborted) {
        this.activeControllers.delete(controller);
        throw new DomainError(409, 'cancelled', '已手动停止');
      }
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const callTmpDir = mkdtempSync(join(tmpdir(), 'wb-cli-'));
    try {
      const stdout = await new Promise<string>((resolve, reject) => {
        let child: ReturnType<typeof spawn>;
        try {
          const spawnPlan = buildSpawnArgsForInvocation(invocation);
          child = spawn(invocation.command, spawnPlan.args, {
            shell: false,
            detached: process.platform !== 'win32',
            cwd: callTmpDir,
            windowsHide: invocation.windowsHide,
            ...(spawnPlan.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
            stdio: ['pipe', 'pipe', 'pipe'],
            env: buildCliChildEnv(),
          });
        } catch {
          try { rmSync(callTmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
          reject(new DomainError(502, 'ai_failed', '本地 CLI 启动失败，请检查程序路径与权限'));
          return;
        }
        // Keep the child tracked in pendingExecutions until actual process close (even if grace timer settles caller early).
        const realClosePromise = new Promise<void>((resClose) => {
          const done = () => {
            try { rmSync(callTmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
            resClose();
          };
          child.once('close', done);
          child.once('error', done);
        });
        this.pendingExecutions.add(realClosePromise);
        void realClosePromise.finally(() => {
          this.pendingExecutions.delete(realClosePromise);
        });

        const MAX_BUFFER_BYTES = 2 * 1024 * 1024;
        const outChunks: Buffer[] = [];
        let outBytes = 0;
        let stderrSample = '';
        let settled = false;
        let closing = false;
        let pendingOutcome: { ok: true; value: string } | { ok: false; error: Error } | null = null;
        let timer: ReturnType<typeof setTimeout> | null = null;
        let closeWaitTimer: ReturnType<typeof setTimeout> | null = null;

        const stopStreams = () => {
          try {
            child.stdout?.removeAllListeners('data');
            child.stdout?.pause();
          } catch {
            // ignore
          }
          try {
            child.stderr?.removeAllListeners('data');
            child.stderr?.pause();
          } catch {
            // ignore
          }
          try {
            child.stdin?.destroy();
          } catch {
            // ignore
          }
        };

        const settleNow = (outcome: { ok: true; value: string } | { ok: false; error: Error }) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (closeWaitTimer) clearTimeout(closeWaitTimer);
          controller.signal.removeEventListener('abort', onControllerAbort);
          stopStreams();
          if (outcome.ok) resolve(outcome.value);
          else reject(outcome.error);
        };

        const terminateAndSettle = (error: Error) => {
          if (settled || closing) return;
          closing = true;
          pendingOutcome = { ok: false, error };
          if (timer) clearTimeout(timer);
          stopStreams();
          const killPromise = killChildProcessTree(child, (msg) => {
            if (this.cleanupErrors.length < 32) this.cleanupErrors.push(msg);
          });
          this.pendingExecutions.add(killPromise);
          void killPromise.finally(() => {
            this.pendingExecutions.delete(killPromise);
          });
          closeWaitTimer = setTimeout(() => {
            settleNow({
              ok: false,
              error:
                error instanceof DomainError && error.code === 'cancelled'
                  ? new DomainError(409, 'cancelled', '已请求停止，但子进程回收超时')
                  : error,
            });
          }, 1_500);
          closeWaitTimer.unref?.();
        };

        const onControllerAbort = () => {
          terminateAndSettle(new DomainError(409, 'cancelled', '已手动停止'));
        };
        controller.signal.addEventListener('abort', onControllerAbort, { once: true });

        timer = setTimeout(() => {
          terminateAndSettle(new DomainError(502, 'ai_failed', '本地 CLI 执行超时'));
        }, timeoutMs);

        child.stdout?.on('data', (chunk: Buffer | string) => {
          if (settled || closing) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
          if (outBytes + buf.length > MAX_BUFFER_BYTES) {
            terminateAndSettle(new DomainError(502, 'ai_failed', '本地 CLI 输出超过大小限制'));
            return;
          }
          outBytes += buf.length;
          outChunks.push(buf);
        });
        child.stderr?.on('data', (chunk: Buffer | string) => {
          if (stderrSample.length >= 4096) return;
          stderrSample += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
        });
        child.on('error', () => {
          settleNow({
            ok: false,
            error: new DomainError(502, 'ai_failed', '本地 CLI 启动失败，请检查程序路径与权限'),
          });
        });
        child.on('close', (code, signal) => {
          if (pendingOutcome) {
            settleNow(pendingOutcome);
            return;
          }
          if (code !== 0) {
            const category = classifyCliStderr(stderrSample);
            const detail = category
              ? `${category}${code !== null ? `，退出码 ${code}` : ''}`
              : code !== null
                ? `退出码 ${code}`
                : signal
                  ? '进程被终止'
                  : '未知错误';
            settleNow({
              ok: false,
              error: new DomainError(502, 'ai_failed', `本地 CLI 执行失败（${detail}）`),
            });
            return;
          }
          settleNow({ ok: true, value: Buffer.concat(outChunks).toString('utf8') });
        });

        child.stdin?.on('error', () => {
          if (!settled && !closing) {
            terminateAndSettle(new DomainError(502, 'ai_failed', '本地 CLI 标准输入写入失败'));
          }
        });
        if (invocation.useStdin) {
          child.stdin?.end(prompt, 'utf8');
        } else {
          child.stdin?.end();
        }
      });

      const reply = stripAnsiCodes(stdout).trim();
      if (!reply) {
        throw new DomainError(502, 'ai_failed', '本地 CLI 未返回有效内容');
      }
      return reply;
    } finally {
      options.signal?.removeEventListener('abort', onExternalAbort);
      this.activeControllers.delete(controller);
    }
  }

  private isVerificationTargetCurrent(
    ownerUserId: string,
    startGlobalEpoch: number,
    startUserEpoch: number,
    startFp: string | null,
    actor?: Actor
  ): LocalAgentConfig | null {
    if (
      startFp === null ||
      this.globalVerificationEpoch !== startGlobalEpoch ||
      (this.verificationEpochByUser.get(ownerUserId) ?? 0) !== startUserEpoch
    ) {
      return null;
    }
    const currentCfg = actor ? this.getConfigForActor(actor) : this.getConfig(ownerUserId);
    if (
      !this.isCfgConfigured(currentCfg) ||
      computeLocalConfigFingerprint(currentCfg) !== startFp
    ) {
      return null;
    }
    return currentCfg;
  }

  async testConnection(
    overrideConfig?: LocalAgentConfig,
    userId?: string,
    actor?: Actor
  ): Promise<LocalAgentTestResult> {
    const startedAt = Date.now();
    const latencyMs = () => Math.max(0, Date.now() - startedAt);
    const decision = actor ? this.evaluateActor(actor) : this.evaluateUserId(userId);
    if (!decision.allowed || !decision.ownerUserId) {
      return {
        ok: false,
        latencyMs: latencyMs(),
        agent: null,
        error: '当前部署或账号无权使用本机 Agent 桥接',
      };
    }
    const savedCfg = actor
      ? this.getConfigForActor(actor)
      : this.getConfig(decision.ownerUserId);
    const cfg = overrideConfig ?? savedCfg;
    const isTestingSavedConfig =
      !overrideConfig ||
      computeLocalConfigFingerprint(cfg) === computeLocalConfigFingerprint(savedCfg);

    if (!this.isCfgConfigured(cfg)) {
      return {
        ok: false,
        latencyMs: latencyMs(),
        agent: null,
        error: '本地 Agent 尚未配置或已停用',
      };
    }

    const ownerUserId = decision.ownerUserId;
    const startGlobalEpoch = this.globalVerificationEpoch;
    const startUserEpoch = this.verificationEpochByUser.get(ownerUserId) ?? 0;
    const startFp = computeLocalConfigFingerprint(cfg);
    const agent = buildConnectedAgent(
      cfg,
      isCliAgentMode(cfg.mode) ? this.getApprovedCliDisplayName(cfg.mode) : null
    );
    try {
      const reply = (
        await this.trackExecution(
          this.askWithConfig(cfg, {
            messages: [
              { role: 'system', content: '你是模型连通性校验助手，请只回复 OK。' },
              { role: 'user', content: '请只回复 OK' },
            ],
            ...(cfg.model ? { model: cfg.model } : {}),
            timeoutMs: 20_000,
          })
        )
      ).trim();
      const currentCfg = this.isVerificationTargetCurrent(
        ownerUserId,
        startGlobalEpoch,
        startUserEpoch,
        startFp,
        actor
      );
      if (!reply) {
        if (isTestingSavedConfig && currentCfg) this.clearVerification(decision.ownerUserId);
        return {
          ok: false,
          latencyMs: latencyMs(),
          agent,
          error: '本地 Agent 未返回有效内容',
        };
      }
      if (isTestingSavedConfig && currentCfg) {
        this.recordVerification(decision.ownerUserId, currentCfg);
        this.notifyChannelOnline(decision.ownerUserId, 'local_test_ok');
      }
      return { ok: true, reply: reply.slice(0, 200), latencyMs: latencyMs(), agent };
    } catch (err) {
      if (
        isTestingSavedConfig &&
        this.isVerificationTargetCurrent(ownerUserId, startGlobalEpoch, startUserEpoch, startFp, actor)
      ) {
        this.clearVerification(decision.ownerUserId);
      }
      return {
        ok: false,
        latencyMs: latencyMs(),
        agent,
        error: sanitizeLocalAgentErrorMessage(err),
      };
    }
  }
}
