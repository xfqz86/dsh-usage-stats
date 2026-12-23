/**
 * 会话声音的事件接线：订阅会话状态与目标投影，把变化按「主 Agent / 子代理」与六类场景派发成提示音。
 *
 * 事件源是 `ctx.uiSession.sessionStatus`（运行状态 + 最高优先级待处理交互）与会话列表里的
 * `goal` 投影；失败另由 `api-session/error` 转发事件触发。判定逻辑在 soundEvents.ts，
 * 播放与去重在 sessionSound.ts，机制见 docs/ARCHITECTURE.md §8。
 */

import { soundSettingOf } from '../utils.ts';

import { playSessionSound } from './sessionSound.ts';
import { usageSettingsView } from './settings.ts';
import { diffSessionSounds } from './soundEvents.ts';

import type { SessionSoundChannel, SessionSoundEvent } from '../types.ts';
import type { ObservedSessionSound, ObservedSessions, SoundDecision } from './soundEvents.ts';
import type { Context as ClientContext } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-api-remotes/client';
import type {} from '@deepseek-ai/dsh-api-session-controller/client';
import type { UiSessionService } from '@deepseek-ai/dsh-client-ui-session/client';
import type {} from '@deepseek-ai/dsh-client-ui-session-status/client';
import type {} from '@deepseek-ai/dsh-goal/client';
import type { SessionId } from '@deepseek-ai/dsh-session/types';

/** 失败音之后这么久内不再补完成音（毫秒）：一次失败只响一声。 */
export const SESSION_SOUND_FAILURE_QUIET_MS = 5_000;

/**
 * 本地文件的存储键：主 Agent 直接用场景名，子代理加前缀，两通道各存各的。
 * @param channel - 主 Agent 或子代理。
 * @param event - 场景。
 * @returns IndexedDB 键。
 */
export function soundFileKey(channel: SessionSoundChannel, event: SessionSoundEvent): string {
  return channel === 'main' ? event : `subagent-${event}`;
}

/**
 * 会话状态服务：0.4.0-alpha.1 起由 `ui-session-status` 作为 `uiSession:sessionStatus` 提供，
 * 0.2.3–0.3.x 用点号键 `uiSession.sessionStatus`，0.2.2 及更老直接挂在 `uiSession` 上。
 * 各形态都按可选服务读取，缺席时声音只跟随列表。
 * @param ctx - 浏览器端插件上下文。
 * @returns 状态观察源，或老宿主上的缺席。
 */
export function sessionStatusOf(ctx: ClientContext): UiSessionService['sessionStatus'] | undefined {
  return (ctx.get('uiSession:sessionStatus') as UiSessionService['sessionStatus'] | undefined)
    ?? (ctx.get('uiSession.sessionStatus') as UiSessionService['sessionStatus'] | undefined)
    ?? (ctx.get('uiSession') as UiSessionService | undefined)?.sessionStatus;
}

/** 组装一次全量观察：会话状态表 + 各会话目标投影。 */
function observeSessions(ctx: ClientContext, status: UiSessionService['sessionStatus'] | undefined): ObservedSessions {
  const observed = new Map<string, ObservedSessionSound>();
  if (status === undefined) return observed;
  const rows = status.getSnapshot();
  const list = ctx.sessions.list.getSnapshot();
  for (const [sessionId, row] of rows) {
    const goal = list.projectionsBySession[sessionId]?.values.goal;
    observed.set(sessionId, {
      running: row.running === true,
      pending: row.pendingInteraction?.kind,
      goalPhase: goal?.goal.phase,
    });
  }
  return observed;
}

/**
 * 挂上会话声音监听。
 * @param ctx - 浏览器端插件上下文（需要 `remote`、`sessions`；会话状态服务可选）。
 * @returns 解绑函数：插件卸载或热重载时撤销全部订阅。
 */
export function attachSessionSound(ctx: ClientContext): () => void {
  const status = sessionStatusOf(ctx);
  // 上次观察：首次为全量快照，只记录不发声（刷新页面不补响历史事件）。
  let observed: ObservedSessions = observeSessions(ctx, status);
  // 刚失败过的会话：失败音之后短时间内结束运行不再补一声完成音。
  const failedAt = new Map<SessionId, number>();

  const channelOf = (sessionId: string): SessionSoundChannel => {
    const row = ctx.sessions.list.getSnapshot().byId[sessionId as SessionId];
    return row?.origin === 'subagent' ? 'subagent' : 'main';
  };

  const dispatch = (decision: SoundDecision): void => {
    const settings = usageSettingsView().settings;
    if (!settings.sessionSoundEnabled) return;
    const channel = channelOf(decision.sessionId);
    if (channel === 'subagent' && settings.sessionSoundIgnoreSubagent) return;
    const { name, volume } = soundSettingOf(settings, channel, decision.event);
    if (name === 'none' || volume <= 0) return;
    playSessionSound({
      name,
      volumePercent: volume,
      fileKey: soundFileKey(channel, decision.event),
      dedupKey: `${channel}:${decision.event}:${decision.sessionId}`,
    });
  };

  /** 重新观察并派发差异：状态表与目标投影任一变化都会走到这里。 */
  const refresh = (): void => {
    const next = observeSessions(ctx, status);
    const now = Date.now();
    for (const decision of diffSessionSounds(observed, next)) {
      if (decision.event === 'completion') {
        const failed = failedAt.get(decision.sessionId as SessionId);
        if (failed !== undefined && now - failed < SESSION_SOUND_FAILURE_QUIET_MS) continue;
      }
      dispatch(decision);
    }
    observed = next;
    for (const [sessionId, at] of failedAt) {
      if (now - at >= SESSION_SOUND_FAILURE_QUIET_MS) failedAt.delete(sessionId);
    }
  };

  const stopStatus = status?.subscribe(refresh) ?? ((): void => { /* 无状态服务：只跟随列表变化 */ });
  const stopList = ctx.sessions.list.subscribe(refresh);
  const offError = ctx.remote.$on('api-session/error', (sessionId: SessionId) => {
    failedAt.set(sessionId, Date.now());
    dispatch({ sessionId, event: 'failure' });
  });

  return () => {
    stopStatus();
    stopList();
    offError();
  };
}
