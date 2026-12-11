/**
 * 设置 Tab 会话组里的「会话声音」设置：总开关、音量滑杆（0–200%）与试听按钮。
 *
 * 声音只在浏览器端合成与播放（见 ../../sessionSound.ts），这里只负责把偏好写进设置文档；
 * 滑杆拖动期间只改本地草稿，松手或失焦才提交一次，避免每一格都发一次写入。
 */

import { useEffect, useState } from 'react';

import { SESSION_SOUND_VOLUME_MAX, SESSION_SOUND_VOLUME_MIN } from '../../../utils.ts';
import { SettingsSwitch } from '../../components/SettingsSwitch.tsx';
import { previewSessionSound } from '../../sessionSound.ts';

import css from './SessionSoundRow.module.css';
import rowCss from './SettingsTab.module.css';

import type { UsageSettings } from '../../../types.ts';
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots';

/** 会话声音设置行：开关常驻，音量与试听在开启时展开。 */
export function SessionSoundRow({ settings, onUpdateSettings, t }: {
  settings: UsageSettings
  onUpdateSettings: (patch: Partial<UsageSettings>) => void
  t: PropsLocale<'dsh-usage-stats'>['t']
}) {
  // 滑杆草稿：拖动中只改它，提交时机在松手/失焦；外部值变化（配置导入、别的标签页）时跟随。
  const [draft, setDraft] = useState(settings.sessionSoundVolume);
  useEffect(() => {
    setDraft(settings.sessionSoundVolume);
  }, [settings.sessionSoundVolume]);

  const commit = (): void => {
    if (draft !== settings.sessionSoundVolume) onUpdateSettings({ sessionSoundVolume: draft });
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
        <div className={css.volumeRow}>
          <div className={css.volumeHead}>
            <span className={rowCss.settingText}>
              <span className={rowCss.settingTitle}>{t('settings.sessionSoundVolume')}</span>
              <span className={rowCss.settingDesc}>{t('settings.sessionSoundVolumeHint')}</span>
            </span>
            <span className={css.volumeValue}>{draft}%</span>
          </div>
          <div className={css.volumeControls}>
            <input
              type="range"
              className={css.range}
              min={SESSION_SOUND_VOLUME_MIN}
              max={SESSION_SOUND_VOLUME_MAX}
              step={5}
              value={draft}
              aria-label={t('settings.sessionSoundVolume')}
              onChange={(event) => setDraft(Number(event.currentTarget.value))}
              onPointerUp={commit}
              onKeyUp={commit}
              onBlur={commit}
            />
            <button
              type="button"
              className={css.preview}
              onClick={() => previewSessionSound(draft)}
            >
              {t('settings.sessionSoundPreview')}
            </button>
          </div>
        </div>
      )}
    </>
  );
}
