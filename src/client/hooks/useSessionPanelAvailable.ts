/**
 * 会话面板能力 hook：订阅运行时插槽探测结果（见 ../sessionPanelSupport.ts），
 * 设置页据此决定是否提供「显示位置：标题栏 / 会话面板」与「在会话面板显示模型速度图表」。
 */

import { useSyncExternalStore } from 'react';

import { sessionPanelAvailable, subscribeSessionPanelAvailable } from '../sessionPanelSupport.ts';

/** 当前基座是否支持会话面板（其环境行插槽是否已声明）。 */
export function useSessionPanelAvailable(): boolean {
  return useSyncExternalStore(subscribeSessionPanelAvailable, sessionPanelAvailable, sessionPanelAvailable);
}
