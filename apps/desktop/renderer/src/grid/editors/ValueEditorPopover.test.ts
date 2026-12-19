/**
 * T25/T36 值编辑浮层的结构单测。
 *
 * 同 grid 目录其它组件：没有 jsdom，用 renderToStaticMarkup 断言**看得见的**
 * 控件状态。这里只守一条此前缺的链路：ENUM 列的浮层提交必须经过
 * `validateEnumValue` —— 非法定义值到达「好」按钮时它必须是 disabled 且
 * 原因可见（验收口径「不合法枚举不写入」；此前校验函数在生产代码零调用）。
 *
 * 交互（⌘Enter 提交、点外面关闭）跑不到 —— 那些路径上 enumError 同样由
 * commitText 内部第二道防线拦截，逻辑在组件里没法离线证伪，这里不断言。
 */

import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect } from 'vitest';
import { ValueEditorPopover, type ValueEditorPopoverProps } from './ValueEditorPopover';
import { EnumCellEditor } from './EnumCellEditor';
import { resolveColumnTypeInfo, type MenuItemState } from './valueEditorModel';

const OK: MenuItemState = { enabled: true, reason: '' };

function props(patch: Partial<ValueEditorPopoverProps>): ValueEditorPopoverProps {
  return {
    column: 'status',
    dataType: "enum('paid','unpaid','refunded')",
    info: resolveColumnTypeInfo({ dataType: "enum('paid','unpaid','refunded')" }),
    initialValue: 'paid',
    isInsertRow: false,
    emptyState: { enabled: false, reason: '列类型不接受空串' },
    canSetNull: true,
    useDefaultState: OK,
    useDefaultHint: '已有行：UPDATE … SET `status` = DEFAULT',
    originalValue: 'paid',
    onCommit: () => undefined,
    onDiscard: () => undefined,
    onClose: () => undefined,
    anchor: { x: 10, y: 20 },
    ...patch,
  };
}

function render(patch: Partial<ValueEditorPopoverProps>): string {
  return unescape(renderToStaticMarkup(h(ValueEditorPopover, props(patch))));
}

function unescape(s: string): string {
  return s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

/** 取某个 testid 的开标签（禁用态 / title 都在属性里） */
function tag(html: string, testid: string): string {
  const i = html.indexOf(`data-testid="${testid}"`);
  if (i < 0) return '';
  const start = html.lastIndexOf('<button', i);
  const end = html.indexOf('>', i);
  return start < 0 || end < 0 ? '' : html.slice(start, end + 1);
}

describe('T25 浮层：ENUM 非法定义值不许经「好」写入', () => {
  it('PG 模式限定类型名仍渲染枚举下拉，文字 NULL 和空串是合法成员，拒绝列表外值', () => {
    const dataType = 'billing."Pay State"';
    const info = resolveColumnTypeInfo({ dataType, postgres: { typeKind: 'e', enumValues: ['new', '', 'NULL'] } });
    const base = { dataType, info, nullable: false };
    const html = render({ ...base, initialValue: 'NULL' });
    expect(html).toContain('data-testid="ce-enum-select"');
    expect(html).toMatch(/<option[^>]*value="v:2"[^>]*selected/);
    expect(html).toMatch(/<option[^>]*value="x:null"[^>]*disabled[^>]*NOT NULL/);
    expect(tag(html, 'ce-value-editor-ok')).not.toContain('disabled');
    expect(tag(render({ ...base, initialValue: '' }), 'ce-value-editor-ok')).not.toContain('disabled');
    expect(tag(render({ ...base, initialValue: 'bad' }), 'ce-value-editor-ok')).toContain('不是本列定义的枚举值');
  });

  it('已有表达式切回下拉只显示占位，不隐式选中 SQL NULL、空串或文字 NULL', () => {
    const html = renderToStaticMarkup(h(EnumCellEditor, {
      values: ['', 'NULL', 'paid'], value: undefined, nullable: true, autoFocus: true, onChange: () => {},
    }));
    expect(html).toContain('autofocus=""');
    expect(html).toMatch(/<option value="" disabled="" selected="">选择取值…<\/option>/);
    expect(html.match(/selected=""/g)).toHaveLength(1);
  });

  it('非空 ENUM 浮层同时禁用 NULL 选项和按钮，已有合法成员可提交', () => {
    const html = render({ nullable: false });
    expect(html).toMatch(/<option[^>]*value="x:null"[^>]*disabled[^>]*NOT NULL/);
    expect(tag(html, 'ce-btn-null')).toContain('disabled');
    expect(tag(html, 'ce-btn-null')).toContain('NOT NULL');
    expect(tag(html, 'ce-value-editor-ok')).not.toContain('disabled');
    const missing = render({ nullable: false, initialValue: null });
    expect(tag(missing, 'ce-value-editor-ok')).toContain('disabled');
    expect(tag(missing, 'ce-value-editor-ok')).toContain('NOT NULL');
  });

  it('未知或允许为空时，仍可选择并确认 SQL NULL', () => {
    for (const nullable of [true, null, undefined]) {
      const html = render({ nullable, initialValue: null });
      expect(html).toMatch(/<option[^>]*value="x:null"[^>]*selected/);
      expect(tag(html, 'ce-btn-null')).not.toContain('disabled');
      expect(tag(html, 'ce-value-editor-ok')).not.toContain('disabled');
    }
  });

  it('外部 change 不能提交禁用或不存在的选项，保留文字标记与空串成员的真实值', () => {
    const values = ['paid', '', 'NULL', 'null', 'x:null', 'v:3'];
    for (const nullable of [false, true, null, undefined]) {
      const changes: (string | null)[] = [];
      const editor = EnumCellEditor({ values, value: 'paid', nullable, onChange: v => changes.push(v) });
      const select = editor.props as { onChange: (e: { target: { value: string } }) => void };
      for (const value of ['x:null', '', 'v:99', 'v:01', 'v:0', 'v:1', 'v:2', 'v:3', 'v:4', 'v:5']) {
        select.onChange({ target: { value } });
      }
      expect(changes).toEqual(nullable === false ? values : [null, ...values]);
    }
  });

  it('当前值是定义值 → 「好」可点（对照，防一刀切禁用）', () => {
    const html = render({ initialValue: 'paid' });
    expect(tag(html, 'ce-value-editor-ok')).not.toContain('disabled');
  });

  it('初始值非法（数据比 schema 新）→ 「好」disabled 且 title 给原因', () => {
    const html = render({ initialValue: 'shipped' });
    expect(tag(html, 'ce-value-editor-ok')).toContain('disabled');
    expect(tag(html, 'ce-value-editor-ok')).toContain('不是本列定义的枚举值');
  });

  it('非法值时错误原因常驻可见（role=alert，不是只在 title 里）', () => {
    const html = render({ initialValue: 'shipped' });
    expect(html).toContain('data-testid="ce-value-editor-error"');
    expect(html).toContain('不是本列定义的枚举值');
  });

  it('当前值是 NULL → 不被枚举校验拦（「设为 NULL」是显式动作，走独立按钮）', () => {
    const html = render({ initialValue: null });
    expect(tag(html, 'ce-value-editor-ok')).not.toContain('disabled');
    expect(html).not.toContain('data-testid="ce-value-editor-error"');
  });
});
