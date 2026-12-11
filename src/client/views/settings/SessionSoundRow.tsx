/**
 * 设置 Tab 会话组里的「会话声音」设置：总开关、主 Agent / 子代理两个通道、六类场景各自的声音与音量。
 *
 * 每类场景可选五种内置合成音、静音与本地文件；本地文件存当前浏览器的 IndexedDB，
 * 配置文档只记「选了本地文件」这个选择。点击音色即试听，音量滑杆松手才提交一次写入。
 * 声音合成与播放见 ../../sessionSound.ts，文件存储见 ../../soundFiles.ts。
 */

import { useEffect, useRef, useState } from 'react';

import { SESSION_SOUND_VOLUME_MAX, SESSION_SOUND_VOLUME_MIN, SOUND_SETTING_FIELDS } from '../../../utils.ts';
import { SettingsSwitch } from '../../components/SettingsSwitch.tsx';
import { invalidateSoundFile, previewSessionSound } from '../../sessionSound.ts';
import { soundFileKey } from '../../sessionSoundMonitor.ts';
import { putSoundFile, readSoundFileNames } from '../../soundFiles.ts';

import css from './SessionSoundRow.module.css';
import rowCss from './SettingsTab.module.css';

import type { SessionSoundChannel, SessionSoundEvent, SessionSoundName, UsageSettings } from '../../../types.ts';
import type { UsageStatsKey } from '../../locales.ts';
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots';

/** 七个可选声音按钮（五种内置音 + 静音 + 本地文件），顺序即展示顺序；点击即选中并试听。 */
const SOUND_OPTIONS: readonly { value: SessionSoundName; labelKey: UsageStatsKey }[] = [
  { value: 'ding', labelKey: 'sound.ding' },
  { value: 'chime', labelKey: 'sound.chime' },
  { value: 'bell', labelKey: 'sound.bell' },
  { value: 'complete', labelKey: 'sound.complete' },
  { value: 'success', labelKey: 'sound.success' },
  { value: 'none', labelKey: 'sound.none' },
  { value: 'local', labelKey: 'sound.local' },
];

/** 六类场景的展示顺序与文案键。 */
const EVENT_ROWS: readonly { event: SessionSoundEvent; labelKey: UsageStatsKey }[] = [
  { event: 'completion', labelKey: 'sound.completion' },
  { event: 'approval', labelKey: 'sound.approval' },
  { event: 'question', labelKey: 'sound.question' },
  { event: 'planReview', labelKey: 'sound.planReview' },
  { event: 'goalBlocked', labelKey: 'sound.goalBlocked' },
  { event: 'failure', labelKey: 'sound.failure' },
];

/** 两个通道的 Tab 文案。 */
const CHANNEL_TABS: readonly { value: SessionSoundChannel; labelKey: UsageStatsKey }[] = [
  { value: 'main', labelKey: 'settings.sessionSoundChannelMain' },
  { value: 'subagent', labelKey: 'settings.sessionSoundChannelSubagent' },
];

/**
 * 只改一个数值字段的偏好补丁：字段名来自字段表，值一定是合法音量。
 * 计算属性名的对象字面量无法直接赋给 Partial<UsageSettings>（值类型是联合），
 * 这里沿用 settings.ts 的 Record 转换写法。
 */
function volumePatch(field: keyof UsageSettings, value: number): Partial<UsageSettings> {
  const patch: Partial<UsageSettings> = {};
  (patch as Record<string, unknown>)[field] = value;
  return patch;
}

/** 只改一个音色字段的偏好补丁。 */
function soundPatch(field: keyof UsageSettings, value: SessionSoundName): Partial<UsageSettings> {
  const patch: Partial<UsageSettings> = {};
  (patch as Record<string, unknown>)[field] = value;
  return patch;
}

/** 会话声音设置：总开关常驻，展开后是通道切换与六类场景配置。 */
export function SessionSoundRow({ settings, onUpdateSettings, t }: {
  settings: UsageSettings
  onUpdateSettings: (patch: Partial<UsageSettings>) => void
  t: PropsLocale<'dsh-usage-stats'>['t']
}) {
  const [channel, setChannel] = useState<SessionSoundChannel>('main');
  // 滑杆草稿：拖动中只改本地值，松手/失焦才提交，避免每一格都写一次配置。
  const [drafts, setDrafts] = useState<Partial<Record<keyof UsageSettings, number>>>({});
  // 已保存的本地文件名：存储不可用时为空表（界面显示「未选择文件」）。
  const [fileNames, setFileNames] = useState<Record<string, string>>({});
  // 正在为哪一行挑文件：文件选择器是共享的，点按钮时记下目标行。
  const pendingEvent = useRef<SessionSoundEvent | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    void readSoundFileNames().then(setFileNames);
  }, []);

  const fieldsOf = (event: SessionSoundEvent) => SOUND_SETTING_FIELDS[channel][event];

  /** 当前显示的音量：拖动中的草稿优先，否则取配置值。 */
  const volumeOf = (event: SessionSoundEvent): number => {
    const field = fieldsOf(event).volume;
    return drafts[field] ?? Number(settings[field]);
  };

  const commitVolume = (event: SessionSoundEvent): void => {
    const field = fieldsOf(event).volume;
    const next = drafts[field];
    if (next === undefined) return;
    if (next !== Number(settings[field])) onUpdateSettings(volumePatch(field, next));
    setDrafts((previous) => {
      const copy = { ...previous };
      delete copy[field];
      return copy;
    });
  };

  const chooseSound = (event: SessionSoundEvent, name: SessionSoundName): void => {
    onUpdateSettings(soundPatch(fieldsOf(event).sound, name));
    if (name !== 'none') previewSessionSound(name, volumeOf(event), soundFileKey(channel, event));
  };

  const pickFile = (event: SessionSoundEvent): void => {
    pendingEvent.current = event;
    fileInput.current?.click();
  };

  const acceptFile = async (files: FileList | null): Promise<void> => {
    const target = pendingEvent.current;
    pendingEvent.current = null;
    const file = files?.[0];
    if (file === undefined || target === null) return;
    const key = soundFileKey(channel, target);
    const saved = await putSoundFile(key, file, file.name);
    if (!saved) return;
    invalidateSoundFile(key);
    setFileNames((previous) => ({ ...previous, [key]: file.name }));
    onUpdateSettings(soundPatch(fieldsOf(target).sound, 'local'));
    previewSessionSound('local', volumeOf(target), key);
  };

  return (
    <>
      <label className={rowCss.settingRow}>
        <span className={rowCss.settingText}>
          <span className={rowCss.settingTitle}>{t('settings.sessionSound')}</span>
          <span className={rowCss.settingDesc}>{t('settings.sessionSoundHint')}</span>
        </span>
        <SettingsSwitch
          checked={settings.sessionSoundEnabled}
          onToggle={() => onUpdateSettings({ sessionSoundEnabled: !settings.sessionSoundEnabled })}
        />
      </label>
      {settings.sessionSoundEnabled && (
        <div className={css.panel}>
          <div className={css.channelTabs} role="tablist" aria-label={t('settings.sessionSoundChannel')}>
            {CHANNEL_TABS.map((tab) => (
              <button
                key={tab.value}
                type="button"
                role="tab"
                aria-selected={channel === tab.value}
                className={channel === tab.value ? `${css.channelTab} ${css.channelTabOn}` : css.channelTab}
                onClick={() => setChannel(tab.value)}
              >
                {t(tab.labelKey)}
              </button>
            ))}
          </div>

          {channel === 'subagent' && (
            <label className={css.ignoreRow}>
              <span className={rowCss.settingText}>
                <span className={rowCss.settingTitle}>{t('settings.sessionSoundIgnoreSubagent')}</span>
                <span className={rowCss.settingDesc}>{t('settings.sessionSoundIgnoreSubagentHint')}</span>
              </span>
              <SettingsSwitch
                checked={settings.sessionSoundIgnoreSubagent}
                onToggle={() => onUpdateSettings({ sessionSoundIgnoreSubagent: !settings.sessionSoundIgnoreSubagent })}
              />
            </label>
          )}

          {EVENT_ROWS.map((row) => {
            const fields = fieldsOf(row.event);
            const selected = settings[fields.sound];
            const fileKey = soundFileKey(channel, row.event);
            return (
              <div className={css.eventRow} key={row.event}>
                <div className={css.eventHead}>
                  <span className={css.eventTitle}>{t(row.labelKey)}</span>
                  <div className={css.volume}>
                    <input
                      type="range"
                      className={css.range}
                      min={SESSION_SOUND_VOLUME_MIN}
                      max={SESSION_SOUND_VOLUME_MAX}
                      step={5}
                      value={volumeOf(row.event)}
                      aria-label={`${t(row.labelKey)} ${t('settings.sessionSoundVolume')}`}
                      onChange={(event) => setDrafts((previous) => ({ ...previous, [fields.volume]: Number(event.currentTarget.value) }))}
                      onPointerUp={() => commitVolume(row.event)}
                      onKeyUp={() => commitVolume(row.event)}
                      onBlur={() => commitVolume(row.event)}
                    />
                    <span className={css.volumeValue}>{volumeOf(row.event)}%</span>
                  </div>
                </div>
                <div className={css.choices} role="radiogroup" aria-label={t(row.labelKey)}>
                  {SOUND_OPTIONS.map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      role="radio"
                      aria-checked={selected === option.value}
                      className={selected === option.value ? `${css.choice} ${css.choiceOn}` : css.choice}
                      onClick={() => chooseSound(row.event, option.value)}
                    >
                      {t(option.labelKey)}
                    </button>
                  ))}
                </div>
                {selected === 'local' && (
                  <div className={css.fileRow}>
                    <span className={css.fileName}>{fileNames[fileKey] ?? t('settings.sessionSoundNoFile')}</span>
                    <button type="button" className={css.filePick} onClick={() => pickFile(row.event)}>
                      {t('settings.sessionSoundPickFile')}
                    </button>
                  </div>
                )}
              </div>
            );
          })}
          <input
            ref={fileInput}
            type="file"
            accept="audio/*"
            className={css.fileInput}
            aria-hidden
            tabIndex={-1}
            onChange={(event) => {
              const files = event.currentTarget.files;
              event.currentTarget.value = '';
              void acceptFile(files);
            }}
          />
        </div>
      )}
    </>
  );
}
