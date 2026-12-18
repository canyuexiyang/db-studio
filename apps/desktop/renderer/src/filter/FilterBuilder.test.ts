import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildWhere, type FilterModel } from '@dbstudio/core-filter';
import { appendFilterGroups, buildInGroups, planInValues, splitInInput } from '../grid/filterBarModel';
import { FilterBuilder, setGroupLogic } from './FilterBuilder';

function quickFilter(negated = false) {
  const plan = planInValues(splitInInput('paid,NULL'));
  return appendFilterGroups(null, buildInGroups('status', plan, negated).groups);
}

function render(model: FilterModel) {
  const html = renderToStaticMarkup(createElement(FilterBuilder, { model, columns: [], onChange: () => {} }));
  const selected = [...html.matchAll(/<button[^>]+class="on" aria-pressed="true"[^>]*>(AND|OR)<\/button>/g)];
  return { html, selected: selected.map((match) => match[1]) };
}

describe('完整筛选器的组内连接方式', () => {
  it.each([[false, 'OR'], [true, 'AND']] as const)('列头快筛排除为 %s 时，行内与组内都显示 %s', (negated, logic) => {
    const model = quickFilter(negated);
    const before = structuredClone(model);
    const { html, selected } = render(model);
    expect(selected).toEqual([logic, logic]);
    expect(html).toContain(` ${logic} `);
    expect(model).toEqual(before);
  });

  it('忽略第一条的连接符，第二条覆盖组默认值时同步组头', () => {
    const model = quickFilter();
    model.groups[0].conditions[0].logic = 'OR';
    model.groups[0].conditions[1].logic = 'AND';
    expect(render(model).selected).toEqual(['AND', 'AND']);
  });

  it('混合连接方式时组头明确标记，两个组内按钮都不选中', () => {
    const model = quickFilter();
    model.groups[0].conditions.push({ id: 'third', logic: 'AND', column: 'id', operator: 'eq', value: '3' });
    const { html, selected } = render(model);
    expect(selected).toEqual(['OR', 'AND']);
    expect(html).toContain('混合');
    expect(buildWhere(model).sql).toContain(' OR `status` IS NULL AND `id` = ?');
  });

  it('组内按钮统一覆盖各行，保留组间关系、停用状态、参数和原草稿', () => {
    const model = appendFilterGroups(quickFilter(), [{
      join: 'OR', logic: 'AND', conditions: [
        { column: 'id', operator: 'eq', value: '1' },
        { column: 'id', operator: 'eq', value: '2', logic: 'AND', enabled: false },
        { column: 'id', operator: 'eq', value: '3', logic: 'AND' },
      ],
    }]);
    const before = structuredClone(model);
    const next = setGroupLogic(model, model.groups[1].id, 'OR');
    expect(model).toEqual(before);
    expect(next.groups[0]).toBe(model.groups[0]);
    expect(next.groups[1].join).toBe('OR');
    expect(next.groups[1].conditions[1].enabled).toBe(false);
    expect(render(next).selected).toEqual(['OR', 'OR', 'OR', 'OR', 'OR', 'OR']);
    expect(buildWhere(next)).toMatchObject({ params: ['paid', '1', '3'], sql: expect.stringContaining(' OR (`id` = ? OR `id` = ?)') });
  });
});
