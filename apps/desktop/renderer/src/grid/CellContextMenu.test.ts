import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ColumnMeta } from '@dbstudio/core-schema-cache';
import { CellContextMenu, type CellContextMenuProps } from './CellContextMenu';
import { columnFilterCapability } from './filterBarModel';
import { HeaderFilterContext } from './headerFilterBridge';

function column(dataType: string, oid?: number): ColumnMeta {
  return {
    name: 'value', dataType, nullable: true, defaultValue: null, comment: null, isPrimaryKey: false,
    isUnique: false, autoIncrement: false, charset: null, collation: null,
    postgres: oid === undefined ? undefined :
      { oid, attributeNumber: 1, typeKind: 'b', generated: false, insertable: true, updatable: true },
  };
}

function render(meta: ColumnMeta | undefined, cellValue: string | null = '42', canQuickFilter = true, gutter = false) {
  const noop = () => {};
  const disabled = { enabled: false, reason: '只读' };
  const props: CellContextMenuProps = {
    menu: { x: 0, y: 0, row: 0, col: 0, column: gutter ? '' : 'value', cellValue, rows: [] },
    canQuickFilter, columnDataType: meta?.dataType ?? '', hasSelection: false, canSetNull: false,
    cellDirty: false, canDuplicate: false, canAddBlankRow: false, canDeleteRows: false, canDiscardRows: false,
    deleteRowsLabel: '', deleteDisabledReason: '', canInsert: false, canUpdate: false, singleColumnInLabel: null,
    followLabel: null, canExprEdit: false, batchLabel: null, canViewFullValue: false,
    editValueState: disabled, setEmptyState: disabled, useDefaultState: disabled, discardCellState: disabled,
    useDefaultHint: '', onClose: noop, onCopyCell: noop, onCopySelection: noop, onCopyRows: noop, onCopyInList: noop,
    onQuickFilter: noop, onFollowForeignKey: noop, onExprEdit: noop, onBatchEdit: noop, onSetNull: noop,
    onDuplicateRow: noop, onAddBlankRow: noop, onDeleteRows: noop, onDiscardRows: noop, onViewFullValue: noop,
    onEditValue: noop, onSetEmptyString: noop, onUseDefault: noop, onDiscardCell: noop,
  };
  const capability = vi.fn(() => {
    const { operators, canIn } = columnFilterCapability(meta);
    return { operators, canSingle: operators.length > 0, canIn, reason: '' };
  });
  const menu = createElement(CellContextMenu, props);
  const html = renderToStaticMarkup(meta ? createElement(HeaderFilterContext.Provider, {
    value: { capability, openColumnFilter: noop },
  }, menu) : menu);
  const actions = [...html.matchAll(/<span class="gd-ctx-label">(等于此值|不等于此值|包含此值|为 NULL)<\/span>/g)]
    .map((match) => match[1]);
  return { html, actions, capability };
}

describe('单元格右键快筛', () => {
  it.each([
    ['bigint', 20], ['numeric', 1700], ['timestamp', 1114], ['jsonb', 3802], ['bytea', 17],
    ['bigint', undefined], ['decimal(10,2)', undefined], ['datetime', undefined],
  ] as const)('%s（OID %s）只给等于和不等于', (dataType, oid) => {
    expect(render(column(dataType, oid)).actions).toEqual(['等于此值', '不等于此值']);
  });

  it.each([column('varchar(60)'), column('text', 25)])('文字 NULL 是普通文本，保留包含筛选', (meta) => {
    const result = render(meta, 'NULL');
    expect(result.actions).toEqual(['等于此值', '不等于此值', '包含此值']);
    expect(result.capability).toHaveBeenCalledWith('value');
  });

  it.each([column('blob'), column('json', 114), column('custom', 99999)])('不支持比较时隐藏整组，真实 NULL 仍可筛选', (meta) => {
    const value = render(meta);
    expect(value.actions).toEqual([]);
    expect(value.html).not.toContain('>筛选</div>');
    expect(render(meta, null).actions).toEqual(['为 NULL']);
  });

  it('行号、没有回调和非表网格都不显示快筛，也不读取列能力', () => {
    const text = column('text', 25);
    for (const result of [render(text, 'a', true, true), render(text, 'a', false), render(undefined)]) {
      expect(result.html).not.toContain('>筛选</div>');
      expect(result.actions).toEqual([]);
      expect(result.capability).not.toHaveBeenCalled();
    }
  });
});
