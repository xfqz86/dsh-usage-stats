/**
 * 会话声音的事件判定：把前后两次会话状态观察差成「该响哪一声」，纯逻辑无 IO、可直接单测。
 *
 * 接线（订阅状态服务、组装观察、播放）在 sessionSoundMonitor.ts；机制见 docs/ARCHITECTURE.md §8。
 * 判定只认「变化」：首次见到的会话与页面打开时就存在的待办都不响，避免刷新页面补响历史事件。
 */

import type { SessionSoundEvent } from '../types.ts';
import type { GoalPhase } from '@deepseek-ai/dsh-goal/client';

/** 一次观察到的会话状态。 */
export interface ObservedSessionSound {
  /** 该会话是否在运行。 */
  running: boolean
  /** 当前待处理的交互种类（approval / question / plan-review），无待办时为 undefined。 */
  pending: string | undefined
  /** 目标生命周期阶段；会话没有目标时为 undefined。 */
  goalPhase: GoalPhase | undefined
}

/** 按会话 id 索引的观察结果。 */
export type ObservedSessions = ReadonlyMap<string, ObservedSessionSound>;

/** 一条待播放的决定：哪个会话的哪类场景。 */
export interface SoundDecision {
  sessionId: string
  event: SessionSoundEvent
}

/** 待处理交互种类 → 场景：未知种类（其他插件注册的交互）不响。 */
const PENDING_EVENTS: Readonly<Record<string, SessionSoundEvent>> = {
  approval: 'approval',
  question: 'question',
  'plan-review': 'planReview',
};

/**
 * 比较前后两份观察，得出需要发声的场景。
 * - 待办新出现或从一类换到另一类 → 审批 / 提问 / 计划评审；
 * - 在跑 → 不在跑且没有待办 → 完成；
 * - 目标阶段进入 blocked → 目标受阻；
 * - 失败由调用方从 `api-session/error` 事件单独派发，不在这里判断。
 * @param previous - 上一次观察。
 * @param next - 本次观察。
 * @returns 按会话顺序排列的决定（可能一个会话多条）。
 */
export function diffSessionSounds(previous: ObservedSessions, next: ObservedSessions): SoundDecision[] {
  const decisions: SoundDecision[] = [];
  for (const [sessionId, after] of next) {
    const before = previous.get(sessionId);
    // 首次见到的会话只记录不发声：历史状态不是新事件。
    if (before === undefined) continue;
    if (after.pending !== before.pending && after.pending !== undefined) {
      const event = PENDING_EVENTS[after.pending];
      if (event !== undefined) decisions.push({ sessionId, event });
    }
    if (before.running && !after.running && after.pending === undefined) {
      decisions.push({ sessionId, event: 'completion' });
    }
    if (before.goalPhase !== 'blocked' && after.goalPhase === 'blocked') {
      decisions.push({ sessionId, event: 'goalBlocked' });
    }
  }
  return decisions;
}
