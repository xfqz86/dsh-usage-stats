/**
 * 跨端共用的纯函数与共享常量，host 与 client 两个 bundle 各自内联所需子集。
 *
 * 只放纯函数与数值常量（协议类型在 types.ts）：本地日划分、JSON 行解析、错误消息提取、
 * 模型键拆分与拼接、用量计数、数值夹取、额度档位、偏好默认值与夹取、重定向规则归一化。
 *
 * 设计约束：只允许 Date/Math/JSON/String 等纯 JS 能力；禁止 import node 内置、react 或
 * harness 包（会破坏另一端 bundle；import type 构建时剥离）。聚合与账本、日志发现、
 * 客户端图表几何仍留在各自模块。
 */
import type { ModelRedirect, GoWindow, SessionIdPlacement, SessionSoundChannel, SessionSoundEvent, SessionSoundName, UsageSettings, UsageAgg } from './types.ts';

/** 时间戳对应的本地零点，避免 UTC 漂移，host 折叠与会话图共用同一套日划分。 */
export function startOfDay(timeMs: number): number {
  const d = new Date(timeMs);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** 本地日期键 YYYY-MM-DD，客户端日期标签用。 */
export function dateKeyOf(t: number): string {
  const d = new Date(t);
  const pad = (v: number): string => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 把数值夹到 [min, max]；上下界倒置时贴 min（浮层在窄视口里也不会被推成负坐标）。 */
export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

/** 四舍五入到一位小数（百分比、图表坐标共用）。 */
export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** 任意异常 → 可读消息字符串，Error 取 message，对象取 message 字段，其余原样字符串化。 */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error !== null && typeof error === 'object') {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.length > 0) return message;
  }
  return String(error);
}

/**
 * 判断 latest 是否比 current 新：只比较 major.minor.patch，忽略 v 前缀与预发布/构建后缀。
 * 用于「关于」页的更新提示；任一版本非法时返回 false，宁可漏报也不误报。
 * npm 的 latest dist-tag 是稳定版，同核心的预发布不视为更新。
 */
export function isNewerVersion(latest: string, current: string): boolean {
  const parse = (value: string): [number, number, number] | null => {
    const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(value.trim());
    if (match === null) return null;
    return [Number(match[1]), Number(match[2]), Number(match[3])];
  };
  const next = parse(latest);
  const base = parse(current);
  if (next === null || base === null) return false;
  for (let i = 0; i < 3; i += 1) {
    if (next[i] !== base[i]) return next[i] > base[i];
  }
  return false;
}

/** 更新检查的三态：线上有更新、已是最新、当前安装版本高于线上。 */
export type UpdateRelation = 'update' | 'latest' | 'ahead';

/**
 * 比较线上最新版本与当前安装版本：latest 更高为 update，current 更高为 ahead，其余为 latest。
 * 不能只用 isNewerVersion 的布尔结果——当前版本领先线上时它同样为 false，会误报「已是最新」；
 * 非法输入两个方向都不成立，按 latest 处理，宁可漏报也不误报更新。
 */
export function updateRelation(latest: string, current: string): UpdateRelation {
  if (isNewerVersion(latest, current)) return 'update';
  if (isNewerVersion(current, latest)) return 'ahead';
  return 'latest';
}

/** 解析一行 NDJSON：修剪空白后 JSON.parse；空行、坏行返回 null，不中断调用方读取。 */
export function parseJsonLine(line: string): unknown {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/** 模型键：provider 与 model 以 `\0` 分隔，账本、快照与浏览器端共用同一口径。 */
export function joinModelKey(provider: string, model: string): string {
  return provider + '\u0000' + model;
}

/** 把 `provider\0model` 键拆回 provider 与 model，无分隔符时都记 unknown。 */
export function splitModelKey(key: string): { provider: string; model: string } {
  const sep = key.indexOf('\u0000');
  if (sep === -1) return { provider: 'unknown', model: 'unknown' };
  return { provider: key.slice(0, sep), model: key.slice(sep + 1) };
}

/** 用量百分比四舍五入并夹在 0..100，底部角标与模态窗进度条共用。 */
export function goPercent(win: GoWindow): number {
  return Math.round(clamp(win.percent, 0, 100));
}

/** 额度档位：≥100% 超支、≥80% 预警、其余正常。 */
export function goLevelOf(pct: number): 'over' | 'warn' | 'ok' {
  if (pct >= 100) return 'over';
  if (pct >= 80) return 'warn';
  return 'ok';
}

/**
 * 三份额度的凭据名，按用户最可能配置的顺序列出，供界面「未配置」提示逐个展示。
 * 服务端解析另有别名回退（见 host/deepseekBalance.ts 等），此处只列主名与常见双名。
 */
export const QUOTA_CREDENTIAL_KEYS = {
  deepseek: ['DEEPSEEK_API_KEY'],
  go: ['OPENCODE_GO_API_KEY'],
  zai: ['ZAI_API_KEY', 'ZAI_CODING_CN_API_KEY'],
} as const;

/** 额度轮询 TTL 下限：仅约束自动轮询的有效 TTL（见 effectiveQuotaTtl），手动 force 刷新不受限。 */
export const QUOTA_MIN_FETCH_MS = 3 * 60 * 1000;
/** 额度结果缓存上限：默认 5 分钟；客户端可按抓取间隔调短有效缓存。 */
export const QUOTA_CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * 额度有效 TTL：`min(上限, max(下限, 间隔))`，让实际打官方端点的频率与
 * 设置一致且不短于下限；未提供间隔时用默认上限。三额度查询共用同一公式。
 */
export function effectiveQuotaTtl(intervalMinutes?: number): number {
  if (typeof intervalMinutes === 'number' && Number.isFinite(intervalMinutes)) {
    return clamp(Math.round(intervalMinutes * 60 * 1000), QUOTA_MIN_FETCH_MS, QUOTA_CACHE_TTL_MS);
  }
  return QUOTA_CACHE_TTL_MS;
}

/** 快照与图表序列上限：`all` 范围最多回看的天数，快照截断与客户端建桶共用。 */
export const SERIES_MAX_DAYS = 366;

/** 一日毫秒数：仅用于日期差换算（`Math.round(毫秒差 / DAY_MS)`），绝不用于逐日推进（夏令时日不是 24h，推进一律 `setDate`）。 */
export const DAY_MS = 86_400_000;

/** 重置时间文案：无重置时间返回空串；否则用调用方 t 做本地化，参数为 {time}。 */
export function goResetsAt(
  t: (key: 'go.resetsAt', params?: Record<string, unknown>) => string,
  win: GoWindow,
): string {
  return win.resetsAt ? t('go.resetsAt', { time: new Date(win.resetsAt).toLocaleString() }) : '';
}

/** 每日缓存总量 cacheRead + cacheWrite，角标与热力图 tooltip 共用。 */
export function cacheTotal(b: { cacheRead?: number | null; cacheWrite?: number | null }): number {
  return (b.cacheRead || 0) + (b.cacheWrite || 0);
}

/** 空用量计数：各汇总的零值起点，host 折叠与 client 展示共用。 */
export function emptyUsage(): UsageAgg {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 };
}

/** token 总数：input + output + cacheRead + cacheWrite，reasoning 不计入（缺省/坏值按 0）。 */
export function tokensTotal(
  input?: number | null,
  output?: number | null,
  cacheRead?: number | null,
  cacheWrite?: number | null,
): number {
  return (input || 0) + (output || 0) + (cacheRead || 0) + (cacheWrite || 0);
}

// ---- 插件偏好设置：插件条目 id、默认值、夹取与字段级归一化 ----
// host 侧按这些常量建 schemastery schema（src/host/settings.ts 的条目 Config），
// client 侧用它做取值兜底与写入夹取，两侧共用同一份数值，避免默认值分叉。

/**
 * 插件条目 id：cordis.patch.yml 插入的 Loader 条目 id，也是浏览器端
 * ctx.configForms 取设置表单的命名空间键，两侧必须是同一个值。
 */
export const USAGE_SETTINGS_NAMESPACE = 'usage-stats';
/** OpenCode Go 额度抓取间隔下限，单位分钟：官方额度接口不短于该间隔打点。 */
export const GO_FETCH_MIN_MINUTES = 3;
/** OpenCode Go 额度抓取间隔默认值，单位分钟。 */
export const GO_FETCH_DEFAULT_MINUTES = 5;
/** DeepSeek 余额抓取间隔下限，单位分钟。 */
export const DEEPSEEK_FETCH_MIN_MINUTES = 3;
/** DeepSeek 余额抓取间隔默认值，单位分钟。 */
export const DEEPSEEK_FETCH_DEFAULT_MINUTES = 5;
/** Z.ai 额度抓取间隔下限，单位分钟。 */
export const ZAI_FETCH_MIN_MINUTES = 3;
/** Z.ai 额度抓取间隔默认值，单位分钟。 */
export const ZAI_FETCH_DEFAULT_MINUTES = 5;
/** 模型统计重定向规则条数上限：约束浏览器端归并成本与偏好文档体积。 */
export const MODEL_REDIRECT_MAX_RULES = 50;
/** 会话声音音量下限（百分比）：0 即不响，与关闭开关等效。 */
export const SESSION_SOUND_VOLUME_MIN = 0;
/** 会话声音音量上限（百分比）：允许放大到原音量的三倍。 */
export const SESSION_SOUND_VOLUME_MAX = 300;
/** 会话声音音量默认值（百分比）。 */
export const SESSION_SOUND_VOLUME_DEFAULT = 100;
/** 一个场景可选的全部声音（内置合成音 + 静音 + 本地文件），偏好里只认这些取值。 */
export const SESSION_SOUND_NAMES: readonly SessionSoundName[] = ['ding', 'chime', 'bell', 'complete', 'success', 'none', 'local'];
/** 主 Agent 六类场景的默认音色（琶音报完成、叮咚待介入、风铃报受阻、铃铛报失败）。 */
export const SESSION_SOUND_DEFAULTS: Readonly<Record<SessionSoundEvent, SessionSoundName>> = {
  completion: 'complete',
  approval: 'ding',
  question: 'ding',
  planReview: 'ding',
  goalBlocked: 'chime',
  failure: 'bell',
};
/** 子代理通道六类场景默认全部静音：并行委派时不吵，想听再逐个打开。 */
export const SUBAGENT_SOUND_DEFAULTS: Readonly<Record<SessionSoundEvent, SessionSoundName>> = {
  completion: 'none',
  approval: 'none',
  question: 'none',
  planReview: 'none',
  goalBlocked: 'none',
  failure: 'none',
};

/** 十二个音量字段（主 / 子代理由六类场景）：写入前统一夹到 0..300。 */
export const SESSION_SOUND_VOLUME_FIELDS: readonly (keyof UsageSettings)[] = [
  'sessionSoundCompletionVolume',
  'sessionSoundApprovalVolume',
  'sessionSoundQuestionVolume',
  'sessionSoundPlanReviewVolume',
  'sessionSoundGoalBlockedVolume',
  'sessionSoundFailureVolume',
  'subagentSoundCompletionVolume',
  'subagentSoundApprovalVolume',
  'subagentSoundQuestionVolume',
  'subagentSoundPlanReviewVolume',
  'subagentSoundGoalBlockedVolume',
  'subagentSoundFailureVolume',
];

/**
 * 主 / 子代理两个通道的字段表：场景 → 声音字段与音量字段。
 * 十二组配置在 schema、默认值、设置页与播放端都按这张表对齐（test/pure.mjs 断言字段存在）。
 */
export const SOUND_SETTING_FIELDS: Readonly<Record<SessionSoundChannel, Readonly<Record<SessionSoundEvent, {
  readonly sound: keyof UsageSettings
  readonly volume: keyof UsageSettings
}>>>> = {
  main: {
    completion: { sound: 'sessionSoundCompletionSound', volume: 'sessionSoundCompletionVolume' },
    approval: { sound: 'sessionSoundApprovalSound', volume: 'sessionSoundApprovalVolume' },
    question: { sound: 'sessionSoundQuestionSound', volume: 'sessionSoundQuestionVolume' },
    planReview: { sound: 'sessionSoundPlanReviewSound', volume: 'sessionSoundPlanReviewVolume' },
    goalBlocked: { sound: 'sessionSoundGoalBlockedSound', volume: 'sessionSoundGoalBlockedVolume' },
    failure: { sound: 'sessionSoundFailureSound', volume: 'sessionSoundFailureVolume' },
  },
  subagent: {
    completion: { sound: 'subagentSoundCompletionSound', volume: 'subagentSoundCompletionVolume' },
    approval: { sound: 'subagentSoundApprovalSound', volume: 'subagentSoundApprovalVolume' },
    question: { sound: 'subagentSoundQuestionSound', volume: 'subagentSoundQuestionVolume' },
    planReview: { sound: 'subagentSoundPlanReviewSound', volume: 'subagentSoundPlanReviewVolume' },
    goalBlocked: { sound: 'subagentSoundGoalBlockedSound', volume: 'subagentSoundGoalBlockedVolume' },
    failure: { sound: 'subagentSoundFailureSound', volume: 'subagentSoundFailureVolume' },
  },
};

/**
 * 读某通道某场景当前的声音与音量：声音经取值校验，音量按有限数兜底。
 * @param settings - 当前偏好。
 * @param channel - 主 Agent 或子代理。
 * @param event - 六类场景之一。
 */
export function soundSettingOf(
  settings: UsageSettings,
  channel: SessionSoundChannel,
  event: SessionSoundEvent,
): { name: SessionSoundName; volume: number } {
  const fields = SOUND_SETTING_FIELDS[channel][event];
  const volume = settings[fields.volume];
  return {
    name: normalizeSessionSoundName(settings[fields.sound], 'none'),
    volume: typeof volume === 'number' && Number.isFinite(volume) ? volume : SESSION_SOUND_VOLUME_DEFAULT,
  };
}

/**
 * 音色取值校验：只收 SESSION_SOUND_NAMES 里的值，其余（旧字段、手改文档）回退默认值。
 * 归一化对象是插件条目的解析值，坏形状不应让整份偏好失效。
 */
export function normalizeSessionSoundName(value: unknown, fallback: SessionSoundName): SessionSoundName {
  return typeof value === 'string' && (SESSION_SOUND_NAMES as readonly string[]).includes(value)
    ? (value as SessionSoundName)
    : fallback;
}

/** 偏好默认值：插件条目未覆盖的字段、取值尚未到达浏览器时都用它。 */
export const USAGE_SETTINGS_DEFAULTS: UsageSettings = {
  goEnabled: true,
  showGoInSidebar: true,
  goFetchMinutes: GO_FETCH_DEFAULT_MINUTES,
  deepseekEnabled: true,
  showDeepSeekInSidebar: true,
  deepseekFetchMinutes: DEEPSEEK_FETCH_DEFAULT_MINUTES,
  zaiEnabled: true,
  showZaiInSidebar: true,
  zaiFetchMinutes: ZAI_FETCH_DEFAULT_MINUTES,
  showSessionId: true,
  sessionIdPlacement: 'header',
  modelSpeedEnabled: true,
  modelSpeedPanelEnabled: true,
  sessionSoundEnabled: true,
  sessionSoundIgnoreSubagent: false,
  sessionSoundCompletionSound: SESSION_SOUND_DEFAULTS.completion,
  sessionSoundCompletionVolume: SESSION_SOUND_VOLUME_DEFAULT,
  sessionSoundApprovalSound: SESSION_SOUND_DEFAULTS.approval,
  sessionSoundApprovalVolume: SESSION_SOUND_VOLUME_DEFAULT,
  sessionSoundQuestionSound: SESSION_SOUND_DEFAULTS.question,
  sessionSoundQuestionVolume: SESSION_SOUND_VOLUME_DEFAULT,
  sessionSoundPlanReviewSound: SESSION_SOUND_DEFAULTS.planReview,
  sessionSoundPlanReviewVolume: SESSION_SOUND_VOLUME_DEFAULT,
  sessionSoundGoalBlockedSound: SESSION_SOUND_DEFAULTS.goalBlocked,
  sessionSoundGoalBlockedVolume: SESSION_SOUND_VOLUME_DEFAULT,
  sessionSoundFailureSound: SESSION_SOUND_DEFAULTS.failure,
  sessionSoundFailureVolume: SESSION_SOUND_VOLUME_DEFAULT,
  subagentSoundCompletionSound: SUBAGENT_SOUND_DEFAULTS.completion,
  subagentSoundCompletionVolume: SESSION_SOUND_VOLUME_DEFAULT,
  subagentSoundApprovalSound: SUBAGENT_SOUND_DEFAULTS.approval,
  subagentSoundApprovalVolume: SESSION_SOUND_VOLUME_DEFAULT,
  subagentSoundQuestionSound: SUBAGENT_SOUND_DEFAULTS.question,
  subagentSoundQuestionVolume: SESSION_SOUND_VOLUME_DEFAULT,
  subagentSoundPlanReviewSound: SUBAGENT_SOUND_DEFAULTS.planReview,
  subagentSoundPlanReviewVolume: SESSION_SOUND_VOLUME_DEFAULT,
  subagentSoundGoalBlockedSound: SUBAGENT_SOUND_DEFAULTS.goalBlocked,
  subagentSoundGoalBlockedVolume: SESSION_SOUND_VOLUME_DEFAULT,
  subagentSoundFailureSound: SUBAGENT_SOUND_DEFAULTS.failure,
  subagentSoundFailureVolume: SESSION_SOUND_VOLUME_DEFAULT,
  modelRedirects: [],
};

/**
 * 字段值比较：数组按 JSON 比——每次归一化都会新建数组，引用比较永远判为不同，
 * 迁移时会把空规则表当作用户改动写进配置文档。
 */
export function settingsValueEqual(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) return JSON.stringify(a) === JSON.stringify(b);
  return a === b;
}

/**
 * 取出与默认值不同的字段：迁移只写这些字段，配置文档保持最小。
 * 浏览器端旧 localStorage 迁移与服务端旧设置文档回收共用同一份判据。
 */
export function diffFromDefaults(settings: UsageSettings): Partial<UsageSettings> {
  const patch: Partial<UsageSettings> = {};
  for (const field of Object.keys(USAGE_SETTINGS_DEFAULTS) as (keyof UsageSettings)[]) {
    if (!settingsValueEqual(settings[field], USAGE_SETTINGS_DEFAULTS[field])) {
      (patch as Record<string, unknown>)[field] = settings[field];
    }
  }
  return patch;
}

/** 抓取间隔的公共夹取：非法值回退默认值，再取整分钟且不低于下限。 */
function clampFetchMinutes(value: number, min: number, fallback: number): number {
  return Math.max(min, Math.round(Number.isFinite(value) ? value : fallback));
}

/** 把任意数值夹成合法抓取间隔：整数分钟、不低于下限，非法值回退为默认值。 */
export function clampGoFetchMinutes(value: number): number {
  return clampFetchMinutes(value, GO_FETCH_MIN_MINUTES, GO_FETCH_DEFAULT_MINUTES);
}

/** 把任意数值夹成合法 DeepSeek 抓取间隔：整数分钟、不低于下限，非法值回退为默认值。 */
export function clampDeepSeekFetchMinutes(value: number): number {
  return clampFetchMinutes(value, DEEPSEEK_FETCH_MIN_MINUTES, DEEPSEEK_FETCH_DEFAULT_MINUTES);
}

/** 把任意数值夹成合法 Z.ai 抓取间隔：整数分钟、不低于下限，非法值回退为默认值。 */
export function clampZaiFetchMinutes(value: number): number {
  return clampFetchMinutes(value, ZAI_FETCH_MIN_MINUTES, ZAI_FETCH_DEFAULT_MINUTES);
}

/**
 * 把任意数值夹成合法会话声音音量：整数百分比 0..300，非法值回退为默认值。
 * 超过 100% 是放大而非非法值——播放端按百分比放大增益，见 docs/ARCHITECTURE.md §8。
 */
export function clampSessionSoundVolume(value: number): number {
  return clamp(Math.round(Number.isFinite(value) ? value : SESSION_SOUND_VOLUME_DEFAULT), SESSION_SOUND_VOLUME_MIN, SESSION_SOUND_VOLUME_MAX);
}

/**
 * 模型统计重定向规则归一化：只收数组，元素必须是对象，四个字段取字符串并去首尾空白，
 * 非字符串字段记空串；四项全空的条目是编辑器里的空行，直接丢弃；半填的保留
 * （界面继续填，归并时按 isCompleteRedirect 跳过）；超过上限截断。
 * 归一化对象是插件条目的解析值，手改 profile 配置文档或旧版本残留都可能给出坏形状。
 */
export function normalizeModelRedirects(raw: unknown): ModelRedirect[] {
  if (!Array.isArray(raw)) return [];
  const out: ModelRedirect[] = [];
  for (const item of raw) {
    if (out.length >= MODEL_REDIRECT_MAX_RULES) break;
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const src = item as Record<string, unknown>;
    const field = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
    const rule: ModelRedirect = {
      fromProvider: field(src.fromProvider),
      fromModel: field(src.fromModel),
      toProvider: field(src.toProvider),
      toModel: field(src.toModel),
    };
    if (!rule.fromProvider && !rule.fromModel && !rule.toProvider && !rule.toModel) continue;
    out.push(rule);
  }
  return out;
}

/** 规则四项是否填齐：不完整的规则不参与归并（界面保留，等填完再生效）。 */
export function isCompleteRedirect(rule: ModelRedirect): boolean {
  return rule.fromProvider !== '' && rule.fromModel !== ''
    && rule.toProvider !== '' && rule.toModel !== '';
}

/**
 * 会话 ID 显示位置取值校验：只收 panel，其余（旧值、手改文档或坏类型）一律回退标题栏 header。
 */
export function normalizeSessionIdPlacement(value: unknown): SessionIdPlacement {
  return value === 'panel' ? 'panel' : 'header';
}

/**
 * 字段级归一化：布尔字段只收布尔，间隔字段只收有限数并夹取，其余回退默认值。
 * 归一化对象为插件条目的解析值——写入方（浏览器端 ConfigForm）与服务端
 * schema 都保证字段齐备，但手改 profile 配置文档或旧版本残留仍可能给出坏值。
 */
export function normalizeUsageSettings(raw: Partial<UsageSettings> | null | undefined): UsageSettings {
  const src = raw ?? {};
  const bool = (v: unknown, fallback: boolean): boolean => (typeof v === 'boolean' ? v : fallback);
  const clamped = (v: unknown, clamp: (n: number) => number, fallback: number): number =>
    (typeof v === 'number' && Number.isFinite(v) ? clamp(v) : fallback);
  const volume = (v: unknown, fallback: number): number => clamped(v, clampSessionSoundVolume, fallback);
  const sound = (v: unknown, fallback: SessionSoundName): SessionSoundName => normalizeSessionSoundName(v, fallback);
  return {
    goEnabled: bool(src.goEnabled, USAGE_SETTINGS_DEFAULTS.goEnabled),
    showGoInSidebar: bool(src.showGoInSidebar, USAGE_SETTINGS_DEFAULTS.showGoInSidebar),
    goFetchMinutes: clamped(src.goFetchMinutes, clampGoFetchMinutes, USAGE_SETTINGS_DEFAULTS.goFetchMinutes),
    deepseekEnabled: bool(src.deepseekEnabled, USAGE_SETTINGS_DEFAULTS.deepseekEnabled),
    showDeepSeekInSidebar: bool(src.showDeepSeekInSidebar, USAGE_SETTINGS_DEFAULTS.showDeepSeekInSidebar),
    deepseekFetchMinutes: clamped(src.deepseekFetchMinutes, clampDeepSeekFetchMinutes, USAGE_SETTINGS_DEFAULTS.deepseekFetchMinutes),
    zaiEnabled: bool(src.zaiEnabled, USAGE_SETTINGS_DEFAULTS.zaiEnabled),
    showZaiInSidebar: bool(src.showZaiInSidebar, USAGE_SETTINGS_DEFAULTS.showZaiInSidebar),
    zaiFetchMinutes: clamped(src.zaiFetchMinutes, clampZaiFetchMinutes, USAGE_SETTINGS_DEFAULTS.zaiFetchMinutes),
    showSessionId: bool(src.showSessionId, USAGE_SETTINGS_DEFAULTS.showSessionId),
    sessionIdPlacement: normalizeSessionIdPlacement(src.sessionIdPlacement),
    modelSpeedEnabled: bool(src.modelSpeedEnabled, USAGE_SETTINGS_DEFAULTS.modelSpeedEnabled),
    modelSpeedPanelEnabled: bool(src.modelSpeedPanelEnabled, USAGE_SETTINGS_DEFAULTS.modelSpeedPanelEnabled),
    sessionSoundEnabled: bool(src.sessionSoundEnabled, USAGE_SETTINGS_DEFAULTS.sessionSoundEnabled),
    sessionSoundIgnoreSubagent: bool(src.sessionSoundIgnoreSubagent, USAGE_SETTINGS_DEFAULTS.sessionSoundIgnoreSubagent),
    sessionSoundCompletionSound: sound(src.sessionSoundCompletionSound, USAGE_SETTINGS_DEFAULTS.sessionSoundCompletionSound),
    sessionSoundCompletionVolume: volume(src.sessionSoundCompletionVolume, USAGE_SETTINGS_DEFAULTS.sessionSoundCompletionVolume),
    sessionSoundApprovalSound: sound(src.sessionSoundApprovalSound, USAGE_SETTINGS_DEFAULTS.sessionSoundApprovalSound),
    sessionSoundApprovalVolume: volume(src.sessionSoundApprovalVolume, USAGE_SETTINGS_DEFAULTS.sessionSoundApprovalVolume),
    sessionSoundQuestionSound: sound(src.sessionSoundQuestionSound, USAGE_SETTINGS_DEFAULTS.sessionSoundQuestionSound),
    sessionSoundQuestionVolume: volume(src.sessionSoundQuestionVolume, USAGE_SETTINGS_DEFAULTS.sessionSoundQuestionVolume),
    sessionSoundPlanReviewSound: sound(src.sessionSoundPlanReviewSound, USAGE_SETTINGS_DEFAULTS.sessionSoundPlanReviewSound),
    sessionSoundPlanReviewVolume: volume(src.sessionSoundPlanReviewVolume, USAGE_SETTINGS_DEFAULTS.sessionSoundPlanReviewVolume),
    sessionSoundGoalBlockedSound: sound(src.sessionSoundGoalBlockedSound, USAGE_SETTINGS_DEFAULTS.sessionSoundGoalBlockedSound),
    sessionSoundGoalBlockedVolume: volume(src.sessionSoundGoalBlockedVolume, USAGE_SETTINGS_DEFAULTS.sessionSoundGoalBlockedVolume),
    sessionSoundFailureSound: sound(src.sessionSoundFailureSound, USAGE_SETTINGS_DEFAULTS.sessionSoundFailureSound),
    sessionSoundFailureVolume: volume(src.sessionSoundFailureVolume, USAGE_SETTINGS_DEFAULTS.sessionSoundFailureVolume),
    subagentSoundCompletionSound: sound(src.subagentSoundCompletionSound, USAGE_SETTINGS_DEFAULTS.subagentSoundCompletionSound),
    subagentSoundCompletionVolume: volume(src.subagentSoundCompletionVolume, USAGE_SETTINGS_DEFAULTS.subagentSoundCompletionVolume),
    subagentSoundApprovalSound: sound(src.subagentSoundApprovalSound, USAGE_SETTINGS_DEFAULTS.subagentSoundApprovalSound),
    subagentSoundApprovalVolume: volume(src.subagentSoundApprovalVolume, USAGE_SETTINGS_DEFAULTS.subagentSoundApprovalVolume),
    subagentSoundQuestionSound: sound(src.subagentSoundQuestionSound, USAGE_SETTINGS_DEFAULTS.subagentSoundQuestionSound),
    subagentSoundQuestionVolume: volume(src.subagentSoundQuestionVolume, USAGE_SETTINGS_DEFAULTS.subagentSoundQuestionVolume),
    subagentSoundPlanReviewSound: sound(src.subagentSoundPlanReviewSound, USAGE_SETTINGS_DEFAULTS.subagentSoundPlanReviewSound),
    subagentSoundPlanReviewVolume: volume(src.subagentSoundPlanReviewVolume, USAGE_SETTINGS_DEFAULTS.subagentSoundPlanReviewVolume),
    subagentSoundGoalBlockedSound: sound(src.subagentSoundGoalBlockedSound, USAGE_SETTINGS_DEFAULTS.subagentSoundGoalBlockedSound),
    subagentSoundGoalBlockedVolume: volume(src.subagentSoundGoalBlockedVolume, USAGE_SETTINGS_DEFAULTS.subagentSoundGoalBlockedVolume),
    subagentSoundFailureSound: sound(src.subagentSoundFailureSound, USAGE_SETTINGS_DEFAULTS.subagentSoundFailureSound),
    subagentSoundFailureVolume: volume(src.subagentSoundFailureVolume, USAGE_SETTINGS_DEFAULTS.subagentSoundFailureVolume),
    modelRedirects: normalizeModelRedirects(src.modelRedirects),
  };
}
