/**
 * 会话面板能力探测：新版基座的 ui-session-panel 声明
 * `conversation.session.panel.environment.row` 插槽（以及同包的 `conversation.session.panel.section`），旧基座没有该插槽。
 * 不按版本号探测、也不把新包写进 cordis inject / dsh.client.inject：client/index.ts
 * 用 ctx.slots.inject 等待插槽声明，声明生效时标记可用并通知订阅者；旧基座只是保持等待。
 * 设置页据此决定是否提供「显示位置：会话面板」与「在会话面板显示模型速度图表」，未声明时两项都不出现，
 * 标题栏徽标照常显示。
 */

/** 能力状态订阅者集合。 */
const listeners = new Set<() => void>();

/** 当前生效的标记令牌：只有令牌持有者能撤销，避免热重载旧清理抹掉新状态。 */
let activeToken: object | undefined;

/** 通知全部订阅者；退订发生在通知途中也不影响其余订阅者。 */
function notify(): void {
  for (const listener of Array.from(listeners)) listener();
}

/**
 * 标记会话面板环境行插槽已声明。
 * @returns 撤销函数：插槽折叠或插件卸载时调用，只撤销本次标记。
 */
export function markSessionPanelAvailable(): () => void {
  const token = {};
  activeToken = token;
  notify();
  return () => {
    if (activeToken !== token) return;
    activeToken = undefined;
    notify();
  };
}

/** 当前基座是否声明了会话面板环境行插槽。 */
export function sessionPanelAvailable(): boolean {
  return activeToken !== undefined;
}

/** 订阅能力状态变化；返回取消订阅函数。 */
export function subscribeSessionPanelAvailable(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
