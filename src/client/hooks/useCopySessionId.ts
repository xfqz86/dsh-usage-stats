/**
 * 会话 ID 复制交互：把 sessionId 写入剪贴板，成功短暂切换为「已复制」，
 * 失败静默无反馈；卸载时清理计时器。标题栏徽标与会话面板环境行共用。
 */

import { writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives';
import { useCallback, useEffect, useRef, useState } from 'react';

/** 「已复制」反馈的展示时长。 */
const COPIED_DURATION_MS = 1600;

/** 复制状态与触发函数。 */
export interface CopySessionIdState {
  /** 当前是否处于「已复制」反馈期。 */
  copied: boolean
  /** 复制会话 ID；成功才进入反馈期，失败静默。 */
  copy: () => void
}

/**
 * 会话 ID 复制 hook。
 * @param sessionId - 要复制的会话 ID。
 * @returns 复制状态与触发函数。
 */
export function useCopySessionId(sessionId: string): CopySessionIdState {
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<number | undefined>(undefined);

  useEffect(() => () => {
    if (copiedTimer.current !== undefined) window.clearTimeout(copiedTimer.current);
  }, []);

  const copy = useCallback(() => {
    void writeClipboard(sessionId).then((accepted) => {
      if (!accepted) return;
      setCopied(true);
      if (copiedTimer.current !== undefined) window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => { setCopied(false); }, COPIED_DURATION_MS);
    });
  }, [sessionId]);

  return { copied, copy };
}
