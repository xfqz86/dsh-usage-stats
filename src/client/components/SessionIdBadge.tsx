/**
 * 会话 ID 徽标：会话标题右侧工具区的等宽 sessionId 展示与悬停复制。
 * 注册在 `conversation.session.header.utilities`（session 作用域，框架只在有
 * 会话时渲染、sessionId 经 PropsRuntime 确定传入）；`showSessionId` 偏好关闭或
 * 显示位置选中会话面板（且当前基座提供会话面板）时渲染空，默认显示在标题栏。
 */

import { IconCheckOutlineRegular, IconCopyOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives';

import { useCopySessionId } from '../hooks/useCopySessionId.ts';
import { useSessionPanelAvailable } from '../hooks/useSessionPanelAvailable.ts';
import { useUsageSettingsView } from '../hooks/useUsageSettings.ts';

import css from './SessionIdBadge.module.css';

import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client';
import type {} from '@deepseek-ai/dsh-client-ui-session/client';

/** 会话 ID 徽标属性：运行时 sessionId 与本地化函数均由插槽系统注入。 */
export type SessionIdBadgeProps =
  PropsRuntime<'conversation.session.header.utilities'> & PropsLocale<'dsh-usage-stats'>;

/** 会话 ID 徽标与悬停复制：复制成功短暂切换为对勾，失败静默无反馈。 */
export function SessionIdBadge({ sessionId, t }: SessionIdBadgeProps) {
  const { settings, status } = useUsageSettingsView();
  const sessionPanel = useSessionPanelAvailable();
  const { copied, copy } = useCopySessionId(sessionId);

  // 偏好尚未落定先不渲染，避免设置为会话面板时在标题栏闪一下；旧基座没有会话面板，按标题栏兜底。
  if (status === 'loading') return null;
  if (!settings.showSessionId) return null;
  if (sessionPanel && settings.sessionIdPlacement === 'panel') return null;

  return (
    <div className={css.identity} role="group" aria-label={t('sessionId.badgeAria', { id: sessionId })}>
      <span className={css.badge} title={sessionId}>
        <span className={css.badgeText}>{sessionId}</span>
        <button
          type="button"
          className={`${css.iconButton} ${css.copyButton}${copied ? ` ${css.copyButtonVisible}` : ''}`}
          aria-label={copied ? t('sessionId.copied') : t('sessionId.copy')}
          title={copied ? t('sessionId.copied') : t('sessionId.copy')}
          onClick={copy}
        >
          {copied ? <IconCheckOutlineRegular size={14} /> : <IconCopyOutlineRegular size={14} />}
        </button>
      </span>
    </div>
  );
}
