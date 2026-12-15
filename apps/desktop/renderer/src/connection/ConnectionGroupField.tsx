import { useId } from 'react';
import { resolveConnectionGroup, type ConnectionGroupSelection } from '../workspace/connectionGroups';

interface ConnectionGroupFieldProps {
  paths: readonly string[];
  selection: ConnectionGroupSelection;
  onChange: (selection: ConnectionGroupSelection) => void;
}

export function ConnectionGroupField({ paths, selection, onChange }: ConnectionGroupFieldProps) {
  const selectId = useId();
  const inputId = `${selectId}-new`;
  const hintId = `${inputId}-hint`;
  const isNew = selection.kind === 'new';
  const existingPaths = !isNew && selection.path && !paths.includes(selection.path)
    ? [...paths, selection.path]
    : paths;
  // 历史路径可能含冒号，选项值仍使用路径原文。
  let newOptionValue = ':new-group';
  while (existingPaths.includes(newOptionValue)) newOptionValue += ':';
  const invalid = isNew && selection.path !== '' && resolveConnectionGroup(selection) === undefined;

  return (
    <div className="ce-field">
      <div className="ce-field" data-field="group">
        <label className="ce-label" htmlFor={selectId}>分组</label>
        <div className="ce-input">
          <select id={selectId} value={isNew ? newOptionValue : selection.path} onChange={(event) => {
            const path = event.target.value;
            onChange(path === newOptionValue ? { kind: 'new', path: '' } : { kind: 'existing', path });
          }}>
            <option value="">未分组</option>
            {existingPaths.map((path) => <option key={path} value={path}>{path}</option>)}
            <option value={newOptionValue}>新建分组…</option>
          </select>
        </div>
      </div>
      {isNew && <div className="ce-field" data-field="newGroup">
        <label className="ce-label" htmlFor={inputId}>
          新分组路径<span className="ce-required" aria-hidden="true">*</span>
        </label>
        <div className="ce-input">
          <input id={inputId} autoFocus value={selection.path} aria-required="true" aria-invalid={invalid || undefined}
            aria-describedby={hintId} onChange={(event) => onChange({ kind: 'new', path: event.target.value })} />
        </div>
        <span id={hintId} className={invalid ? 'ce-msg error' : 'ce-hint'}>
          {invalid ? '分组路径每段须有名称，最多 64 个字符，且不能包含冒号或控制字符。' : '请输入分组名称，支持嵌套，如「生产/订单」。'}
        </span>
      </div>}
    </div>
  );
}
