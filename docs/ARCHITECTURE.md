# 架构与统计口径（ARCHITECTURE.md）

> 本文件是插件运行机制与统计口径的**唯一权威**：数据流、折叠与去重、fork 继承前缀、
> 清零墓碑、精确口径、模型速度读数、会话声音与产物形态；只写跨文件机制事实。规则在 `AGENTS.md`，
> 协议在 `docs/API.md`。

## 1. 总则

- **账本（Ledger，`ledger.ts`）唯一事实来源，聚合（UsageStore，`store.ts`）只读派生**：
  聚合任何时候都能从账本事件流重建，不允许反向写入。
- 存储直接用 `node:sqlite` 的 `DatabaseSync`（Node ≥22 同步 API），落盘
  `$DSH_HOME/storages/dsh-usage-stats/ledger.sqlite`（基座路径能力解析，测试注入
  `DSH_HOME` 隔离）；同步读写、独立提交，即写即持久。

## 2. 账本九表（`ledger.ts`）

- **events**：`(t, session_id, seq, provider, model, input/output/cache_read/cache_write/reasoning)`，
  `PK(t,session_id,seq)` 天然幂等；`t` 缺失时按内容哈希落当天确定性毫秒偏移。TEXT 列禁
  `\0`：内存键 `provider\0model` 写时 `splitModelKey` 拆列，标题/cwd 等经 `sanitizeSqlText`
  （`\0→\uFFFD`）。查询索引 `idx_events_model(provider, model, t)` 与
  `idx_events_session(session_id, t)` 在 `open()` 版本判定后幂等补建，只是查询加速、不递增 `user_version`。
- **session_meta**：`(session_id PK, title, cwd, created_at, last_active, parent_session,
  origin, delegation_depth)`，初始化抄录、运行时由 `session/title` 与实时事件 header 补齐，`metaCache` 供快照与明细读取。
- **agg_\***：`agg_total/agg_daily/agg_model/agg_model_daily/agg_session/agg_session_daily`
  六张预统计物化视图；`agg_checkpoint` 是检查点表，记密封边界 `sealed_until` 与清零墓碑
  `cleared_at`。启动恢复见 §3 的「重启恢复」，清零判定与批量物化时序见 §3 的「重建 / 清零 / 密封」。
- **版本**：`PRAGMA user_version=LEDGER_VERSION=6`。只有旧库 `2`/`3` 增量升到 6（幂等建表 +
  `session_meta` 补 `parent_session`/`origin`/`delegation_depth` 三列，事件保留）；其余
  版本（`0` 有数据、`4`/`5` 等）清库重建，空表下次启动全量重扫。**统计口径变化也必须
  递增**，否则历史事件不会被补录（见 §5）。

## 3. 数据流

1. **openLedger**：建目录/表、迁移、载入 meta、预编译 `LedgerStatements`。
2. **scanOnce**（`scan.ts`）：会话 id 全集 = 磁盘 `findSessionLogs`（深度 ≤3，同目录只取
   最高代次，同代次优先 zstd）∪ harness 清单（`sessionQuery.listSessions` /
   `sessionPersistence.list`）；`SCAN_WORKERS=4` 路并行，优先 harness 读取
   （`sessionQuery.readSession` → `persistence.open+read`），失败或空事件时用 `rawlog.ts`
   自读原始日志兜底（多帧 zstd 解码，覆盖 harness 迁移拒绝的旧格式）；两路都按 fork
   继承前缀过滤（`store.ts` 的 `liveEventsOf`），经 `foldRecord` 共用路径；`running` 防重入。
   扫描报告按本轮计：`harnessSessions`/`rawSessions` 分别计 harness 读取与 raw 兜底实际
   折入事件的会话，`failed` 计两路 harness 读取都报错且 raw 也拿不到记录的会话（空会话
   不算失败，单会话异常同计）；`scanning` 仅首启与重建的全量扫描期间为真。
3. **实时增量**：`ctx.on('session/event')` → 补齐 `parentSession/origin/delegationDepth/
   cwd/createdAt` → `foldRecord` → `foldLedgerEvent` + `incrementAgg`；经 seq 水位、
   seq=-1 主键、`append` 返回值三层去重。
4. **重启恢复**（`bootstrap()`）：优先 `hasAggregates → rebuildWithDelta`（加载 `agg_*`
   后无条件重放 `sealedUntil` 之后的增量：`seq>=0` 按会话 `maxSeq` 水位、`seq<0` 按
   `lastActive` 判定缺事件，补齐后边界单调推进到今日零点），其次
   `hasEvents → rebuildFromEvents`，否则全量扫描；日志删除后仍可从介质恢复。空库且
   `agg_checkpoint` 有 `cleared_at` 清零墓碑时跳过首启扫描（否则空库被当首启、历史统计
   复活，违背 clear 承诺）。
5. **重建 / 清零 / 密封**：`rebuild` → `ledger.clear()` + `resetStore` + 全量 `scanOnce`；
   `clear` 清库后**不重扫**、统计归零，随后 `markCleared` 落墓碑（`agg_checkpoint.cleared_at`，
   必须在 clear 之后写——clear 会清空 checkpoint），`rebuild` 清墓碑重扫即恢复出口；
   `seal` 手动物化 `persistAggregates` + `sealUntil(今日零点)`；批量扫描与重建期间
   `aggSuspended` 挂起逐条物化（只写 `events` 表），结束一次性 `persistAggregates` 并
   `sealUntil(今日零点)`，实时事件只逐条 `incrementAgg` 增量写预统计、不推进密封边界。
6. **明细读取**（`detail.ts`，按需查询，不参与折叠与物化，都不新增表、不改 `user_version`）：
   - `modelDetail`：按日取内存 `modelDaily`（`startOfDay` 分桶、`since` 过滤）；按会话读
     `events` 过滤 `provider`/`model` 后 `GROUP BY session_id`（`ledger.modelSessions`，走 `idx_events_model`）；
   - `dateDetail`：两个维度都取内存聚合的当日桶（模型×日与会话×日），不读 `events`——
     单日两边都是既有桶的一次查表，再走一遍 SQL 聚合没有收益；
   - `sessionDetail`：合计与按日取内存聚合（集合内各会话总桶与日桶并桶），按模型读
     `events` 按集合 `GROUP BY provider, model`（`ledger.sessionModels`，走
     `idx_events_session`）。集合由客户端传（所点行的折叠分组）：快照列表有截断、父会话
     可能没有用量，只有与行数字同源才能逐位对齐（协议见 `docs/API.md` §2.3）。

## 4. 折叠与去重（`agg.ts` / `store.ts`）

- **折叠语义**：`foldRecord` 处理种子/`title`/`usable`（`data.usage` 存在）事件，零用量
  直接丢弃不入账本；经三层去重后 `append`，`foldLedgerEvent` 折入日桶/总桶/模型/模型×日
  并更新 `maxSeq/lastActive`（`seq>=0` 才推进水位），传 `ledger` 时同步 `incrementAgg`
  （失败只记 `lastError`）；数值归一（非有限/负数→0、向下取整）在 `toLedgerEvent` 完成。
- **fork 继承前缀**：被 fork 的子会话日志物理包含父会话历史事件，由 `session/end-seed`
  （`data.inherited: true`）标记分界，统计只取自有部分——harness 两路读
  `inheritedEventCount`，原始日志路径用 `inheritedPrefixOf` 求标记；缺这层过滤会把父的
  用量在子会话名下重复计入（`store.ts` 的 `inheritedCountOf`/`inheritedPrefixOf`/
  `liveEventsOf`，实时监听同样按 `session.inheritedEventCount` 跳过）。

## 5. 统计口径（精确）

- 数据源：带 `data.usage` 的计量事件——对话调用 `assistant/message` 与压缩调用
  `compaction/summary`；`toLedgerEvent` 归一非有限/负数→0 并向下取整，零用量不入账本
  （四项合计与 `reasoning` 任一 >0 才算有量）。
- **跨会话不重复**：fork 继承前缀属于父会话，子会话只统计 `inheritedEventCount` 之后的自有
  事件（见 §4）；同一会话按最高代次文件只折一次。
- `total=input+output+cacheRead+cacheWrite`，`reasoning` 单列不计入。
- 按模型：`assistant/message` 取 `data.message.source.provider/model`，`compaction/summary`
  取 `data.provider`/`data.model`，缺失记 `unknown`；`assistant/attempt` 不收（用量是流式
  中间态，与同 turn 的 `assistant/message` 重复）。
- 按会话：标题/`cwd`/创建时间/最近活跃；本地日划分 `startOfDay`（`utils.ts` 唯一来源）。
- 展示口径：日期趋势柱只堆叠输入/输出/缓存三段（柱高按三段求和，`total` 字段仍为全口径），
  缓存命中率 `cacheRead/(cacheRead+input)`；快照序列截断行为见 `docs/API.md` §2。
- 三个明细的取数路径见 §3 末条，协议见 `docs/API.md` §2.1–§2.3，共同口径：
  - `modelDetail`：与快照同一 `startOfDay`、同一 `since` 过滤；合计由会话行求和，与按日
    序列合计相等（`test/smoke.mjs` 断言）；`since` 缺省覆盖全部历史、不做 366 天截断，
    以便与所点行的合计对齐。
  - `dateDetail`：某一本地日的合计 + 按模型 + 按会话，三者互为校验且等于当天日桶
    （`test/smoke.mjs` 断言）；只含当天有量的行。
  - `sessionDetail`：集合由客户端界定（见 §3 末条）；合计 = 集合内各会话总桶之和，`daily` 由
    各会话日桶并桶（`startOfDay` 零点、升序、只含有量的日子、全历史不截断），`models` 为
    账本原始键、不归并（归并在浏览器端）；合计与两个维度在同一数据代次内逐位相等
    （`test/smoke.mjs` 断言）。
- **不计入项（数据源边界，非本仓可补）**：
  - 会话标题生成的辅助调用——`session/title-llm-request` 只记请求，harness 取标题文本后
    丢弃响应 usage，日志里没有用量可折；
  - 重试被替换的中间尝试与无 `assistant/message` 的中断流——用量只存在于
    `assistant/chunk`/`assistant/attempt` 的 stream 里，与最终 `assistant/message` 同源，
    按 message 折叠避免双计（dsh 自身 token 投影同样不计）。

## 6. 构建与产物形态

- `lib/index.js`（Host，Node ESM）：仅 Node 内置 + 本地代码 + `dependencies` + `peerDependencies`
  （cordis / typert-protocol / credentials，框架单例由 dsh 安装包提供）；**Host 产物任何构建都不压缩**
  （含生产发布）——SRC 线路字段名取自方法源码文本，压缩重命名参数会让网关拒收带参请求（协议见 `docs/API.md` §1，回归见 `test/smoke.mjs`）。
- `lib/client.js`（浏览器 CJS 闭包 `window.__ModuleLoader__.load({id,factory})`）：`externals`
  复刻 shell 冻结表（react 系与 `@deepseek-ai/*` 的 cordis/store/slots/primitives/dockkit），
  其余内联；`production` 压缩且无 sourcemap，非 production 不压缩并保留 sourcemap。
- 版本号：tsdown 构建时从 `package.json` 读取 `version`，以 `DSH_USAGE_STATS_VERSION` 注入
  浏览器 bundle；「关于」页展示与更新比较共用这一常量，发版不需要手改界面数字。
- CSS：`scripts/css-modules-inline.mjs`（lightningcss）把 `*.module.css` 编译为 scoped 映射，
  同一份文本按两条轨交付（源码仍是真实 CSS Modules），产物里只存一份：
  1. `__ModuleLoader__.load` 的 `meta: () => ({ stylesheets })` 交给新版 shell 的模块样式机制——
     它在挂载期按 owner 排序安装，依赖先于依赖者、整体排在 shell 自身样式之后，插件对 shell
     组件的同特异性覆盖（如 `Modal` 的 `.modal` 对 `.dialog`）才成立；
  2. 同一份样式表对象挂到 `Symbol.for('dsh-usage-stats:stylesheets')`（构建期注入的键）全局注册表，
     旧版 shell 由 `src/client/legacyStyles.ts` 在 `apply` 时探测模块系统能力
     （`subscribeModules`/`activeRecords`，新版才有）后按需自注入 `<style data-plugin data-path>`，
     属性与 shell 用 meta 安装的模块样式表一致；新版探测命中直接返回，不自插 DOM。
     `meta()` 会顺手撤掉历史版本留下的自注入标签。
  只交付一条轨会在旧版或新版 shell 之一掉样式。
- 品牌图：`scripts/svg-raw.mjs` 把 `icon.svg?raw` 编译成导出 SVG 文本的模块，「关于」页在构建期
  内联包根 `icon.svg`，与插件列表共用同一文件；改图标后重建客户端即可同步
  （列表侧由基座运行时读 `package.json` 的 `icon`）。

## 7. 模型速度读数（浏览器端，不进账本）

- 形态：两个入口共用同一套读数与图表。输入区状态行（`conversation.composer.dock`，entry id
  `dsh-usage-stats-speed`）只显示读数，点击弹出详情卡（每次调用的 ATPS 柱 + TTFT 折线，平均/最近/最小/最大表）；
  会话面板「模型速度」分栏（`conversation.session.panel.section`，id `dsh-usage-stats-model-speed`，order 50，
  紧跟内置「环境」）常驻显示同一张图，正文只画图表，阶段胶囊与调用次数注册在标题尾部
  （`conversation.session.panel.section.actions`，同一个 id）；没有已完成样本且无进行中调用时正文返回空，
  面板按空分栏隐藏整节。输入区详情卡内的悬停读数卡优先贴卡片右侧；会话面板贴右停靠，读数卡优先贴分栏左侧
  （左侧放不下才回落右侧，两侧都不行时退到上下方并夹在视口内）。
  两处入口都只读当前会话的客户端事件窗口（`ctx.sessions.binding(sessionId).eventSource`），挂载后主动读完历史分页；
  不发请求、不写账本；`modelSpeedEnabled`（默认开，输入区）与 `modelSpeedPanelEnabled`（默认开，会话面板）
  各自门控，关闭时渲染空、不建会话事件订阅；偏好未落定前同样先不挂载，存储随条目挂载而建、随卸载
  （切走会话或关闭开关）解绑。旧基座没有会话面板插槽时注入只保持等待，设置页也不提供对应开关。
  图例与悬停说明（仅会话面板分栏）：图例在指标名后显示整个会话平均值（短格式如 `TTFT 1.24s`、
  `ATPS 52.3 tok/s`，无有效样本显示 `—`）；悬停或键盘聚焦图例项弹出气泡，列指标含义与
  平均、最近、最小、最大（整会话口径，进行中调用不计入）。输入区详情卡不传汇总，图例只作色标，
  四项读数在其卡内表格中。
- 一次调用 = 一个 `assistant/message`，`step/start` 是该 step 的起点（turn:step 组合键）。
- TTFT = `step/start` → stream 第一个 token 增量；重试步取第一条 `assistant/attempt` 的首 token
  （与 dsh 自身的会话速度口径一致）。
- ATPS = provider 报告的 `usage.outputTokens` ÷ `step/start` → `assistant/message` 的总用时
  （含首 token 等待与重试）。平均 TTFT 为每次调用等权平均；平均 ATPS = 总输出 tokens ÷ 总用时
  （加权）。最小/最大/最近只取有效值；缺 usage、缺 `step/start` 或总用时为 0 的调用不可测量。
- 历史按页加载：DSH 首次只加载尾部 50 条消息，往上滚才继续分页；条目挂载后在后台调用
  `binding.session.loadOlder()` 逐页读完，读数随每页到达逐步补齐，直到会话顶部。刷新页面后同样
  自动补齐，不依赖用户滚动；关闭设置或切走会话即停止。窗口整体替换/前插时全量重建，追加时增量
  折叠；已完成口径的折叠只看 durable 事件，流式 chunk 不触发重算，也不进入汇总。
- 进行中调用（`step/start` 之后、`assistant/message` 或 `step/end` 之前）：图表可见时（详情卡展开或会话面板「模型速度」分栏显示）图表
  末尾出现虚线虚位列；首个 token 到达前，TTFT 点从 0（基线）随已等待时间（`step/start` 到现在）
  上涨，等待中的点不参与纵轴量程（没有已完成 TTFT 样本时默认 5s，超出则夹在绘图区顶边），首个
  token 增量到达后固定为实际 TTFT 并纳入纵轴，完成前后位置不变。ATPS 在调用过程中用流式文本
  估算输出 tokens（CJK 每字 1 token、其余 4 字符 1 token，`usage` chunk 到达后改用其
  outputTokens）÷ `step/start` 到当前的已用时间，以 0.5s 节拍刷新；读数卡标出「调用中」、
  等待中 TTFT 的 ≈ 与估算值。实时存储只在有订阅者（详情卡展开或分栏显示）时跟踪窗口里的 transient
  `assistant/live-chunk` 并起定时器，收起或关闭分栏即退订、停表、清空，再显示时从窗口里仍在的 transient 行
  重放恢复；每个 chunk 只累加计数，不触发渲染。失败 attempt 结算后清零该 attempt 的输出估算，
  TTFT 沿用 step 的首个 token；调用完成时用 `assistant/message` 的持久化样本替换虚位，取消或
  会话停跑时虚位消失。虚位与实时估算不进入平均/最近/最小/最大与调用次数。
- 阶段（生成中/工具调用中/压缩中/压缩完成/空闲）只看 durable 事件与 `binding.session.running`，
  判定器在 `client/modelSpeed.ts`。

## 8. 会话声音（浏览器端，不进账本）

- 形态：纯浏览器端的只读监听与播放，不新增 Remote 方法、不发请求、不写账本。事件接线在
  `client/sessionSoundMonitor.ts`，状态差判定在 `client/soundEvents.ts`（纯逻辑），音色合成、
  本地文件与去重闸门在 `client/sessionSound.ts` 与 `client/soundFiles.ts`；设置项见 `docs/API.md` §5。
- 事件源：`ctx.uiSession.sessionStatus`（每个会话的运行状态与最高优先级待处理交互；0.4.0-alpha.1 起由
  `@deepseek-ai/dsh-client-ui-session-status` 作 `uiSession:sessionStatus` 提供，0.2.3–0.3.x 为
  `uiSession.sessionStatus`，0.2.2 及更老挂在 `uiSession` 上，按可选服务读取）、会话列表里的
  `goal` 投影，以及 `api-session/error` 转发事件（会话失败）。
- 六类场景**只认变化**：页面打开时的快照与刷新恢复的待办都不响，避免补响历史事件。

  | 场景 | 判定 |
  |---|---|
  | 完成 | 该会话 `running` 从 true 变 false，且没有待处理交互 |
  | 审批 / 提问 / 计划评审 | `pendingInteraction.kind` 从无到有或换类（`approval` / `question` / `plan-review`） |
  | 目标受阻 | `goal` 投影的 `goal.phase` 进入 `blocked` |
  | 失败 | `api-session/error` 事件；失败音之后 5 秒内该会话结束运行不再补完成音 |

- 主 Agent / 子代理两个通道：会话列表行 `origin === 'subagent'` 走子代理通道，其余走主通道；
  两通道各自六套声音与音量，`sessionSoundIgnoreSubagent` 打开时子代理一律不响。
- 声音：五种内置合成音（叮咚 / 风铃 / 铃铛 / 琶音 / 上扬）、静音与本地文件。内置音由 Web Audio
  实时合成，不加载资源文件；本地文件存 IndexedDB（`dsh-usage-stats-sound`），解码后走同一条
  主增益链路，因此 300% 也能真正放大。限幅器压住峰值；浏览器不支持 Web Audio 或自动播放策略
  拒绝恢复音频上下文时静默降级。
- 音量：每类场景 0–300%，写入前夹成整数；0 与静音等效；设置页调整完会按新音量试听一次。
- 多标签页：播放后用 `BroadcastChannel`（`dsh-usage-stats:sound`）广播「这个会话这个场景此刻已响」，
  其它标签页把时间戳记进同一闸门（同一会话同一场景 2 秒内只响一次），同一次事件只响一声。
