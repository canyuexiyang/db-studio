import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildWhere, parseListInput, type FilterCondition, type FilterModel } from '@dbstudio/core-filter';
import { appendFilterGroups, buildInGroups, planInValues, splitInInput } from '../grid/filterBarModel';
import type { ColumnMeta } from '@dbstudio/core-schema-cache';
import { FilterBuilder, listInputValue, setGroupLogic } from './FilterBuilder';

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

describe('完整筛选器自由输入 IN 清单', () => {
  const pgColumn: ColumnMeta = {
    name: 'note', dataType: 'text', nullable: true, defaultValue: null, comment: null, isPrimaryKey: false,
    isUnique: false, autoIncrement: false, charset: null, collation: null,
    postgres: { oid: 25, typeKind: 'b', attributeNumber: 1, generated: false, insertable: true, updatable: true },
  };
  const condition: FilterCondition = { id: 'c1', column: 'note', operator: 'in' };

  function edit(text: string, initial = condition) {
    const values = parseListInput(text);
    const cond = { ...initial, values };
    const draft = { text, values, column: cond.column, operator: cond.operator };
    return { cond, draft, displayed: listInputValue(cond, draft) };
  }

  it.each(['in', 'notIn'] as const)('%s 逐字输入保留原文，MySQL 和 PostgreSQL 都得到三个绑定值', (operator) => {
    const text = "One, O'Reilly, Two";
    let next = edit('', { ...condition, operator });
    for (const key of text) next = edit(next.displayed + key, next.cond);
    const model = { groups: [{ id: 'g', logic: 'AND', conditions: [next.cond] }] } satisfies FilterModel;
    expect(next.displayed).toBe(text);
    const params = ['One', "O'Reilly", 'Two'];
    const op = operator === 'in' ? 'IN' : 'NOT IN';
    expect(buildWhere(model)).toMatchObject({ sql: '`note` ' + op + ' (?, ?, ?)', params });
    expect(buildWhere(model, { dialect: 'postgresql', columns: [pgColumn] }))
      .toMatchObject({ sql: '"note" ' + op + ' ($1, $2, $3)', params });
  });

  it('中间插入、删除、多余分隔符不改写光标附近的文字，规范化只影响模型', () => {
    const original = edit('ab, c');
    const split = edit(original.displayed.slice(0, 1) + ', ' + original.displayed.slice(1));
    expect(split.displayed).toBe('a, b, c');
    expect(split.cond.values).toEqual(['a', 'b', 'c']);
    const removed = edit(split.displayed.replace('b', ''));
    expect(removed.displayed).toBe('a, , c');
    expect(removed.cond.values).toEqual(['a', 'c']);
    const repeated = edit('a,, a , ,');
    expect(repeated.cond.values).toEqual(['a', 'a']);
    expect(repeated.displayed).toBe('a,, a , ,');
    expect(edit(' , , ').cond.values).toEqual([]);
    expect(edit('').displayed).toBe('');
  });

  it('切列、换运算符、清空或以同一条件 ID 恢复模型时丢弃旧输入', () => {
    const { cond, draft, displayed } = edit('a, b, ');
    expect(displayed).toBe('a, b, ');
    expect(listInputValue({ ...cond, column: 'memo' }, draft)).toBe('a,b');
    expect(listInputValue({ ...cond, operator: 'notIn' }, draft)).toBe('a,b');
    expect(listInputValue(condition, draft)).toBe('');
    expect(listInputValue(structuredClone(cond), draft)).toBe('a,b');
    expect(listInputValue({ ...cond, values: ['新', '值'] }, draft)).toBe('新,值');
    expect(listInputValue(cond)).toBe('a,b');
  });

  it('有枚举选项的列仍使用多选框', () => {
    const model: FilterModel = { groups: [{ id: 'g', logic: 'AND', conditions: [{ ...condition, values: ['b'] }] }] };
    const columns = [{ ...pgColumn, postgres: undefined, dataType: "enum('a','b')" }];
    const html = renderToStaticMarkup(createElement(FilterBuilder, { model, columns, onChange: () => {} }));
    expect(html).toContain('fb-multi');
    expect(html).toContain('<option value="b" selected="">b</option>');
    expect(html).not.toContain('逗号分隔');
  });
});
