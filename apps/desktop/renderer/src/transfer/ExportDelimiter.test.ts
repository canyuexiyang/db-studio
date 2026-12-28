import { readFileSync } from 'node:fs';
import { isValidElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ColumnMeta, TableMeta } from '@dbstudio/core-schema-cache';
import type { Backend } from '../backend';
import { buildGridSnapshotSource } from '../grid/exportSnapshot';
import { ExportModal, type ExportModalProps } from './ExportModal';

// 保留真实弹窗的状态与事件回调，直接验证无效值不会打开原生保存框。
const hooks = vi.hoisted(() => ({ i: 0, slots: [] as unknown[] }));
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState(initial: unknown) {
    const i = hooks.i++;
    if (!(i in hooks.slots)) hooks.slots[i] = typeof initial === 'function' ? initial() : initial;
    return [hooks.slots[i], (value: unknown) => {
      hooks.slots[i] = typeof value === 'function' ? value(hooks.slots[i]) : value;
    }];
  },
  useRef: (current: unknown) => hooks.slots[hooks.i++] ??= { current },
  useId: () => 'delimiter-issue',
  useEffect: () => {},
  useCallback: (fn: unknown) => fn,
}));
vi.mock('../ui/useEscapeClose', () => ({ useEscapeClose() {} }));

type Control = {
  'data-testid'?: string; 'aria-label'?: string; 'aria-invalid'?: boolean; 'aria-describedby'?: string;
  children?: unknown; title?: string; disabled?: boolean; value?: string;
  onClick?: () => void; onChange?: (event: { target: { value: string; checked?: boolean } }) => void;
};

function find(node: unknown, name: string): Control | undefined {
  if (Array.isArray(node)) return node.map(child => find(child, name)).find(Boolean);
  if (!isValidElement<Control>(node)) return;
  const p = node.props;
  return [p['data-testid'], p['aria-label'], p.children].includes(name) ? p : find(p.children, name);
}

it('无效分隔符即使收起仍说明原因，禁止保存，改格式和预设均可恢复', async () => {
  const exportPickPath = vi.fn(async () => null);
  const backend = { exportPickPath } as unknown as Backend;
  function render() {
    hooks.i = 0;
    return ExportModal({ backend, connId: 'c', database: 'db', table: null, filter: null, sql: 'SELECT 1',
      columns: [{ name: 'id', dataType: 'int' }], onClose: vi.fn(), onToast: vi.fn() });
  }
  const button = (name: string) => find(render(), name)!;
  const change = (name: string, value = '') => button(name).onChange!({ target: { value } });
  const checkIssueRow = () => {
    const html = renderToStaticMarkup(render());
    expect(html.match(/role="alert"/g)).toHaveLength(1);
    expect(html).toMatch(/<\/div><span [^>]*role="alert"[^>]*><b class="bad">[^<]*分隔符[^<]*<\/b><\/span><footer>/);
  };
  change('export-format-csv');
  button('export-adv-toggle').onClick!();
  const input = '自定义分隔符';
  for (const value of ['', 'a"', '\ud800']) {
    change(input, value);
    const start = button('export-start');
    expect(start.disabled).toBe(true);
    expect(start.title).toContain('分隔符');
    expect(button(input)['aria-invalid']).toBe(true);
    expect(renderToStaticMarkup(render())).toContain('id="' + button(input)['aria-describedby'] + '"');
    checkIssueRow();
    start.onClick!();
    expect(exportPickPath).not.toHaveBeenCalled();
    button('export-adv-toggle').onClick!();
    expect(renderToStaticMarkup(render())).toContain('>' + start.title + '<');
    checkIssueRow();
    change('export-format-json');
    expect(button('export-start').disabled).toBe(false);
    expect(renderToStaticMarkup(render())).not.toContain('role="alert"');
    change('export-format-csv');
    expect(button('export-start').disabled).toBe(true);
    button('export-adv-toggle').onClick!();
    change(input, ';;');
    expect(button('export-start').disabled).toBe(false);
    expect(button(input)['aria-describedby']).toBeUndefined();
    expect(renderToStaticMarkup(render())).not.toContain('role="alert"');
  }
  change(input, '"');
  button('Tab').onClick!();
  expect(button(input).value).toBe('\t');
  expect(button('export-start').disabled).toBe(false);
  button('export-start').onClick!();
  expect(exportPickPath).toHaveBeenCalledOnce();
});

it('分隔符错误独占正文与底栏之间的行，不随滚动正文压缩，输入框有错误边框', () => {
  const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  const row = css.match(/\.export-modal > \.export-hint\[role="alert"\]\s*\{([^}]*)\}/)?.[1];
  expect(row).toMatch(/flex:\s*none;/);
  expect(row).toMatch(/padding:\s*var\(--sp-\d+\) var\(--sp-\d+\);/);
  const field = css.match(/\.export-modal \.xf-input\[aria-invalid="true"\]\s*\{([^}]*)\}/)?.[1];
  expect(field).toMatch(/border-color:\s*var\(--error\);/);
});

it('导出按钮禁用时沿用向导的禁用样式', () => {
  const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  const style = css.match(/\.export-modal > footer button(?:\.primary)?:disabled[^{]*\{([^}]*)\}/)?.[1];
  expect(style).toMatch(/opacity:\s*0\.42;/);
  expect(style).toMatch(/cursor:\s*default;/);
});

describe('MySQL 单表 SQL 导出共享弹窗校验与快照读取', () => {
  beforeEach(() => { hooks.slots.length = 0; });
  const col = (name: string, attrs: Partial<ColumnMeta> = {}): ColumnMeta => ({
    name, dataType: 'int', autoIncrement: false, isPrimaryKey: false, isUnique: false,
    comment: null, nullable: true, defaultValue: null, charset: null, collation: null, ...attrs,
  });
  const table: TableMeta = {
    name: 'line`items', kind: 'table', comment: null, estimatedRows: null, engine: 'InnoDB', collation: null,
    columns: [
      col('secret', { mysqlInvisible: true }), col('id', { autoIncrement: true }),
      col('calc', { mysqlExpression: 'virtual' }), col('sku`code', { mysqlExpression: 'default', dataType: 'text' }),
      col('cost', { mysqlExpression: 'stored' }), col('pic', { dataType: 'blob' }), col('qty'),
    ],
  };
  const rows = [
    [1, 52, 'old', 7, new Uint8Array(), 9],
    ['9007199254740993', 54, "Q'4", 8, new Uint8Array([0, 255]), null],
  ];
  function open(visible = [4, 1, 2], patch: Partial<ExportModalProps> = {}) {
    const cols = table.columns.slice(1);
    const valueAt = vi.fn((r: number, c: number) => rows[r][c]);
    const source = buildGridSnapshotSource({ columns: cols, columnCount: cols.length, rowCount: rows.length,
      visibleColumns: visible.map(i => cols[i].name), visibleColumnIndexes: visible,
      ranges: [], selectedRows: [1], valueAt });
    const read = source.readBatch;
    const readBatch = vi.spyOn(source, 'readBatch').mockImplementation((...args) => read(args[0], args[1], args[2], 1));
    const exportPickPath = vi.fn(async () => 'sample.sql');
    const exportStart = vi.fn(async (_job: unknown) => ({ jobId: 'job' }));
    const exportSnapshotWrite = vi.fn(async (_batch: unknown) => {});
    const backend = { exportPickPath, exportStart, exportSnapshotWrite } as unknown as Backend;
    const render = () => {
      hooks.i = 0;
      return ExportModal({ backend, connId: 'c', database: 'db', table, snapshot: source, onClose: vi.fn(), onToast: vi.fn(),
        filter: { groups: [{ id: 'g', logic: 'AND', conditions: [
          { id: 'a', column: 'calc', operator: 'gt', value: '45' },
          { id: 'b', column: 'sku`code', operator: 'eq', value: "Q'4" },
        ] }] }, ...patch });
    };
    const button = (name: string) => find(render(), 'export-' + name)!;
    const choose = (name: string, checked = true) => button(name).onChange!({ target: { value: '', checked } });
    const start = async () => {
      button('start').onClick!();
      await new Promise<void>(resolve => setImmediate(resolve));
    };
    return { button, choose, start, valueAt, readBatch, source, exportPickPath, exportStart, exportSnapshotWrite,
      html: () => renderToStaticMarkup(render()) };
  }

  for (const scope of ['selection', 'loaded', 'matched']) {
    it.each([false, true])(scope + ' 保留原列顺序、真实行和参数（仅可见 %s）', async onlyVisible => {
      const ui = open();
      ui.choose('scope-' + scope);
      ui.choose('format-sql');
      ui.choose('only-visible-columns', onlyVisible);
      expect(ui.valueAt).not.toHaveBeenCalled();
      await ui.start();
      const indexes = onlyVisible ? [4, 2] : [0, 2, 4, 5];
      const columns = indexes.map(i => ui.source.columns[i]);
      const matched = scope === 'matched';
      const select = onlyVisible ? '`pic`, `sku``code`' : '`id`, `sku``code`, `pic`, `qty`';
      expect(ui.exportStart).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        scope: matched ? 'table' : 'snapshot', columns, format: 'sql', verifyTableColumns: matched,
        snapshotRowCount: matched ? undefined : scope === 'loaded' ? 2 : 1,
        sql: matched ? 'SELECT ' + select + ' FROM `db`.`line``items` WHERE (`calc` > ? AND `sku``code` = ?)' : null,
        params: matched ? ['45', "Q'4"] : undefined,
      }));
      if (matched) {
        expect(ui.readBatch).not.toHaveBeenCalled();
        expect(ui.exportSnapshotWrite).not.toHaveBeenCalled();
      } else {
        const selected = scope === 'loaded' ? rows : [rows[1]];
        expect(ui.readBatch.mock.calls).toEqual(selected.map((_, offset) => [scope, offset, indexes]));
        expect(ui.exportSnapshotWrite.mock.calls).toEqual(selected.map((row, offset) =>
          [{ jobId: 'job', offset, rows: [indexes.map(i => row[i])] }]));
      }
    });

    it(scope + ' 只有生成列可见时不打开保存框，改格式或取消列限制可恢复', async () => {
      const ui = open([1, 3]);
      ui.choose('scope-' + scope);
      ui.choose('only-visible-columns');
      ui.choose('format-sql');
      expect(ui.button('start')).toMatchObject({ disabled: true, title: expect.stringContaining('生成列') });
      expect(ui.html()).toContain('role="alert"');
      expect(ui.html()).toContain(' · 0 列');
      expect(ui.button('only-visible-columns').disabled).toBe(false);
      await ui.start();
      expect(ui.exportPickPath).not.toHaveBeenCalled();
      ui.choose('format-csv');
      expect(ui.button('start').disabled).toBe(false);
      expect(ui.html()).toContain(' · 2 列');
      ui.choose('format-sql');
      ui.choose('only-visible-columns', false);
      expect(ui.button('start').disabled).toBe(false);
      expect(ui.html()).toContain(' · 4 列');
      expect(ui.html()).toContain('跳过生成列');
    });
  }

  it('目录未打开表没有快照时仅重查询已知可写列，过滤条件为空', async () => {
    const ui = open([], { snapshot: null, filter: null });
    ui.choose('format-sql');
    await ui.start();
    expect(ui.exportStart).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sql: 'SELECT `id`, `sku``code`, `pic`, `qty` FROM `db`.`line``items`', params: undefined,
    }));
  });

  it.each(['csv', 'json', 'markdown', 'xlsx'])('目录冷启动的 %s 表头对齐 SELECT *，保留生成结果且排除隐藏列', async format => {
    const ui = open([], { snapshot: null, filter: null });
    ui.choose('format-' + format);
    expect(ui.html()).toContain(' · 6 列');
    await ui.start();
    expect(ui.exportStart).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sql: null, format, columns: ui.source.columns, scope: 'table', verifyTableColumns: true,
    }));
  });

  it('树上只有生成列和隐藏键时 SQL 被阻止，切回 CSV 保留两个生成结果', async () => {
    const ui = open([], { table: { ...table, columns: [table.columns[0], table.columns[2], table.columns[4]] },
      snapshot: null, filter: null });
    ui.choose('format-sql');
    expect(ui.html()).toContain(' · 0 列');
    await ui.start();
    expect(ui.exportPickPath).not.toHaveBeenCalled();
    ui.choose('format-csv');
    expect(ui.html()).toContain(' · 2 列');
    await ui.start();
    expect(ui.exportStart).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sql: null, format: 'csv', columns: [ui.source.columns[1], ui.source.columns[3]], scope: 'table',
    }));
  });

  it.each(['matched', 'loaded', 'selection'])('在 %s 中切回 CSV 时可见范围和实际数据仅有两列生成结果', async scope => {
    const ui = open([1, 3]);
    ui.choose('scope-' + scope);
    ui.choose('format-sql');
    ui.choose('only-visible-columns');
    expect(ui.button('start').disabled).toBe(true);
    ui.choose('format-csv');
    expect(ui.html()).toContain('（2/6）');
    expect(ui.html()).toContain(' · 2 列');
    await ui.start();
    expect(ui.exportStart).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      format: 'csv', columns: [ui.source.columns[1], ui.source.columns[3]],
      sql: scope === 'matched' ? 'SELECT `calc`, `cost` FROM `db`.`line``items` WHERE (`calc` > ? AND `sku``code` = ?)' : null,
    }));
    const expected = scope === 'matched' ? [] : scope === 'loaded' ? rows : [rows[1]];
    expect(ui.exportSnapshotWrite.mock.calls).toEqual(expected.map((row, offset) =>
      [{ jobId: 'job', offset, rows: [[row[1], row[3]]] }]));
  });

  it('快照与当前表无法匹配时拒绝，不能降级为重查或猜列', async () => {
    const ui = open();
    ui.source.columns[2].name = 'gone';
    ui.choose('format-sql');
    ui.choose('scope-loaded');
    await ui.start();
    expect(ui.exportPickPath).not.toHaveBeenCalled();
    expect(ui.readBatch).not.toHaveBeenCalled();
    expect(ui.exportStart).not.toHaveBeenCalled();
  });

  it('仅可见列的名称与下标不一致时不能查询另一列', async () => {
    const ui = open([4, 2]);
    ui.source.visibleColumns[0] = 'qty';
    ui.choose('format-sql');
    ui.choose('only-visible-columns');
    expect(ui.button('start')).toMatchObject({ disabled: true, title: expect.stringContaining('刷新') });
    await ui.start();
    expect(ui.exportPickPath).not.toHaveBeenCalled();
  });

  it('自定义 SQL 即便有表信息也不改写，不按同名生成列过滤', async () => {
    const sql = 'SELECT 1 AS calc';
    const columns = [{ name: 'calc', dataType: 'int' }];
    const ui = open([], { sql, columns, filter: null });
    ui.choose('format-sql');
    await ui.start();
    expect(ui.exportStart).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sql, columns, verifyTableColumns: false }));
  });

  it('选择整库后不继承单表的空列限制，保留整库提示和参数', async () => {
    const ui = open([1, 3]);
    ui.choose('format-sql');
    ui.choose('only-visible-columns');
    expect(ui.button('start').disabled).toBe(true);
    ui.choose('scope-database');
    expect(ui.html()).toContain('SQL 备份含隐藏列');
    expect(ui.html()).not.toContain('跳过生成列');
    await ui.start();
    expect(ui.exportStart).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      format: 'sql', scope: 'database', table: '*', sql: null, params: undefined, columns: [],
    }));
  });

  it('PostgreSQL 保留 CSV 快照授权与原始列位置，仅选择可见列不丢失生成结果', async () => {
    const ui = open([3, 1], { postgres: true, snapshotQueryId: 'pg-source', filter: null });
    ui.choose('only-visible-columns');
    expect(ui.button('format-sql').disabled).toBe(true);
    await ui.start();
    expect(ui.exportStart).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      format: 'csv', sql: null, scope: 'snapshot', snapshotQueryId: 'pg-source', snapshotColumnIndices: [3, 1],
      columns: [ui.source.columns[3], ui.source.columns[1]],
    }));
    expect(ui.readBatch.mock.calls).toEqual([['loaded', 0, [3, 1]], ['loaded', 1, [3, 1]]]);
  });
});
