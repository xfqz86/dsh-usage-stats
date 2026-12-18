/**
 * 模型速度纯逻辑：把会话事件窗口折叠成每次调用的 TTFT / ATPS 样本与汇总，附带阶段判定、进行中调用的实时虚位与详情卡图表几何。
 * 统计口径见 docs/ARCHITECTURE.md §7；不 import React，组件只负责画。
 *
 * 为什么读 `assistant/message` 的持久化 stream 而不是 Chat 节点：Chat 节点在历史会话里不一定
 * 带 `timing`，而消息的 stream 逐 chunk 记录了时间，刷新页面后也能复现同样的 TTFT / ATPS。
 *
 * 为什么已完成统计只读 durable 事件：`assistant/live-chunk` 等 transient 条目在调用完成前并不完整，
 * 统计只在 `assistant/message` 落盘后发生；重试步则借用 `assistant/attempt` 的首 token
 * 时间，让 TTFT 从 step 起点算起（与 dsh 自身口径一致）。同一条窗口顺带喂给阶段判定器：
 * step/start、tool/call、tool/result、compaction/* 这些不影响统计的事件在阶段变化时也要
 * 通知 React，调用完成才通知统计。transient 行只在进行中的图表订阅时累加临时读数，不进入汇总。
 */

import { clamp, round1 } from '../utils.ts';

import type {
  AssistantLiveChunkEvent,
  SessionEventLikeEntry,
  SessionEventSource,
  SessionEventWindow,
  SessionFace,
  SessionSnapshot,
} from '@deepseek-ai/dsh-api-session-controller/client';
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store';
import type { AssistantStreamRecord, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm';
import type { SessionEvent } from '@deepseek-ai/dsh-session/types';

// ---- 统计口径：事件窗口 → 每次调用的样本与汇总 ----

/** 一次模型调用的速度样本。 */
export interface SpeedSample {
  /** 在本次统计范围内的调用序号（从 1 开始）。 */
  index: number;
  /** `assistant/message` 的时间（Unix epoch ms）。 */
  time: number;
  /** 首 token 延迟（ms）；未记录时为 null。 */
  ttftMs: number | null;
  /** 整次调用的平均输出速度（输出 tokens ÷ 总用时，tok/s）；不可测量时为 null。 */
  atps: number | null;
  /** provider 报告的输出 tokens；无 usage 时为 null。 */
  outputTokens: number | null;
  /** 整次调用的总用时（ms，`step/start` → `assistant/message`）；缺 step/start 时为 null。 */
  totalMs: number | null;
}

/** 一个指标在有效样本上的汇总。 */
export interface MetricSummary {
  /** 平均：TTFT 为等权平均，ATPS 为加权平均（见 docs/ARCHITECTURE.md §7）。 */
  average: number;
  /** 最后一次有有效值的调用。 */
  last: number;
  min: number;
  max: number;
}

/** 当前会话的完整速度汇总。 */
export interface SpeedSummary {
  /** 全部模型调用，按事件顺序排列。 */
  samples: readonly SpeedSample[];
  /** TTFT 汇总；没有有效样本时为 null。 */
  ttft: MetricSummary | null;
  /** ATPS 汇总；没有有效样本时为 null。 */
  atps: MetricSummary | null;
  /** 调用总数。 */
  calls: number;
}

/** 空汇总常量：多次读取保持同一引用，供 useSyncExternalStore 使用。 */
export const EMPTY_SPEED_SUMMARY: SpeedSummary = Object.freeze({
  samples: Object.freeze([]) as readonly SpeedSample[],
  ttft: null,
  atps: null,
  calls: 0,
});

/** provider 报告的 outputTokens；字段不是有限非负数时视为不可用。 */
export function outputTokensOf(usage: unknown): number | null {
  if (typeof usage !== 'object' || usage === null) return null;
  const value = (usage as Partial<TokenUsage>).outputTokens;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** 单个 chunk 是否携带模型的第一个输出 token（与 dsh 的 isTokenDelta 同口径）。 */
function chunkIsTokenDelta(chunk: StreamChunk): boolean {
  switch (chunk.type) {
    case 'text-delta':
    case 'reasoning-delta':
      return chunk.text !== '';
    case 'tool-call-delta':
      return chunk.argumentsDelta !== '' || chunk.name !== undefined;
    default:
      return false;
  }
}

/** 紧凑 stream 里第一个 token 增量的时间；没有 token 时返回 null。 */
export function firstTokenTimeOf(stream: readonly AssistantStreamRecord[]): number | null {
  for (const record of stream) {
    if (record.type === 'chunk') {
      if (chunkIsTokenDelta(record.chunk)) return record.time;
      continue;
    }
    // 打包的 delta run：time0 是第一个片段的时间，后续片段用 dt 累加。
    if (record.type === 'tool-call-chunks' && record.name !== undefined) return record.time0;
    const fragments = record.type === 'tool-call-chunks' ? record.args : record.texts;
    let time = record.time0;
    for (let index = 0; index < fragments.length; index += 1) {
      if (index > 0) time += record.dt[index - 1] as number;
      if ((fragments[index] as string) !== '') return time;
    }
  }
  return null;
}

/**
 * 把一个 `assistant/message` 事件折算成速度样本。
 * @param event - 已完成的 assistant 消息事件。
 * @param stepStartTime - 该调用对应的 `step/start` 时间；窗口外加载不到时为 undefined。
 * @param index - 1 起的调用序号。
 * @param firstTokenTime - 该 step 的首 token 时间（可能来自更早的 assistant/attempt）；
 *   省略时取本条消息自己的 stream。
 */
export function speedSampleOfMessage(
  event: SessionEvent<'assistant/message'>,
  stepStartTime: number | undefined,
  index: number,
  firstTokenTime: number | null = firstTokenTimeOf(event.data.stream),
): SpeedSample {
  const outputTokens = outputTokensOf(event.data.usage);
  let ttftMs: number | null = null;
  if (stepStartTime !== undefined && firstTokenTime !== null) {
    ttftMs = Math.max(0, firstTokenTime - stepStartTime);
  }
  const totalMs = stepStartTime === undefined ? null : Math.max(0, event.time - stepStartTime);
  let atps: number | null = null;
  if (outputTokens !== null && totalMs !== null && totalMs > 0) {
    atps = outputTokens / (totalMs / 1_000);
  }
  return { index, time: event.time, ttftMs, atps, outputTokens, totalMs };
}

/** 在有效值上计算平均/最近/最小/最大；TTFT 与 ATPS 的平均口径不同，由调用方传入。 */
function metricOf(values: readonly number[], average: number): MetricSummary | null {
  if (values.length === 0) return null;
  let min = values[0] as number;
  let max = values[0] as number;
  for (const value of values) {
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return { average, last: values[values.length - 1] as number, min, max };
}

/** 汇总样本：TTFT 等权平均，ATPS 按 token/总用时加权（口径见 docs/ARCHITECTURE.md §7）。 */
export function summarizeSamples(samples: readonly SpeedSample[]): SpeedSummary {
  const ttftValues = samples.flatMap((sample) => (sample.ttftMs === null ? [] : [sample.ttftMs]));
  const atpsValues = samples.flatMap((sample) => (sample.atps === null ? [] : [sample.atps]));
  let ttftAverage = 0;
  if (ttftValues.length > 0) ttftAverage = ttftValues.reduce((sum, value) => sum + value, 0) / ttftValues.length;
  let totalMs = 0;
  let atpsWeighted = 0;
  for (const sample of samples) {
    if (sample.atps !== null && sample.totalMs !== null && sample.totalMs > 0) {
      totalMs += sample.totalMs;
      atpsWeighted += sample.atps * sample.totalMs;
    }
  }
  let atpsAverage = 0;
  if (totalMs > 0) {
    atpsAverage = atpsWeighted / totalMs;
  } else if (atpsValues.length > 0) {
    atpsAverage = atpsValues.reduce((sum, value) => sum + value, 0) / atpsValues.length;
  }
  return {
    // 对外快照必须不可变：store 的 samples 是内部可变数组，直接暴露会让旧快照随
    // 后续调用增长，也让 React 的依赖比较永远命中同一引用（图表会冻结）。
    samples: [...samples],
    calls: samples.length,
    ttft: metricOf(ttftValues, ttftAverage),
    atps: metricOf(atpsValues, atpsAverage),
  };
}

// ---- 历史分页 ----

/** 分页读历史所需的最小会话能力：会话状态快照 + 载入更早一页。 */
export type HistoryPager = Pick<SessionFace, 'getSnapshot' | 'loadOlder'>;

/**
 * 把会话历史一页页读完：DSH 首次只加载尾部 50 条消息，滚动到顶才继续加载；
 * 模型速度要覆盖整条会话，因此挂载后主动补齐，读数随每页到达逐步变大。
 * @param session - 已打开的会话面。
 * @param loadedEntries - 当前事件窗口的条目数，用于判断一页是否真的载入。
 * @param cancelled - 卸载或切走会话后停止。
 */
export async function drainOlderHistory(
  session: HistoryPager,
  loadedEntries: () => number,
  cancelled: () => boolean,
): Promise<void> {
  for (;;) {
    if (cancelled()) return;
    const snapshot = session.getSnapshot();
    if (snapshot.openState !== 'open' || !snapshot.hasMore) return;
    const before = loadedEntries();
    await session.loadOlder();
    if (cancelled()) return;
    const after = session.getSnapshot();
    if (!after.hasMore) return;
    // 没有新条目说明这一页没有进展（被替换或并发请求吞掉），退出避免空转。
    if (loadedEntries() === before) return;
  }
}

// ---- 展示格式 ----

/**
 * TTFT 的紧凑展示：1 秒内用毫秒，10 秒内保留两位小数，再长保留一位。
 * @param ms - 毫秒。
 * @returns 例如 `850ms`、`1.24s`、`12.3s`；非法值回退 `—`。
 */
export function formatTtft(ms: number): string {
  if (!Number.isFinite(ms)) return '—';
  const value = Math.max(0, ms);
  if (value < 1_000) return `${Math.round(value)}ms`;
  const seconds = value / 1_000;
  return `${seconds < 10 ? seconds.toFixed(2) : seconds.toFixed(1)}s`;
}

/**
 * 速度（tok/s）的紧凑展示：100 以上取整，其余保留一位小数。
 * @param rate - tok/s。
 * @returns 例如 `42.3`、`128`；非法值回退 `—`。
 */
export function formatRate(rate: number): string {
  if (!Number.isFinite(rate)) return '—';
  const value = Math.max(0, rate);
  return value >= 100 ? String(Math.round(value)) : String(round1(value));
}

// ---- 阶段判定：状态行图标与详情卡状态文案共用的口径 ----

/**
 * 只看 durable 事件与 `binding.session` 的 running，不读 Chat 节点，历史会话回放时也能复现
 * 最后一次的阶段。compacted 只在压缩结束后还没有新请求或步骤时成立，所以除 compactionOpen
 * 之外还要记一个一次性标记。
 */

/** 会话阶段。 */
export type SessionPhase = 'generating' | 'tools' | 'compacting' | 'compacted' | 'idle';

/** 增量阶段判定器：窗口回放与实时追加共用。 */
export class PhaseTracker {
  private readonly openTools = new Set<string>();
  private compactionOpen = false;
  private compactionJustEnded = false;

  /** 清空状态（窗口替换时整体重放）。 */
  reset(): void {
    this.openTools.clear();
    this.compactionOpen = false;
    this.compactionJustEnded = false;
  }

  /** 记录一条 durable 事件。 */
  apply(event: SessionEvent): void {
    // compaction/* 不在本插件依赖的事件类型表里，按字符串判断。
    const type: string = event.type;
    if (type === 'compaction/start') {
      this.compactionOpen = true;
      this.compactionJustEnded = false;
      return;
    }
    if (type === 'compaction/end') {
      this.compactionOpen = false;
      this.compactionJustEnded = true;
      return;
    }
    if (event.type === 'tool/call') {
      this.openTools.add(String(event.data.callId));
      this.compactionJustEnded = false;
      return;
    }
    if (event.type === 'tool/result') {
      this.openTools.delete(String(event.data.message.toolCallId));
      this.compactionJustEnded = false;
      return;
    }
    if (
      event.type === 'user/message'
      || event.type === 'step/start'
      || event.type === 'assistant/message'
      || event.type === 'turn/start'
    ) {
      this.compactionJustEnded = false;
    }
  }

  /**
   * 当前阶段。
   * @param running - 会话是否在运行（`binding.session` 的 running）。
   */
  phase(running: boolean): SessionPhase {
    if (this.compactionOpen) return running ? 'compacting' : 'idle';
    if (this.compactionJustEnded) return 'compacted';
    if (!running) return 'idle';
    if (this.openTools.size > 0) return 'tools';
    return 'generating';
  }
}

// ---- 折叠与增量存储 ----

/** 一个 step 的边界（起点 + 已经出现过的首 token）。 */
interface StepBoundary {
  startTime: number;
  firstTokenTime: number | null;
}

/** 速度汇总 + 当前会话阶段。 */
export interface SpeedSnapshot extends SpeedSummary {
  /** 当前阶段（驱动状态行图标与详情卡状态文案）。 */
  phase: SessionPhase;
}

/** 空快照：还没有任何事件时的稳定引用。 */
export const EMPTY_SPEED_SNAPSHOT: SpeedSnapshot = Object.freeze({
  ...EMPTY_SPEED_SUMMARY,
  phase: 'idle' as SessionPhase,
});

/** turn/step 组合键。 */
export function stepKey(turn: number, step: number): string {
  return `${turn}:${step}`;
}

/**
 * 折叠一个事件窗口的全部 durable 事件。
 * @param entries - 会话事件窗口条目。
 * @returns 调用样本与汇总。
 */
export function summarizeEvents(entries: readonly SessionEventLikeEntry[]): SpeedSummary {
  const steps = new Map<string, StepBoundary>();
  const samples: SpeedSample[] = [];
  for (const entry of entries) {
    if (entry.type !== 'event') continue;
    foldEvent(entry.event, steps, samples);
  }
  return summarizeSamples(samples);
}

/** 处理一条 durable 事件；返回是否新增了一次调用。 */
function foldEvent(
  event: SessionEvent,
  steps: Map<string, StepBoundary>,
  samples: SpeedSample[],
): boolean {
  if (event.type === 'step/start') {
    steps.set(stepKey(event.data.turn, event.data.step), { startTime: event.time, firstTokenTime: null });
    return false;
  }
  if (event.type === 'assistant/attempt') {
    const step = steps.get(stepKey(event.data.turn, event.data.step));
    if (step === undefined || step.firstTokenTime !== null) return false;
    const first = firstTokenTimeOf(event.data.stream);
    if (first !== null) step.firstTokenTime = first;
    return false;
  }
  if (event.type !== 'assistant/message') return false;
  const key = stepKey(event.data.turn, event.data.step);
  const step = steps.get(key);
  const first = step?.firstTokenTime ?? firstTokenTimeOf(event.data.stream);
  samples.push(speedSampleOfMessage(event, step?.startTime, samples.length + 1, first));
  steps.delete(key);
  return true;
}

/** 进行中 step 的边界：step/start 之后、assistant/message 与 step/end 之前。 */
export interface PendingStep {
  /** turn:step 组合键。 */
  key: string;
  turn: number;
  step: number;
  /** step/start 的时间（Unix epoch ms）。 */
  startTime: number;
  /** durable `assistant/attempt` 记录的首个 token 时间；没有时为 null。 */
  firstTokenTime: number | null;
}

/** 增量折叠器：append 只处理新事件，replace/prepend 全量重建。 */
export class SpeedFold {
  private readonly steps = new Map<string, StepBoundary>();
  private readonly samples: SpeedSample[] = [];
  private readonly tracker = new PhaseTracker();
  private openStep: PendingStep | null = null;
  private summary: SpeedSummary = summarizeSamples(this.samples);

  /** @param entries - 初始窗口（通常是首次加载的完整历史）。 */
  constructor(entries: readonly SessionEventLikeEntry[]) {
    this.reset(entries);
  }

  /** 当前汇总（引用随每次调用完成而变化；samples 是不可变副本）。 */
  get current(): SpeedSummary {
    return this.summary;
  }

  /** 尚未结算（没有 assistant/message，也未 step/end）的 step；供进行中调用虚位判断。 */
  get pendingStep(): PendingStep | null {
    return this.openStep;
  }

  /**
   * 当前会话阶段。
   * @param running - 会话是否在运行。
   */
  phase(running: boolean): SessionPhase {
    return this.tracker.phase(running);
  }

  /** 全量重建。 */
  reset(entries: readonly SessionEventLikeEntry[]): void {
    this.steps.clear();
    this.samples.length = 0;
    this.tracker.reset();
    this.openStep = null;
    for (const entry of entries) {
      if (entry.type !== 'event') continue;
      this.tracker.apply(entry.event);
      this.appendFoldEvent(entry.event);
    }
    this.summary = summarizeSamples(this.samples);
  }

  /** 追加一条窗口条目；返回是否新增了一次调用。 */
  appendEntry(entry: SessionEventLikeEntry): boolean {
    if (entry.type !== 'event') return false;
    return this.appendEvent(entry.event);
  }

  /** 追加一条 durable 事件；返回是否新增了一次调用。 */
  appendEvent(event: SessionEvent): boolean {
    this.tracker.apply(event);
    const changed = this.appendFoldEvent(event);
    if (changed) this.summary = summarizeSamples(this.samples);
    return changed;
  }

  /** 折叠 durable 事件并同步进行中 step；transient 行不进入已完成统计。 */
  private appendFoldEvent(event: SessionEvent): boolean {
    const changed = foldEvent(event, this.steps, this.samples);
    this.trackPendingStep(event);
    return changed;
  }

  /** step/start 开启进行中 step，assistant/message、step/end、turn/end 关闭；attempt 补首 token。 */
  private trackPendingStep(event: SessionEvent): void {
    if (event.type === 'step/start') {
      this.openStep = {
        key: stepKey(event.data.turn, event.data.step),
        turn: event.data.turn,
        step: event.data.step,
        startTime: event.time,
        firstTokenTime: null,
      };
      return;
    }
    if (this.openStep === null) return;
    if (event.type === 'assistant/attempt') {
      if (this.openStep.key !== stepKey(event.data.turn, event.data.step)) return;
      const boundary = this.steps.get(this.openStep.key);
      if (boundary !== undefined) this.openStep.firstTokenTime = boundary.firstTokenTime;
      return;
    }
    if (event.type === 'assistant/message') {
      if (this.openStep.key === stepKey(event.data.turn, event.data.step)) this.openStep = null;
      return;
    }
    if (event.type === 'step/end') {
      if (this.openStep.key === stepKey(event.data.turn, event.data.step)) this.openStep = null;
      return;
    }
    if (event.type === 'turn/end' && this.openStep.turn === event.data.turn) this.openStep = null;
  }
}

/** 进行中调用的临时样本：截至此刻的读数，只画在图表最后一列，不进入已完成汇总。 */
export interface LiveSpeedSample extends SpeedSample {
  /**
   * 首个 token 是否已经到达。为 false 时 `ttftMs` 是已等待时间（从 0 随节拍上涨）；
   * 为 true 时 `ttftMs` 固定为首个 token 相对 step/start 的延迟。
   */
  ttftFixed: boolean;
  /** 输出 tokens 是否来自流式文本估算（provider 的 usage chunk 尚未到达）。 */
  estimatedTokens: boolean;
}

/** 进行中调用的实时存储：只在图表订阅（详情卡展开或会话面板分栏显示）时计算与定时发布。 */
export type SpeedLiveStore = ObservableSnapshot<LiveSpeedSample | null>;

/** 条目读数组件从注入钩子拿到的两份数据：已完成快照与进行中调用的实时存储（绑定未就绪时为 null）。 */
export interface SpeedReading {
  snapshot: SpeedSnapshot;
  liveStore: SpeedLiveStore | null;
}

/** 可被 React 订阅的速度存储（复用 client-store 的可观察快照契约）。 */
export type SpeedStore = ObservableSnapshot<SpeedSnapshot>;

/** 存储句柄：store 给已完成读数，liveStore 给展开图表的进行中虚位，dispose 解绑会话事件源。 */
export interface SpeedStoreHandle {
  store: SpeedStore;
  liveStore: SpeedLiveStore;
  dispose: () => void;
}

/** 进行中调用图表刷新节拍（ms）。 */
export const LIVE_SPEED_INTERVAL_MS = 500;

/** 匹配 CJK 字符（汉字、假名、谚文），用于流式 token 数估算。 */
const CJK_CHAR = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;

/** 进行中调用的累计量：当前 attempt 的输出字符、精确 usage 与固定后的首 token 时间。 */
interface LiveProgress {
  key: string;
  startTime: number;
  /** 首个 token 的时间（epoch ms）；到达即固定，重试不清空。 */
  firstTokenTime: number | null;
  /** 当前 attempt；变化说明重试，输出 tokens 从零开始。 */
  attemptId: string | null;
  chars: number;
  cjkChars: number;
  /** 当前 attempt 的 provider usage chunk 给出的 outputTokens；未到为 null。 */
  usageTokens: number | null;
}

/** 从进行中 step 建空的实时累计量，TTFT 可从已落盘的重试 attempt 起步。 */
function newLiveProgress(step: PendingStep): LiveProgress {
  return {
    key: step.key,
    startTime: step.startTime,
    firstTokenTime: step.firstTokenTime,
    attemptId: null,
    chars: 0,
    cjkChars: 0,
    usageTokens: null,
  };
}

/** 重试换 attempt 时清零输出累计，保留 step 级的首 token 时间。 */
function resetAttemptProgress(progress: LiveProgress): void {
  progress.attemptId = null;
  progress.chars = 0;
  progress.cjkChars = 0;
  progress.usageTokens = null;
}

/** 只累加当前尝试的文本字符：CJK 每字 1 token，其余按 4 字符 1 token。 */
function addLiveText(progress: LiveProgress, text: string): void {
  for (const char of text) {
    progress.chars += 1;
    if (CJK_CHAR.test(char)) progress.cjkChars += 1;
  }
}

/** 把一条 transient assistant/live-chunk 计入进行中调用；首 token 到达后 TTFT 固定。 */
function applyLiveChunk(progress: LiveProgress, event: AssistantLiveChunkEvent): void {
  if (progress.attemptId !== event.data.attemptId) {
    resetAttemptProgress(progress);
    progress.attemptId = event.data.attemptId;
  }
  const chunk = event.data.chunk;
  if (progress.firstTokenTime === null && chunkIsTokenDelta(chunk)) progress.firstTokenTime = event.time;
  if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
    addLiveText(progress, chunk.text);
  } else if (chunk.type === 'tool-call-delta') {
    if (chunk.name !== undefined) addLiveText(progress, chunk.name);
    addLiveText(progress, chunk.argumentsDelta);
  } else if (chunk.type === 'usage') {
    const tokens = outputTokensOf(chunk.usage);
    if (tokens !== null) progress.usageTokens = tokens;
  }
}

/** 当前 attempt 的 outputTokens 估算或精确值；尚无输出时为 null。 */
function liveOutputTokens(progress: LiveProgress): { tokens: number; estimated: boolean } | null {
  if (progress.usageTokens !== null) return { tokens: progress.usageTokens, estimated: false };
  if (progress.chars === 0) return null;
  return {
    tokens: progress.cjkChars + Math.ceil((progress.chars - progress.cjkChars) / 4),
    estimated: true,
  };
}

/**
 * 为一个会话事件源创建增量速度存储。
 * 调用完成（新增 assistant/message）或阶段变化时通知已完成订阅者；流式 chunk 不引起重算或
 * 重渲染。另带进行中调用的实时存储：只有存在订阅者（详情卡展开或会话面板分栏显示的图表）时才跟踪流式 chunk、
 * 开启 0.5s 定时器并发布虚位读数，最后一个订阅退订即停表清空。
 * @param source - 会话事件窗口。
 * @param session - 会话快照（提供 running）；省略时按未运行处理。
 * @returns store、liveStore 与解绑函数。
 */
export function createSpeedStore(
  source: SessionEventSource,
  session?: ObservableSnapshot<SessionSnapshot>,
): SpeedStoreHandle {
  const initial: SessionEventWindow = source.getSnapshot();
  const fold = new SpeedFold(initial.entries);
  let revision = initial.revision;
  const listeners = new Set<() => void>();
  const running = (): boolean => session?.getSnapshot().running === true;
  let current: SpeedSnapshot = { ...fold.current, phase: fold.phase(running()) };

  const publish = (): void => {
    for (const listener of [...listeners]) listener();
  };

  /** 重算快照；只有统计或阶段真的变了才通知。 */
  const refresh = (): void => {
    const next: SpeedSnapshot = { ...fold.current, phase: fold.phase(running()) };
    if (next.samples === current.samples && next.phase === current.phase) return;
    current = next;
    publish();
  };

  // ---- 进行中调用的实时虚位（只服务可见图表的订阅者） ----
  const liveListeners = new Set<() => void>();
  let liveCurrent: LiveSpeedSample | null = null;
  let progress: LiveProgress | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  const notifyLive = (): void => {
    for (const listener of [...liveListeners]) listener();
  };

  /** 按此刻墙钟算一个进行中样本；未运行或无进行中 step 时为 null。 */
  const buildLive = (): LiveSpeedSample | null => {
    if (progress === null || !running()) return null;
    const elapsedMs = Math.max(0, Date.now() - progress.startTime);
    const output = liveOutputTokens(progress);
    const firstTokenTime = progress.firstTokenTime;
    const ttftMs = firstTokenTime === null
      ? elapsedMs
      : Math.max(0, firstTokenTime - progress.startTime);
    return {
      index: fold.current.calls + 1,
      time: progress.startTime,
      ttftMs,
      atps: output === null || elapsedMs <= 0 ? null : output.tokens / (elapsedMs / 1_000),
      outputTokens: output === null ? null : output.tokens,
      totalMs: elapsedMs,
      ttftFixed: firstTokenTime !== null,
      estimatedTokens: output?.estimated === true,
    };
  };

  /** 发布当前虚位；null → null 不通知。每个节拍 elapsed 变化，照常通知订阅者。 */
  const publishLive = (): void => {
    const next = buildLive();
    if (next === null && liveCurrent === null) return;
    liveCurrent = next;
    notifyLive();
  };

  const stopTimer = (): void => {
    if (timer === null) return;
    clearInterval(timer);
    timer = null;
  };

  const ensureTimer = (): void => {
    if (timer !== null || liveListeners.size === 0 || progress === null || !running()) return;
    timer = setInterval(() => {
      if (liveListeners.size === 0 || progress === null || !running()) return;
      publishLive();
    }, LIVE_SPEED_INTERVAL_MS);
  };

  /** 订阅出现或窗口整体替换时，只重放当前未结算 step 的 transient 行来恢复进度。 */
  const rebuildLive = (): void => {
    progress = null;
    if (liveListeners.size === 0) {
      stopTimer();
      return;
    }
    const pending = fold.pendingStep;
    if (pending !== null && running()) {
      const built = newLiveProgress(pending);
      for (const entry of source.getSnapshot().entries) {
        if (entry.type !== 'transient') continue;
        const event = entry.event;
        if (event.data.turn !== pending.turn || event.data.step !== pending.step) continue;
        applyLiveChunk(built, event);
      }
      progress = built;
    }
    if (progress === null) stopTimer();
    else ensureTimer();
    publishLive();
  };

  /** durable 事件改变 step 边界（开始/重试/完成/取消）后，同步虚位并立即发布一次。 */
  const reconcileLive = (): void => {
    if (liveListeners.size === 0) return;
    const pending = fold.pendingStep;
    if (pending === null || !running()) {
      progress = null;
      stopTimer();
      publishLive();
      return;
    }
    if (progress === null || progress.key !== pending.key) {
      progress = newLiveProgress(pending);
    } else if (progress.firstTokenTime === null && pending.firstTokenTime !== null) {
      progress.firstTokenTime = pending.firstTokenTime;
    }
    ensureTimer();
    publishLive();
  };

  const activateLive = (): void => {
    rebuildLive();
  };

  const deactivateLive = (): void => {
    stopTimer();
    progress = null;
    liveCurrent = null;
  };

  const update = (): void => {
    const window = source.getSnapshot();
    if (window.revision === revision) return;
    revision = window.revision;
    const { change } = window;
    if (change.kind === 'replace') {
      fold.reset(window.entries);
      refresh();
      rebuildLive();
      return;
    }
    if (change.kind === 'prepend') {
      fold.reset(window.entries);
      refresh();
      // 旧页前插不改变尾部进行中调用的 chunk 累计，只需同步编号与定时器。
      reconcileLive();
      return;
    }
    if (change.kind === 'append') {
      let durable = false;
      for (const entry of change.entries) {
        if (entry.type === 'transient') {
          if (progress !== null && liveListeners.size > 0) {
            const pending = fold.pendingStep;
            if (pending !== null && entry.event.data.turn === pending.turn && entry.event.data.step === pending.step) {
              applyLiveChunk(progress, entry.event);
            }
          }
          continue;
        }
        fold.appendEntry(entry);
        durable = true;
      }
      if (durable) {
        refresh();
        reconcileLive();
      }
      return;
    }
    // settle-assistant：某 attempt 的 transient 行被移除，可能带一条 durable attempt/message。
    if (change.entry !== undefined) fold.appendEntry(change.entry);
    refresh();
    if (progress !== null && fold.pendingStep?.key === progress.key) {
      // 失败/中断的 attempt 被结算掉后，等新 attempt 的流式输出重新累计；TTFT 继续沿用 step 级首 token。
      resetAttemptProgress(progress);
    }
    reconcileLive();
  };

  const disposeSource = source.subscribe(update);
  const disposeSession = session?.subscribe(() => {
    refresh();
    if (liveListeners.size === 0) return;
    if (!running() || fold.pendingStep === null) {
      progress = null;
      stopTimer();
      publishLive();
      return;
    }
    if (progress === null) rebuildLive();
  }) ?? (() => {});
  return {
    store: {
      getSnapshot: () => current,
      subscribe(listener) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    },
    liveStore: {
      getSnapshot: () => liveCurrent,
      subscribe(listener) {
        liveListeners.add(listener);
        if (liveListeners.size === 1) activateLive();
        return () => {
          if (!liveListeners.delete(listener)) return;
          if (liveListeners.size === 0) deactivateLive();
        };
      },
    },
    dispose: () => {
      disposeSource();
      disposeSession();
      stopTimer();
      progress = null;
      liveCurrent = null;
      liveListeners.clear();
    },
  };
}

// ---- 详情卡图表几何 ----

/**
 * 每次调用一根 ATPS 柱 + TTFT 折线，两套纵轴各自缩放；只输出数字与 SVG 点串，组件只负责画。
 */

/** 一根 ATPS 柱。 */
export interface ChartBar {
  x: number;
  y: number;
  width: number;
  height: number;
  /** 对应样本下标（从 0 开始）。 */
  sample: number;
}

/** 一次调用的整列命中区（透明矩形，便于鼠标悬停到细柱）。 */
export interface ChartHit {
  x: number;
  width: number;
  /** 对应样本下标（从 0 开始）。 */
  sample: number;
}

/** 图表上的进行中样本：下标与 TTFT 是否仍在等待（等待期的点不参与纵轴上界）。 */
export interface ChartLiveState {
  /** 进行中样本下标（从 0 开始，通常为最后一列）。 */
  sample: number;
  /** 是否仍在等待首个 token：为 true 时 TTFT 点随已等待时间上涨。 */
  ttftPending: boolean;
}

/** 进行中调用的整列虚位：在图表的绘图区里预留最后一列（尚无柱/点时也画）。 */
export interface ChartSlot {
  x: number;
  y: number;
  width: number;
  height: number;
  /** 对应样本下标（从 0 开始）。 */
  sample: number;
}

/** 一个 TTFT 折线点。 */
export interface ChartDot {
  cx: number;
  cy: number;
  /** 对应样本下标（从 0 开始）。 */
  sample: number;
}

/** 图表几何结果。 */
export interface ChartGeometry {
  bars: readonly ChartBar[];
  /** 连续有效 TTFT 点组成的折线段（点为 `x,y`）。 */
  segments: readonly string[];
  dots: readonly ChartDot[];
  /** 每个样本一列透明命中区。 */
  hits: readonly ChartHit[];
  /** 进行中调用的虚位列；没有进行中样本时为 null。 */
  liveSlot: ChartSlot | null;
  /** 横轴基线 y。 */
  baseline: number;
  /** 中间参考线 y。 */
  midline: number;
}

/** 图表内边距：左右贴边，顶部留一点给圆点，底部留基线空间。 */
const PAD_X = 2;
const PAD_TOP = 7;
const PAD_BOTTOM = 5;
/** 还没有任何已完成 TTFT 样本时，等待中 TTFT 点的默认纵轴上界（ms）。 */
const PENDING_TTFT_SPAN_MS = 5_000;

/**
 * 计算柱与折线的坐标。
 * @param samples - 全部调用样本，顺序即横轴。
 * @param width - SVG 视图宽度。
 * @param height - SVG 视图高度。
 * @param live - 进行中样本的下标与 TTFT 是否在等待；没有时省略或传 null。
 * @returns 柱、折线段与圆点。
 */
export function buildChartGeometry(
  samples: readonly SpeedSample[],
  width: number,
  height: number,
  live: ChartLiveState | null = null,
): ChartGeometry {
  const plotHeight = Math.max(1, height - PAD_TOP - PAD_BOTTOM);
  if (samples.length === 0 || width <= 0 || height <= 0) {
    return { bars: [], segments: [], dots: [], hits: [], liveSlot: null, baseline: 0, midline: 0 };
  }
  const baseline = PAD_TOP + plotHeight;
  const slot = (width - PAD_X * 2) / samples.length;
  const barWidth = clamp(slot * 0.54, 2, 14);

  const hits: ChartHit[] = samples.map((_, index) => ({ x: PAD_X + slot * index, width: slot, sample: index }));
  const liveIndex = live !== null && live.sample >= 0 && live.sample < samples.length ? live.sample : null;
  let liveSlot: ChartSlot | null = null;
  if (liveIndex !== null) {
    const center = PAD_X + slot * (liveIndex + 0.5);
    liveSlot = {
      x: round1(center - barWidth / 2),
      y: PAD_TOP,
      width: round1(barWidth),
      height: round1(plotHeight),
      sample: liveIndex,
    };
  }
  let settledMaxTtft = 0;
  let maxAtps = 0;
  samples.forEach((sample, index) => {
    maxAtps = Math.max(maxAtps, sample.atps ?? 0);
    if (index !== liveIndex) settledMaxTtft = Math.max(settledMaxTtft, sample.ttftMs ?? 0);
  });
  // 等待首个 token 的点不参与纵轴上界：量程在整个等待期保持稳定，点才真的从基线往上走；
  // 固定后（ttftFixed）再把实际 TTFT 计入上界，点落在最终位置并在完成后保持不动。
  const liveTtft = liveIndex !== null && live !== null && !live.ttftPending ? samples[liveIndex]?.ttftMs ?? 0 : 0;
  const pendingMin = live !== null && live.ttftPending && settledMaxTtft <= 0 ? PENDING_TTFT_SPAN_MS : 1;
  const maxTtft = Math.max(pendingMin, settledMaxTtft, liveTtft) * 1.08;
  const maxAtpsTop = Math.max(0.1, maxAtps) * 1.08;

  const bars: ChartBar[] = [];
  const dots: ChartDot[] = [];
  const segments: string[] = [];
  let run: string[] = [];

  const flush = (): void => {
    if (run.length >= 2) segments.push(run.join(' '));
    run = [];
  };

  samples.forEach((sample, index) => {
    const center = PAD_X + slot * (index + 0.5);
    if (sample.atps !== null) {
      const barHeight = Math.max(1, (sample.atps / maxAtpsTop) * plotHeight);
      bars.push({
        x: round1(center - barWidth / 2),
        y: round1(baseline - barHeight),
        width: round1(barWidth),
        height: round1(barHeight),
        sample: index,
      });
    }
    if (sample.ttftMs !== null) {
      const y = round1(Math.max(PAD_TOP, baseline - (sample.ttftMs / maxTtft) * plotHeight));
      dots.push({ cx: round1(center), cy: y, sample: index });
      run.push(`${round1(center)},${y}`);
    } else {
      flush();
    }
  });
  flush();

  return { bars, segments, dots, hits, liveSlot, baseline, midline: PAD_TOP + plotHeight / 2 };
}
