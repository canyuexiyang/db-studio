import { describe, expect, it } from 'vitest';
import { DataNavigation, visitTargetLabel } from './dataNavigation';

const view = (id: string, value?: string) => ({
  id, sorts: [], filter: value === undefined ? null : { groups: [
    { id: 'g', logic: 'AND' as const, conditions: [{ id: 'c', column: 'name', operator: 'eq' as const, value }] },
  ] },
});

describe('数据浏览历史', () => {
  it('MySQL 视图在最近筛选和浏览历史使用相同预览，普通表及恢复的原值不变', () => {
    const history = new DataNavigation();
    const tab = view('v', "O'Brien");
    history.record(tab, undefined, true);
    history.record(view('t', "O'Brien"));
    const label = 'WHERE `name` = CHAR(1327972978,6907246 USING utf8mb4)';
    expect(history.entries().map(item => item.summary)).toEqual(["WHERE `name` = 'O''Brien'", label]);
    expect(history.filters('v')).toEqual([{ label, model: tab.filter }]);
    expect(history.restore(history.target(-1)!)).toBe(true);
    expect(history.current.filter).toEqual(tab.filter);
  });

  it('刷新不新增记录，回退后新访问丢弃前进分支', () => {
    const history = new DataNavigation();
    history.record(view('A'));
    history.record(view('A'));
    expect(history.target(-1)).toBeUndefined();
    history.record(view('B'));
    history.record(view('B', 'new'));
    expect(history.restore(history.target(-1)!)).toBe(true);
    expect(history.target(1)?.filter).toEqual(view('B', 'new').filter);
    history.record(view('C'));
    expect(history.target(1)).toBeUndefined();
    history.keepOnly(new Set(['A', 'C']));
    expect(history.target(-1)?.id).toBe('A');
    expect(history.filters('B')).toEqual([]);
  });

  it('只保留 60 个位置与每个表标签最近 10 组不重复有效条件', () => {
    const history = new DataNavigation();
    for (let i = 0; i < 70; i++) history.record(view('A', String(i)));
    history.record(view('A', '68'));
    history.record(view('A'));
    expect(history.filters('A')).toHaveLength(10);
    expect(history.filters('A')[0].model).toEqual(view('A', '68').filter);
    expect(history.filters('B')).toEqual([]);
    let total = 1;
    while (history.target(-1)) {
      history.restore(history.target(-1)!);
      total++;
    }
    expect(total).toBe(60);
  });
});

it('浏览菜单可跨多条记录恢复，带筛选摘要和当前项', () => {
  const history = new DataNavigation();
  history.record(view('A', 'name1'));
  history.record(view('B'));
  history.record(view('A', 'name2'));
  const [last, , first] = history.entries();
  expect(last.current).toBe(true);
  expect(first.summary).toContain('name1');
  expect(history.restore(first.visit)).toBe(true);
  expect(history.current).toBe(first.visit);
  expect(history.entries()[2].current).toBe(true);
});

describe('PostgreSQL 浏览历史与最近筛选', () => {
  const column = {
    name: 'name', dataType: 'text', nullable: true, defaultValue: null, comment: null,
    isPrimaryKey: false, isUnique: false, autoIncrement: false, charset: null, collation: null,
    postgres: { oid: 25, attributeNumber: 1, typeKind: 'b', generated: false, insertable: true, updatable: true },
  };

  it('PostgreSQL 视图仍按原方言显示', () => {
    const history = new DataNavigation();
    history.record(view('v', "O'Brien"), [column], true);
    expect(history.current.filterLabel).toBe("WHERE \"name\" = 'O''Brien'");
  });

  it('记录时生成 PostgreSQL 标签，不保留列信息、结果和标签对象，仍能恢复原模型', () => {
    const history = new DataNavigation();
    const columns = [{ ...column, comment: '不应保留的元数据' }];
    const tab = {
      ...view('A'), table: { columns }, payload: { rows: ['不应保留的结果'] },
      sorts: [{ column: 'name', direction: 'DESC' as const }],
      filter: { groups: [{ id: 'g', logic: 'AND' as const, conditions: [
        { id: 'a', column: 'name', operator: 'ne' as const, value: 'NULL' },
        { id: 'b', column: 'name', operator: 'contains' as const, value: "a'b_%" },
      ] }] },
    };
    history.record(tab, columns);
    columns[0].name = 'changed';
    history.record(view('B', 'NULL'));
    const label = String.raw`WHERE ("name" <> 'NULL' AND "name" LIKE E'%a''b\\_\\%%')`;
    const [mysql, pg] = history.entries();
    expect(mysql.summary).toBe('WHERE `name` = NULL');
    expect(pg.summary).toBe(label + ' · name ↓');
    expect(history.filters('A')).toEqual([{ label, model: tab.filter }]);
    expect(JSON.stringify(pg.visit)).not.toContain('不应保留');
    expect(history.restore(pg.visit)).toBe(true);
    expect(history.current.filter).toEqual(tab.filter);
  });

  it('旧条件缺列时给出明确摘要，不加入最近使用或误降级为 MySQL', () => {
    const history = new DataNavigation();
    history.record(view('A', 'NULL'), []);
    expect(history.entries()[0].summary).toBe('筛选条件无效');
    expect(history.filters('A')).toEqual([]);
  });
});

describe('浏览历史中的表名', () => {
  it('同库同名表按 PostgreSQL 模式区分', () => {
    expect(visitTargetLabel('测试', 'demo', 'orders', 'public')).toBe('测试 / "demo"."public"."orders"');
    expect(visitTargetLabel('测试', 'demo', 'orders', 'audit')).toBe('测试 / "demo"."audit"."orders"');
  });

  it('逐段转义点号和双引号，展示目录返回的完整名称', () => {
    const schema = '月报'.repeat(12);
    expect(visitTargetLabel('测试', 'a.b', 't."x"', schema)).toBe(`测试 / "a.b"."${schema}"."t.""x"""`);
    expect(visitTargetLabel('测试', 'a.b', 't', 'c')).not.toBe(visitTargetLabel('测试', 'a', 't', 'b.c'));
  });

  it('MySQL 保持连接名和库表格式', () => {
    expect(visitTargetLabel('测试', 'order_db', 'order')).toBe('测试 / order_db.order');
  });
});
