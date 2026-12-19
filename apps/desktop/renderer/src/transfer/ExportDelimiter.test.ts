import { readFileSync } from 'node:fs';
import { isValidElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { Backend } from '../backend';
import { ExportModal } from './ExportModal';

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
  onClick?: () => void; onChange?: (event: { target: { value: string } }) => void;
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
