import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve, sep } from 'node:path';
export const VAULT_DRAFT_NOTICE = '当前保存在工作台本地笔记草稿目录，不会直接改动正式 Obsidian 库。';
export type KnowledgeValueLevel = 'high' | 'medium' | 'low';
export interface KnowledgeValueResult { level: KnowledgeValueLevel; reason: string; }
export interface VaultHighlight { id: string; text: string; note: string; createdAt?: string; }
export interface VaultDraftArticle {
  id: string; title: string; source: string; category: string; publishedAt: string; url: string;
  summary: string; overview: string; analysis: string; body: string; tags: string[]; notes?: string;
}
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
export function defaultVaultDraftDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = (env.WB_VAULT_DRAFT_DIR ?? '').trim();
  if (explicit) return resolve(explicit);
  return resolve(dirname(resolve((env.WB_DB_PATH ?? '').trim() || './data/workbench-v3.sqlite')), 'vault-drafts');
}
export function normalizeStoredHighlights(raw: unknown): VaultHighlight[] {
  if (!Array.isArray(raw)) return [];
  const out: VaultHighlight[] = [];
  for (const [idx, entry] of raw.slice(0, 100).entries()) {
    if (!isRecord(entry) || typeof entry.text !== 'string') continue;
    const text = entry.text.trim();
    if (!text || text.length > 2000) continue;
    const note = typeof entry.note === 'string' ? entry.note.trim().slice(0, 2000) : '';
    const id = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : `hl_${idx}`;
    out.push({ id, text, note, ...(typeof entry.createdAt === 'string' && entry.createdAt ? { createdAt: entry.createdAt } : {}) });
  }
  return out;
}
const inline = (value: string): string => String(value ?? '').replace(/\r?\n+/g, ' ').trim();
const quoteBlock = (value: string, maxChars: number): string => String(value ?? '').slice(0, maxChars).split(/\r?\n/).map((line) => `> ${line}`).join('\n');
export function buildVaultDraftMarkdown(item: VaultDraftArticle, state: Record<string, unknown>, options: { now?: string } = {}): string {
  const title = inline(item.title) || '未命名资讯';
  const tags = (item.tags ?? []).map(inline).filter(Boolean);
  const highlights = normalizeStoredHighlights(state.highlights);
  const notes = typeof state.notes === 'string' ? state.notes.trim() : inline(item.notes ?? '');
  const lines: string[] = [
    '---', `title: ${JSON.stringify(title)}`, `article_id: ${JSON.stringify(item.id)}`,
    `source: ${JSON.stringify(inline(item.source))}`, `url: ${JSON.stringify(item.url || '')}`, '---', '',
    `# ${title}`, '', `> ${VAULT_DRAFT_NOTICE}`, '',
    `- 来源：${inline(item.source) || '未知来源'}`, `- 分类：${inline(item.category) || '未分类'}`,
    `- 发布时间：${inline(item.publishedAt) || '未知'}`, `- 原文链接：${item.url || '不可用'}`,
  ];
  if (tags.length > 0) lines.push(`- 标签：${tags.join('、')}`);
  lines.push('', '## 摘要', '', item.summary.trim() || '（暂无摘要）');
  if (item.overview.trim()) lines.push('', '## 概述', '', item.overview.trim());
  if (item.analysis.trim()) lines.push('', '## 深度分析', '', item.analysis.trim());
  lines.push('', '## 正文摘录', '', item.body.trim() ? quoteBlock(item.body.trim(), 6000) : '（暂无正文，查看原文链接）', '', '## 摘录与批注', '');
  if (highlights.length > 0) {
    for (const h of highlights) {
      lines.push(`- 摘录：${inline(h.text)}`);
      if (h.note) lines.push(`  - 批注：${inline(h.note)}`);
    }
  } else lines.push('（暂无摘录）');
  lines.push('', '## 个人批注', '', notes || '（暂无批注）', '', `归档时间：${options.now ?? new Date().toISOString()}`, '');
  return lines.join('\n');
}
export function parseKnowledgeValueReply(reply: string): KnowledgeValueResult | null {
  const raw = String(reply ?? '').trim();
  if (!raw) return null;
  const candidates: string[] = [];
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence?.[1]) candidates.push(fence[1].trim());
  candidates.push(raw);
  const braces = raw.match(/\{[\s\S]*\}/);
  if (braces?.[0]) candidates.push(braces[0]);
  const levels: Record<string, KnowledgeValueLevel> = { high: 'high', medium: 'medium', low: 'low', 高: 'high', 中: 'medium', 低: 'low' };
  for (const candidate of candidates) {
    let parsed: unknown;
    try { parsed = JSON.parse(candidate); } catch { continue; }
    if (!isRecord(parsed)) continue;
    const rawLevel = typeof parsed.level === 'string' ? parsed.level.trim().toLowerCase() : '';
    const level = levels[rawLevel];
    const reason = typeof parsed.reason === 'string' ? parsed.reason.trim().slice(0, 1000) : '';
    if (level && reason) return { level, reason };
  }
  return null;
}
export function resolveVaultDraftPath(candidatePath: string, vaultDir: string): string | null {
  const raw = String(candidatePath ?? '').trim();
  if (!raw || raw.length > 4096 || raw.includes('\0')) return null;
  const unified = raw.replace(/\\/g, '/');
  const root = resolve(vaultDir);
  try {
    if (!existsSync(root) || !statSync(root).isDirectory()) return null;
    const realRoot = realpathSync(root);
    const target = isAbsolute(unified) ? resolve(unified) : resolve(root, unified);
    if (!target.startsWith(`${root}${sep}`) || !existsSync(target) || !statSync(target).isFile()) return null;
    const realTarget = realpathSync(target);
    return realTarget.startsWith(`${realRoot}${sep}`) ? realTarget : null;
  } catch { return null; }
}
export function writeVaultDraftFile(options: { userId: string; itemId: string; content: string; env?: NodeJS.ProcessEnv }): { path: string; relativePath: string; dir: string } {
  const dir = defaultVaultDraftDir(options.env ?? process.env);
  const userPart = createHash('sha256').update(options.userId).digest('hex').slice(0, 12);
  const itemPart = createHash('sha256').update(options.itemId).digest('hex').slice(0, 16);
  const relativePath = `u-${userPart}/a-${itemPart}.md`;
  const root = resolve(dir);
  const target = resolve(root, relativePath);
  if (!target.startsWith(`${root}${sep}`)) throw new Error('vault_draft_outside_root');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const realRoot = realpathSync(root);
  const realParent = realpathSync(dirname(target));
  if (realParent !== realRoot && !realParent.startsWith(`${realRoot}${sep}`)) throw new Error('vault_draft_outside_root');
  const temp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(temp, options.content, { encoding: 'utf8', mode: 0o600 });
    renameSync(temp, target);
  } catch (err) {
    try { rmSync(temp, { force: true }); } catch { /* ignore cleanup failure */ }
    throw err;
  }
  return { path: target, relativePath, dir: root };
}
export function readVaultDraftFile(path: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const safe = resolveVaultDraftPath(path, defaultVaultDraftDir(env));
  if (!safe) return null;
  try { return readFileSync(safe, 'utf8'); } catch { return null; }
}
