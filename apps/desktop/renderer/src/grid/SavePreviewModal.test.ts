import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildMutationPlan } from '@dbstudio/core-mutation';
import { SavePreviewModal, type SavePreviewModalProps } from './SavePreviewModal';

const update = {
  sql: 'UPDATE orders SET note = $1 WHERE id = $2', params: ['new', 7], paramTypes: ['text', 'integer'],
  summary: { kind: 'update' as const, target: 'orders', locateText: 'id = 7',
    changes: [{ column: 'note', oldText: 'old', newText: 'new' }] },
};
const rejected = [{ row: 1, column: 'payload', reason: 'JSON 无效' }];

function render(patch: Partial<SavePreviewModalProps> = {}) {
  const html = renderToStaticMarkup(createElement(SavePreviewModal, {
    statements: [], rejected: [], postgres: true, onCancel() {}, onConfirm() {}, ...patch,
  }));
  const header = html.match(/<header>(.*?)<\/header>/)?.[1];
  const confirm = html.match(/<button[^>]*data-testid="preview-confirm"[^>]*>[^<]*<\/button>/)?.[0] ?? '';
  return { html, header, confirm };
}

describe('保存预演的拒绝、无改动和可提交状态', () => {
  it('MySQL 同批删除有一行唯一键为 NULL 时，说明问题行并阻止提交其余行', () => {
    const plan = buildMutationPlan('db', {
      name: 'orders', kind: 'table', comment: null, engine: null, collation: null, estimatedRows: 2,
      columns: [{ name: 'code', dataType: 'int', isUnique: true, isPrimaryKey: false, nullable: true,
        defaultValue: null, comment: null, autoIncrement: false, collation: null, charset: null }],
    }, { deletes: [
      { rowId: '0', locate: 'unique', locateValues: [null] },
      { rowId: '1', locate: 'unique', locateValues: [7] },
    ] });
    const { html, header, confirm } = render({
      postgres: false, statements: plan.statements,
      rejected: plan.rejected.map(r => ({ ...r, row: Number(r.rowId) })),
    });
    expect(header).toContain('1 条语句仅供核对');
    expect(html).toMatch(/第 1 行 · \* —— [^<]*唯一键[^<]*NULL/);
    expect(html).toContain('本批改动不会提交');
    expect(html).not.toContain('IS NULL');
    expect(confirm).toContain('disabled=""');
  });

  it('只有拒绝项时给出具体原因，保留取消，不误报没有改动或将执行零条语句', () => {
    const { html, header, confirm } = render({ rejected });
    expect(header).toContain('1 处被拒绝');
    expect(html).toContain('第 2 行 · payload');
    expect(html).toContain('JSON 无效');
    expect(html).toContain('本批改动不会提交');
    expect(html).not.toMatch(/没有需要提交|执行|0 条语句|preview-sql|change-summary/);
    expect(html).toContain('<button>取消</button>');
    expect(confirm).toContain('disabled=""');
    expect(confirm).toMatch(/title="[^"]*修正/);
    expect(confirm).toContain('请先修正改动');
  });

  it('混合批次完整保留实际可核对的 SQL、绑定和摘要，拒绝整批提交', () => {
    const { html, header, confirm } = render({ statements: [update], rejected });
    expect(header).toContain('1 处被拒绝');
    expect(header).toContain('1 条语句仅供核对');
    expect(header).not.toContain('执行');
    expect(html).toContain('data-testid="change-summary"');
    expect(html).toContain('data-old="old" data-new="new"');
    expect(html).toContain(update.sql);
    expect(html).toContain('$1 · text &quot;new&quot;');
    expect(html).toContain('$2 · integer 7');
    expect(html).toContain('JSON 无效');
    expect(confirm).toContain('disabled=""');
    expect(confirm).toMatch(/title="[^"]*修正/);
  });

  it('只有真正无改动时显示空状态，修正后的预演恢复确认', () => {
    const empty = render();
    expect(empty.html).toContain('没有需要提交的改动');
    expect(empty.html).not.toContain('被拒绝');
    expect(empty.confirm).toContain('disabled=""');
    expect(empty.confirm).toMatch(/title="[^"]*改动/);
    const ready = render({ statements: [update] });
    expect(ready.header).toBe('即将执行 1 条语句');
    expect(ready.html).toContain(update.sql);
    expect(ready.html).not.toMatch(/没有需要提交|被拒绝/);
    expect(ready.confirm).toContain('确认执行');
    expect(ready.confirm).not.toMatch(/disabled|title=/);
  });

  it('生产保护与提交中保护仍有效，禁用控件有说明', () => {
    const danger = render({ requireText: 'orders', postgres: false, statements: [{ sql: 'DELETE FROM orders WHERE id = ?', params: [7] }] });
    expect(danger.html).toContain('data-testid="preview-gate-warning"');
    expect(danger.html).toContain('data-testid="preview-gate-input"');
    expect(danger.html).toContain('DELETE FROM orders WHERE id = 7;');
    expect(danger.confirm).toContain('danger-primary');
    expect(danger.confirm).toContain('disabled=""');
    expect(danger.confirm).toMatch(/title="[^"]*表名/);
    const busy = render({ statements: [update], submitting: true });
    expect(busy.html.match(/<button[^>]*disabled=""[^>]*>/g)).toHaveLength(2);
    expect(busy.confirm).toContain('正在提交');
    expect(busy.confirm).toMatch(/title="[^"]*提交/);
  });

  it('保存弹窗的禁用按钮在两种主题下均淡化，保留鼠标悬停说明', () => {
    const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
    expect(render({ rejected }).html).toContain('class="modal save-preview-modal"');
    const style = css.match(/\.save-preview-modal\s*>\s*footer button:disabled\s*\{([^}]*)\}/)?.[1];
    expect(style).toMatch(/opacity:\s*0\.42;/);
    expect(style).toMatch(/cursor:\s*default;/);
    expect(style).not.toContain('pointer-events: none');
  });
});
