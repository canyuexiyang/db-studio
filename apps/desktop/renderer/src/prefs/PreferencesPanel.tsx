/**
 * 偏好设置面板（V5）—— macOS `⌘,` 惯例入口。
 *
 * 🔴 lazy chunk：低频动作，绝大多数会话用不到，不该让所有会话的首屏为它买单。
 *    外壳样式（.prefs-modal / .prefs-*）已在 styles.css 首屏就位（红线 9），
 *    否则懒加载间隙会布局塌陷。
 *
 * 分区（PRD v1.2 §一 V5）：
 *  外观、字体缩放、网格默认行高、快捷键一览。
 *
 * 状态由 App 持有，网格默认行高由 preferences.ts 持久化。
 */

import { IconX } from '../ui/icons';
import {
  SHORTCUT_HINTS,
  type Preferences,
  type PrefsRowHeight,
} from './preferences';
import { FONT_ZOOM_STEPS, type FontZoomDir } from '../workspace/fontZoom';
import { useEscapeClose } from '../ui/useEscapeClose';

/** 外观三态。与 App.tsx 的 ThemeMode 同口径（此处独立定义避免环形依赖） */
export type PrefsThemeMode = 'system' | 'light' | 'dark';

export interface PreferencesPanelProps {
  /** 当前外观三态 */
  themeMode: PrefsThemeMode;
  onThemeMode: (m: PrefsThemeMode) => void;
  /** 当前字体档位（倍率） */
  fontZoom: number;
  onFontZoom: (dir: FontZoomDir) => void;
  /** 网格默认行高（持久化在 preferences.ts） */
  prefs: Preferences;
  onPrefs: (patch: Partial<Preferences>) => void;
  onClose: () => void;
}

const ROW_HEIGHT_LABELS: Record<PrefsRowHeight, string> = {
  compact: '紧凑 28px',
  standard: '标准 32px',
  loose: '宽松 36px',
};

export function PreferencesPanel({
  themeMode,
  onThemeMode,
  fontZoom,
  onFontZoom,
  prefs,
  onPrefs,
  onClose,
}: PreferencesPanelProps) {
  useEscapeClose(onClose, true, ':has(> [data-testid="prefs-panel"])');

  const zoomIdx = FONT_ZOOM_STEPS.findIndex((s) => Math.abs(s - fontZoom) < 1e-9);

  return (
    <div className="modal-mask" onMouseDown={onClose}>
      <div className="modal prefs-modal" onMouseDown={(e) => e.stopPropagation()} data-testid="prefs-panel">
        <header className="prefs-head">
          偏好设置
          <span className="spacer" />
          <button className="prefs-close" onClick={onClose} title="关闭（Esc）" data-testid="prefs-close">
            <IconX size={13} />
          </button>
        </header>

        <div className="body prefs-body">
          {/* ① 外观三态 */}
          <section className="prefs-section">
            <div className="prefs-section-title">外观</div>
            <div className="prefs-row">
              <span className="prefs-label">主题</span>
              <div className="prefs-segmented" role="group" aria-label="主题">
                {(['system', 'light', 'dark'] as PrefsThemeMode[]).map((m) => (
                  <button
                    key={m}
                    className={themeMode === m ? 'active' : ''}
                    onClick={() => onThemeMode(m)}
                    data-testid={`prefs-theme-${m}`}
                  >
                    {{ system: '跟随系统', light: '浅色', dark: '深色' }[m]}
                  </button>
                ))}
              </div>
            </div>
          </section>

          {/* ② 字体缩放档位 */}
          <section className="prefs-section">
            <div className="prefs-section-title">字体缩放</div>
            <div className="prefs-row">
              <span className="prefs-label">当前档位</span>
              <div className="prefs-zoom">
                <button
                  onClick={() => onFontZoom('out')}
                  title="缩小 (⌘-)"
                  disabled={zoomIdx <= 0}
                  data-testid="prefs-zoom-out"
                >
                  −
                </button>
                <span className="prefs-zoom-value" data-testid="prefs-zoom-value">
                  {Math.round(fontZoom * 100)}%
                </span>
                <button
                  onClick={() => onFontZoom('in')}
                  title="放大 (⌘=)"
                  disabled={zoomIdx >= FONT_ZOOM_STEPS.length - 1}
                  data-testid="prefs-zoom-in"
                >
                  +
                </button>
                <button
                  className="prefs-zoom-reset"
                  onClick={() => onFontZoom('reset')}
                  title="重置 (⌘0)"
                  data-testid="prefs-zoom-reset"
                >
                  重置
                </button>
              </div>
            </div>
          </section>

          {/* ③ 网格默认项 */}
          <section className="prefs-section">
            <div className="prefs-section-title">网格</div>
            <div className="prefs-row">
              <span className="prefs-label">默认行高</span>
              <select
                className="prefs-select"
                value={prefs.rowHeight}
                onChange={(e) => onPrefs({ rowHeight: e.target.value as PrefsRowHeight })}
                data-testid="prefs-rowheight"
              >
                {(Object.keys(ROW_HEIGHT_LABELS) as PrefsRowHeight[]).map((k) => (
                  <option key={k} value={k}>
                    {ROW_HEIGHT_LABELS[k]}
                  </option>
                ))}
              </select>
            </div>
          </section>

          {/* ④ 快捷键一览（只读） */}
          <section className="prefs-section">
            <div className="prefs-section-title">快捷键</div>
            <div className="prefs-shortcuts">
              {SHORTCUT_HINTS.map((h) => (
                <div className="prefs-shortcut" key={h.keys}>
                  <kbd>{h.keys}</kbd>
                  <span>{h.label}</span>
                </div>
              ))}
            </div>
          </section>

        </div>

        <footer>
          <button className="primary" onClick={onClose} data-testid="prefs-done">
            完成
          </button>
        </footer>
      </div>
    </div>
  );
}
