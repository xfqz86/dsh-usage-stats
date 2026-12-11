/**
 * 会话声音播放引擎：五种内置合成音 + 本地音频文件，音量按 0–200% 缩放，同一事件的重复触发
 * 由去重闸门与跨标签页中继压成一声。
 *
 * 音色是数据表、播放用 Web Audio 实时合成，不加载资源文件；本地文件存在 IndexedDB
 * （soundFiles.ts），解码后同样走 Web Audio 链路，因此 200% 也能真正放大。
 * 事件检测在 sessionSoundMonitor.ts，机制见 docs/ARCHITECTURE.md §8。
 */

import { clamp, SESSION_SOUND_VOLUME_MAX } from '../utils.ts';

import { readSoundFile } from './soundFiles.ts';

import type { SessionSoundName } from '../types.ts';

/** 内置合成音（不含静音与本地文件）。 */
export type BuiltinSoundName = Exclude<SessionSoundName, 'none' | 'local'>;

/**
 * 同一会话同一场景两次提示音的最小间隔（毫秒）：一次结束可能先后触发多个状态信号，
 * 只让先到的那个出声。
 */
export const SESSION_SOUND_DEDUP_MS = 2_000;

/** 跨标签页发声中继的通道名：多个标签页同时打开时同一次事件只响一声。 */
const BROADCAST_CHANNEL = 'dsh-usage-stats:sound';

/** 中继载荷：哪个去重键在什么时刻已经响过。 */
interface SoundSignal {
  key: string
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
 * 五种内置音色。每种只在浏览器里合成，所以音色是数据表而非资源文件：
 * 叮咚是门铃双音，风铃是长尾双音，铃铛靠非谐泛音，完成是上行琶音，成功是明亮双音。
 */
const BUILTIN_TONES: Readonly<Record<BuiltinSoundName, readonly ToneStep[]>> = {
  ding: [
    { freq: 698.46, delay: 0.02, duration: 0.5, type: 'sine', peak: 0.2 },
    { freq: 1_396.92, delay: 0.02, duration: 0.3, type: 'sine', peak: 0.05 },
    { freq: 587.33, delay: 0.28, duration: 0.7, type: 'sine', peak: 0.18 },
  ],
  chime: [
    { freq: 880, delay: 0.02, duration: 0.5, type: 'sine', peak: 0.2 },
    { freq: 1_760, delay: 0.02, duration: 0.3, type: 'sine', peak: 0.05 },
    { freq: 1_318.5, delay: 0.2, duration: 1.1, type: 'sine', peak: 0.16 },
    { freq: 2_637, delay: 0.2, duration: 0.5, type: 'sine', peak: 0.04 },
  ],
  bell: [
    { freq: 493.88, delay: 0.02, duration: 1.6, type: 'sine', peak: 0.22 },
    { freq: 987.76, delay: 0.02, duration: 1.4, type: 'sine', peak: 0.08 },
    { freq: 1_185.31, delay: 0.02, duration: 1.0, type: 'sine', peak: 0.05 },
    { freq: 1_491.92, delay: 0.02, duration: 0.7, type: 'sine', peak: 0.03 },
  ],
  complete: [
    { freq: 523.25, delay: 0.02, duration: 0.28, type: 'triangle', peak: 0.16 },
    { freq: 659.25, delay: 0.16, duration: 0.28, type: 'triangle', peak: 0.16 },
    { freq: 783.99, delay: 0.3, duration: 0.28, type: 'triangle', peak: 0.16 },
    { freq: 1_046.5, delay: 0.44, duration: 0.8, type: 'triangle', peak: 0.16 },
  ],
  success: [
    { freq: 783.99, delay: 0.02, duration: 0.22, type: 'triangle', peak: 0.16 },
    { freq: 1_568, delay: 0.02, duration: 0.16, type: 'sine', peak: 0.04 },
    { freq: 1_046.5, delay: 0.18, duration: 0.6, type: 'triangle', peak: 0.16 },
    { freq: 2_093, delay: 0.18, duration: 0.4, type: 'sine', peak: 0.04 },
  ],
};

/** 去重表条数上限：超过后按最小间隔清一遍，避免长期运行时无限增长。 */
const GATE_MAX_ENTRIES = 128;

/**
 * 提示音去重闸门：按去重键记最近一次发声时刻，同一键在最小间隔内只放行一次。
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

/** 模块级闸门：同一页面里所有会话与场景共用一张表。 */
const gate = new SessionSoundGate();

/** 音频引擎与它的主增益：主增益按音量百分比缩放，限幅器兜住 200% 的峰值。 */
interface SoundEngine {
  context: AudioContext
  master: GainNode
}

/** 惰性创建的引擎：undefined 表示尚未创建，null 表示浏览器不支持。 */
let engine: SoundEngine | null | undefined;

/** 本地音频解码结果缓存：键是存储键，文件被替换时由 invalidateSoundFile 清掉。 */
const decoded = new Map<string, AudioBuffer>();

/** 跨标签页中继通道：undefined 表示尚未创建，null 表示浏览器不支持。 */
let channel: BroadcastChannel | null | undefined;

/** 取音频上下文构造器：兼容旧版 WebKit 前缀。 */
function audioContextCtor(): typeof AudioContext | undefined {
  const scope = globalThis as typeof globalThis & { webkitAudioContext?: typeof AudioContext };
  return scope.AudioContext ?? scope.webkitAudioContext;
}

/**
 * 建引擎（只建一次）：振荡器或解码音频 → 包络 / 直连 → 主增益（音量） → 限幅器 → 输出。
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
      const { key, at } = signal as Partial<SoundSignal>;
      if (typeof key === 'string' && typeof at === 'number') gate.record(key, at);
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

/** 被自动播放策略挂起时尝试恢复音频上下文（失败静默：用户点过页面后自然恢复）。 */
function resumeContext(audio: SoundEngine): void {
  if (audio.context.state !== 'suspended') return;
  void audio.context.resume().catch(() => {
    // 本次静默，不影响后续播放。
  });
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

/** 播放一段内置音色。 */
function playBuiltin(name: BuiltinSoundName, volumePercent: number): boolean {
  const audio = soundEngine();
  if (audio === null) return false;
  applyVolume(audio, volumePercent);
  resumeContext(audio);
  for (const step of BUILTIN_TONES[name]) scheduleTone(audio, step);
  return true;
}

/**
 * 播放一段已保存的本地音频：读 IndexedDB → 解码（首次）→ 走主增益输出。
 * 文件不存在或解码失败时静默（该场景不响）。
 */
async function playLocalFile(fileKey: string, volumePercent: number): Promise<void> {
  const audio = soundEngine();
  if (audio === null) return;
  let buffer = decoded.get(fileKey);
  if (buffer === undefined) {
    const stored = await readSoundFile(fileKey);
    if (stored === null) return;
    try {
      buffer = await audio.context.decodeAudioData(await stored.blob.arrayBuffer());
    } catch {
      return;
    }
    decoded.set(fileKey, buffer);
  }
  applyVolume(audio, volumePercent);
  resumeContext(audio);
  const source = audio.context.createBufferSource();
  source.buffer = buffer;
  source.connect(audio.master);
  source.start();
}

/** 一次播放请求：声音、音量、本地文件键与去重键。 */
export interface SessionSoundRequest {
  /** 选中的声音。 */
  name: SessionSoundName
  /** 音量百分比 0..200。 */
  volumePercent: number
  /** 本地文件存储键（name 为 local 时使用）。 */
  fileKey: string
  /** 去重键：同一会话同一场景在去重窗口内只响一次。 */
  dedupKey: string
}

/**
 * 播一次会话提示音：先去重（本标签页与其他标签页共享同一张表），再按声音类型走合成或本地文件；
 * 播完广播一次，让其他标签页的同一次事件静音。
 * @param request - 声音、音量、本地文件键与去重键。
 */
export function playSessionSound(request: SessionSoundRequest): void {
  const { name, volumePercent, fileKey, dedupKey } = request;
  if (name === 'none' || volumePercent <= 0) return;
  const now = Date.now();
  if (!gate.isQuiet(dedupKey, now)) return;
  gate.record(dedupKey, now);
  if (name === 'local') {
    // 本地文件是异步读取，去重与广播仍按「此刻已经响了」处理。
    void playLocalFile(fileKey, volumePercent);
  } else if (!playBuiltin(name, volumePercent)) {
    return;
  }
  soundChannel()?.postMessage({ key: dedupKey, at: now } satisfies SoundSignal);
}

/**
 * 设置页试听：不参与去重（连点每次都响），音量取滑杆当前值。
 * @param name - 选中的声音。
 * @param volumePercent - 音量百分比 0..200。
 * @param fileKey - 本地文件存储键。
 */
export function previewSessionSound(name: SessionSoundName, volumePercent: number, fileKey: string): void {
  if (name === 'none' || volumePercent <= 0) return;
  if (name === 'local') {
    void playLocalFile(fileKey, volumePercent);
    return;
  }
  playBuiltin(name, volumePercent);
}

/**
 * 忘掉一个文件的解码缓存：界面换上新的本地文件后调用，下次播放重新读取解码。
 * @param fileKey - 被替换的存储键。
 */
export function invalidateSoundFile(fileKey: string): void {
  decoded.delete(fileKey);
}
