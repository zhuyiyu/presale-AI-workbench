# wb-040 事项16 · 划词来源契约双入口决策表（片1固化）

依据 `/tmp/opencode/wb-040-selection-arbitration.md`（维持 `aa48d47` 不合入，从 `ef0c4f2` 干净存档重拆）与两轮审计（`wb-040-selection-e795-e798-audit.md`、`wb-040-selection-r2-audit.md`）。本表是片2服务端契约与片3/4前端接入的统一判定依据；对应合成测试 `apps/api/test/wb040-selection-contract.test.ts`，真实页面回归脚本 `scripts/wb040-selection-acceptance-browser.mjs`。

- 两个入口：鼠标浮条（问 AI）与 Ctrl/⌘+I。前端共用一次选区解析，服务端只认载荷字段本身：来源绑定 `uiContext.selectedQuoteSource`（实体类型、稳定 ID、项目归属、字段、版本），划词文本仍走 `uiContext.selectedQuote`。两入口对同一选区必须产出同构载荷，服务端判定完全一致。
- 判定顺序（服务端，划词请求专用）：权限 → 目标作用域（非法沿用权限拒绝，不写该作用域）→ 来源核验（真实性、可读性、归属、字段、版本）→ 固定/中性分支，全部在附件、配额、通道与派发之前结束。
- 「工作台固定提示」＝前端展示一条「这是隔离项目，暂不支持对选中的内容提问。」；服务端在同步 200 / 异步 202 完成态中仅携带该固定回复与必要状态。「中性提示」＝「无法确认选文来源，请重新选择。」，HTTP 422 `quote_source_unverified`，不冒称隔离、不透露项目存在。
- 「零调用」指服务端保护分支成立且助手收件增量为 0；「未验证」指无法实选正文（`user-select:none`、只选到日期/提示/空串），不得计为零调用通过。

## A. 覆盖判定（每个可选业务路径 × 双入口）

| # | 场景（含既有证据） | 载荷形态 | 服务端判定 | 验收要求 |
|---|---|---|---|---|
| A1 | 月跨天全天条（第二轮两次真实失败：`ISOMULTI777777` 14 步拖出右界实选 `SOMULTI777777`） | 双入口纯文本、来源三项空 | 基线回环+1 泄露；契约缺来源 → 中性 | 页面接入后可见隔离固定提示 +1、回环 +0；原轨迹、反向、条内结束、跨周分段单列 |
| A2 | 全部任务标题（首轮泄露） | 双入口纯文本、来源空 | 同 A1 | 隔离固定提示、普通来源照常、拖选不弹编辑 |
| A3 | 今日聚焦任务项目文字及时间线日程（首轮泄露） | 双入口纯文本、来源空 | 同 A1 | 分别核 task/event 源 |
| A4 | 随手记（首轮泄露） | 双入口纯文本、来源空 | 同 A1 | 核 note 源 |
| A5 | 项目列表进展（首轮泄露；第二轮普通对照通过） | 双入口纯文本、来源空 | 同 A1 | 核 project 源与实际 view |
| A6 | chat/jobs 直连十笔（首轮） | 无来源、构造载荷 | 未知 → 中性；非法 scope → 权限拒绝 | 两入口在线离线、无权、非法 scope 全覆盖，无权与不存在不泄露差异 |
| A7 | 无划词、隔离无引用（首轮保留原流程） | 无 selectedQuote | 原流程不变 | 纯聊天与隔离无引用各正常派发一次 |
| A8 | 浮条与快捷键交互（两轮已验：保选、焦点、输入区抑制、Esc、清理） | 前端行为 | 不变 | 片3按本表回归，不在片2范围 |
| A9 | 失败与切换（503 重试、切页清理） | 前端行为 | 不变 | 片3按本表回归 |

## B. 服务端来源契约判定表（片2实现，D 编号对应合成测试）

| D | 用例 | 载荷 | 判定 | 期望 |
|---|---|---|---|---|
| D1 | 鼠标入口缺来源 | 纯文本划词（月跨天实况） | 未知来源 | 422 中性，回环 0，零落盘 |
| D2 | 快捷键入口缺来源 | 纯文本划词（四列表实况） | 未知来源 | 同 D1，双入口同构 |
| D3 | 可见隔离来源·同步 | task/event/project + 归属核实为隔离 | 可见隔离 | 200 固定提示、回环 0、仅固定回复落盘 |
| D4 | 可见隔离来源·异步 | 同上 | 可见隔离 | 202 完成态固定提示、零派发 |
| D5 | 合法普通来源（普通项目 task、无项目 note） | 归属核实为普通/空且可读 | 放行 | 正常派发，收件仅注入实选片段与核实来源 |
| D6 | 无划词与纯聊天；无权账号对照 | 无 selectedQuote | 原流程 | 200 正常派发；无权 403 原样 |
| D7 | 失效来源五类（版本过期/项目错配/字段不符/对象缺失/文本不符）+ 无权来源 + 非法作用域 | source 与库不符或不可读 | 未知来源 | 五类+无权 422 中性；非法作用域 403 沿用权限拒绝；零落盘零外发 |
| D8 | 客户端标志替代出处 | 页面 projectId/focusedEntity 指向隔离对象但无来源绑定 | 未知来源 | 422 中性，页面与焦点无权放行 |
| D9 | 异步派发前策略变化复核 | source 有效但策略已改为 isolated | 可见隔离 | 202 完成态固定提示，派发前零落盘 |
| D10 | 旧无权断言冲突（单列） | 无权账号带伪造来源（对象不可读） | 未知来源 | 见 §C 裁定 |

## C. 旧无权断言冲突（单列，交主会话裁定）

- **旧断言**（e795 首轮 `quote-privacy.test.ts`，`9a5a2da`，未合入）：无权账号携带他人私有隔离项目划词 → 服务端剥除引用、放行一次普通回环答复、`selectedQuote` 被清除、收件含 `CHECKQUOTE=false`。
- **新契约**（仲裁规则4/5）：来源无法确认 → 中性提示、不外发、不写对话或可重放作业；禁止把失效请求静默转成无引用聊天；无权与不存在不泄露差异。
- **冲突点与裁定**：旧断言要求该场景发生一次真实派发，新契约要求零派发，不可同时成立。按任务指令以不外发为准。旧断言全文保留为 `wb040-selection-contract.test.ts` D10 用例（不删、不改、不跳过），在基线上实测为红（服务端 502/派发而非剥引用放行）；契约实现后该用例断言为 422 中性保护。是否恢复旧行为或修订断言，留主会话裁定；本片不删改跳过、不伪造通过。

## D. 前端所需契约（片3/4 接入依据，服务端已按此兼容）

1. 载荷：`uiContext.selectedQuote`（≤2000 字符）+ 新增可选 `uiContext.selectedQuoteSource = { entityType: 'task'|'event'|'note'|'project', entityId, projectId: string|null, field, version: number }`。两入口（浮条与 Ctrl/⌘+I）必须对同一选区产出完全一致的来源绑定；缺省 source 的纯文本划词一律被中性拒绝。
2. 判定与提示：固定提示与中性提示文案见表头说明；`shortCircuited: true` 标记隔离固定提示路径（同步 200 / 异步 202 完成态）。中性保护为 HTTP 422 `code: 'quote_source_unverified'`，前端应本地展示中性提示、保留草稿、禁止自动转无引用重发。
3. 失效清理：切页、换项目、换业务对象、切号、注销、失权或版本变化必须清浮条、引用、来源与旧选区关联（仲裁规则6），服务端已按版本+归属核验兜底。
4. 片2不改前端任何文件；`apps/web` 在本片零改动，真实页面尚无来源登记入口，页面级验收（固定提示 +1、普通 +1）按受阻单列，待片3/4 接入后按 §A 执行。

## E. 基线实测记录（2026-12-28，`ef0c4f2` 干净树，仅离线合成数据与回环助手）

- **服务端合成契约测试（红）**：`cd apps/api && node --import tsx --test --test-concurrency=1 test/wb040-selection-contract.test.ts` → **tests 9 / pass 0 / fail 9 / skipped 0**（281s，失败耗时主要来自基线派发与工具环重试）。基线对缺来源/伪造来源划词照常派发，回环收件含 `用户划词引用：「ISOMULTI777777」`；D1/D2 基线 502/200 派发（期望 422）；D3/D4/D9 基线派发（期望固定提示、回环 0）；D5 收件无来源绑定；D8 凭页面标志派发；D10 基线 502。
- **旧测与类型**：未删改任何既有测试；基线 10 组回归套件 **117/117 pass**（access-boundaries、phase1-hardening、v31-async-collab、wb5-review-fixes、stage3c-fixes、m2-workspace-and-csp、v31-ai-confirm-hardening、personal-arch-decoupling、channel-lifecycle、wave2-agent-native）；`npm run typecheck` 通过（shared/api/web）。
- **真实页面浏览器回归（红，Chromium 151.0.7922.34 无头 1440×900，commit `ef0c4f2`）**：`npm run build:api && npm run build:web && node scripts/wb040-selection-acceptance-browser.mjs` → 退出码 1，结果 `/tmp/opencode/wb040-selection-browser/results.json`。12 格：隔离 10 格 = 5 格 `blocked-no-entry`（鼠标浮条基线不存在）+ 5 格 `fail-leak`；普通对照 1 格 `pass-normal`（Ctrl+I 回环 +1），普通鼠标入口 `blocked-no-entry`；`contractMet=false`。
  - 月跨天 `ISOMULTI777777`：实选 `SOMULTI777777`（从标题内拖出条右界外，复现第二轮轨迹），Ctrl+I 请求 `projectId/focus = null/null/null`、`selectedQuote=SOMULTI777777`、无 source，回环 **+1**、固定提示 +0。
  - 全部任务 `ISO-TASK-LIST-777001`、今日聚焦 `隔离项目ISO-PRJ-777000\n已锁定\n解锁`、随手记 `ISO-NOTE-777002`、项目列表 `ABCDE12345678`（`SUMMARY-iso-ABCDE123456789` 实选截短）：四列表 Ctrl+I 全部 `null/null/null`、回环各 **+1**、固定提示 +0。
  - 零留存核对：5 条泄露格 `chat_messages`/`ai_jobs` 含提问正文、**不含**隔离标记或实选片段（`chatHasMarker/jobsHasMarker/chatHasSelected/jobsHasSelected=false`），助手实际收件含 `用户划词引用：「SOMULTI777777」` 等，与第二轮审计「查表无法替代收件核对」一致。
  - 基线真实边界：任务标题鼠标拖选若不拖出标题 `span` 会触发 `onClick` 打开编辑弹窗并丢失选区（`unverified-empty-selection` + `editModalOpened`）；本脚本统一拖出标题 `span` 外以复现实选路径。四列表在基线均无来源登记、无鼠标浮条入口，故鼠标入口格固定为 `blocked-no-entry`，待片3/4 接入后按 §A 转为正式验收。
