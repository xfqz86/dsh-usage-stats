/**
 * 订阅进行中调用的实时速度：图表可见时（详情卡展开或会话面板分栏显示）传入实时存储，收起或关闭传 null 即退订停表。
 */

import { useCallback, useSyncExternalStore } from 'react';

import type { LiveSpeedSample, SpeedLiveStore } from '../modelSpeed.ts';

/** 未展开时用的稳定空订阅。 */
const NOOP_SUBSCRIBE = (): (() => void) => () => {};

/**
 * 读取进行中调用的实时样本。
 * @param store - 图表可见时的实时存储；收起或关闭传 null，不触发任何实时计算或定时器。
 * @returns 当前进行中样本；没有进行中调用时返回 null。
 */
export function useLiveSpeed(store: SpeedLiveStore | null): LiveSpeedSample | null {
  const subscribe = useCallback(
    (listener: () => void) => (store === null ? NOOP_SUBSCRIBE() : store.subscribe(listener)),
    [store],
  );
  const getSnapshot = useCallback(() => (store === null ? null : store.getSnapshot()), [store]);
  return useSyncExternalStore(subscribe, getSnapshot);
}
