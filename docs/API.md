# Remote API 与运行时协议（API.md）

> 本文件是 `usageStats` 命名空间 Remote **线路协议**与**偏好设置协议**的唯一权威：方法表、
> 请求/响应、状态语义、TTL 与缓存、偏好字段、视图偏好与配置串格式。类型单一事实来源是 `src/types.ts`，
> Client 严格编解码在 `src/remote/contribution.ts`；运行机制见 `docs/ARCHITECTURE.md`。

## 1. 通用约定

- 命名空间 `usageStats`，12 个一元（一问一答，非流式）方法：
  `snapshot/modelDetail/dateDetail/sessionDetail/rebuild/clear/seal/goQuota/deepseekBalance/zaiQuota/checkUpdate/upgrade`；
  `rebuild`/`clear`/`seal` 无请求参数（贡献里 `parameters: []`），其余九个各带一个具名必填 `request`。
- 调用经 `ctx.get('remote:usageStats')`（0.4.0-alpha.1 起 Cordis 关联服务键用 `:`；旧基座的 `remote.usageStats` 由本仓库 `usageStatsRemote()` 回退，每次实时解析）；线路是
  客户端 Connection 的 RPC `POST /api/usageStats/<方法>`，请求体
  `{ type:'client-request', rpcId, method, payload:{ args } }`，信任与认证由网关载体统一处理
  （Host/Origin 围栏 + 浏览器会话 cookie），本插件不注册 HTTP 路由。
- 成功 `{ ok:true, value }`；失败 `{ ok:false, error:{ code, message, details } }`。业务失败只有
  `usageStats/busy`（`details.operation` 为方法名，见 §4.2），其余未归类异常由网关折为 `gateway/internal`。
- Host 侧是 `@Remote` 装饰器标记 + 实时服务绑定的 SRC 分发，Client 侧是手写严格贡献（独立仓库跑不了
  harness 生成器管线，见 `src/remote/contribution.ts` 头注释）；增删方法或改签名必须同批改实现体、贡献与本文件。
- **参数名即线路字段名**：网关从服务端方法源码文本（`Function.prototype.toString`）取参数名作为 `args`
  字段，带参方法参数名必须与贡献的 `wire` 逐字一致（都是 `request`）；服务端产物因此不压缩（`docs/ARCHITECTURE.md`
  §6），`test/smoke.mjs` 逐方法对齐两侧。

## 2. usageStats/snapshot

- `modelDetail`/`dateDetail`/`sessionDetail`（§2.1–§2.3）按需查询、不进快照：三类交叉数据随快照下发会让
  4 秒一次的轮询体积随维度组合膨胀；三者均为纯读——不判 `usageStats/busy`、不写账本，扫描或重建进行中
  返回当前已有数据、可能偏少。
- request `{ sessionId: string | null, limit?: number }`：带 `sessionId` 时返回该会话的 `current` 与
  `series.current`（未知 id 给零值）；`limit` 为会话明细分页上限，`1..1000`（超出截断），默认 `200`，
  浏览器端 `useSnapshot` 以 `500` 请求。
- `series.all` 与各模型 `series` 截断至最近 366 天（`SERIES_MAX_DAYS`），避免长历史全量序列化
  开销；`series.current` 不截断；`all` 与 `models[].usage` 等聚合总量不受截断影响。
- 响应 `value` 为 `UsageSnapshot`（`src/types.ts`）：
  - 扫描报告：`scanning`/`scans`/`failed`/`rawSessions`/`harnessSessions`/`foldedEvents`/
    `dedupSkipped`/`lastError`/`scanError`/`lastScanAt`/`time`；`failed` 为本轮读取失败的会话数
    （两路读取都失败且 raw 兜底无记录，空会话不计），`scanError` 为会话清单读取失败的错误
    （整轮无失败即清除）；判定与自愈见 `docs/ARCHITECTURE.md` §3 的「scanOnce」。
  - `sessions` 为有量会话数，`current` 为指定会话聚合或 `null`，`all` 为全量 `{ calls, usage }`，
    `series.all`/`series.current` 为 `SeriesPoint[]`；
  - `models[]`：`provider`、`model`、`calls`、`usage`、`series?`（模型按日序列，可缺省）；
  - `sessionsList[]`：按 `lastActive` 倒序、已分页截断的 `SessionStat`（`id`、`title`、`cwd`、`createdAt`、
    `lastActive`、`calls`、`usage`、`parentSession`、`origin`、`delegationDepth`，后三者为子代理归属）。

## 2.1 usageStats/modelDetail

- 单个模型的明细（模型页点开一行）。
- request `{ provider: string, model: string, since?: number }`：`provider`/`model` 为账本原始
  「供应商 + 模型」（快照 `models[]` 拆出的两列，非归并后行）；`since` 是浏览器端算好的本地日零点
  （模型页时间范围 → `modelRangeCutoff`），服务端只做 `t >= since` 过滤，缺省或非正数即全部历史。
  模型统计重定向由浏览器端按来源各查一次再合并。
- 响应 `value` 为 `ModelDetail`：`provider`、`model`、范围内合计 `calls`/`usage`、按本地日升序的
  `daily`（只含有量的日子）、按总计降序的 `sessions`（`SessionStat[]`，与快照同形）。`since` 缺省
  的「全部」**不做 366 天截断**。
- 取数路径与合计口径（含「全部」不截断的取舍）见 `docs/ARCHITECTURE.md` §3 末条与 §5。

## 2.2 usageStats/dateDetail

- 某一个本地日的明细（日期页点开一行）。
- request `{ day: number }`：`day` 是浏览器端日期行的本地日零点（`SeriesPoint.t` 原样传来），服务端
  按同一套 `startOfDay`（`src/utils.ts`）归一——有限且大于 0 的取值向下取整后归一，其余一律返回空
  明细（`day` 为 `0`、合计为零、两个维度为空数组），**不抛错**。
- 响应 `value` 为 `DateDetail`：归一后的 `day`、当天合计 `calls`/`usage`、当天有量的
  `models: ModelStat[]`（单日不重复下发 `series`）与 `sessions: SessionStat[]`（均只含当天有量的行）。
  两个维度都按总计降序：模型同值按「供应商 + 模型」升序、会话同值按 `id` 升序。
- 取数路径与三者互校的口径见 `docs/ARCHITECTURE.md` §3 末条与 §5。

## 2.3 usageStats/sessionDetail

- 一条会话的明细（会话页点主会话行的「明细」）：所点行的折叠分组（主会话 + `groupSessions` 展平的全部
  子代理）。
- request `{ sessionIds: string[] }`：**集合由客户端界定**——`groupSessions` 展平后的 `main.id + children[].id`
  （`stats.sessionGroupIds` 单点构造，点击那刻取一次并随弹窗冻结），服务端只聚合给定集合，**不按
  `session_meta` 自走子树**（为什么不能自走见 `docs/ARCHITECTURE.md` §3 末条）。归一：只收非空字符串、精确去重，
  非数组视为空集合，一律**不抛错**、不设条数上限（截断会破坏合计不变量）；id 是不透明键（不 trim、不清洗 NUL、区分大小写）。
- 响应 `value` 为 `SessionDetail`：集合合计 `calls`/`usage`、按本地日升序的 `daily`（只含有量的
  日子、全历史不截断）、按总计降序的 `models`（账本原始键、不归并、省略 `series`）。空集合/全未知
  id 返回字段齐全的空明细（`calls: 0`、零值 `usage`、空数组），不抛错。
- 核心不变量（同一数据代次内）：`calls`/`usage` = 所点行折叠后的合计 = `Σdaily` =
  `Σmodels`；明细打开期间新增的用量不并入本次响应（重开或重试对齐）。口径与断言见
  `docs/ARCHITECTURE.md` §5，取数路径见 §3 末条。

## 3. 额度 / 余额查询通用约定（goQuota / deepseekBalance / zaiQuota 共用）

- body `{ intervalMinutes?: number, force?: boolean }`：`intervalMinutes` 是客户端抓取间隔（分钟，来自偏好
  设置），服务端据此调整 TTL；`force: true` 对应概览磁贴的立即刷新，**完全绕过 TTL 与下限**立即重抓（并发
  仍经单飞合并）。
- **TTL**：有效 TTL = `min(5 分钟, max(3 分钟, intervalMinutes))`；未带间隔默认 5 分钟。抓取结果（含失败的
  结构化结果）写入缓存，窗口从抓取时刻重新起算。
- **单飞**：并发请求只打一次官方端点；缓存仅在内存，**不落账本**。
- **key 解析**：一律经 DSH 凭据中心 `ctx.credentials`，按各节键名顺序回退，不读 `process.env` 或官方 CLI 的
  凭据文件；凭据中心缺席或无 key → `no-key`。
- **传输**：官方端点 + 浏览器 UA 与必要请求头（否则被前置 Cloudflare 以 error 1010 拦截），15s 超时。
- **状态**：无 key、401、403 → `no-key`（各节特例除外）；非 2xx 其他、超时、网络异常、结构非法 → `error`；
  成功 → `ok`。`status` 由客户端本地化展示。

## 3.1 usageStats/goQuota

- OpenCode Go 订阅额度：滚动 5 小时、本周、本月 `percent` 与 `resetsAt`。
- key：仅 `OPENCODE_GO_API_KEY`；端点：`GET https://opencode.ai/zen/go/v1/usage`。
- 响应 `value` 为 `GoQuota`：`{ status: 'ok'|'no-key'|'no-plan'|'error', fetchedAt, rolling, weekly,
  monthly }`，三个窗口为 `GoWindow | null`（`{ percent, resetsAt }`）。
- 特例：401/403 且响应体 `error.type` 为 `EntitlementError`（已配置 Key 但未开通订阅）→ `no-plan`，其余
  401/403（Key 无效等）仍为 `no-key`。

## 3.2 usageStats/deepseekBalance

- DeepSeek 余额：`isAvailable` 与多币种 `balances`；预留今日消耗 `todayAmount`/`todayCurrency`，v1 无官方
  日耗接口、固定为 `null`。
- key：`DEEPSEEK_API_KEY` → `DEEPSEEK_APIKEY` → `DEEPSEEK_API_TOKEN` → `DEEPSEEK_TOKEN`；端点
  `GET https://api.deepseek.com/user/balance`，`Authorization: Bearer <key>`。
- 响应 `value` 为 `DeepSeekBalance`：`{ status, fetchedAt, isAvailable, balances, todayAmount,
  todayCurrency }`，`status` 取 `'ok'|'no-key'|'error'` 三值（**没有 `no-plan`**：余额不可用是
  `ok` + `isAvailable: false`，「未订阅」按 §3 通则归 `no-key`；`no-plan` 只用于 Go 与 Z.ai 的订阅判断，
  见 §3.1、§3.3）；
  `DeepSeekBalanceInfo` 为 `{ currency, totalBalance, grantedBalance, toppedUpBalance }`，
  金额保持字符串（避免浮点丢失）。
- 归一化：`balance_infos` 逐条经 `normalizeBalanceInfo`——`currency` 非空字符串才保留，金额 `string|number`
  统一为字符串、缺失回退 `"0.00"`，非法条目丢弃不使整批失败；`isAvailable` 仅当 `is_available === true` 时
  为 `true`。
- 特例：`is_available === false` → `ok` + `isAvailable: false`（由 Client 文案区分，不归为 `error`）；
  `balances` 为空数组仍为 `ok`，Client 展示「暂无余额明细」提示卡。

## 3.3 usageStats/zaiQuota

- Z.ai 智谱额度：滚动 5 小时、本周百分比窗口与每月 Web 搜索计数；`plan` 取官方 `data.level`（拼成
  `"Z.ai <level>"`，无则 `null`）。
- key：`ZAI_CODING_CN_API_KEY` → `ZAI_API_KEY`（前者优先），不使用 `GLM_API_KEY`；端点
  `GET https://api.z.ai/api/monitor/usage/quota/limit`，`Authorization: Bearer <key>`、`Accept: application/json`。
- 响应 `value` 为 `ZaiQuota`：`{ status: 'ok'|'no-key'|'no-plan'|'error', fetchedAt, plan, session, weekly,
  webSearches }`；`session`/`weekly` 为 `ZaiWindow | null`（`{ percent, resetsAt, used, limit }`），
  `webSearches` 为 `ZaiWebSearchQuota | null`（`{ used, limit, percent, resetsAt }`）。`session`/`weekly` 的
  `percent` 为官方原始浮点（服务端只保证非负），`webSearches.percent` 由 `used/limit` 现算；展示时由
  `goPercent`（取整夹 0..100）与 `goLevelOf` 分档；`used`/`limit` 取官方 `currentValue`/`usage`
  （兼容 `used`/`limit` 别名，未下发为 `null`）；`resetsAt` 由 epoch 毫秒转 ISO。
- 归一化：`data.limits` 逐条按 `type`/`rawType` 归类——`CREDIT_LIMIT`/`TOKENS_LIMIT` 为百分比窗口，按
  `unit` 实际时长归类（`unit:3` 小时×数量 <1 天为会话 5 小时窗口，`unit:4` 天、`unit:5` 月、`unit:6` 周为
  本周），`TIME_LIMIT` 为月度 Web 搜索计数。已识别类型但**全部**窗口归一化失败（如缺 `percentage`）→
  `error`（只要有一个窗口成功即 `ok`）；空 `limits: []` → `ok` 且三窗口 `null`；`limits` 缺失或非数组、
  `data` 为数组 → `error`；`code` 已给出时，非 200 **且** `success` 非 true 才判 `error`（`code` 缺省按通过处理）。
- 特例：`success:false` 且 `msg` 含 `"coding plan"`（如「当前用户不存在coding plan」）→ `no-plan`（合法 key
  但无 GLM Coding Plan）。

## 4. usageStats/rebuild

- 清空账本九表（清单见 `docs/ARCHITECTURE.md` §2）、复位聚合缓存 → 全量重扫日志导入 → 物化预统计
  并把密封边界推进至今日零点 → `{ rebuilt: true, foldedEvents }`。

## 4.1 usageStats/clear

- 清空账本九表、复位聚合缓存 → `{ cleared: true, foldedEvents }`，**不重扫**：重建会重新读取历史
  会话，清零后统计直接归零。清零墓碑与恢复出口见 `docs/ARCHITECTURE.md` §3 的「重建 / 清零 / 密封」。

## 4.2 usageStats/seal

- 手动物化预统计：物化当前内存聚合至 `agg_*`、把密封边界推进至今日零点；响应
  `{ sealed: true, sealedUntil, foldedEvents }`。物化时机（批量扫描结束与实时事件）见
  `docs/ARCHITECTURE.md` §3 的「重建 / 清零 / 密封」，通常无需手动调用。**写操作并发**：
  `rebuild`/`clear`/`seal` 在扫描或重建进行中一律 `usageStats/busy` 拒绝（`details.operation` 为方法名）。

## 5. 偏好设置（`usage-stats` 条目与浏览器端视图）

配置类偏好的命名空间就是本插件的 profile 条目 id（`cordis.patch.yml` 的 `usage-stats` 行），也是浏览器端取设置表单的键。

- **事实来源**：该条目的 Config 在服务端 profile 配置文档里的片段——配置类偏好属部署而非某个浏览器；文档只存显式改过的字段，其余按 schema 默认值解析。模型分组、时间范围与分组折叠是视图偏好，另存浏览器存储（§5.2），不进这里。偏好不落账本（账本只记用量）。
- **服务端**：`src/host/settings.ts` 的 `UsageSettingsSchema` 由 `UsageStatsService.Config` 声明，harness
  设置服务（`ctx.settings`）据此投影成设置表单。**每个字段必须标 `.volatile()`**：volatile 字段才被投影、
  才接受写入；条目没声明 schema 时该命名空间不出现，浏览器端只显示默认值、写入被丢弃（设置页提示改动不会保存）。
  schema 只声明类型与默认值、不设数值下限，间隔的下限由浏览器端写入时夹取（见下条）。
- **浏览器端**：`ctx.configForms.get('usage-stats')` 取表单（`configForms` 由
  `@deepseek-ai/dsh-client-ui-settings` 提供，已列进 client 的 `inject` 保证加载序），`src/client/settings.ts`
  提供订阅/读写：写入走路径操作、只落显式改过的字段，间隔字段写前夹到下限 3；是乐观更新——先按本地
  猜测渲染，失败只回滚本次字段、界面退回服务端值。单字段写入一律是显式 `set`——改回默认值也照样落在
  文档里，让条目用户片段整段消失的只有配置导入的整份替换（`unset`，见 §5.1）。
- **字段**（`UsageSettings` 定义在 `src/types.ts`）：

  | 字段 | 默认 | 语义 |
  |---|---|---|
  | `goEnabled` / `deepseekEnabled` / `zaiEnabled` | `true` | 关闭即**不再轮询**对应额度 / 余额，侧边栏与模态窗均不显示；该行的侧边栏展示与抓取间隔不可改 |
  | `showGoInSidebar` / `showDeepSeekInSidebar` / `showZaiInSidebar` | `true` | 只门控侧边栏底部芯片（含宽列与 rail），模态窗内详情仍可见 |
  | `goFetchMinutes` / `deepseekFetchMinutes` / `zaiFetchMinutes` | `5` | 抓取间隔，作为对应请求的 `intervalMinutes`，服务端据此调整 TTL |
  | `showSessionId` | `true` | 会话 ID 显示总开关：关闭后标题栏 `conversation.session.header.utilities` 的徽标与会话面板环境行均不渲染 |
  | `sessionIdPlacement` | `'header'` | 会话 ID 显示位置：`header` 为标题栏徽标（默认），`panel` 为会话面板「环境」分组的行（`conversation.session.panel.environment.row`）；仅 `panel` 生效，其余值经 `normalizeSessionIdPlacement` 回退 `header`。基座未声明该插槽（旧版 dsh 或未加载会话面板）时不可选、也不渲染面板行，`panel` 配置回落标题栏 |
  | `modelSpeedEnabled` | `true` | 输入区状态行的模型速度读数开关，门控与口径见 `docs/ARCHITECTURE.md` §7 |
  | `modelSpeedPanelEnabled` | `true` | 会话面板「模型速度」分栏（`conversation.session.panel.section`，id `dsh-usage-stats-model-speed`，order 50）的开关，分栏内容、空态与悬停读数卡见 `docs/ARCHITECTURE.md` §7；基座未声明会话面板插槽时不显示该开关，也不渲染分栏 |
  | `sessionSoundEnabled` | `true` | 会话声音总开关：六类场景按下面的声音与音量播放，机制见 `docs/ARCHITECTURE.md` §8 |
  | `sessionSoundIgnoreSubagent` | `false` | 子代理通道总静音：打开后子代理六类场景一律不响 |
  | `sessionSound{Completion,Approval,Question,PlanReview,GoalBlocked,Failure}Sound` | 琶音 / 叮咚 / 叮咚 / 叮咚 / 风铃 / 铃铛 | 主 Agent 六类场景的声音 |
  | `sessionSound…Volume` | `100` | 对应场景的音量百分比，写入时夹成 `0..300` 的整数；`0` 与静音等效 |
  | `subagentSound{…}Sound` / `subagentSound…Volume` | `none` / `100` | 子代理六类场景，字段与语义同主 Agent；默认全部静音 |
  | `modelRedirects` | `[]` | 模型统计重定向规则表，见下 |

- **模型统计重定向**（浏览器端归并，服务端快照与各明细保持原始行）：模型页、日期明细与会话明细的「按模型」
  三处共用 `src/client/stats.ts` 的 `redirectModels`。每条规则四项：`fromProvider`（来源供应商）、
  `fromModel`（来源模型）、`toProvider`（目标供应商）、`toModel`（目标模型），均为字符串、缺省空串；
  匹配按 `provider + model` 精确比较（trim 后、区分大小写），同一来源只有列表最上面一条生效，
  四项没填齐的不生效（界面保留待填）；链式规则解析到终点，环形规则折到环内最靠前规则的目标上；
  归并求和用量与调用次数、日序列按本地日逐日求和，目标行不存在时按规则名新建，无规则或无命中时原样返回，
  规则数上限 `MODEL_REDIRECT_MAX_RULES`（50）。规则表整表写入
  （`{op:'set', path:['modelRedirects'], value:[...]}`），`normalizeModelRedirects` 去首尾空白、丢空行、截断到上限；
  自动完成候选由快照 `models` 经 `modelCatalog` 建表，来源侧排除其他行已配过的组合（`unusedRedirectSources`）。

- **声音取值**：声音字段只认 `ding`/`chime`/`bell`/`complete`/`success`/`none`/`local`，
  其余一律回退该场景默认音（`normalizeSessionSoundName`）；`local` 指向的文件存当前浏览器的
  IndexedDB，配置文档只记这个选择，换浏览器没有文件时该场景静音。
- **读取路径**：表单快照 → `normalizeUsageSettings` 字段级校验（布尔只收布尔、间隔与声音音量只收有限数并夹取、
  声音字段按取值集合校验、规则表按 `normalizeModelRedirects` 清洗）→ 缺字段回退默认值；表单未就绪同样回退默认值。读不到或写不了配置文档
  时，设置页在表格上方挂状态提示卡。
- **旧版 localStorage 迁移**（key `dsh-usage-stats.settings`，升级后首次挂载一次性）：等表单落定；就绪可写且
  条目尚无用户片段时把与默认值不同的字段写入文档并删除旧键，已有用户片段时只删旧键；服务端设置缺席或只读时
  **保留**旧键（没有可靠落点，删掉等于丢设置）。旧键里的模型分组与时间范围属视图偏好，只种入 §5.2 的
  浏览器存储、不写入配置文档。
- **旧版 `settings.yaml` 命名空间迁移**（两路，都只写与默认值不同的字段、都经 `normalizeUsageSettings` 归一化）：
  1. **基座自动导入**：升级到 0.1.7 基座时把 `$DSH_HOME/settings.yaml` 的同名段导入 profile 条目（文档改名
     `settings.yaml.imported`）；插件此刻已声明 Config schema，旧偏好继续生效。
  2. **插件回收**：基座导入**改名后不重试**——若升级那刻插件还没有 Config schema（0.4.4 及更早），
     `recoverLegacyUsageSettings` 在 Loader 落定后收尾一次：`settings.yaml` 尚在时让基座自己导（不抢写），
     已不在时按该段补丁写进 profile 并记 info；条目已有用户片段（`describe().user` 非空）则让位。
  **同一份旧文档只处理一次**：处理完在插件存储目录写 `legacy-settings-recovered.json` 标记，标记在即启动直接
  返回——之后改回默认、清空条目 config 或留着 `.imported`，旧值都不复活。落标记三现场：回收成功、已有用户
  片段而让位（`action: skipped-user-config`）、旧文档没有本条目那段（`action: nothing-to-restore`）——让位也
  落标记，否则用户清空条目时旧值会复活。其余现场（`settings.yaml` 还在、`.imported` 不存在、条目不在
  `describe()`、写入被拒）都不落标记、下次启动重看。

### 5.1 配置串（导出 / 导入）

- **目的与边界**：把整份偏好搬走再搬回（换机器、备份），**载荷只含服务端偏好**、视图偏好（§5.2）不参与。
  纯浏览器端能力——**不新增 Remote 方法**、不走线路、不落账本，落点仍是同一个 profile 条目；实现见
  `src/client/configTransfer.ts`（编解码）与 `src/client/settings.ts`（`replacementOps` / `replaceUsageSettings`）。
- **形态**：载荷 JSON `{ format: 'dsh-usage-stats', version: 1, exportedAt: <ISO>, settings: <整份偏好> }` →
  UTF-8 → 标准 Base64（带填充）单行文本；`settings` 经 `normalizeUsageSettings` 归一化（含默认值字段），
  「导出 → 导入」逐字段还原；`exportedAt` 只作诊断，非字符串按 `null`。
- **解码容错**：忽略空白与换行；接受 URL 安全字母表（`-`/`_`）与缺失的填充，其余字符即非法。
- **失败语义**（错误码在浏览器端，不进线路）：`empty` 空串、`invalid-base64` 非法字符、`invalid-payload` 非
  JSON 或 `settings` 非普通对象、`unknown-format` 载荷非普通对象或 `format` 不符、`unsupported-version` 版本非 1。
- **导入语义**：**整份覆盖**——与默认值相同的字段发 `unset`（继续跟随 schema 默认值），不同的发 `set`（间隔
  字段夹到下限 3），一次 `mutate` 提交；写入守卫同单字段（表单不可用或只读时不写入，导出只读）。覆盖后字段
  全为默认值时条目用户片段整段消失——那只是配置覆盖层，装载记录在 profile 的 `package.json`，插件照旧加载。

### 5.2 浏览器端视图偏好（localStorage）

- **范围与共用**：模型表分组模式、时间范围与分组折叠状态是视图偏好——只影响当前浏览器、不同步设备，刷新后
  保持；分组模式由三处模型表共用同一选择，时间范围由模型页与日期页共用同一选择。不进 profile 配置文档，也不进
  §5.1 配置串。
- **键与结构**：`dsh-usage-stats.view`，值为 JSON：

  ```json
  {
    "version": 1,
    "modelGroupMode": "none",
    "timeRange": "365d",
    "collapsed": {
      "models": { "provider": [], "model": [] },
      "dateDetail": { "provider": [], "model": [] },
      "sessionDetail": { "provider": [], "model": [] }
    }
  }
  ```

  `modelGroupMode` 取 `'none'|'provider'|'model'`，`timeRange` 取
  `'7d'|'14d'|'30d'|'90d'|'180d'|'365d'|'all'`。
- **默认值**：`modelGroupMode` 为 `'none'`、`timeRange` 为 `'365d'`、折叠全空（全部展开）。
- **归一化**：键/字段缺失、JSON 非法或取值不在枚举内，逐字段回落默认值；`collapsed` 逐 scope 只留字符串、
  去重，上限 200。
- **失败静默**：存储不可用（如隐私模式）时不报错、不提示，偏好只在本次会话内生效。
- **折叠 scope**：模型 Tab、日期明细、会话明细三处按各自模型表分开记（scope 隔离），同一处再按分组模式
  （`provider`/`model`）分开记；新出现的组为展开，用户收起的组刷新后仍收起。
- **旧值兼容**：旧版本留在 profile 配置文档里的 `modelGroupMode` 与 `timeRange` 不再生效、不写回配置，也
  不种入本地存储（schema 已不声明，设置表单投影后的值读不到）——升级后这两项按默认值重新记；旧 localStorage
  键 `dsh-usage-stats.settings` 里的这两项仍在首次挂载时种入本地存储（本地已有显式值时不覆盖）。

## 6. usageStats/checkUpdate

- 「关于」页的版本更新检查。浏览器端在面板首次打开时自动查一次（命中服务端缓存则直接返回），失败不自动重试，复查与重试由用户点「检查更新」手动触发；结果只驱动关于页提示，不写账本、不影响用量统计。
- request `{ force?: boolean }`：`force: true` 是手动检查，**绕过 6 小时内存缓存**并在成功后刷新；自动检查不传，命中缓存。
- 服务端 `GET https://registry.npmjs.org/@xfqz86%2Fdsh-usage-stats/latest`，8s 超时；只读响应体的 `version`。不读凭据、不携带用户数据（npm 侧只看到一次版本查询）、不写账本。
- 说明来源：再查 `GET https://api.github.com/repos/xfqz86/dsh-usage-stats/releases/tags/v<latest>`（8s 超时、只读 `body`/`published_at`/`html_url`）。说明查询失败不影响更新检查：`notes`/`publishedAt` 置 `null`，`url` 回退 release tag。
- 响应 `value` 为判别联合（`src/types.ts` 的 `UpdateCheckResult`）：
  - 成功 `{ status: 'ok', latest, url, notes, publishedAt, install }`：`latest` 为 npm `latest` dist-tag 的版本号（去 v 前缀），`notes` 为 Release 正文 Markdown（可为 null），`publishedAt` 为发布时间毫秒（可为 null），`install` 为 `npm`/`local`/`unknown`（由 profile 依赖串识别，决定能否在弹窗内升级）；
  - 失败 `{ status: 'error', latest: null, url, notes: null, publishedAt: null, install }`：非 2xx、超时、网络、JSON 或版本号非法一律归一为 error，`url` 退回 releases 列表。**失败不抛错、不写缓存**，已有的成功缓存保留。
- 缓存只在内存、进程重启即失效；只缓存成功结果；缓存同时带 `install`，安装方式变化时重新查询。
- 版本比较在浏览器端 `updateRelation`（`src/utils.ts`，双向调用 `isNewerVersion`）：`latest > current` 为更新，`current > latest` 为 `ahead`（显示「本地版本较新」，不提供更新入口），相等/非法为已是最新；只比较 major.minor.patch，忽略 v 前缀与预发布/构建后缀。发现新版本时，版本号后显示「发现新版本」，关于 Tab 图标亮蓝点；点击在面板上打开更新说明弹窗。
- 更新说明弹窗的正文直接渲染 `notes`（Markdown），发布日期来自 `publishedAt`；`install !== 'npm'` 时弹窗底部显示本地安装或不支持提示，不提供「立即升级」。升级中/完成/失败以状态条追加在说明下方，说明正文始终保留；说明取不到时的兜底只留提示文字，GitHub 入口统一在底栏。

## 7. usageStats/upgrade

- 更新说明弹窗里的「立即升级」：把 profile 的依赖更新到精确的新版本，**不负责重启**。运行中的 DSH 仍加载旧版本，成功结果固定 `restartRequired: true`，客户端提示重启 DSH 生效。
- request `{ version: string }`：`version` 为 `checkUpdate.latest`（不带 v，形如 `0.6.0`）；服务端校验版本形状，不接受安装 spec。
- 仅支持 **npm 注册表安装**：Host 读取 `profileContext` 的 profile `package.json`，依赖为 semver/range（如 `^0.5.1`、`latest`）才执行；`link:`/`file:`/`portal:`/`workspace:`/`github:`/`git+`/http(s)/路径依赖一律返回 `link-install` 或 `unsupported`，不把 link 依赖替换成 npm 包。
- 升级实现：用当前 Node 进程启动 `dsh plugin --profile <profile> add @xfqz86/dsh-usage-stats@<version>`（spawn，无 shell，180s 超时），CLI 走 profile 的 pnpm 链路更新依赖；并发升级返回 `busy`。原始 CLI 输出只进 Host 日志，不回客户端。不走基座 `ctx.pluginManager`：自升级的对象是运行中的自身，其 `installBundle` 对已装包返回 `already-installed`、`removeBundle` 对运行中的插件返回 `bundle-in-use`/`stop-profile`，插件页更新也只对官方目录包先卸再装；`dsh plugin` CLI 才是基座支持的自升级路径（与 pluginManager 共享同一套 pnpm operations）。
- 响应 `value` 为判别联合（`src/types.ts` 的 `UpgradeResult`）：成功 `{ status:'ok', version, restartRequired:true, reason:null }`；失败 `{ status:'error', version, restartRequired:false, reason }`，`reason` 为 `busy`/`link-install`/`unsupported`/`timeout`/`network`/`failed` 之一，由浏览器端本地化；`unsupported`/`link-install` 再点也不会变，弹窗只给「关闭」，其余原因给「重试」。
- 桌面端/拿不到 CLI 入口时返回 `unsupported`；无 pnpm、registry 不可达、版本未发布等由 CLI 失败归为 `network` 或 `failed`。升级失败不动现有依赖（CLI 失败时保留原 profile）。
