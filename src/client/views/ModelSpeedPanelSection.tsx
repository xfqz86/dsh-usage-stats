/**
 * 会话面板「模型速度」分栏的入口：分栏正文（TTFT 折线 + ATPS 柱图）与标题尾部的阶段/调用次数，
 * 两者按同一个偏好门控、共用同一套速度读数钩子。
 *
 * 分栏标题由插槽 label 提供（模型速度），正文不再重复标题；没有已完成样本且无进行中调用时
 * 正文返回空，由会话面板按空分栏隐藏整节。图表复用 SpeedChart，悬停读数卡优先向左展开
 * （会话面板贴右停靠，向右会溢出视口）；同时传入整会话汇总，图例在指标名后显示平均值、
 * 悬停或聚焦图例项看指标含义与平均/最近/最小/最大。
 */

import { SpeedChart } from '../components/SpeedChart.tsx';
import { useLiveSpeed } from '../hooks/useLiveSpeed.ts';
import { useUsageSettingsView } from '../hooks/useUsageSettings.ts';
import { type NS } from '../locales.ts';

import css from './ModelSpeedPanelSection.module.css';

import type { SpeedInjected } from '../components/ModelSpeedPill.tsx';
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
// 类型侧合并：ui-session-panel 声明 conversation.session.panel.section 与 .actions 插槽。
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client';

/** 分栏 id：正文与标题尾部 actions 以同一个 id 绑定（插槽按 id 寻址分栏并派发对应的尾部）。 */
export const MODEL_SPEED_SECTION_ID = 'dsh-usage-stats-model-speed';

/** 读数组件自身需要的属性：注入的速度钩子 + 本命名空间翻译函数。 */
type PanelSpeedProps = SpeedInjected & PropsLocale<typeof NS>;

/** 分栏正文收到的组合属性：会话标准套件（含 sessionId）与读数组件需要的两项。 */
export type ModelSpeedPanelSectionProps = PropsRuntime<'conversation.session.panel.section'> & PanelSpeedProps;

/** 分栏标题尾部（阶段与调用次数）收到的组合属性。 */
export type ModelSpeedPanelActionsProps = PropsRuntime<'conversation.session.panel.section.actions'> & PanelSpeedProps;

/** 分栏正文：偏好未落定或关闭时不渲染（不建会话订阅）。 */
export function ModelSpeedPanelSection({ useSpeed, t }: ModelSpeedPanelSectionProps) {
  const { settings, status } = useUsageSettingsView();
  if (status === 'loading' || !settings.modelSpeedPanelEnabled) return null;
  return <ModelSpeedPanelChart useSpeed={useSpeed} t={t} />;
}

/** 分栏常驻显示，进行中调用与详情卡一样订阅实时虚位；没有可画内容时返回空。 */
function ModelSpeedPanelChart({ useSpeed, t }: PanelSpeedProps) {
  const { snapshot: summary, liveStore } = useSpeed();
  const live = useLiveSpeed(liveStore);
  if (summary.calls === 0 && live === null) return null;
  return (
    <div className={css.chart} data-model-speed-section="">
      <SpeedChart
        samples={summary.samples}
        live={live}
        t={t}
        tipSide="left"
        stats={{ ttft: summary.ttft, atps: summary.atps }}
      />
    </div>
  );
}

/** 分栏标题尾部：阶段胶囊与调用次数；偏好未落定或关闭时不渲染。 */
export function ModelSpeedPanelActions({ useSpeed, t }: ModelSpeedPanelActionsProps) {
  const { settings, status } = useUsageSettingsView();
  if (status === 'loading' || !settings.modelSpeedPanelEnabled) return null;
  return <ModelSpeedPanelMeta useSpeed={useSpeed} t={t} />;
}

/** 标题尾部的读数：阶段胶囊始终显示，调用次数只在至少完成一次调用后显示。 */
function ModelSpeedPanelMeta({ useSpeed, t }: PanelSpeedProps) {
  const { snapshot: summary } = useSpeed();
  if (summary.calls === 0 && summary.phase === 'idle') return null;
  return (
    <span className={css.actions} data-model-speed-actions="">
      <span className={css.phase} data-phase={summary.phase}>{t(`speed.state.${summary.phase}`)}</span>
      {summary.calls > 0 && (
        <span className={css.calls}>
          {summary.calls === 1 ? t('speed.panel.call') : t('speed.panel.calls', { count: summary.calls })}
        </span>
      )}
    </span>
  );
}
