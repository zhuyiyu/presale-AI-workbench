import { Hono } from 'hono';
import {
  can,
  hasDirectWriteCredential,
  isChinaWorkday,
  normalizeHolidayOverrides,
  normalizePatrolPrefs,
} from '@workbench/shared';
import type { AuthEnv } from '../auth/middleware.js';
import { nowIso } from '../db/client.js';
import { buildProjectBrief } from '../ai/intelligence.js';
import {
  DomainError,
  getProjectMemberRole,
  listVisibleProjects,
  type DbProjectRow,
} from '../db/repositories.js';
import {
  formatLocalYmd,
  runEodPatrolForUser,
  runMorningPatrolForUser,
} from '../jobs/patrol.js';
import {
  AUTO_OVERVIEW_BATCH_SIZE,
  AUTO_OVERVIEW_DAILY_LIMIT,
  isExternalJobsDisabled,
  isNewsAiWindow,
} from '../jobs/scheduler.js';
import {
  createOwnerStateProjection,
  recordSiyuanHeartbeat,
  type SiyuanHeartbeatReport,
} from '../legacy-adapters/state-projection.js';
import {
  computeNewsStats,
  isPlainObject,
  listInboxSuggestions,
  mapChangeBatchRow,
  readUserSettingValue,
  resolveHealthSiyuanMeta,
  resolveHealthSnapshotMeta,
  type DbChangeBatchRow,
  type WorkspaceRoutesOptions,
} from './workspace-shared.js';
import { registerWorkspaceAiRoutes } from './workspace-ai.js';
import { registerWorkspaceLearningRoutes } from './workspace-learning.js';
import { registerWorkspaceNewsRoutes } from './workspace-news.js';
import { registerWorkspacePortabilityRoutes } from './workspace-portability.js';
import { registerWorkspaceReviewRoutes } from './workspace-review.js';

export function createWorkspaceRoutes(options: WorkspaceRoutesOptions): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  const { db, actionEngine, sseHub, getSchedulerStatus } = options;

  registerWorkspaceLearningRoutes(app, options);
  registerWorkspaceNewsRoutes(app, options);
  registerWorkspacePortabilityRoutes(app, options);
  registerWorkspaceAiRoutes(app, options);
  registerWorkspaceReviewRoutes(app, options);

  // Lightweight user directory for sharing projects (id, username, displayName, role)
  app.get('/users/directory', (c) => {
    const actor = c.get('actor');
    if (actor.role === 'guest') {
      return c.json({ ok: true, users: [] });
    }
    const rows = db
      .prepare(
        `SELECT id, username, display_name, role, status
         FROM users WHERE status = 'active'
         ORDER BY created_at ASC`
      )
      .all() as Array<{
      id: string;
      username: string;
      display_name: string;
      role: string;
      status: string;
    }>;
    return c.json({
      ok: true,
      users: rows.map((r) => ({
        id: r.id,
        username: r.username,
        displayName: r.display_name || r.username,
        role: r.role,
      })),
    });
  });

  // Project 30-second external-ready brief (M6, strictly excludes isolated projects)
  app.get('/projects/:id/brief', (c) => {
    const actor = c.get('actor');
    const projectId = c.req.param('id');
    const daysRaw = Number(c.req.query('days') ?? 7);
    const brief = buildProjectBrief(db, actor, projectId, {
      days: Number.isFinite(daysRaw) ? daysRaw : 7,
    });
    if (!brief) {
      return c.json(
        { ok: false, code: 'not_found', error: '项目不存在或处于隐私隔离状态' },
        404
      );
    }
    return c.json({ ok: true, brief });
  });

  // Project shared members list
  app.get('/projects/:id/members', (c) => {
    const actor = c.get('actor');
    const projectId = c.req.param('id');
    const proj = db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(projectId) as DbProjectRow | undefined;
    if (!proj) {
      return c.json({ ok: false, code: 'not_found', error: 'Project not found' }, 404);
    }
    const memberRole = getProjectMemberRole(db, proj.id, actor.userId);
    if (
      !can(actor, 'project.read', {
        ownerId: proj.owner_id,
        projectOwnerId: proj.owner_id,
        projectVisibility: proj.visibility,
        projectMemberRole: memberRole,
      })
    ) {
      return c.json({ ok: false, code: 'forbidden', error: 'Project access denied' }, 403);
    }

    const rows = db
      .prepare(
        `SELECT pm.project_id, pm.user_id, pm.role, pm.added_at, u.username, u.display_name
         FROM project_members pm
         JOIN users u ON u.id = pm.user_id
         WHERE pm.project_id = ?
         ORDER BY pm.added_at ASC`
      )
      .all(projectId) as Array<{
      project_id: string;
      user_id: string;
      role: string;
      added_at: string;
      username: string;
      display_name: string;
    }>;

    const owner = db
      .prepare('SELECT id, username, display_name FROM users WHERE id = ?')
      .get(proj.owner_id) as { id: string; username: string; display_name: string } | undefined;

    return c.json({
      ok: true,
      projectId,
      owner: owner
        ? { id: owner.id, username: owner.username, displayName: owner.display_name || owner.username }
        : null,
      canManage: can(actor, 'project.share', {
        ownerId: proj.owner_id,
        projectOwnerId: proj.owner_id,
        projectVisibility: proj.visibility,
        projectMemberRole: memberRole,
      }),
      members: rows.map((r) => ({
        userId: r.user_id,
        username: r.username,
        displayName: r.display_name || r.username,
        role: r.role,
        addedAt: r.added_at,
      })),
    });
  });

  // Project or Review document read
  app.get('/documents', (c) => {
    const actor = c.get('actor');
    const projectId = c.req.query('projectId') ?? '';
    const taskId = c.req.query('taskId') ?? '';
    if (!projectId) {
      return c.json({ ok: false, code: 'validation_error', error: 'projectId is required' }, 400);
    }

    const isReview = projectId.startsWith('review:') || projectId.startsWith('personal:');
    let ownerId = actor.userId;

    if (!isReview) {
      const visible = listVisibleProjects(db, actor, { forGlobalAi: false });
      const proj = visible.find((p) => p.id === projectId);
      if (!proj) {
        return c.json({ ok: false, code: 'not_found', error: 'Project not found' }, 404);
      }
      const memberRole = getProjectMemberRole(db, proj.id, actor.userId);
      if (
        !can(actor, 'doc.read', {
          ownerId: proj.owner_id,
          projectOwnerId: proj.owner_id,
          projectVisibility: proj.visibility,
          projectMemberRole: memberRole,
        })
      ) {
        return c.json({ ok: false, code: 'forbidden', error: 'Document permission denied' }, 403);
      }
      ownerId = proj.owner_id;
      if (taskId) {
        const task = db
          .prepare('SELECT id, project_id FROM tasks WHERE id = ?')
          .get(taskId) as { id: string; project_id: string | null } | undefined;
        if (!task) {
          return c.json({ ok: false, code: 'not_found', error: 'Task not found' }, 404);
        }
        if (task.project_id !== projectId) {
          return c.json({ ok: false, code: 'validation_error', error: 'Task does not belong to project' }, 400);
        }
      }
    }

    const latest = db
      .prepare(
        `SELECT version, markdown, updated_by, created_at
         FROM document_versions
         WHERE owner_id = ? AND project_id = ? AND task_id = ?
         ORDER BY version DESC LIMIT 1`
      )
      .get(ownerId, projectId, taskId) as
      | { version: number; markdown: string; updated_by: string; created_at: string }
      | undefined;

    const history = db
      .prepare(
        `SELECT version, markdown, updated_by, created_at
         FROM document_versions
         WHERE owner_id = ? AND project_id = ? AND task_id = ?
         ORDER BY version DESC`
      )
      .all(ownerId, projectId, taskId);

    return c.json({
      ok: true,
      projectId,
      taskId,
      version: latest ? latest.version : 0,
      markdown: latest ? latest.markdown : '',
      updatedAt: latest ? latest.created_at : '',
      history,
    });
  });

  // Pending inbox suggestions for current user
  app.get('/inbox', (c) => {
    const actor = c.get('actor');
    if (!can(actor, 'inbox.read')) {
      return c.json({ ok: false, code: 'forbidden', error: 'Inbox permission denied' }, 403);
    }
    const status = c.req.query('status') ?? 'pending';
    return c.json({ ok: true, items: listInboxSuggestions(db, actor.userId, status) });
  });

  // Change batches (for assistant drawer & undo receipts)
  app.get('/changes', (c) => {
    const actor = c.get('actor');
    if (!can(actor, 'inbox.read')) {
      return c.json({ ok: false, code: 'forbidden', error: 'Inbox permission denied' }, 403);
    }
    const projectId = c.req.query('projectId') ?? '';
    const limit = Math.min(100, Math.max(1, Number(c.req.query('limit') ?? 30) || 30));
    const rows = projectId
      ? db
          .prepare(
            `SELECT * FROM change_batches
             WHERE user_id = ? AND project_id = ?
             ORDER BY created_at DESC LIMIT ?`
          )
          .all(actor.userId, projectId, limit)
      : db
          .prepare(
            `SELECT * FROM change_batches
             WHERE user_id = ?
             ORDER BY created_at DESC LIMIT ?`
          )
          .all(actor.userId, limit);
    const mapped = (rows as unknown as DbChangeBatchRow[]).map(mapChangeBatchRow);
    return c.json({ ok: true, batches: mapped });
  });

  // Onboarding: Seed desensitized demo data for empty workspaces (3-choice onboarding card)
  app.post('/onboarding/seed-demo', (c) => {
    const actor = c.get('actor');
    if (!can(actor, 'project.create')) {
      return c.json({ ok: false, code: 'forbidden', error: 'Cannot create demo data' }, 403);
    }

    const nowLocal = new Date();
    const fmtLocal = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const today = fmtLocal(nowLocal);
    const addDays = (delta: number) => {
      const d = new Date(nowLocal.getFullYear(), nowLocal.getMonth(), nowLocal.getDate() + delta);
      return fmtLocal(d);
    };

    const p1 = actionEngine.execute({
      actionName: 'project.create',
      actor,
      via: 'web',
      payload: {
        name: '某三甲医院信创双活存储扩容',
        client: '华东示范医院',
        type: '技术标书撰写',
        stage: '标书编制',
        priority: '高',
        risk: '高',
        progressSummary: '已完成核心 HIS/PACS 业务容量测算，正在逐条核对招标参数。',
        nextStep: '明日前完成星号条款偏离表复核并提交内部评审',
        dueDate: addDays(4),
      },
    });
    const p1Id = (p1.data.project as { id: string }).id;

    const p2 = actionEngine.execute({
      actionName: 'project.create',
      actor,
      via: 'web',
      payload: {
        name: '智慧园区智算中心 POC 测试',
        client: '城投数字集团',
        type: 'POC测试',
        stage: '测试验证',
        priority: '中',
        risk: '低',
        progressSummary: '已完成推理集群上架与基准吞吐压测，等待客户业务侧验收。',
        nextStep: '整理 POC 对比测试报告并预约结果汇报',
        dueDate: addDays(8),
      },
    });
    const p2Id = (p2.data.project as { id: string }).id;

    const p3 = actionEngine.execute({
      actionName: 'project.create',
      actor,
      via: 'web',
      payload: {
        name: '保密标段底价与商务策略',
        client: '重点行业客户',
        type: '商务标书撰写',
        stage: '报价准备',
        priority: '高',
        risk: '中',
        aiScopePolicy: 'isolated',
        progressSummary: '已开启 AI 隐私隔离，仅在本项目内可见，不参与全局助手检索。',
        nextStep: '核对原厂特价授权审批进度',
        dueDate: addDays(6),
      },
    });
    const p3Id = (p3.data.project as { id: string }).id;

    // Tasks covering TOP3, overdue, today, waiting, scheduled block, unscheduled
    actionEngine.execute({
      actionName: 'task.create',
      actor,
      via: 'web',
      payload: {
        projectId: p1Id,
        title: '核对招标文件全部星号技术条款与证明材料',
        priority: '高',
        dueDate: today,
        pinnedTop3Date: today,
        scheduledDate: today,
        scheduledStart: '10:00',
        scheduledEnd: '11:30',
        note: '重点关注双活仲裁节点与 5 年原厂维保要求',
      },
    });
    actionEngine.execute({
      actionName: 'task.create',
      actor,
      via: 'web',
      payload: {
        projectId: p1Id,
        title: '补齐双活容灾切换演练方案拓扑图',
        priority: '高',
        dueDate: addDays(-1),
        pinnedTop3Date: today,
      },
    });
    actionEngine.execute({
      actionName: 'task.create',
      actor,
      via: 'web',
      payload: {
        projectId: p2Id,
        title: '跟进客户信息科确认 POC 测试验收签字',
        status: 'waiting',
        waitingFor: '客户信息科王工',
        priority: '中',
        followUpDate: today,
        dueDate: addDays(2),
      },
    });
    actionEngine.execute({
      actionName: 'task.create',
      actor,
      via: 'web',
      payload: {
        projectId: p2Id,
        title: '整理吞吐压测曲线并补充成本测算页',
        priority: '中',
        dueDate: addDays(3),
      },
    });
    actionEngine.execute({
      actionName: 'task.create',
      actor,
      via: 'web',
      payload: {
        projectId: null,
        title: '整理季度售前典型案例库模板',
        priority: '低',
      },
    });

    // Events
    actionEngine.execute({
      actionName: 'event.create',
      actor,
      via: 'web',
      payload: {
        projectId: p1Id,
        title: '信创双活方案内部技术评审会',
        startDate: today,
        startTime: '14:30',
        endTime: '15:30',
        category: 'meeting',
        location: '3楼大会议室',
      },
    });
    actionEngine.execute({
      actionName: 'event.create',
      actor,
      via: 'web',
      payload: {
        projectId: p2Id,
        title: '智算 POC 阶段进展对齐',
        startDate: addDays(1),
        startTime: '10:00',
        endTime: '11:00',
        category: 'work',
        rrule: 'FREQ=WEEKLY;BYDAY=MO',
      },
    });

    // Notes
    actionEngine.execute({
      actionName: 'note.create',
      actor,
      via: 'web',
      payload: {
        projectId: p1Id,
        category: '客户沟通',
        content: '信息科主任明确要求核心数据库存储支持 RPO=0、RTO<30s，且需提供三甲医院同规模案例。',
        pinned: true,
      },
    });
    actionEngine.execute({
      actionName: 'note.create',
      actor,
      via: 'web',
      payload: {
        projectId: p2Id,
        category: '技术要点',
        content: '千问 32B 量化版本在双卡环境下首字延迟稳定在 180ms 以内，满足园区客服并发指标。',
      },
    });

    // Project doc & review doc
    actionEngine.execute({
      actionName: 'doc.save',
      actor,
      via: 'web',
      payload: {
        projectId: p1Id,
        baseVersion: 0,
        markdown:
          '## 项目背景\n\n本次扩容覆盖医院核心 HIS/LIS/PACS 业务，要求同城双活与零数据丢失。\n\n## 关键风险\n\n- [ ] 星号条款第三方检测报告待原厂盖章\n- [x] 双活链路带宽与仲裁部署位置已确认\n',
      },
    });

    // Pending suggestion in inbox
    actionEngine.execute({
      actionName: 'inbox.propose',
      actor,
      via: 'web',
      payload: {
        projectId: p1Id,
        targetAction: 'task.create',
        payload: {
          projectId: p1Id,
          title: '向原厂渠道索取同规模三甲医院双活验收证明',
          priority: '高',
          dueDate: addDays(1),
        },
        summaryZh: '根据客户沟通纪要，建议补充「索取三甲双活验收证明」待办',
      },
    });

    // Seed 4 learning cards + 4 demo news items
    const ts = nowIso();
    const learningSamples = [
      {
        day: today,
        title: '同城双活存储仲裁机制与脑裂防护实战',
        category: '存储与容灾',
        readMinutes: 5,
        summary: '拆解双活数据中心在站点间链路中断时，如何通过独立第三方仲裁服务器保证 RPO=0 与业务零中断切换。',
        content:
          '## 核心原理\n\n同城双活（Active-Active）的关键并非简单同步复制，而是在**站点间心跳中断**时避免双边同时对外提供写服务（脑裂）。\n\n## 售前应答三要点\n\n1. **静态优先级 + 第三方仲裁**：优先由位于第三故障域的仲裁节点裁决存活站点。\n2. **链路冗余设计**：心跳链路与数据复制链路物理隔离，避免单点光缆挖断。\n3. **演练可验证性**：明确说明 RPO=0、RTO<30s 的测试边界条件。\n',
        quiz: [
          {
            q: '双活数据中心引入第三方仲裁节点的主要目的是什么？',
            options: ['提升单盘 IOPS', '防止链路中断引发脑裂并确保自动无感切换', '降低机房供电能耗'],
            answer: 1,
            hint: '思考两个站点互相失联时的写权限裁决问题。',
            explanation: '第三方仲裁位于独立故障域，可在两中心心跳中断时裁决唯一存活站点，防止脑裂。',
          },
          {
            q: '三甲医院核心 HIS 双活场景最常承诺的 RPO 指标是？',
            options: ['RPO = 0', 'RPO <= 24 小时', 'RPO <= 15 分钟'],
            answer: 0,
            hint: '核心交易与医嘱数据不允许丢失。',
            explanation: '同步双活通过写双份落盘确认实现 RPO = 0。',
          },
          {
            q: '双活链路规划中推荐的最佳实践是？',
            options: ['心跳与数据共用一条单链', '心跳链路与复制链路冗余隔离', '仅依赖公网 VPN'],
            answer: 1,
            hint: '规避单条光纤故障同时阻断数据与仲裁心跳。',
            explanation: '双路由物理隔离能显著降低误判切换概率。',
          },
        ],
      },
      {
        day: addDays(-1),
        title: '招投标星号条款偏离风险识别清单',
        category: '标书与合规',
        readMinutes: 4,
        summary: '总结技术标书中“★”“▲”条款的常见隐形坑点与原厂佐证材料预审节奏。',
        content:
          '## 审标四步法\n\n- 先筛全部带 **★** 的废标项，建立逐条责任人清单。\n- 提前 5 个工作日向原厂确认检测报告、彩页与官网截图一致性。\n- 对无法 100% 满足的参数尽早发起书面澄清，切忌口头承诺。\n',
        quiz: [
          {
            q: '技术标书中标注“★”号的条款通常意味着什么？',
            options: ['加分项', '实质性响应条款，不满足可能导致废标', '可选建议'],
            answer: 1,
            hint: '关注招投标合规底线。',
            explanation: '“★”条款一般为实质性要求，负偏离将直接导致资格审查或符合性审查不通过。',
          },
        ],
      },
      {
        day: addDays(-2),
        title: '智算集群 POC 压测指标：TTFT、TPOT 与并发吞吐',
        category: 'AI 基础设施',
        readMinutes: 6,
        summary: '厘清大模型推理性能测试中的三大核心指标及客户业务 SLA 换算方法。',
        content:
          '## 三大核心指标\n\n| 指标 | 含义 | 客户感知 |\n| --- | --- | --- |\n| **TTFT** | 首 Token 延迟 | 提问后多久开始吐字 |\n| **TPOT** | 单 Token 生成耗时 | 吐字是否流畅跟手 |\n| **Throughput** | 系统总吞吐 (tok/s) | 支撑多少并发用户 |\n',
        quiz: [],
      },
      {
        day: addDays(-3),
        title: '面向管理层的 3 分钟方案汇报金字塔结构',
        category: '客户沟通',
        readMinutes: 4,
        summary: '用“现状痛点 → 量化收益 → 风险兜底 → 落地排期”四段式赢得决策层认可。',
        content:
          '## 汇报黄金四段\n\n1. **结论先行**：30 秒讲清项目为什么必须做、投入产出比如何。\n2. **架构收敛**：只放一张高层架构图，不堆砌底层型号参数。\n3. **风险兜底**：主动说明平滑迁移与回退方案，建立信任感。\n',
        quiz: [],
      },
    ];

    for (const s of learningSamples) {
      db.prepare(
        `INSERT OR IGNORE INTO learning_days (user_id, day, article_json, progress_json, status)
         VALUES (?, ?, ?, '{}', 'ready')`
      ).run(actor.userId, s.day, JSON.stringify(s));
    }

    const newsSamples = [
      {
        id: 'demo_news_1',
        title: '国家卫健委发布新一代智慧医院信创与容灾建设指南',
        source: '行业观察',
        category: '行业动态',
        url: 'https://example.com/news/hospital-dr',
        summary: '指南明确三级医院核心业务系统需逐步具备同城双活或两地三中心容灾能力，鼓励全栈国产化兼容适配。',
      },
      {
        id: 'demo_news_2',
        title: '企业级私有大模型推理框架发布新版 KV Cache 压缩引擎',
        source: 'AI 基础设施周刊',
        category: 'AI 与算力',
        url: 'https://example.com/news/kv-cache',
        summary: '在长上下文并发场景下显存占用降低 40%，同等 GPU 预算可承载更高并发知识库检索。',
      },
      {
        id: 'demo_news_3',
        title: '多地数字政府项目强调标前 POC 实测与全生命周期维保指标',
        source: '政企采购参考',
        category: '行业动态',
        url: 'https://example.com/news/poc-trend',
        summary: '评标权重进一步向实测性能与本地化交付服务能力倾斜，纯低价中标比例明显下降。',
      },
      {
        id: 'demo_news_4',
        title: 'SQLite WAL 模式在轻量桌面与单机服务端的高并发实践总结',
        source: '工程架构笔记',
        category: '工程技术',
        url: 'https://example.com/news/sqlite-wal',
        summary: '结合 BEGIN IMMEDIATE 写事务与合理索引设计，单文件数据库足以支撑中小团队高可靠实时协作。',
      },
    ];

    for (const n of newsSamples) {
      db.prepare(
        `INSERT OR IGNORE INTO news_items (id, data_json, ai_cache_json, first_seen_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?)`
      ).run(
        n.id,
        JSON.stringify({
          title: n.title,
          source: n.source,
          category: n.category,
          url: n.url,
          publishedAt: ts,
        }),
        JSON.stringify({ summary: n.summary }),
        ts,
        ts
      );
    }

    return c.json({
      ok: true,
      seeded: {
        projects: [p1Id, p2Id, p3Id],
      },
    });
  });

  // Real sidebar footer health metadata (snapshot + SiYuan sync status + queue + scheduler)
  app.get('/workspace/health-meta', (c) => {
    const actor = c.get('actor');
    if (!actor) {
      return c.json({ ok: false, code: 'unauthorized', error: '请先登录' }, 401);
    }
    return c.json({
      ok: true,
      snapshot: resolveHealthSnapshotMeta(db),
      siyuan: resolveHealthSiyuanMeta(db, actor.userId),
      queue: {
        ...computeNewsStats(db),
        aiWindowActive: isNewsAiWindow(),
        dailyLimit: AUTO_OVERVIEW_DAILY_LIMIT,
        batchSize: AUTO_OVERVIEW_BATCH_SIZE,
        externalDisabled: isExternalJobsDisabled(),
      },
      scheduler: getSchedulerStatus?.() ?? {
        running: false,
        externalDisabled: isExternalJobsDisabled(),
      },
    });
  });

  // V2.5-compatible SiYuan sync heartbeat reporting (persisted per user)
  app.post('/siyuan/status', async (c) => {
    const actor = c.get('actor');
    if (!actor) {
      return c.json({ ok: false, code: 'unauthorized', error: '请先登录' }, 401);
    }
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!isPlainObject(body)) {
      return c.json({ ok: false, code: 'validation_error', error: 'invalid report' }, 400);
    }
    const phase = body.phase;
    if (
      typeof phase !== 'string' ||
      !['running', 'ok', 'offline', 'conflict'].includes(phase)
    ) {
      return c.json({ ok: false, code: 'validation_error', error: 'invalid report' }, 400);
    }
    for (const key of ['count', 'push', 'pull', 'revision', 'issues'] as const) {
      const value = body[key];
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        return c.json({ ok: false, code: 'validation_error', error: 'invalid report' }, 400);
      }
    }
    const details = (Array.isArray(body.details) ? body.details : [])
      .filter((item): item is string => typeof item === 'string')
      .slice(0, 30)
      .map((item) => item.slice(0, 120));
    const report = recordSiyuanHeartbeat(db, actor.userId, {
      at: nowIso(),
      phase: phase as SiyuanHeartbeatReport['phase'],
      count: body.count as number,
      push: body.push as number,
      pull: body.pull as number,
      revision: body.revision as number,
      issues: body.issues as number,
      details,
    });
    return c.json({ ok: true, report });
  });

  // Workday patrol status & manual trigger
  app.get('/workspace/patrol-status', (c) => {
    const actor = c.get('actor');
    if (!actor) {
      return c.json({ ok: false, code: 'unauthorized', error: '请先登录' }, 401);
    }
    const dateQuery = (c.req.query('date') ?? '').trim();
    const today = /^\d{4}-\d{2}-\d{2}$/.test(dateQuery)
      ? dateQuery
      : formatLocalYmd(new Date());
    const prefs = normalizePatrolPrefs(readUserSettingValue(db, actor.userId, 'patrol_prefs'));
    const holidayOverrides = normalizeHolidayOverrides(
      readUserSettingValue(db, actor.userId, 'calendar_holidays')
    );
    const isWorkday = isChinaWorkday(today, holidayOverrides);

    const runsRaw = readUserSettingValue(db, actor.userId, 'patrol_runs');
    let todayRun: { morningAt?: string; eodAt?: string } | null = null;
    if (runsRaw && typeof runsRaw === 'object' && !Array.isArray(runsRaw)) {
      const entry = (runsRaw as Record<string, unknown>)[today];
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const obj = entry as Record<string, unknown>;
        const dayRun: { morningAt?: string; eodAt?: string } = {};
        if (typeof obj.morningAt === 'string' && obj.morningAt) dayRun.morningAt = obj.morningAt;
        if (typeof obj.eodAt === 'string' && obj.eodAt) dayRun.eodAt = obj.eodAt;
        if (dayRun.morningAt || dayRun.eodAt) todayRun = dayRun;
      }
    }

    const draftProjectId = `review:eod:${today}`;
    const draftRow = db
      .prepare(
        `SELECT version, markdown, created_at
         FROM document_versions
         WHERE owner_id = ? AND project_id = ? AND task_id = ''
         ORDER BY version DESC LIMIT 1`
      )
      .get(actor.userId, draftProjectId) as
      | { version: number; markdown: string; created_at: string }
      | undefined;

    return c.json({
      ok: true,
      today,
      isWorkday,
      prefs,
      todayRun,
      latestEodDraft: draftRow
        ? {
            projectId: draftProjectId,
            version: draftRow.version,
            markdown: draftRow.markdown,
            createdAt: draftRow.created_at,
          }
        : null,
    });
  });

  app.post('/workspace/patrol/run', async (c) => {
    const actor = c.get('actor');
    if (!actor) {
      return c.json({ ok: false, code: 'unauthorized', error: '请先登录' }, 401);
    }
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const kind = body?.kind;
    if (kind !== 'morning' && kind !== 'eod') {
      return c.json(
        { ok: false, code: 'validation_error', error: 'kind 必须是 morning 或 eod' },
        400
      );
    }
    if (!sseHub) {
      return c.json({ ok: false, code: 'internal_error', error: 'SSE 服务不可用' }, 500);
    }
    const force = body?.force === true;
    const result =
      kind === 'morning'
        ? runMorningPatrolForUser({ db, actor, actionEngine, sseHub, force })
        : runEodPatrolForUser({ db, actor, actionEngine, sseHub, force });
    return c.json({ ok: true, result });
  });

  // Personal external .ics calendar sync via thin legacy adapter
  app.post('/workspace/sync-ical', async (c) => {
    const actor = c.get('actor');
    if (!can(actor, 'event.create')) {
      return c.json({ ok: false, code: 'forbidden', error: 'Calendar create permission denied' }, 403);
    }
    if (!hasDirectWriteCredential(actor)) {
      return c.json(
        { ok: false, code: 'direct_write_disabled', error: '未开启直接写入，无法导入外部日历' },
        403
      );
    }
    const body = (await c.req.json().catch(() => null)) as { icalText?: string } | null;
    const icalText = typeof body?.icalText === 'string' ? body.icalText.trim() : '';
    if (!icalText || !icalText.includes('BEGIN:VCALENDAR')) {
      return c.json(
        {
          ok: false,
          code: 'validation_error',
          error: '请粘贴有效的 .ics 日历内容（可从系统日历、Outlook 或飞书日历导出）',
        },
        400
      );
    }
    try {
      const projection = createOwnerStateProjection(db, actor.userId, sseHub);
      const res = await projection.syncCalendarWithLegacy({ source: 'ical', icalText });
      return c.json({ ok: true, ...res });
    } catch (err) {
      if (err instanceof DomainError) {
        return c.json({ ok: false, code: err.code, error: err.message }, err.status as 400);
      }
      return c.json(
        { ok: false, code: 'internal_error', error: 'iCal 同步失败' },
        500
      );
    }
  });

  return app;
}
