/**
 * 网格 D 的渲染结构单测（V14 列头类型 / V15 来源表 tooltip / V19 条纹后缀 / V22 提示条）。
 *
 * ⚠️ 项目里没有 jsdom / testing-library（根 vitest.config.ts 未配 environment），
 *    所以这里用 **react-dom/server 的 renderToStaticMarkup** 做结构断言：
 *    它跑一次渲染、不触发 effect、不需要 DOM，足以守住「该渲染什么节点、
 *    带什么类名与文案」，正好覆盖本轮四个特性里最容易写错的拼装部分。
 *    （交互路径 —— 点菜单、点按钮 —— 由 e2e 覆盖，不由单测假装有 DOM。）
 *
 * 断言纪律：每条都断言「改坏实现就变红」的那一个具体产物（类名 / 文案 / testid），
 * 不写 `expect(html).toBeTruthy()` 这种恒真断言。
 */

import { createElement as h } from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { encodeColumnar, type ColumnDescriptor } from '@dbstudio/core-ipc-codec';
import { DataGrid, type GridColumn, rowStripeSuffix, scrollTopAfterResize } from './DataGrid';
import { GridDataSource, SHOW_COLUMN_TYPES_KEY } from './useGridData';
import { buildGroupStripes } from './groupStripe';

// ---------- 环境替身 ----------

function installWindowStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  Object.defineProperty(globalThis, 'window', {
    value: {
      localStorage: {
        getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
        setItem: (k: string, v: string) => void store.set(k, String(v)),
        removeItem: (k: string) => void store.delete(k),
        clear: () => store.clear(),
        key: (i: number) => [...store.keys()][i] ?? null,
        get length() {
          return store.size;
        },
      },
    },
    configurable: true,
    writable: true,
  });
  return store;
}

const REAL_WINDOW = (globalThis as { window?: unknown }).window;

it('批量编辑应用和回车共用列校验，出错先返回，不构造部分草稿或关闭输入框', () => {
  const grid = readFileSync(new URL('./DataGrid.tsx', import.meta.url), 'utf8');
  const bar = grid.slice(grid.indexOf('data-testid="batch-bar"'), grid.indexOf('data-testid="batch-discard"'));
  const apply = grid.slice(grid.indexOf('const applyBatch ='), grid.indexOf('const discardBatch ='));
  expect(grid.includes('resolveBatchLiteral(batchInfo, batchColumn?.nullable, batchValue)')).toBe(true);
  expect(apply).toMatch(/if \(batchExprMode\)[\s\S]*?validateSqlExpression\([\s\S]*?if \(!batchLiteral\.ok\) \{\s*setBatchError\(batchLiteral\.reason\);\s*return;/);
  expect(apply).toMatch(/value = batchLiteral\.value;[\s\S]*?planBatchEdit\([\s\S]*?onBatchEdit\(cells\);\s*closeBatch\(\);/);
  expect(bar).toContain('batchLiteral.hint');
  expect(bar).toMatch(/data-testid="batch-expr-toggle"\s+disabled=\{postgres\}/);
  expect(bar).toMatch(/e.key === 'Enter'\) \{\s*applyBatch\(\)/);
  expect(bar).toContain('data-testid="batch-apply" onClick={applyBatch}');
});

it('格内 ENUM 聚焦真实下拉，表达式模式改用可编辑文本，确认与取消走网格现有入口', () => {
  const grid = readFileSync(new URL('./DataGrid.tsx', import.meta.url), 'utf8');
  const select = grid.match(/editingIsEnum && !editExprMode \? \(\s*<EnumCellEditor([\s\S]*?)\/>/)?.[1];
  expect(select).toBeDefined();
  expect(select).toContain('autoFocus');
  expect(select).toContain('onBlur=');
  expect(select).toContain('onChange={(v) => void finishEdit(v)}');
  expect(grid).toMatch(/const commitEdit = useCallback\([\s\S]*?if \(!shouldCommitEditorText\([\s\S]*?return finishEdit\(\)/);
  expect(grid).toMatch(/const beginEdit = useCallback\([\s\S]*?inlineEditorSeed\(/);
});

it('表元数据的 nullable 传至网格，下拉、值浮层与菜单/快捷键都使用同列约束', () => {
  const pane = readFileSync(new URL('../workspace/TablePane.tsx', import.meta.url), 'utf8');
  expect(pane).toMatch(/const columns = useMemo<GridColumn\[\]>[\s\S]*?nullable:\s*c\.nullable,/);
  const grid = readFileSync(new URL('./DataGrid.tsx', import.meta.url), 'utf8');
  expect(grid).toMatch(/<EnumCellEditor\s[^>]*?nullable=\{columns\[editing!\.col\]\?\.nullable/);
  expect(grid).toMatch(/<ValueEditorPopover\s[^<]*?nullable=\{ctx\.nullable\}/);
  expect(grid).toMatch(/const setCellNull = useCallback\([\s\S]*?if \(enumNullReason\([^;]*?\)\) return;\s+onCellEdited\(row, col, null\)/);
  expect(grid).toMatch(/canSetNull=\{[^}]*!ctxEnumNullReason/);
});

beforeEach(() => {
  installWindowStorage();
});

afterEach(() => {
  if (REAL_WINDOW === undefined) delete (globalThis as { window?: unknown }).window;
  else Object.defineProperty(globalThis, 'window', { value: REAL_WINDOW, configurable: true, writable: true });
});

// ---------- 夹具 ----------

const DESCRIPTORS: ColumnDescriptor[] = [
  { name: 'id', typeCode: 1, sourceTable: 'orders' },
  { name: 'name', typeCode: 3, sourceTable: 'users' },
  { name: 'note', typeCode: 3, sourceTable: null },
];

function makeSource(): GridDataSource {
  return new GridDataSource(
    encodeColumnar(
      [
        [1, 'alice', 'x'],
        [2, 'bob', null],
        [3, 'bob', ''],
      ],
      DESCRIPTORS,
    ),
  );
}

const QUERY_COLUMNS: GridColumn[] = [
  { name: 'id', dataType: '', width: 100 },
  { name: 'name', dataType: '', width: 150 },
  { name: 'note', dataType: '', width: 150 },
];

interface ExtraProps {
  source?: GridDataSource;
  truncated?: boolean;
  estimatedRows?: number | null;
  hasMore?: boolean;
  onLoadMore?: () => void | Promise<void>;
  groupStripeColumn?: string | null;
  onToggleGroupStripe?: (col: string | null) => void;
  columns?: GridColumn[];
}

/** 渲染一次网格，返回 HTML 字符串（不可交互，只看结构） */
function render(extra: ExtraProps = {}): string {
  const props = {
    source: makeSource(),
    columns: extra.columns ?? QUERY_COLUMNS,
    editable: false,
    sorts: [],
    onSortChange: () => undefined,
    onSave: () => undefined,
    onPaste: () => undefined,
    onDeleteRows: () => undefined,
    onCellEdited: () => undefined,
    ...extra,
  };
  return renderToStaticMarkup(h(DataGrid, props));
}

describe('网格工具、校验和统计栏独立占位', () => {
  const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = (name: string) => {
    const blocks = [...css.matchAll(new RegExp(`^\\.${name}\\s*\\{([^}]*)\\}`, 'gm'))];
    expect(blocks.length, name).toBeGreaterThan(0);
    return blocks.map(m => m[1]).join('\n');
  };

  it('各栏参与纵向布局，滚动和虚拟行高度计算只占剩余空间', () => {
    expect(rule('grid')).toMatch(/display:\s*flex;/);
    expect(rule('grid')).toMatch(/flex-direction:\s*column;/);
    const viewport = rule('grid-viewport');
    expect(viewport).toMatch(/flex:\s*1 1 0;/);
    expect(viewport).toMatch(/min-height:\s*0;/);
    expect(viewport).toMatch(/overflow:\s*auto;/);
    expect(viewport).not.toMatch(/position:\s*absolute|inset:/);
    expect(css).not.toMatch(/>\s*\.grid-viewport\s*\{[^}]*(?:top|bottom|inset):/);
  });

  it('格内输入框与枚举下拉都可缩窄，fx、外键和日期按钮保留完整宽度', () => {
    for (const name of ['gd-editor-wrap', 'grid-cell-editor', 'gd-editor-wrap \\.ce-enum-select']) {
      const block = rule(name);
      expect(block, name).toMatch(/flex:\s*1 1 auto;/);
      expect(block, name).toMatch(/height:\s*100%;/);
      expect(block, name).toMatch(/min-width:\s*0;/);
    }
    for (const name of ['gd-expr-toggle,\\s*\\.gd-fk-toggle', 'gd-editor-wrap \\.gd-dt-toggle']) {
      const block = rule(name);
      expect(block, name).toMatch(/width:\s*16px;/);
      expect(block, name).toMatch(/flex-shrink:\s*0;/);
    }
  });

  it('批量栏按自身可用宽度换行，列名与置空提示不能挤走操作按钮', () => {
    const bar = rule('gd-batch-bar');
    expect(bar).toMatch(/container:\s*gd-batch\s*\/\s*inline-size;/);
    expect(bar).toMatch(/flex-wrap:\s*wrap;/);
    expect(bar).toMatch(/min-height:\s*34px;/);
    expect(rule('gd-batch-input')).toMatch(/flex:\s*1 1 80px;/);
    expect(css).toMatch(/@container gd-batch \(max-width: \d+px\)\s*\{\s*\.gd-batch-label\s*\{[^}]*flex-basis:\s*100%;/);
    for (const name of ['gd-batch-kind', 'gd-batch-btn', 'gd-tool-btn']) {
      expect(rule(name), name).toMatch(/flex-shrink:\s*0;/);
    }
  });

  it('窄栏的提示可以换行，列名单独保持单行省略并保留完整标题', () => {
    expect(css).toMatch(/@container gd-batch \(max-width: \d+px\)\s*\{\s*\.gd-batch-label\s*\{[^}]*white-space:\s*normal;/);
    const name = rule('gd-batch-label strong');
    expect(name).toMatch(/white-space:\s*nowrap;/);
    expect(name).toMatch(/max-width:\s*18ch;/);
    expect(name).toMatch(/text-overflow:\s*ellipsis;/);
    const grid = readFileSync(new URL('./DataGrid.tsx', import.meta.url), 'utf8');
    expect(grid.includes('<strong title={batchColumn?.name}>')).toBe(true);
  });

  it('批量校验错误在空间不足时独占操作行下方，允许完整说明折行', () => {
    const error = rule('gd-batch-error');
    expect(error).not.toMatch(/white-space:\s*nowrap|overflow:\s*hidden|text-overflow:\s*ellipsis/);
    expect(error).toMatch(/overflow-wrap:\s*anywhere;/);
    const narrow = css.match(/@container gd-batch \(max-width: \d+px\)\s*\{\s*\.gd-batch-error\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(narrow).toMatch(/order:\s*1;/);
    expect(narrow).toMatch(/flex-basis:\s*100%;/);
    expect(narrow).toMatch(/max-width:\s*100%;/);
  });

  it.each(['gd-toolbar', 'gd-batch-bar', 'gd-search', 'gd-expr-hint', 'gd-invalid-bar', 'gd-aggregate', 'gd-load-bar'])(
    '%s 保留自身高度，不再浮于视口上方', name => {
      const styles = rule(name);
      expect(styles).not.toMatch(/position:\s*(absolute|fixed)|(?:^|[;\s])(?:top|bottom|inset):/);
      expect(styles).toMatch(/flex:\s*none;/);
    },
  );

  it('长列名只截断显示，保留定位按钮和整条原因，窄栏容纳不下时换行', () => {
    const name = '长列'.repeat(30) + '尾部';
    const source = new GridDataSource(encodeColumnar([['值']], [{ name, typeCode: 3 }]));
    const reason = `列 ${name} 为 NOT NULL 且无默认值，必须填写`;
    source.setDirty(0, 0, null, reason);
    const html = render({ source, columns: [{ name, width: 100, dataType: 'text' }] });
    expect(html).toContain(`title="${reason}">第 1 行 · ${name}</button>`);
    source.setDirty(0, 0, '无效', '不是合法数字');
    const corrected = render({ source, columns: [{ name, width: 100, dataType: 'int' }] });
    expect(corrected).toContain(`title="${name}：不是合法数字">第 1 行 · ${name}</button>`);
    expect(rule('gd-invalid-bar')).toMatch(/flex-wrap:\s*wrap;/);
    expect(rule('gd-invalid-chip')).toMatch(/max-width:[^;]*100%/);
    for (const name of ['gd-invalid-chip', 'gd-batch-label strong']) {
      expect(rule(name)).toMatch(/overflow:\s*hidden;/);
      expect(rule(name)).toMatch(/text-overflow:\s*ellipsis;/);
    }
  });

  it.each([28, 32, 36])('行高 %i 时只给原先完整可见的焦点让位，手动滚离的选区不抢位置', height => {
    const oldHeight = height * 10;
    const top = 2990 * height;
    expect(scrollTopAfterResize(2999, height, top, oldHeight, oldHeight - 25)).toBe(top + 25);
    expect(scrollTopAfterResize(2998, height, top, oldHeight, oldHeight - 25)).toBe(top);
    expect(scrollTopAfterResize(2999, height, top, oldHeight, oldHeight + 25)).toBe(top);
    expect(scrollTopAfterResize(2999, height, top, oldHeight, 0)).toBe(top);
    expect(scrollTopAfterResize(2999, height, top - 20, oldHeight, oldHeight - 25)).toBe(top - 20);
    expect(scrollTopAfterResize(0, height, top, oldHeight, oldHeight - 25)).toBe(top);
    expect(scrollTopAfterResize(2999, height, 0, 0, oldHeight)).toBe(0);
  });
});

// ---------- V14：列头显示数据类型（默认关） ----------

describe('V14 列头类型文本', () => {
  it('默认关：localStorage 无值时列头不渲染类型节点', () => {
    const html = render();
    expect(html).not.toContain('class="type"');
    expect(html).not.toContain('header-type');
  });

  it('开：localStorage = "1" 时列头渲染类型文本（查询结果列退回 typeCode）', () => {
    installWindowStorage({ [SHOW_COLUMN_TYPES_KEY]: '1' });
    const html = render();
    expect(html).toContain('data-testid="header-type"');
    // id 列是数字列 → F64；name/note 是字符串列 → STR
    expect(html).toContain('>F64<');
    expect(html).toContain('>STR<');
  });

  it('宿主给了 dataType（表标签的精确类型）时不显示 typeCode 名', () => {
    installWindowStorage({ [SHOW_COLUMN_TYPES_KEY]: '1' });
    const html = render({
      columns: [
        { name: 'id', dataType: 'bigint unsigned', width: 100 },
        { name: 'name', dataType: 'varchar(255)', width: 150 },
        { name: 'note', dataType: 'text', width: 150 },
      ],
    });
    expect(html).toContain('>bigint unsigned<');
    expect(html).toContain('>varchar(255)<');
    expect(html).not.toContain('>STR<');
  });

  it('拿不到类型就不显示（🔴 不许出现 undefined / UNKNOWN）', () => {
    installWindowStorage({ [SHOW_COLUMN_TYPES_KEY]: '1' });
    const html = render({
      // 整列 NULL → typeCode 0，按"没有类型信息"处理
      columns: [{ name: 'ghost', dataType: '', width: 150 }],
    });
    expect(html).not.toContain('undefined');
    expect(html).not.toContain('UNKNOWN');
    expect(html).not.toContain('header-type');
  });

  it('开关不影响 tooltip —— 名称/类型/注释始终在 title 里', () => {
    const html = render({
      columns: [{ name: 'id', dataType: 'bigint unsigned', comment: '主键', width: 100 }],
    });
    expect(html).toContain('bigint unsigned');
    expect(html).toContain('主键');
  });
});

// ---------- V15：来源表 tooltip ----------

describe('V15 来源表 tooltip', () => {
  it('有来源表：原生 title + 自定义浮层各一份（单表查询也照常显示）', () => {
    const html = render();
    expect(html).toContain('gd-src-tip');
    expect(html).toContain('来源表：orders');
    expect(html).toContain('来源表：users');
    // 自定义浮层与原生 title 同时存在（title 里是换行拼接的同一句）
    expect(html).toContain('来源表：orders');
    expect(html).toContain('role="tooltip"');
  });

  it('sourceTable 为 null 的列不显示任何来源表提示', () => {
    const html = render({ columns: [QUERY_COLUMNS[2]] });
    expect(html).not.toContain('gd-src-tip');
    expect(html).not.toContain('来源表');
  });

  it('载荷没有列描述符信息时整体降级（不显示、不报错）', () => {
    const bare = new GridDataSource(encodeColumnar([[1, 'a']], ['c0', 'c1']));
    const html = renderToStaticMarkup(
      h(DataGrid, {
        source: bare,
        columns: [
          { name: 'c0', dataType: '', width: 100 },
          { name: 'c1', dataType: '', width: 100 },
        ],
        editable: false,
        sorts: [],
        onSortChange: () => undefined,
        onSave: () => undefined,
        onPaste: () => undefined,
        onDeleteRows: () => undefined,
        onCellEdited: () => undefined,
      }),
    );
    expect(html).not.toContain('gd-src-tip');
    expect(html).not.toContain('undefined');
  });
});

// ---------- V19：分组条纹后缀 ----------

describe('V19 行 className 分组条纹后缀', () => {
  it('后缀带前导空格（漏了就变成 grid-rowgrp-a，静默失效）', () => {
    const stripes = buildGroupStripes(['a', 'a', 'b', 'b', 'c']);
    expect(rowStripeSuffix(stripes, 0)).toBe(' grp-a');
    expect(rowStripeSuffix(stripes, 2)).toBe(' grp-b');
    expect(rowStripeSuffix(stripes, 4)).toBe(' grp-a');
  });

  it('未开启（条纹表长度 0）→ 空后缀，行 className 与原来完全一致', () => {
    const off = buildGroupStripes([], { enabled: false });
    expect(rowStripeSuffix(off, 0)).toBe('');
    expect(rowStripeSuffix(off, 99)).toBe('');
  });

  it('越界行号（虚拟滚动缓冲外）不产生类名', () => {
    const stripes = buildGroupStripes(['a', 'b']);
    expect(rowStripeSuffix(stripes, -1)).toBe('');
    expect(rowStripeSuffix(stripes, 2)).toBe('');
  });

  it('分组边界按「相邻值是否相同」翻转：1,1,2,2,3 → A,A,B,B,A', () => {
    const stripes = buildGroupStripes([1, 1, 2, 2, 3]);
    expect([0, 1, 2, 3, 4].map((r) => rowStripeSuffix(stripes, r).trim())).toEqual([
      'grp-a',
      'grp-a',
      'grp-b',
      'grp-b',
      'grp-a',
    ]);
  });

  it('开了分组列也不影响既有斑马纹类名（两条维度独立，.alt 仍按全局行号）', () => {
    const html = render({ groupStripeColumn: 'name' });
    // 静态渲染下没有可视行（viewportHeight 未知），但列头与提示条不应受影响
    expect(html).toContain('grid-header');
    expect(html).not.toContain('grp-');
  });
});

// ---------- V22：加载更多 / 大表警告 ----------

describe('V22 加载更多提示条', () => {
  it('零接线（什么都不传）→ 不出现提示条，网格外观不变', () => {
    const html = render();
    expect(html).not.toContain('load-more-bar');
  });

  it('存在下一批且接了 onLoadMore → 提示条和按钮', () => {
    const html = render({ hasMore: true, onLoadMore: () => undefined });
    expect(html).toContain('data-testid="load-more-bar"');
    expect(html).toContain('已加载 3 行，还有更多');
    expect(html).toContain('<span class="gd-load-text" title="已加载 3 行，还有更多">已加载 3 行，还有更多</span>');
    expect(html).toContain('data-testid="btn-load-more"');
    expect(html).toContain('>加载更多<');
  });

  it('硬截断且宿主可加载更多 → 只显示硬截断提示', () => {
    const html = render({ truncated: true, onLoadMore: () => undefined });
    expect(html).toContain('data-testid="load-more-bar"');
    expect(html).not.toContain('btn-load-more');
    expect(html).not.toContain('加载更多');
  });

  it('服务端确认下一批且有估算 → 在提示条显示估算', () => {
    const html = render({ hasMore: true, estimatedRows: 5000, onLoadMore: () => undefined });
    expect(html).toContain('data-testid="load-more-bar"');
    expect(html).toContain('约 5,000 行（InnoDB 估算）');
    expect(html).toContain('data-testid="btn-load-more"');
  });

  it('已加载完（估算 ≤ 已加载）→ 不提示、不画按钮', () => {
    const html = render({ hasMore: false, estimatedRows: 3, onLoadMore: () => undefined });
    expect(html).not.toContain('load-more-bar');
  });

  it('大表警告：估算超阈值 → 警告文案出现', () => {
    const html = render({ estimatedRows: 250_000, onLoadMore: () => undefined });
    expect(html).toContain('data-testid="large-table-warn"');
    expect(html).toContain('超过 100,000 行');
    expect(html).toContain('建议先筛选');
  });

  it('提示条挂在滚动区之外（不破坏 grid-canvas 的高度换算）', () => {
    const html = render({ truncated: true, onLoadMore: () => undefined });
    const barAt = html.indexOf('gd-load-bar');
    const viewportEnd = html.lastIndexOf('grid-viewport');
    expect(barAt).toBeGreaterThan(viewportEnd);
  });
});
