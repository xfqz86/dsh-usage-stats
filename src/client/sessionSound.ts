/**
 * 会话声音：把会话跑完/失败折成两段提示音，用 Web Audio 实时合成，不加载音频文件。
 *
 * 事件接线在 sessionSoundMonitor.ts；音色、音量语义与去重规则见 docs/ARCHITECTURE.md §8。
 * 纯浏览器端能力：不发请求、不写账本，浏览器不支持 Web Audio 或自动播放被拒时静默降级。
 */

import { clamp, SESSION_SOUND_VOLUME_MAX } from '../utils.ts';

/** 提示音种类：完成与失败各一套音色，由事件接线按结束原因选择。 */
export type SessionSoundKind = 'done' | 'error';

/**
 * 同一会话两次提示音的最小间隔（毫秒）：一次结束可能先后触发「运行结束」与「会话出错」
 * 两个事件，只让先到的那个出声。
 */
export const SESSION_SOUND_DEDUP_MS = 2_000;

/** 跨标签页发声中继的通道名：多个标签页同时打开时同一次事件只响一声。 */
const BROADCAST_CHANNEL = 'dsh-usage-stats:sound';

/** 中继载荷：哪条会话在什么时刻已经响过。 */
interface SoundSignal {
  session: string
  at: number
}

/** 一个合成音片段：起始频率、相对开播的延迟、时长、波形、峰值增益与可选滑音终点。 */
interface ToneStep {
  freq: number
  delay: number
  duration: number
  type: OscillatorType
  peak: number
  slideTo?: number
}

/**
 * 完成音（风铃）：A5 与 E6 两段正弦，高音带一点二倍泛音提亮，尾巴留长。
 * 音频只在浏览器端合成，因此音色是数据表而非资源文件。
 */
const DONE_TONES: readonly ToneStep[] = [
  { freq: 880, delay: 0.02, duration: 0.5, type: 'sine', peak: 0.2 },
  { freq: 1_760, delay: 0.02, duration: 0.3, type: 'sine', peak: 0.05 },
  { freq: 1_318.5, delay: 0.2, duration: 1.1, type: 'sine', peak: 0.16 },
  { freq: 2_637, delay: 0.2, duration: 0.5, type: 'sine', peak: 0.04 },
];

/** 失败音（下行三音）：B♭4 → F4 → B♭3，最后一段向下滑，提示结束且出错。 */
const ERROR_TONES: readonly ToneStep[] = [
  { freq: 466.16, delay: 0.02, duration: 0.2, type: 'triangle', peak: 0.16 },
  { freq: 349.23, delay: 0.15, duration: 0.2, type: 'triangle', peak: 0.16 },
  { freq: 233.08, delay: 0.3, duration: 0.75, type: 'sine', peak: 0.14, slideTo: 174.61 },
];

/** 去重表条数上限：超过后按最小间隔清一遍，避免长期运行时无限增长。 */
const GATE_MAX_ENTRIES = 128;

/**
 * 提示音去重闸门：按会话记最近一次发声时刻，同一会话在最小间隔内只放行一次。
 * 时间戳由调用方给出（毫秒），跨标签页中继也往同一张表里记。
 */
export class SessionSoundGate {
  private readonly last = new Map<string, number>();

  /** 距上次发声是否已超过最小间隔（从未发过声也算安静）。 */
  isQuiet(key: string, now: number): boolean {
    const at = this.last.get(key);
    return at === undefined || now - at >= SESSION_SOUND_DEDUP_MS;
  }

  /** 记一次发声：本标签页播放前与收到其他标签页中继时都调用。 */
  record(key: string, at: number): void {
    // 时间戳就是「现在」，顺手清掉过期条目；条目数很少，这个节奏足够。
    if (this.last.size >= GATE_MAX_ENTRIES) this.prune(at);
    this.last.set(key, at);
  }

  /** 清掉已过最小间隔的条目；极端情况下（同一时刻上百条会话）整表清空。 */
  private prune(now: number): void {
    for (const [key, at] of this.last) {
      if (now - at >= SESSION_SOUND_DEDUP_MS) this.last.delete(key);
    }
    if (this.last.size >= GATE_MAX_ENTRIES) this.last.clear();
  }
}

/** 模块级闸门：同一页面里所有会话共用一张表。 */
const gate = new SessionSoundGate();

/** 音频引擎与它的主增益：主增益按音量百分比缩放，限幅器兜住 200% 的峰值。 */
interface SoundEngine {
  context: AudioContext
  master: GainNode
}

/** 惰性创建的引擎：undefined 表示尚未创建，null 表示浏览器不支持。 */
let engine: SoundEngine | null | undefined;

/** 跨标签页中继通道：undefined 表示尚未创建，null 表示浏览器不支持。 */
let channel: BroadcastChannel | null | undefined;

/** 取音频上下文构造器：兼容旧版 WebKit 前缀。 */
function audioContextCtor(): typeof AudioContext | undefined {
  const scope = globalThis as typeof globalThis & { webkitAudioContext?: typeof AudioContext };
  return scope.AudioContext ?? scope.webkitAudioContext;
}

/**
 * 建引擎（只建一次）：振荡器 → 包络增益 → 主增益（音量） → 限幅器 → 输出。
 * @returns 引擎，或 null（浏览器不支持 Web Audio）。
 */
function soundEngine(): SoundEngine | null {
  if (engine !== undefined) return engine;
  const Ctor = audioContextCtor();
  if (Ctor === undefined) {
    engine = null;
    return null;
  }
  const context = new Ctor();
  const master = context.createGain();
  const limiter = context.createDynamicsCompressor();
  limiter.threshold.value = -18;
  limiter.knee.value = 18;
  limiter.ratio.value = 6;
  limiter.attack.value = 0.004;
  limiter.release.value = 0.25;
  master.connect(limiter);
  limiter.connect(context.destination);
  engine = { context, master };
  return engine;
}

/**
 * 建跨标签页中继（只建一次）：收到别的标签页的发声信号就记进闸门，本标签页随即让位。
 * @returns 通道，或 null（浏览器不支持 BroadcastChannel）。
 */
function soundChannel(): BroadcastChannel | null {
  if (channel !== undefined) return channel;
  try {
    if (typeof BroadcastChannel === 'undefined') {
      channel = null;
      return null;
    }
    const created = new BroadcastChannel(BROADCAST_CHANNEL);
    created.addEventListener('message', (event: MessageEvent<unknown>) => {
      const signal = event.data;
      if (typeof signal !== 'object' || signal === null) return;
      const { session, at } = signal as Partial<SoundSignal>;
      if (typeof session === 'string' && typeof at === 'number') gate.record(session, at);
    });
    channel = created;
  } catch {
    channel = null;
  }
  return channel;
}

/** 按当前音量设置主增益：0..200% 换算成 0..2 的线性倍数。 */
function applyVolume(audio: SoundEngine, volumePercent: number): void {
  audio.master.gain.value = clamp(volumePercent / 100, 0, SESSION_SOUND_VOLUME_MAX / 100);
}

/** 调度一个音片段：2ms 起音、指数衰减到静音（指数曲线不能落到 0，用 0.0001 代替）。 */
function scheduleTone(audio: SoundEngine, step: ToneStep): void {
  const start = audio.context.currentTime + step.delay;
  const oscillator = audio.context.createOscillator();
  const envelope = audio.context.createGain();
  oscillator.type = step.type;
  oscillator.frequency.setValueAtTime(step.freq, start);
  if (step.slideTo !== undefined) {
    oscillator.frequency.exponentialRampToValueAtTime(step.slideTo, start + step.duration);
  }
  envelope.gain.setValueAtTime(0.0001, start);
  envelope.gain.exponentialRampToValueAtTime(Math.max(0.0001, step.peak), start + 0.02);
  envelope.gain.exponentialRampToValueAtTime(0.0001, start + step.duration);
  oscillator.connect(envelope);
  envelope.connect(audio.master);
  oscillator.start(start);
  oscillator.stop(start + step.duration + 0.05);
}

/** 播一套音色：先按音量设主增益，被自动播放策略挂起时尝试恢复（失败静默）。 */
function emit(kind: SessionSoundKind, volumePercent: number): boolean {
  if (volumePercent <= 0) return false;
  const audio = soundEngine();
  if (audio === null) return false;
  applyVolume(audio, volumePercent);
  if (audio.context.state === 'suspended') {
    void audio.context.resume().catch(() => {
      // 自动播放策略拒绝恢复：本次静默，用户点过页面后自然恢复。
    });
  }
  for (const step of kind === 'done' ? DONE_TONES : ERROR_TONES) scheduleTone(audio, step);
  return true;
}

/**
 * 播一次会话提示音：同一会话在最小间隔内只响一次，并通过 BroadcastChannel 让同一次事件
 * 在多个标签页里也只响一声。
 * @param kind - 完成或失败音色。
 * @param sessionId - 会话标识，去重键。
 * @param volumePercent - 音量百分比 0..200，0 即不响。
 */
export function playSessionSound(kind: SessionSoundKind, sessionId: string, volumePercent: number): void {
  if (volumePercent <= 0) return;
  const now = Date.now();
  if (!gate.isQuiet(sessionId, now)) return;
  gate.record(sessionId, now);
  if (!emit(kind, volumePercent)) return;
  soundChannel()?.postMessage({ session: sessionId, at: now } satisfies SoundSignal);
}

/**
 * 设置页试听：不参与会话去重（连点每次都响），音量取滑杆当前值。
 * @param volumePercent - 音量百分比 0..200。
 */
export function previewSessionSound(volumePercent: number): void {
  emit('done', volumePercent);
}
