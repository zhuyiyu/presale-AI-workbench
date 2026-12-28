/**
 * Workflow project types & business stages catalog.
 * Type names are emoji-free; legacy emoji names are kept compatible through LEGACY_TYPE_ALIASES.
 */
export const WORKFLOW_FLOWS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  商务标书撰写: Object.freeze(['资格材料', '报价准备', '标书编制', '投标', '评标跟进', '结果']),
  学习考试: Object.freeze(['学习计划', '课程学习', '模考', '考试', '学习完成']),
  技术标书撰写: Object.freeze(['投标确认', '材料准备', '标书编制', '投标', '评标跟进', '结果']),
  AI功能请求: Object.freeze(['需求确认', '功能实现', '部署验证', '交付']),
  客户方案交流: Object.freeze(['需求调研', '方案编制', '方案交流', '材料跟进', '报价跟进']),
  POC测试: Object.freeze(['需求确认', '环境准备', '测试验证', '结果沟通']),
  展厅讲解: Object.freeze(['预约排期', '需求确认', '讲解准备', '现场讲解', '讲解结束']),
  文档润色: Object.freeze(['接收原稿', '润色', '交稿']),
  技术规格: Object.freeze(['调研', '规格编制', '评审', '清单交付']),
  总结: Object.freeze(['材料收集', '数据核对', '撰写', '提交']),
  通用项目: Object.freeze(['需求调研', '方案编制', '执行推进', '验收交付']),
});

export const PROJECT_TYPES: readonly string[] = Object.freeze(Object.keys(WORKFLOW_FLOWS));

export const LEGACY_TYPE_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  '💬 AI功能请求': 'AI功能请求',
  '💅 润色': '文档润色',
  润色: '文档润色',
});

export interface StageTemplateEntry {
  name: string;
  stages: string[];
  builtinKey?: string;
}

export interface StageTemplatesSetting {
  items: StageTemplateEntry[];
}

const DEFAULT_PROJECT_TYPE = '通用项目';

function isBuiltinKey(key: string): boolean {
  return Object.prototype.hasOwnProperty.call(WORKFLOW_FLOWS, key);
}

function builtinStages(key: string): readonly string[] | undefined {
  return isBuiltinKey(key) ? WORKFLOW_FLOWS[key] : undefined;
}

function normalizeTypeAlias(raw: string): string {
  if (Object.prototype.hasOwnProperty.call(LEGACY_TYPE_ALIASES, raw)) {
    return LEGACY_TYPE_ALIASES[raw] ?? raw;
  }
  return raw;
}

export function normalizeProjectTypeName(type: string | undefined | null): string {
  const trimmed = typeof type === 'string' ? type.trim() : '';
  if (!trimmed) return DEFAULT_PROJECT_TYPE;
  return normalizeTypeAlias(trimmed);
}

export function getDefaultStageTemplateEntries(): StageTemplateEntry[] {
  return Object.keys(WORKFLOW_FLOWS).map((key) => ({
    name: key,
    stages: [...(WORKFLOW_FLOWS[key] ?? [])],
    builtinKey: key,
  }));
}

function normalizeStageList(raw: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const stage = item.trim();
    if (!stage || seen.has(stage)) continue;
    seen.add(stage);
    out.push(stage);
  }
  return out;
}

function normalizeTemplateEntry(
  rawName: unknown,
  rawStages: unknown,
  rawBuiltinKey: unknown
): StageTemplateEntry | null {
  const rawNameStr = typeof rawName === 'string' ? rawName.trim() : '';
  const rawBuiltinStr = typeof rawBuiltinKey === 'string' ? rawBuiltinKey.trim() : '';

  let builtinKey: string | undefined;
  if (rawBuiltinStr) {
    const resolvedKey = normalizeTypeAlias(rawBuiltinStr);
    if (isBuiltinKey(resolvedKey)) builtinKey = resolvedKey;
  }

  let name = rawNameStr ? normalizeTypeAlias(rawNameStr) : '';
  if (!name && builtinKey) name = builtinKey;
  if (!name) return null;

  if (!builtinKey && isBuiltinKey(name)) {
    builtinKey = name;
  }

  let stages = normalizeStageList(rawStages);
  if (stages.length === 0) {
    if (builtinKey) {
      stages = [...(WORKFLOW_FLOWS[builtinKey] ?? [])];
    } else {
      return null;
    }
  }
  if (stages.length === 0) return null;

  const entry: StageTemplateEntry = { name, stages };
  if (builtinKey) entry.builtinKey = builtinKey;
  return entry;
}

/**
 * Normalizes persisted stage-template settings from either `{ items: [...] }`
 * or a plain `Record<string, string[]>` map.
 */
export function normalizeStageTemplatesSetting(raw: unknown): StageTemplatesSetting {
  let source: unknown = raw;
  if (typeof source === 'string') {
    try {
      source = JSON.parse(source);
    } catch {
      return { items: [] };
    }
  }
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return { items: [] };
  }

  const obj = source as Record<string, unknown>;
  const entries: StageTemplateEntry[] = [];
  const seenNames = new Set<string>();
  const pushEntry = (entry: StageTemplateEntry | null): void => {
    if (!entry || seenNames.has(entry.name)) return;
    seenNames.add(entry.name);
    entries.push(entry);
  };

  if (Object.prototype.hasOwnProperty.call(obj, 'items')) {
    const items = obj.items;
    if (!Array.isArray(items)) return { items: [] };
    for (const item of items) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      pushEntry(normalizeTemplateEntry(rec.name, rec.stages, rec.builtinKey));
    }
    return { items: entries };
  }

  for (const [key, value] of Object.entries(obj)) {
    pushEntry(normalizeTemplateEntry(key, value, undefined));
  }
  return { items: entries };
}

/**
 * Resolves effective templates: empty/null settings fall back to defaults;
 * non-empty custom items are used directly while guaranteeing `通用项目` exists.
 */
export function resolveStageTemplateEntries(setting?: unknown): StageTemplateEntry[] {
  const normalized = normalizeStageTemplatesSetting(setting);
  if (normalized.items.length === 0) {
    return getDefaultStageTemplateEntries();
  }
  const items = normalized.items.map((entry) => {
    const clone: StageTemplateEntry = { name: entry.name, stages: [...entry.stages] };
    if (entry.builtinKey) clone.builtinKey = entry.builtinKey;
    return clone;
  });
  if (!items.some((entry) => entry.name === DEFAULT_PROJECT_TYPE)) {
    items.push({
      name: DEFAULT_PROJECT_TYPE,
      stages: [...(WORKFLOW_FLOWS[DEFAULT_PROJECT_TYPE] ?? [])],
      builtinKey: DEFAULT_PROJECT_TYPE,
    });
  }
  return items;
}

export function resolveEffectiveFlows(setting?: unknown): Record<string, string[]> {
  const flows: Record<string, string[]> = {};
  for (const entry of resolveStageTemplateEntries(setting)) {
    Object.defineProperty(flows, entry.name, {
      value: [...entry.stages],
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return flows;
}

export function getProjectTypes(setting?: unknown): string[] {
  return resolveStageTemplateEntries(setting).map((entry) => entry.name);
}

export function isTemplateModifiedFromDefault(entry: StageTemplateEntry): boolean {
  const key = typeof entry.builtinKey === 'string' ? entry.builtinKey.trim() : '';
  if (!key || !isBuiltinKey(key)) return false;
  if (entry.name !== key) return true;
  const defaults = WORKFLOW_FLOWS[key] ?? [];
  if (entry.stages.length !== defaults.length) return true;
  for (let i = 0; i < defaults.length; i += 1) {
    if (entry.stages[i] !== defaults[i]) return true;
  }
  return false;
}

export function stagesOfProjectType(
  type: string | undefined | null,
  setting?: unknown
): readonly string[] {
  const normalized = normalizeProjectTypeName(type);
  if (setting !== undefined && setting !== null) {
    const entries = resolveStageTemplateEntries(setting);
    const byName = entries.find((entry) => entry.name === normalized);
    if (byName) return byName.stages;
    const byBuiltin = entries.find((entry) => entry.builtinKey === normalized);
    if (byBuiltin) return byBuiltin.stages;
  }
  return builtinStages(normalized) ?? WORKFLOW_FLOWS[DEFAULT_PROJECT_TYPE]!;
}
