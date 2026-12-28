import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ExportModal, type ExportModalProps } from './ExportModal';

function render(patch: Partial<ExportModalProps> = {}): string {
  return renderToStaticMarkup(createElement(ExportModal, {
    backend: {} as ExportModalProps['backend'],
    connId: 'connection',
    database: 'reporting',
    table: null,
    filter: null,
    onClose: () => undefined,
    onToast: () => undefined,
    ...patch,
  }));
}

function control(html: string, id: string): string {
  const tags = html.match(/<(?:input|button)\b[^>]+>/g) ?? [];
  const element = tags.find((tag) => tag.includes(`data-testid="${id}"`));
  expect(element, id).toBeDefined();
  return element!;
}

describe('导出弹窗初始状态', () => {
  it('从库入口直接以 SQL 导出真实表，Excel 禁用且未选中', () => {
    const html = render();
    expect(control(html, 'export-scope-database')).toContain('checked');
    expect(control(html, 'export-format-sql')).toContain('checked');
    expect(control(html, 'export-format-xlsx')).toContain('disabled');
    expect(control(html, 'export-format-xlsx')).not.toContain('checked');
    expect(control(html, 'export-start')).not.toContain('disabled');
    expect(html).toContain('不含视图');
    expect(html).toMatch(/SQL[^<。]*含隐藏列/);
    expect(html).toMatch(/Markdown[^<。]*仅[^<。]*可见列/);
  });

  it('无库上下文的结果默认导出快照，全部匹配禁用且说明原因', () => {
    const html = render({
      database: '',
      sql: 'SELECT 1 AS id',
      columns: [{ name: 'id', dataType: 'int' }],
      snapshot: {
        columns: [{ name: 'id', dataType: 'int' }],
        visibleColumns: ['id'],
        visibleColumnIndexes: [0],
        selectedRowCount: 0,
        loadedRowCount: 1,
        readBatch: () => [[1]],
      },
    });
    expect(control(html, 'export-scope-loaded')).toContain('checked');
    expect(control(html, 'export-scope-matched')).toContain('disabled');
    expect(control(html, 'export-scope-matched')).not.toContain('checked');
    expect(control(html, 'export-start')).not.toContain('disabled');
    expect(html).toContain('无法确定查询使用的数据库');
  });
});
