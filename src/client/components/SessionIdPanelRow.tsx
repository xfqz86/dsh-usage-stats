/**
 * 会话面板「环境」分组的会话 ID 行：标题栏徽标让位给会话面板时的落点。
 * 注册在 `conversation.session.panel.environment.row`（session 作用域，sessionId
 * 经 PropsRuntime 传入）；仅当 showSessionId 开启且显示位置为 panel 时渲染。
 * 版式对齐官方环境行：单行图标 + 内容，行尾放菜单列里的复制动作（悬停或聚焦时
 * 由会话面板样式表显现），不在行内另起标题或副文本；复制交互与标题栏徽标共用
 * useCopySessionId。
 */

import {
  IconCheckOutlineRegular,
  IconCopyOutlineRegular,
  IconInspectOutlineRegular,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives';

import { useCopySessionId } from '../hooks/useCopySessionId.ts';
import { useUsageSettingsView } from '../hooks/useUsageSettings.ts';

import css from './SessionIdPanelRow.module.css';

import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client';

/** 会话面板环境行属性：运行时 sessionId 与本地化函数均由插槽系统注入。 */
export type SessionIdPanelRowProps =
  PropsRuntime<'conversation.session.panel.environment.row'> & PropsLocale<'dsh-usage-stats'>;

/** 会话面板环境分组中的会话 ID 行：官方单行骨架、等宽 ID 与行尾复制动作。 */
export function SessionIdPanelRow({ sessionId, t }: SessionIdPanelRowProps) {
  const { settings, status } = useUsageSettingsView();
  const { copied, copy } = useCopySessionId(sessionId);

  if (status === 'loading' || !settings.showSessionId || settings.sessionIdPlacement !== 'panel') return null;

  return (
    <div data-session-panel-row="" data-session-id-row="">
      <span data-row-part="body">
        <span data-row-part="icon" aria-hidden="true">
          <IconInspectOutlineRegular size={16} />
        </span>
        <span data-row-part="content">
          <Tooltip label={`${t('sessionId.label')}\n${sessionId}`} side="left" delayMs={500}>
            <span className={css.id} tabIndex={0}>{sessionId}</span>
          </Tooltip>
        </span>
      </span>
      <span data-row-part="menu">
        <button
          type="button"
          aria-label={copied ? t('sessionId.copied') : t('sessionId.copy')}
          title={copied ? t('sessionId.copied') : t('sessionId.copy')}
          onClick={copy}
        >
          {copied ? <IconCheckOutlineRegular size={16} /> : <IconCopyOutlineRegular size={16} />}
        </button>
      </span>
    </div>
  );
}
