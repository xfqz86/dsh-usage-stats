/**
 * 用量统计的浏览器端入口：侧边栏底部动作（今日统计角标 + 模态窗详情）、会话标题旁的 session-id 徽标、
 * 会话面板「环境」分组的 session-id 行与「模型速度」分栏、输入区状态行的模型速度读数。
 *
 * 样式双轨交付见 docs/ARCHITECTURE.md §6，两类偏好存储见 AGENTS.md §8。
 */

import { createElement } from 'react';

import { USAGE_SETTINGS_NAMESPACE } from '../utils.ts';

import { SessionIdBadge } from './components/SessionIdBadge.tsx';
import { SessionIdPanelRow } from './components/SessionIdPanelRow.tsx';
import { installLegacyStyles } from './legacyStyles.ts';
import { NS, zh, en } from './locales.ts';
import { mountUsageStatsRemote } from './remote.ts';
import { markSessionPanelAvailable } from './sessionPanelSupport.ts';
import { attachSessionSound } from './sessionSoundMonitor.ts';
import { attachUsageSettings, detachUsageSettings, migrateLegacySettings } from './settings.ts';
import { attachViewPrefs } from './viewPrefs.ts';
import { createSpeedInjection, ModelSpeedDock } from './views/ModelSpeedDock.tsx';
import { MODEL_SPEED_SECTION_ID, ModelSpeedPanelActions, ModelSpeedPanelSection } from './views/ModelSpeedPanelSection.tsx';
import { UsageStatsFooter } from './views/UsageStatsFooter.tsx';

import type { UsageSettings } from '../types.ts';
import type { Context as ClientContext } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-api-gateway/client';
import type {} from '@deepseek-ai/dsh-client-locale/client';
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client';
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client';
import type {} from '@deepseek-ai/dsh-client-ui-settings/client';
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client';
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client';
import type {} from '@deepseek-ai/dsh-client-ui-slots';

/** 必需服务，为 cordis fiber inject：configForms 提供偏好设置的跨端存储，sessions 提供会话事件窗口。 */
export const inject = ['slots', 'locale', 'remote', 'configForms', 'sessions'];

/** 挂载 Remote 贡献、绑定偏好设置表单，并注册侧边栏底部动作。 */
export async function apply(ctx: ClientContext): Promise<void> {
  // 旧版 shell 的样式兜底：新版会按 meta 在挂载期安装，这里探测能力后直接返回。
  installLegacyStyles(ctx);
  // 浏览器本地视图偏好：绑定 localStorage 一次（存储不可用时内部静默回落默认值）。
  ctx.effect(() => attachViewPrefs(), 'dsh-usage-stats: 视图偏好');
  // 会话声音：订阅会话运行状态与出错事件，按偏好播提示音（浏览器端合成，不发请求、不写账本）。
  ctx.effect(() => attachSessionSound(ctx), 'dsh-usage-stats: 会话声音');
  // 先挂载再注册界面：轮询与按钮回调只在挂载完成后发起调用。
  const disposeMount = await mountUsageStatsRemote(ctx);
  ctx.effect(() => disposeMount, 'dsh-usage-stats: remote 挂载');

  // 偏好设置表单：绑定后组件即可读写 profile 配置文档里 `usage-stats` 条目的字段。
  const settingsForm = ctx.configForms.get<UsageSettings>(USAGE_SETTINGS_NAMESPACE);
  attachUsageSettings(settingsForm);
  // 清理带表单身份：热重载时新表单已挂上，旧清理不得把它抹掉。
  ctx.effect(() => () => detachUsageSettings(settingsForm), 'dsh-usage-stats: 偏好设置表单');
  // 旧 localStorage 偏好迁移到配置文档；失败不影响界面（仍按服务端取值为准）。
  // 旧键里的分组与时间范围由 migrateLegacySettings 内部先种进本地视图偏好（见 viewPrefs.ts）。
  void migrateLegacySettings(settingsForm).catch(() => { /* 迁移失败：保持服务端取值 */ });

  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-usage-stats: 文案字典');
  // 分栏标题的 label thunk 读取当前语言；bind 返回的 t 随语言切换更新，不用重新注册分栏。
  const t = ctx.locale.bind(NS);

  if (ctx.slots === undefined) return;

  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action',
    id: 'dsh-usage-stats',
    locale: NS,
    order: 1,
  }, (props) => createElement(UsageStatsFooter, props)));

  // 输入区状态行的模型速度读数：条目挂载期间才持有该会话的事件订阅；设置关闭时组件渲染空。
  const speed = createSpeedInjection(ctx);
  ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
    name: 'conversation.composer.dock',
    id: 'dsh-usage-stats-speed',
    locale: NS,
    order: -10,
    inject: speed.inject,
  }, (props) => createElement(ModelSpeedDock, props)));

  // order 取 -20 而不是与基座同值：列表插槽按 order 升序、同值保持注册顺序，
  // 基座的「用应用打开」entry（open-in-app，order -10）先于本插件注册，同值会把
  // 徽标挤到它右边；徽标要贴住会话标题、排在该插槽最左，必须落在 -10 之前。
  ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
    name: 'conversation.session.header.utilities',
    id: 'dsh-usage-stats-session-id',
    locale: NS,
    order: -20,
  }, (props) => createElement(SessionIdBadge, props)));

  // 会话面板「环境」分组里的会话 ID 行：新基座由 ui-session-panel 声明该插槽，声明生效才注册并标记能力
  // （设置页据此提供「会话面板」选项）；旧基座没有该插槽，inject 只保持等待、不报错。
  // 行排序取 10：在基座项目行（0）之后、forge 的 checkout/local changes 行（20/30）之前。
  ctx.slots.inject('conversation.session.panel.environment.row', () => {
    const releaseSupport = markSessionPanelAvailable();
    const disposeRow = ctx.slots.register({
      name: 'conversation.session.panel.environment.row',
      id: 'dsh-usage-stats-session-id',
      locale: NS,
      order: 10,
    }, (props) => createElement(SessionIdPanelRow, props));
    return () => {
      disposeRow();
      releaseSupport();
    };
  });

  // 会话面板「模型速度」分栏：静态 session 分栏，与「环境」的会话 ID 行同由 ui-session-panel 声明。
  // 顺序取 50：在内置「环境」（0）之后、forge 的「变更请求」（100）之前；用户拖动后的顺序由基座记忆。
  // 分栏正文与标题尾部（阶段胶囊 + 调用次数）按同一个偏好门控（默认开启）；旧基座没有该插槽，
  // inject 只保持等待，设置页也不显示对应开关。
  ctx.slots.inject('conversation.session.panel.section', () => ctx.slots.register({
    name: 'conversation.session.panel.section',
    id: MODEL_SPEED_SECTION_ID,
    order: 50,
    label: () => t('speed.panel.title'),
    locale: NS,
    inject: speed.inject,
  }, (props) => createElement(ModelSpeedPanelSection, props)));

  ctx.slots.inject('conversation.session.panel.section.actions', () => ctx.slots.register({
    name: 'conversation.session.panel.section.actions',
    key: MODEL_SPEED_SECTION_ID,
    locale: NS,
    inject: speed.inject,
  }, (props) => createElement(ModelSpeedPanelActions, props)));
}
