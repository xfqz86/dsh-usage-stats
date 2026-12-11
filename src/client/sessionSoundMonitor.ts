/**
 * 会话声音的事件接线：订阅 Host 转发的会话运行状态与会话错误，按偏好决定是否出声。
 *
 * 事件来源是 `ctx.remote.$on` 的 `api-session/status` 与 `api-session/error`（转发事件，
 * 本机回环连接可用）；运行状态只在变化时广播，因此维护一份「见过在跑」的会话集合，
 * 页面打开时已在跑的会话也会在结束时出声。子代理会话不单独响：并行委派时每个子代理
 * 各响一声会盖过主回答。播放端与去重见 sessionSound.ts，机制见 docs/ARCHITECTURE.md §8。
 */

import { playSessionSound } from './sessionSound.ts';
import { usageSettingsView } from './settings.ts';

import type { Context as ClientContext } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-api-remotes/client';
import type {} from '@deepseek-ai/dsh-api-session-controller/client';
import type { SessionId } from '@deepseek-ai/dsh-session/types';

/** 失败音之后这么久内不再补完成音（毫秒）：一次失败只该响一声。 */
export const SESSION_SOUND_FAILURE_QUIET_MS = 5_000;

/** 会话是不是子代理会话：只看列表行的 `origin`，fork 出来的子会话仍算主会话。 */
function isSubagentRow(ctx: ClientContext, sessionId: SessionId): boolean {
  const row = ctx.sessions.list.getSnapshot().byId[sessionId];
  return row?.origin === 'subagent';
}

/** 读到当前偏好里的音量；开关关着或音量为 0 时返回 0（播放端据此静音）。 */
function soundVolume(): number {
  const { settings } = usageSettingsView();
  return settings.sessionSoundEnabled ? settings.sessionSoundVolume : 0;
}

/**
 * 挂上会话声音监听。
 * @param ctx - 浏览器端插件上下文（需要 `ctx.remote` 与 `ctx.sessions`）。
 * @returns 解绑函数：插件卸载或热重载时撤销两个事件订阅与列表订阅。
 */
export function attachSessionSound(ctx: ClientContext): () => void {
  // 「见过在跑」的会话：初始取列表里正在跑的，之后跟随运行状态事件增减。
  // 只在 true→false 的那一刻出声，页面打开前就结束的会话不会补响。
  const running = new Set<SessionId>();
  const rememberRunning = (): void => {
    const snapshot = ctx.sessions.list.getSnapshot();
    for (const id of snapshot.ids) {
      if (snapshot.byId[id]?.running === true) running.add(id);
    }
  };
  rememberRunning();
  const stopList = ctx.sessions.list.subscribe(rememberRunning);
  // 刚失败过的会话：失败音之后短时间内结束运行不再补一声完成音。
  const failedAt = new Map<SessionId, number>();

  const offStatus = ctx.remote.$on('api-session/status', (sessionId: SessionId, isRunning: boolean) => {
    if (isRunning) {
      running.add(sessionId);
      return;
    }
    if (!running.delete(sessionId)) return;
    const failed = failedAt.get(sessionId);
    failedAt.delete(sessionId);
    const volume = soundVolume();
    if (volume <= 0 || isSubagentRow(ctx, sessionId)) return;
    if (failed !== undefined && Date.now() - failed < SESSION_SOUND_FAILURE_QUIET_MS) return;
    playSessionSound('done', sessionId, volume);
  });

  const offError = ctx.remote.$on('api-session/error', (sessionId: SessionId) => {
    const volume = soundVolume();
    if (volume <= 0 || isSubagentRow(ctx, sessionId)) return;
    failedAt.set(sessionId, Date.now());
    playSessionSound('error', sessionId, volume);
  });

  return () => {
    stopList();
    offStatus();
    offError();
  };
}
