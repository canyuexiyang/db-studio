import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { buildWhere, parseListInput, type FilterCondition, type FilterModel } from '@dbstudio/core-filter';
import { appendFilterGroups, buildInGroups, planColumnQuickFilter, planInValues, splitInInput } from '../grid/filterBarModel';
import type { ColumnMeta } from '@dbstudio/core-schema-cache';
import {
  copyWherePreview, editFilterCondition, editLineInput, FilterBuilder, filterFocusTarget, lineInputValue, listInputValue,
  previewForBuilder, setGroupLogic,
} from './FilterBuilder';
import { DataNavigation } from '../workspace/dataNavigation';
import { openTableSqlPreview } from './preview';

function quickFilter(negated = false) {
  const plan = planInValues(splitInInput('paid,NULL'));
  return appendFilterGroups(null, buildInGroups('status', plan, negated).groups);
}

function render(model: FilterModel) {
  const html = renderToStaticMarkup(createElement(FilterBuilder, { model, columns: [], onChange: () => {} }));
  const selected = [...html.matchAll(/<button[^>]+class="on" aria-pressed="true"[^>]*>(AND|OR)<\/button>/g)];
  return { html, selected: selected.map((match) => match[1]) };
}

describe('条件条重新编辑的焦点', () => {
  const model = quickFilter();
  const [first, second] = model.groups[0].conditions;
  const special = '条件"] #x';
  model.groups.push({ id: 'g2', logic: 'AND', conditions: [
    { id: special, column: 'id', operator: 'between', value: '1', value2: '2' },
    { id: 'same-col', column: 'id', operator: 'eq', value: '1' },
    { id: 'draft', column: 'id', operator: 'eq' },
    { id: 'off', column: 'id', operator: 'isNotNull', enabled: false },
    { id: 'not-null', column: 'id', operator: 'isNotNull' },
  ] });

  it('按标识查找，不按同列名或条件顺序猜测，区间首值、清单和枚举都聚焦值区', () => {
    for (const id of [first.id, special, 'same-col']) {
      expect(filterFocusTarget(model, id)).toEqual({ id, selector: '.fb-value input, .fb-value select' });
    }
    for (const id of [second.id, 'not-null']) {
      expect(filterFocusTarget(model, id)).toEqual({ id, selector: 'select.fb-op' });
    }
  });

  it('整组打开、已删除、未填完或停用条件不抢焦点', () => {
    for (const id of [undefined, 'removed', 'draft', 'off']) expect(filterFocusTarget(model, id)).toBeNull();
  });
});

describe('完整筛选器的组内连接方式', () => {
  it('跨组快筛清楚标出整体连接范围，手工组仍使用默认优先级，历史可完整恢复', () => {
    const base = appendFilterGroups(null, [
      { conditions: [{ column: 'status', operator: 'eq', value: 'new' }] },
      { join: 'OR', conditions: [{ column: 'status', operator: 'eq', value: 'paid' }] },
    ]);
    const draft = planColumnQuickFilter(base, 'status', 'notIn', 'test,NULL').build('draft')!;
    const { html, selected } = render(draft);
    expect(selected).toEqual(['OR', 'AND', 'AND', 'AND']);
    expect(html).toContain('与上一组的连接方式');
    expect(html).toContain('与前面整体的连接方式');
    expect(html).toContain('条件组 3 · 连接前面整体');
    const history = new DataNavigation();
    history.record({ id: 't', filter: draft, sorts: [] });
    history.record({ id: 't', filter: base, sorts: [] });
    expect(history.restore(history.target(-1)!)).toBe(true);
    const expected = "WHERE (`status` = 'new' OR `status` = 'paid') AND (`status` NOT IN ('test') AND `status` IS NOT NULL)";
    expect(history.current.filterLabel).toBe(expected);
    expect(history.filters('t')[1].label).toBe(expected);
    expect(buildWhere(history.current.filter!).preview).toBe(expected);
  });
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

const pgColumn: ColumnMeta = {
  name: 'note', dataType: 'text', nullable: true, defaultValue: null, comment: null, isPrimaryKey: false,
  isUnique: false, autoIncrement: false, charset: null, collation: null,
  postgres: { oid: 25, typeKind: 'b', attributeNumber: 1, generated: false, insertable: true, updatable: true },
};

describe('完整筛选器复制 WHERE 预览', () => {
  const model: FilterModel = { groups: [{ id: 'g', logic: 'AND', conditions: [
    { id: 'c', column: 'note', operator: 'eq', value: "O'Brien" },
  ] }] };
  const props = { model, columns: [{ ...pgColumn, postgres: undefined }], onChange: vi.fn() };
  const ordinary = openTableSqlPreview(model);
  const portable = openTableSqlPreview(model, undefined, true);
  const pg = openTableSqlPreview(model, [pgColumn]);

  it('普通表默认可读且未勾选，视图和 PostgreSQL 不显示 UNION 选项', () => {
    const regular = renderToStaticMarkup(createElement(FilterBuilder, props));
    expect(regular).toMatch(/data-testid="fb-preview-union"[^>]*\/>/);
    expect(regular.match(/<input [^>]*data-testid="fb-preview-union"[^>]*>/)?.[0]).not.toContain('checked');
    expect(regular).toContain('用于 UNION（仅预览和复制）');
    expect(regular).toContain('O&#x27;&#x27;Brien');
    const view = renderToStaticMarkup(createElement(FilterBuilder, { ...props, mysqlView: true }));
    const postgres = renderToStaticMarkup(createElement(FilterBuilder, { ...props, schema: 'public', columns: [pgColumn] }));
    expect(view).toContain('CHAR(1327972978,6907246 USING utf8mb4)');
    expect(postgres).toContain('WHERE &quot;note&quot;');
    for (const html of [view, postgres]) expect(html).not.toContain('fb-preview-union');
    for (const html of [regular, view, postgres]) {
      expect(html).toMatch(/<button type="button"[^>]*data-testid="fb-copy-where"[^>]*>复制 WHERE<\/button>/);
      expect(html.match(/<button [^>]*data-testid="fb-copy-where"[^>]*>/)?.[0]).not.toContain('disabled');
    }
    expect(props.onChange).not.toHaveBeenCalled();
  });

  it('切换只改变显示用的文本，传入的原编译结果、参数与草稿保持不变', () => {
    const draft = structuredClone(model);
    const input = { ...props, preview: ordinary };
    expect(previewForBuilder(input, false)).toBe(ordinary);
    expect(previewForBuilder(input, true)).toStrictEqual({
      ...ordinary, label: 'WHERE `note` = CHAR(1327972978,6907246 USING utf8mb4)',
    });
    expect(previewForBuilder(input, false)).toBe(ordinary);
    expect(previewForBuilder({ ...props, mysqlView: true, preview: portable }, true)).toBe(portable);
    expect(previewForBuilder({ ...props, schema: 'public', columns: [pgColumn], preview: pg }, true)).toBe(pg);
    expect(ordinary).toStrictEqual({ where: '`note` = ?', params: ["O'Brien"], label: "WHERE `note` = 'O''Brien'" });
    expect(model).toStrictEqual(draft);
  });

  it('无条件、未填、停用、编码错误时禁用并说明原因，不触碰剪贴板', async () => {
    const writeText = vi.fn();
    const condition = model.groups[0].conditions[0];
    for (const conditions of [[], [{ ...condition, enabled: false }], [{ ...condition, value: undefined }],
      [{ ...condition, value: 'private\ud800' }]]) {
      const draft = { groups: [{ ...model.groups[0], conditions }] };
      const html = renderToStaticMarkup(createElement(FilterBuilder, { ...props, model: draft }));
      const button = html.match(/<button [^>]*data-testid="fb-copy-where"[^>]*>/)?.[0];
      expect(button).toContain('disabled');
      expect(button).toMatch(/title="[^"]*有效条件|title="[^"]*无效/);
      await copyWherePreview(openTableSqlPreview(draft), () => ({ writeText }));
    }
    expect(writeText).not.toHaveBeenCalled();
  });

  it('逐字复制当前预览全文，写入完成前不宣告成功', async () => {
    const long = appendFilterGroups(null, [{ conditions: [{ column: 'note', operator: 'eq', value: '😀'.repeat(8000) }] }]);
    for (const preview of [ordinary, portable, pg, openTableSqlPreview(long)]) {
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      const writeText = vi.fn(() => pending);
      const notice = vi.fn();
      const result = copyWherePreview(preview, () => ({ writeText })).then(notice);
      expect(writeText.mock.calls).toEqual([[preview.label]]);
      await Promise.resolve();
      expect(notice).not.toHaveBeenCalled();
      release();
      await result;
      expect(notice.mock.calls).toEqual([['已复制 WHERE']]);
    }
  });

  it('权限拒绝或接口不可用均不泄露预览和底层异常', async () => {
    const denied = () => { throw new Error('private ' + ordinary.label); };
    for (const target of [() => undefined, denied, () => ({ writeText: async () => denied() })]) {
      const message = await copyWherePreview(ordinary, target);
      expect(message).toMatch(/复制失败.*剪贴板.*手动/);
      expect(message).not.toMatch(/private|Brien|note/);
    }
  });
});

describe('完整筛选器单值与区间的换行', () => {
  const raw = 'A\r\nB\nC\rD\\n';
  const shown = 'A\\r\\nB\\nC\\rD\\\\n';
  const path = 'C:\\new\\report\\';
  const model = (value: string, value2?: string) => appendFilterGroups(null, [{
    conditions: [{ column: 'note', operator: value2 === undefined ? 'eq' : 'between', value, value2 }],
  }]);

  it('单行框内不出现真实 CR 或 LF，只有含换行的值展示转义说明', () => {
    const html = render(model(raw)).html;
    expect(html).toContain('value="' + shown + '"');
    expect(html).toContain('\\r 回车，\\n 换行，\\\\ 反斜杠');
    expect(html).not.toContain(raw);
    const plain = render(model(path)).html;
    expect(plain).toContain('value="' + path + '"');
    expect(plain).not.toContain('反斜杠');
  });

  it.each([[raw, path, '起始值'], [path, raw, '结束值'], [raw, raw, '起始值和结束值']])(
    '区间 %j 到 %j 仅对%s启用转义', (from, to, scope) => {
      const draft = model(from, to);
      const html = render(draft).html;
      expect([...html.matchAll(/<input class="fb-input"[^>]*value="([^"]*)"/g)].map(m => m[1]))
        .toEqual([from, to].map(value => value === raw ? shown : path));
      expect(html).toContain(scope + '使用转义输入');
      expect(buildWhere(draft).params).toEqual([from, to]);
      expect(buildWhere(draft, { dialect: 'postgresql', columns: [pgColumn] }).params).toEqual([from, to]);
    },
  );

  it('转义输入清空再逐字重填，保留未写完的反斜杠、字面量和未识别的转义', () => {
    for (const [text, expected] of [
      [shown, raw], ['\\r\\n', '\r\n'], ['\\\\n', '\\n'], ['\\q\\r尾\\', '\\q\r尾\\'], ['abc', 'abc'],
    ]) {
      let edit = editLineInput('');
      expect(lineInputValue(edit.value, edit)).toEqual({ text: '', escaped: true });
      for (const char of text) {
        const next = edit.text + char;
        edit = editLineInput(next);
        expect(lineInputValue(edit.value, edit)).toEqual({ text: next, escaped: true });
      }
      expect(edit.value).toBe(expected);
      expect(lineInputValue(path, edit)).toEqual({ text: path, escaped: false });
      expect(lineInputValue(edit.value).escaped).toBe(/[\r\n]/.test(expected));
    }
  });

  it.each([false, true])('快筛转草稿追加文字后仍能从历史回读，PostgreSQL=%s', postgres => {
    const before = planColumnQuickFilter(null, 'note', 'eq', raw, postgres).build('draft')!;
    const text = lineInputValue(before.groups[0].conditions[0].value).text;
    expect(text).toBe(shown);
    const after = structuredClone(before);
    after.groups[0].conditions[0].value = editLineInput(text + 'z').value;
    const columns = postgres ? [pgColumn] : undefined;
    expect(openTableSqlPreview(after, columns).params).toEqual([raw + 'z']);
    const history = new DataNavigation();
    history.record({ id: 'tab', sorts: [], filter: before }, columns);
    history.record({ id: 'tab', sorts: [], filter: after }, columns);
    expect(history.restore(history.target(-1)!)).toBe(true);
    expect(openTableSqlPreview(history.current.filter!, columns).params).toEqual([raw]);
    expect(render(history.current.filter!).html).toContain('value="' + shown + '"');
  });
});

describe('完整筛选器自由输入 IN 清单', () => {
  const condition: FilterCondition = { id: 'c1', column: 'note', operator: 'in' };

  it.each([false, true])('完整筛选草稿在错误时隐藏预览与参数，停用或修订可恢复，PostgreSQL=%s', postgres => {
    const columns = [postgres ? pgColumn : { ...pgColumn, postgres: undefined }];
    const invalid = postgres ? '@"私密\\u0000内容"' : '@"私密\\ud809内容"';
    const item = { ...condition, values: parseListInput('正常,' + invalid), enabled: true };
    const model: FilterModel = { groups: [{ id: 'g', logic: 'AND', conditions: [item] }] };
    const preview = () => openTableSqlPreview(model, postgres ? columns : undefined);
    const html = () => renderToStaticMarkup(createElement(FilterBuilder, {
      model, columns, onChange() {}, schema: postgres ? 'public' : undefined,
    }));
    const error = postgres ? /PostgreSQL.*NUL/ : /Unicode/;
    expect(preview()).toEqual({ where: null, params: [], label: '', error: expect.stringMatching(error) });
    expect(preview().error).not.toMatch(/私密|内容|正常/);
    expect(html()).toContain('条件无效，无法应用');
    expect(html().match(/data-testid="fb-preview">([^<]*)</)?.[1]).toMatch(error);
    item.enabled = false;
    expect(preview()).toEqual({ where: null, params: [], label: '' });
    expect(html()).toContain('1 条已停用');
    item.enabled = true;
    expect(preview().error).toMatch(error);
    item.values = parseListInput('正常,@"x\\ufffd",😺');
    expect(preview().params).toEqual(['正常', 'x�', '😺']);
    expect(html()).toContain('1 条有效条件');
  });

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

  it('枚举多选显示空串并说明 NULL 是文字，按原文恢复选中项', () => {
    const columns = [{ ...pgColumn, postgres: undefined, dataType: "enum('NULL','a,b','')" }];
    const model: FilterModel = { groups: [{ id: 'g', logic: 'AND', conditions: [
      { ...condition, values: ['NULL', 'a,b', ''], exactValue: 'literal' },
    ] }] };
    const html = renderToStaticMarkup(createElement(FilterBuilder, { model, columns, onChange: () => {} }));
    expect(html).toContain('<option value="" selected="">空字符串</option>');
    expect(html).toContain('<option value="a,b" selected="">a,b</option>');
    expect(html).toContain('<option value="NULL" selected="">NULL</option>');
    expect(html).toContain('NULL 按文本传入');
    expect(html).not.toContain('转为 SQL NULL');
  });

  it('枚举选值切换包含与排除保持文字，切列、切换单值或手填清单时不沿用标记', () => {
    const columns = [{ ...pgColumn, postgres: undefined, dataType: "enum('NULL','text')" },
      { ...pgColumn, postgres: undefined, name: 'normal' }];
    const values = ['NULL', 'text'];
    let current = editFilterCondition(condition, { values }, columns);
    for (const operator of ['notIn', 'in', 'notIn'] as const) {
      current = editFilterCondition(current, { operator }, columns);
      expect(current).toMatchObject({ operator, values, exactValue: 'literal' });
      expect(buildWhere({ groups: [{ id: 'g', logic: 'AND', conditions: [current] }] }).params).toEqual(values);
    }
    expect(editFilterCondition(current, { operator: 'eq' }, columns).exactValue).toBeUndefined();
    const free = editFilterCondition(current, { column: 'normal' }, columns);
    expect(free.exactValue).toBeUndefined();
    expect(editFilterCondition(free, { values }, columns).exactValue).toBeUndefined();
    expect(editFilterCondition(condition, { values }, [pgColumn]).exactValue).toBeUndefined();
    expect(editFilterCondition(current, { values }, [{ ...columns[0], dataType: "enum('bad',)" }]).exactValue).toBeUndefined();
  });

  it('有枚举选项的列仍使用多选框', () => {
    const model: FilterModel = { groups: [{ id: 'g', logic: 'AND', conditions: [{ ...condition, values: ['b'] }] }] };
    const columns = [{ ...pgColumn, postgres: undefined, dataType: "enum('a','b')" }];
    const html = renderToStaticMarkup(createElement(FilterBuilder, { model, columns, onChange: () => {} }));
    expect(html).toContain('fb-multi');
    expect(html).toContain('<option value="b" selected="">b</option>');
    expect(html).not.toContain('逗号分隔');
  });

  it.each(['in', 'notIn'] as const)('%s 快筛空串转入完整筛选器后能追加、失焦并恢复历史', operator => {
    const plan = planInValues(splitInInput("'',public 示例"));
    const model = appendFilterGroups(null, buildInGroups('note', plan, operator === 'notIn').groups);
    const cond = model.groups[0].conditions[0];
    expect(listInputValue(cond)).toBe("'',public 示例");
    let changed = edit(listInputValue(cond), cond);
    for (const key of ',next, ') changed = edit(changed.displayed + key, changed.cond);
    expect(changed.displayed).toBe("'',public 示例,next, ");
    expect(listInputValue(changed.cond)).toBe("'',public 示例,next");
    const next: FilterModel = { groups: [{ id: 'g', logic: 'AND', conditions: [changed.cond] }] };
    const history = new DataNavigation();
    history.record({ id: 'pg', sorts: [], filter: model }, [pgColumn]);
    history.record({ id: 'pg', sorts: [], filter: next }, [pgColumn]);
    expect(history.restore(history.target(-1)!)).toBe(true);
    expect(listInputValue(history.current.filter!.groups[0].conditions[0], changed.draft)).toBe("'',public 示例");
    const restored = structuredClone(history.filters('pg')[0].model);
    expect(listInputValue(restored.groups[0].conditions[0], changed.draft)).toBe("'',public 示例,next");
    expect(buildWhere(restored, { dialect: 'postgresql', columns: [pgColumn] }).params).toEqual(['', 'public 示例', 'next']);
  });

  it.each(['in', 'notIn'] as const)('%s 手输空串和单引号原文可区分，方言继续各自处理 NULL', operator => {
    const { cond } = edit("'', O'Reilly, NULL, @\"''\", '',", { ...condition, operator });
    const model: FilterModel = { groups: [{ id: 'g', logic: 'AND', conditions: [cond] }] };
    const op = operator === 'in' ? 'IN' : 'NOT IN';
    expect(buildWhere(model)).toMatchObject({
      params: ['', "O'Reilly", null, "''", ''],
      preview: 'WHERE `note` ' + op + " ('', 'O''Reilly', NULL, '''''', '')",
    });
    expect(buildWhere(model, { dialect: 'postgresql', columns: [pgColumn] })).toMatchObject({
      params: ['', "O'Reilly", 'NULL', "''", ''],
      preview: 'WHERE "note" ' + op + " ('', 'O''Reilly', 'NULL', '''''', '')",
    });
  });
});

describe('完整筛选器输入提示与参数绑定一致', () => {
  const mysql = { ...pgColumn, postgres: undefined };
  function hints(column: ColumnMeta, operator: FilterCondition['operator'], exactValue?: FilterCondition['exactValue']) {
    const value = exactValue === 'hex' ? '00ff' : 'NULL';
    const condition = { id: 'c', column: column.name, operator, value, value2: value, values: [value], exactValue };
    const model: FilterModel = { groups: [{ id: 'g', logic: 'AND', conditions: [condition] }] };
    const columns = [{ ...column, comment: '买家备注' }];
    const html = renderToStaticMarkup(createElement(FilterBuilder, {
      model, columns, onChange: () => {}, schema: column.postgres ? 'public' : undefined,
    }));
    const inputs = html.match(/<input class="fb-input"[^>]*>/g) ?? [];
    expect(inputs).toHaveLength(operator === 'between' ? 2 : 1);
    for (const input of inputs) {
      expect(input).toContain('买家备注');
      expect(input).toContain('为空');
      expect(input).toContain('不为空');
      expect(input).not.toContain('表示真 NULL');
    }
    const { params } = buildWhere(model, column.postgres ? { dialect: 'postgresql', columns } : undefined);
    return { inputs, params };
  }

  it.each(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'between', 'in', 'notIn'] as const)(
    '%s 在 MySQL 普通输入与 PostgreSQL 文本上的 NULL 语义不同', (operator) => {
      const my = hints(mysql, operator);
      const pg = hints(pgColumn, operator);
      expect(my.params).toEqual(operator === 'between' ? [null, null] : [null]);
      expect(pg.params).toEqual(operator === 'between' ? ['NULL', 'NULL'] : ['NULL']);
      for (const text of my.inputs) {
        expect(text).toContain('SQL NULL');
        expect(text).toContain('= NULL');
        expect(text).toContain('不会匹配');
      }
      for (const text of pg.inputs) expect(text).toContain('NULL 按文本');
      if (operator === 'between') {
        expect(pg.inputs[0]).toContain('起始值');
        expect(pg.inputs[1]).toContain('结束值');
      }
    },
  );

  it.each(['contains', 'notContains', 'startsWith', 'endsWith', 'regexp', 'eq', 'ne'] as const)(
    'MySQL %s 模式匹配和精确字面量把 NULL 当输入值', (operator) => {
      const { inputs, params } = hints(mysql, operator, operator === 'eq' || operator === 'ne' ? 'literal' : undefined);
      expect(params[0]).toContain('NULL');
      expect(inputs[0]).toContain('NULL 按文本');
      expect(inputs[0]).not.toContain('SQL NULL');
    },
  );

  it('PostgreSQL 非文本输入要求符合字段类型，十六进制与普通参数分开提示', () => {
    const pg = (oid: number) => ({ ...pgColumn, postgres: { ...pgColumn.postgres!, oid } });
    const numeric = hints(pg(23), 'in');
    expect(numeric.params).toEqual(['NULL']);
    expect(numeric.inputs[0]).toContain('字段类型');
    expect(numeric.inputs[0]).toContain('NULL');
    expect(numeric.inputs[0]).not.toContain('NULL 按文本');
    for (const col of [pg(17), mysql]) {
      const hex = hints(col, 'eq', 'hex');
      expect(hex.inputs[0]).toContain('十六进制');
      expect(hex.inputs[0]).not.toContain('NULL 按文本');
      expect(hex.params).toEqual([col.postgres ? '\\x00ff' : '00ff']);
    }
  });

  it('仅清单输入框提示空串与特殊值写法', () => {
    for (const column of [mysql, pgColumn]) {
      const list = hints(column, 'in').inputs[0];
      expect(list).toContain('空串');
      expect(list).toContain('&#x27;&#x27;');
      expect(list).toContain('@&quot;a,b&quot;');
      expect(hints(column, 'eq').inputs[0]).not.toContain('@&quot;a,b&quot;');
    }
  });

  it('MySQL 单元格包含提示通配符按原文匹配，历史区分同值手工模式并保留来源', () => {
    const input = hints(mysql, 'contains', 'literal').inputs[0];
    expect(input).toContain('NULL 按文本');
    expect(input).toContain('% 和 _ 按原文匹配');
    expect(hints(mysql, 'contains').inputs[0]).not.toContain('% 和 _ 按原文匹配');
    expect(hints(pgColumn, 'contains').inputs[0]).not.toContain('% 和 _ 按原文匹配');
    const history = new DataNavigation();
    for (const exactValue of ['literal', undefined] as const) {
      const condition = { id: 'c1', column: 'note', operator: 'contains' as const, value: 'x_y', exactValue };
      const filter: FilterModel = { groups: [{ id: 'g', logic: 'AND', conditions: [condition] }] };
      history.record({ id: 't', filter, sorts: [] });
    }
    expect(history.current.filterLabel).toBe("WHERE `note` LIKE '%x_y%'");
    expect(history.restore(history.target(-1)!)).toBe(true);
    expect(history.current.filterLabel).toBe("WHERE `note` LIKE '%x!_y%' ESCAPE '!'");
    expect(history.filters('t')).toHaveLength(2);
    const draft = structuredClone(history.filters('t')[1].model);
    draft.groups[0].conditions[0].value = '!%_';
    expect(buildWhere(draft).params).toEqual(['%!!!%!_%']);
    expect(buildWhere(history.current.filter!).params).toEqual(['%x!_y%']);
  });
});
