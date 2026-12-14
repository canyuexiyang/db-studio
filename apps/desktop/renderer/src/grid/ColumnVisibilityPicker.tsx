import { useEffect, useId, useRef, useState, type Ref } from 'react';
import { IconX } from '../ui/icons';
import { isImeComposing } from '../ui/imeGuard';
import type { GridColumn } from './DataGrid';
import type { GridViewProfile } from './gridViewProfiles';

interface ColumnVisibilityPickerProps {
  id: string;
  panelRef: Ref<HTMLDivElement>;
  columns: readonly (GridColumn & { sourceTable?: string | null })[];
  columnKeys: readonly string[];
  hidden: ReadonlySet<string>;
  visibleCount: number;
  onToggle: (index: number) => void;
  onShowAll: () => void;
  profiles?: readonly GridViewProfile[];
  onSaveProfile: (name: string) => boolean;
  onApplyProfile: (profile: GridViewProfile) => void;
  onDeleteProfile: (name: string) => boolean;
  onClose: () => void;
}

export function ColumnVisibilityPicker({
  id, panelRef, columns, columnKeys, hidden, visibleCount, onToggle, onShowAll,
  profiles, onSaveProfile, onApplyProfile, onDeleteProfile, onClose,
}: ColumnVisibilityPickerProps) {
  const [query, setQuery] = useState('');
  const [profileName, setProfileName] = useState('');
  const [selectedProfile, setSelectedProfile] = useState('');
  const titleId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const search = query.trim().toLowerCase();
  const matches = columns
    .map((column, index) => ({ column, index, key: columnKeys[index] }))
    .filter(({ column }) => column.name.toLowerCase().includes(search));

  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, []);

  return (
    <div
      id={id}
      ref={panelRef}
      className="gd-col-menu"
      role="dialog"
      aria-labelledby={titleId}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || isImeComposing(event)) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
    >
      <div className="gd-col-menu-head">
        <span id={titleId}>显示列</span>
        <span className="gd-col-menu-count" aria-live="polite">{visibleCount} / {columns.length}</span>
        <button
          type="button"
          className="gd-col-menu-all"
          aria-disabled={visibleCount === columns.length}
          onClick={() => { if (visibleCount < columns.length) onShowAll(); }}
        >
          显示全部
        </button>
        <button type="button" className="gd-tool-btn" onClick={onClose} aria-label="关闭列选择器" title="关闭（Esc）">
          <IconX size={13} />
        </button>
      </div>
      {profiles ? (
        <div className="gd-column-profiles">
          <select
            aria-label="列显示方案"
            value={selectedProfile}
            onChange={(event) => {
              const name = event.target.value;
              setSelectedProfile(name);
              const profile = profiles.find((entry) => entry.name === name);
              if (profile) onApplyProfile(profile);
            }}
          >
            <option value="">选择列显示方案</option>
            {profiles.map(({ name }) => <option key={name} value={name}>{name}</option>)}
          </select>
          <button type="button" disabled={!selectedProfile} onClick={() => {
            if (onDeleteProfile(selectedProfile)) {
              setSelectedProfile('');
              inputRef.current?.focus();
            }
          }}>删除方案</button>
          <input aria-label="方案名称" placeholder="方案名称" value={profileName} maxLength={60}
            onChange={(event) => setProfileName(event.target.value)} />
          <button
            type="button"
            disabled={!profileName.trim() || profiles.some(({ name }) => name === profileName.trim())}
            onClick={() => {
              const name = profileName.trim();
              if (onSaveProfile(name)) {
                setSelectedProfile(name);
                setProfileName('');
                inputRef.current?.focus();
              }
            }}
          >保存方案</button>
        </div>
      ) : null}
      <input
        ref={inputRef}
        type="search"
        className="gd-col-menu-search"
        aria-label="搜索列"
        placeholder="搜索列名"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      <div className="gd-col-menu-list" role="group" aria-label="列">
        {matches.length === 0 ? <div className="gd-col-menu-empty" role="status">没有匹配的列</div> : null}
        {matches.map(({ column, index, key }) => {
          const visible = !hidden.has(key);
          const last = visible && visibleCount === 1;
          const label = key === column.name ? column.name : `${column.name}（第 ${index + 1} 列）`;
          return (
              <label key={key} className="gd-col-menu-item" title={last ? '至少保留一列' : label}>
                <input
                  type="checkbox"
                  aria-label={label}
                  checked={visible}
                  disabled={last}
                  onChange={() => onToggle(index)}
                />
                <span className="gd-col-menu-name">{column.name}</span>
                <span className="gd-col-menu-type">{column.sourceTable ?? column.dataType}</span>
              </label>
          );
        })}
      </div>
    </div>
  );
}
