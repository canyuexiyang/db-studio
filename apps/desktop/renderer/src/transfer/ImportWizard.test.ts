import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { renderImportNextButton, renderImportSqlPreview } from './ImportWizard';

function nextButton(mappedCount: number, reparsing = false, step: 2 | 3 = 2, allInvalid = false) {
  return renderToStaticMarkup(renderImportNextButton(step, mappedCount, reparsing, allInvalid, () => undefined));
}

describe('导入向导 SQL 预览', () => {
  it('换行由未选中的原生复选框控制，长串、空格和硬换行原样放入代码块', () => {
    const sql = 'INSERT INTO t VALUES (  1,  2  );\n  SELECT ' + 'a'.repeat(3005) + '  ;';
    const preview = renderToStaticMarkup(renderImportSqlPreview(51, sql));
    expect(preview).toContain('data-testid="import-sql-preview"');
    expect(preview).toContain('预览前 20 行');
    expect(preview).toMatch(/<label><input type="checkbox"\s*\/>换行<\/label>/);
    expect(preview).not.toContain('checked');
    expect(preview).toContain('<pre class="import-sql">' + sql + '</pre>');
  });

  it('默认保留横向滚动，仅显式开启时对本区域的长词断行，两种状态均可纵向滚动', () => {
    const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
    const base = css.match(/^pre\.import-sql\s*\{([^}]*)\}/m)?.[1];
    expect(base).toMatch(/white-space:\s*pre;/);
    expect(base).toMatch(/max-height:\s*240px;/);
    expect(base).toMatch(/overflow:\s*auto;/);
    const wrapped = css.match(/^\.import-sql-note:has\(input:checked\)\s*\+\s*pre\.import-sql\s*\{([^}]*)\}/m)?.[1];
    expect(wrapped).toMatch(/white-space:\s*pre-wrap;/);
    expect(wrapped).toMatch(/word-break:\s*normal;/);
    expect(wrapped).toMatch(/overflow-wrap:\s*anywhere;/);
    expect(wrapped).not.toMatch(/(?:max-height|overflow|user-select):/);
  });
});

describe('导入向导的下一步', () => {
  it('全部跳过时说明需要映射列，选回任一列后清除禁用态和原因', () => {
    const disabled = nextButton(0);
    expect(disabled).toContain('data-testid="import-next-3"');
    expect(disabled).toContain('disabled=""');
    expect(disabled).toMatch(/title="[^"]*至少[^"]*列[^"]*"/);
    const restored = nextButton(1);
    expect(restored).not.toContain('disabled');
    expect(restored).not.toContain('title=');
  });

  it.each([0, 1])('重新解析时优先解释等待原因，当前已映射 %i 列', (count) => {
    const pending = nextButton(count, true);
    expect(pending).toContain('disabled=""');
    expect(pending).toMatch(/title="[^"]*解析[^"]*"/);
    expect(pending).not.toContain('至少');
  });

  it('预览步骤仅全部校验失败时禁用，正常时可继续', () => {
    const disabled = nextButton(1, false, 3, true);
    expect(disabled).toContain('data-testid="import-next-4"');
    expect(disabled).toContain('disabled=""');
    expect(disabled).toMatch(/title="[^"]*校验[^"]*"/);
    const valid = nextButton(1, false, 3);
    expect(valid).not.toContain('disabled');
    expect(valid).not.toContain('title=');
  });

  it('禁用样式限定在导入弹窗底部，悬停可查看说明', () => {
    const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
    const block = css.match(/\.import-modal\s*>\s*footer button:disabled\s*\{([^}]*)\}/)?.[1];
    expect(block).toMatch(/opacity:\s*0\.42;/);
    expect(block).toMatch(/cursor:\s*default;/);
    expect(block).not.toContain('pointer-events: none');
  });
});
