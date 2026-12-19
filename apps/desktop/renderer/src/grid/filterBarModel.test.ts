/**
 * 条件条 / 列头快筛纯逻辑单测（T24 + T26）。
 *
 * 每条断言都按「先复现、再修复」的顺序写：注释里标了**证伪点** ——
 * 即这条断言在什么实现下会红。造不出前置条件的断言宁可不写，所以状态类的
 * 东西全下沉成了纯函数（这里不需要 jsdom）。
 */

import { DatabaseSync } from 'node:sqlite';
import { describe, it, expect } from 'vitest';
import { buildInList, IN_LIST_LIMIT } from '@dbstudio/core-clipboard';
import {
  buildWhere,
  emptyFilter,
  isConditionComplete,
  type FilterCondition,
  type FilterModel,
} from '@dbstudio/core-filter';
import type { ColumnMeta } from '@dbstudio/core-schema-cache';
import {
  QUICK_IN_LIMIT,
  appendFilterGroups,
  buildInGroups,
  cellFilterNotice,
  columnFilterCapability,
  conditionText,
  describeInPlan,
  isEmptyStringToken,
  isNullToken,
  planBarStatus,
  planCellFilterValue,
  planFilterChips,
  planInValues,
  planQuickFilterAppend,
  planColumnQuickFilter,
  removeConditionFromModel,
  resolveSingleValue,
  splitInInput,
} from './filterBarModel';

function col(name: string, dataType: string): ColumnMeta {
  return {
    name,
    dataType,
    nullable: true,
    defaultValue: null,
    comment: null,
    isPrimaryKey: false,
    isUnique: false,
    autoIncrement: false,
    charset: null,
    collation: null,
  };
}

function cond(patch: Partial<FilterCondition> & { id: string; column: string }): FilterCondition {
  return { operator: 'eq', value: '1', ...patch };
}

function model(...conditions: FilterCondition[]): FilterModel {
  return { groups: [{ id: 'g1', logic: 'AND', conditions }] };
}

// ---------- 值解析：NULL / 空串 / 空片段 ----------

describe('单元格快筛提示', () => {
  function notice(value: string | Uint8Array | null, op: 'eq' | 'ne' | 'contains' = 'eq', column = 'note') {
    const plan = planCellFilterValue(value);
    if (!plan.ok) throw new Error(plan.reason);
    return cellFilterNotice(column, op, plan.label);
  }

  it('空串、引号原文、文字 NULL、制表符与数据库 NULL 不混淆', () => {
    for (const [value, label] of [
      ['', "''"], ["''", "\"''\""], ['NULL', '"NULL"'], ['"NULL"', '"\\"NULL\\""'],
      ['\t', '"\\t"'], ['\\t', '\\t'], ['a\r\nb', '"a\\r\\nb"'], [' ', '" "'],
    ]) {
      expect(planCellFilterValue(value)).toEqual({ ok: true, value, label });
      expect(notice(value).text).toBe('筛选：note = ' + label);
    }
    expect(notice(null).text).toBe('筛选：note 为 NULL');
    expect(notice(null, 'ne').text).toBe('筛选：note 不为 NULL');
  });

  it('列名与值分别截短，保留补充码点、转义边界和真实绑定值', () => {
    const column = '客户\n' + '航'.repeat(53) + 'ID_END';
    const raw = '大💬\r\n一\t' + '🍊'.repeat(88) + 'DEF_END';
    const plan = planCellFilterValue(raw);
    if (!plan.ok) throw new Error(plan.reason);
    expect(plan.value).toBe(raw);
    expect(plan.label).not.toContain('DEF_END');
    const { text } = cellFilterNotice(column, 'eq', plan.label);
    expect(text).toContain('"客户\\n航');
    expect(text).toContain('… = "大💬\\r\\n一\\t🍊');
    expect(text).toMatch(/🍊"…$/u);
    expect(text).not.toMatch(/[\p{Cc}\p{Cs}]|ID_END|DEF_END/u);
    const where = buildWhere(model(cond({ id: 'c', column, value: plan.value!, exactValue: 'literal' })));
    expect(where.params).toEqual([raw]);
    expect(where.sql).toContain(column);
  });

  it.each(['\0', '\u0080', '\u2028', '\u2029', '\u202e', ' ', '💬', 'a🍊'])(
    '多次重复的 %j 也不会使提示溢出或留下残缺的码点', token => {
      const long = token.repeat(4096);
      const { text } = notice(long, 'contains', long);
      expect(text.length).toBeLessThan(100);
      expect(text).not.toMatch(/[\p{Cc}\p{Cs}\u2028\u2029\u202e]/u);
      expect(text).toMatch(/… 包含 .*…$/u);
    },
  );

  it('常用短文案、二进制字节数不变，提示语气不受原文中的错误字样影响', () => {
    expect(notice('paid')).toEqual({ text: '筛选：note = paid', tone: 'ok' });
    expect(notice('150%_', 'contains').text).toBe('筛选：note 包含 150%_');
    expect(notice('错误：失败', 'ne')).toEqual({ text: '筛选：note ≠ 错误：失败', tone: 'ok' });
    expect(notice(new Uint8Array([0, 255])).text).toBe('筛选：note = (二进制 2 B)');
    expect(notice('(二进制 2 B)').text).toBe('筛选：note = "(二进制 2 B)"');
  });
});

describe('splitInInput：NULL 与空串严格区分', () => {
  it('字面量 NULL 被摘出来单独记（不进 IN 列表）', () => {
    const s = splitInInput('1, NULL, 3');
    expect(s.values).toEqual(['1', '3']);
    expect(s.hasNull).toBe(true);
  });

  it('\\N 也是 NULL（与剪贴板同一口径）', () => {
    expect(splitInInput('a,\\N').hasNull).toBe(true);
    expect(splitInInput('a,\\N').values).toEqual(['a']);
  });

  it("'' 是空串值，不是「没填」（证伪点：把空串按 falsy 过滤掉 → 查空串的能力消失）", () => {
    const s = splitInInput("a, '', b");
    expect(s.values).toEqual(['a', '', 'b']);
    expect(s.emptySkipped).toBe(0);
  });

  it('裸空片段被忽略并计数（证伪点：当成空串会静默放宽查询）', () => {
    const s = splitInInput('a,,b,');
    expect(s.values).toEqual(['a', 'b']);
    expect(s.emptySkipped).toBe(2);
  });

  it('换行与逗号等价，两侧空白被 trim', () => {
    expect(splitInInput('1,\n 2 \n,3').values).toEqual(['1', '2', '3']);
  });

  it('token 判定：NULL 大小写不敏感，空串 token 是两枚单引号', () => {
    expect(isNullToken('null')).toBe(true);
    expect(isNullToken('Null')).toBe(true);
    expect(isNullToken('')).toBe(false);
    expect(isEmptyStringToken("''")).toBe(true);
    expect(isEmptyStringToken('')).toBe(false);
  });
});

// ---------- 多值 IN：去重 / 上限 ----------

describe('planInValues：去重与上限', () => {
  it('去重并保留首次出现的顺序', () => {
    const p = planInValues(splitInInput('3,1,3,2,1'));
    expect(p.values).toEqual(['3', '1', '2']);
    expect(p.deduped).toBe(2);
    expect(p.ok).toBe(true);
  });

  it('到上限就截断并如实报告（证伪点：静默少给 = 结果集静默变窄）', () => {
    const values = Array.from({ length: 7 }, (_, i) => String(i));
    const p = planInValues({ values, hasNull: false, emptySkipped: 0 }, 5);
    expect(p.values).toEqual(['0', '1', '2', '3', '4']);
    expect(p.truncated).toBe(true);
    expect(describeInPlan(p, 5)).toContain('已达上限 5');
  });

  it('默认上限与 core-clipboard 的 IN_LIST_LIMIT 同源', () => {
    expect(QUICK_IN_LIMIT).toBe(IN_LIST_LIMIT);
  });

  it('全是 NULL 也能应用，保留空片段计数，不会绕过上限校验', () => {
    const input = splitInInput('NULL,NULL,');
    const p = planInValues(input);
    expect(p.ok).toBe(true);
    expect(p.emptySkipped).toBe(1);
    expect(describeInPlan(p)).toContain('忽略 1 个空片段');
    expect(planInValues(input, 0).ok).toBe(false);
    expect(p.hasNull).toBe(true);
    expect(p.values).toEqual([]);
  });

  it('大整数不经过 JS Number：字符串原样保留（证伪点：Number() 会把尾数吃掉）', () => {
    const big = '9007199254740993';
    const p = planInValues(splitInInput(`${big},${big}`));
    expect(p.values).toEqual([big]);
    // 反证：这个值确实超出安全整数范围 —— 经 Number 一圈就变样（用字符串比，避免比较双方都是同一个 double）
    expect(String(Number(big))).not.toBe(big);
  });

  /**
   * 与 T23 的 buildInList 对账：两份实现服务于不同出口（复制字面量 / 服务端参数化），
   * 但**去重 / NULL / 上限的口径必须一致**，否则用户「复制出来的 IN」和
   * 「快筛筛出来的行」对不上。
   */
  it('与 core-clipboard.buildInList 的账目一致（去重/NULL/截断）', () => {
    // 两侧口径的差别只在「NULL 怎么表达」：我收的是用户敲的字面量 NULL 文本，
    // buildInList 收的是真实 null 值（它服务的是「复制选中的单元格」）。
    const mine = planInValues(splitInInput('1, 2, 1, NULL, 3, 4'));
    const theirs = buildInList({ column: 'id', values: ['1', '2', '1', null, '3', '4'] });
    expect(mine.values.length).toBe(theirs.used);
    expect(mine.deduped).toBe(theirs.deduped);
    expect(mine.hasNull).toBe(theirs.nullCount > 0);
    expect(mine.truncated).toBe(theirs.truncated);
  });

  it('截断场景也与 buildInList 一致', () => {
    const raw = Array.from({ length: 12 }, (_, i) => String(i));
    const mine = planInValues(splitInInput(raw.join(',')), 4);
    const theirs = buildInList({ column: 'id', values: raw, limit: 4 });
    expect(mine.values.length).toBe(theirs.used);
    expect(mine.truncated).toBe(theirs.truncated);
  });
});

// ---------- 单值条件的 NULL 换算 ----------

describe('resolveSingleValue：NULL 不进「= / LIKE」', () => {
  it('等于 + NULL → IS NULL（证伪点：`col = NULL` 恒 UNKNOWN，一行都匹配不到）', () => {
    const r = resolveSingleValue('eq', 'NULL');
    expect(r.ok).toBe(true);
    expect(r.operator).toBe('isNull');
    expect(conditionText(cond({ id: 'c1', column: 'a', operator: r.operator }))).toBe('`a` IS NULL');
  });

  it('不等于 + NULL → IS NOT NULL', () => {
    expect(resolveSingleValue('ne', 'NULL').operator).toBe('isNotNull');
  });

  it('包含 + NULL → 判不可用并给原因（不静默换成 IS NULL）', () => {
    const r = resolveSingleValue('contains', 'NULL');
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('包含类匹配不支持 NULL');
  });

  it('空串是合法值，不是 NULL（证伪点：把空串当 NULL 就查不到空串行）', () => {
    const r = resolveSingleValue('eq', '');
    expect(r.ok).toBe(true);
    expect(r.operator).toBe('eq');
    expect(r.value).toBe('');
    expect(isConditionComplete(cond({ id: 'c1', column: 'a', value: '' }))).toBe(true);
  });

  it.each(['eq', 'ne'] as const)('%s 把两个单引号绑定成空串，其他文本保留空白', (operator) => {
    const r = resolveSingleValue(operator, " '' ");
    expect(r).toMatchObject({ ok: true, operator, value: '' });
    const m = model(cond({ id: 'c1', column: 'a', operator, value: r.value ?? undefined }));
    expect(buildWhere(m).params).toEqual(['']);
    expect(resolveSingleValue(operator, " a'b ").value).toBe(" a'b ");
  });

  it.each(['contains', 'notContains', 'startsWith', 'endsWith', 'regexp', 'gt', 'gte', 'lt', 'lte'] as const)(
    '%s 拒绝空串标记，不产生匹配所有文本的条件', (operator) => {
      const r = resolveSingleValue(operator, "''");
      expect(r.ok).toBe(false);
      expect(r.reason).toContain('空串');
    },
  );

  it('为空 / 不为空不需要值', () => {
    expect(resolveSingleValue('isNull', '').value).toBe(null);
    expect(resolveSingleValue('isNull', '').ok).toBe(true);
  });
});

// ---------- 按列能力 ----------

describe('columnFilterCapability：按类型给能力', () => {
  it('数值列没有「包含」', () => {
    expect(columnFilterCapability(col('n', 'int')).operators).not.toContain('contains');
  });

  it('文本列有「包含」', () => {
    expect(columnFilterCapability(col('s', 'varchar(64)')).operators).toContain('contains');
  });

  it('二进制列不支持 IN，并给出中文原因', () => {
    const c = columnFilterCapability(col('b', 'blob'));
    expect(c.canIn).toBe(false);
    expect(c.inReason).toContain('不支持 IN 筛选');
  });

  it('数值列给比较操作符，但区间/列表不在单值快筛里（快筛只有一个值框）', () => {
    const c = columnFilterCapability(col('n', 'int'));
    expect(c.operators).toContain('gt');
    expect(c.operators).toContain('lte');
    expect(c.operators).not.toContain('between');
    expect(c.operators).not.toContain('in');
    expect(c.canIn).toBe(true); // 多值 IN 走另一条路径
  });

  it('拿不到列元数据时整体不可用', () => {
    expect(columnFilterCapability(undefined).operators).toEqual([]);
  });

  it('操作符顺序稳定（不随 operatorsForColumn 内部顺序漂移）', () => {
    expect(columnFilterCapability(col('s', 'varchar(8)')).operators.slice(0, 3)).toEqual(['eq', 'ne', 'contains']);
  });
});

describe('planInValues：不可用时给的是人话', () => {
  it('空输入 → 提示请输入值', () => {
    expect(planInValues(splitInInput('')).reason).toContain('请输入至少一个值');
  });

  it('只有空片段 → 提示查空串要写成引号', () => {
    expect(planInValues(splitInInput('a,,')).values).toEqual(['a']);
    expect(planInValues(splitInInput(',,')).reason).toContain("查空串要写成 ''");
  });
});

// ---------- 删除单条件 → SQL 真的少一条 ----------

describe('removeConditionFromModel：删的是 WHERE，不只是徽标', () => {
  const full = model(
    cond({ id: 'c1', column: 'a', value: '1' }),
    cond({ id: 'c2', column: 'b', operator: 'contains', value: 'x' }),
    cond({ id: 'c3', column: 'c', operator: 'isNull', value: undefined }),
  );

  it('删掉一条后 buildWhere 少一个条件、少一个参数', () => {
    const before = buildWhere(full);
    const after = buildWhere(removeConditionFromModel(full, 'c2').model);
    expect(before.sql).toContain('`b`');
    expect(after.sql).not.toContain('`b`');
    // 证伪点：只删 UI 徽标不改模型 → 两句 SQL 完全一样，这条必红
    expect(after.sql).not.toBe(before.sql);
    expect(after.params.length).toBe(before.params.length - 1);
    expect(before.params.length).toBe(2); // eq + contains，isNull 不占参数
  });

  it('返回被删的那条（UI 要据此 toast），并清掉空出来的组', () => {
    const r = removeConditionFromModel(full, 'c1');
    expect(r.removed?.column).toBe('a');
    expect(r.model.groups.length).toBe(1);
    const empty = removeConditionFromModel(model(cond({ id: 'c9', column: 'z' })), 'c9');
    expect(empty.model.groups.length).toBe(0);
    expect(buildWhere(empty.model).sql).toBe('');
  });

  it('删一条不存在的 id → 模型不变且 removed=null（不假装成功）', () => {
    const r = removeConditionFromModel(full, 'nope');
    expect(r.removed).toBe(null);
    expect(buildWhere(r.model).sql).toBe(buildWhere(full).sql);
  });
});

// ---------- 多值 IN 的条件构造 ----------

describe('buildInGroups：NULL 拆分支且不破坏 AND/OR 优先级', () => {
  it('纯值 → 单条参数化 IN（值不进 SQL 文本）', () => {
    const plan = planInValues(splitInInput('1,2,3'));
    const g = buildInGroups('id', plan, false);
    const m = appendFilterGroups(null, g.groups);
    const built = buildWhere(m);
    expect(built.sql).toBe('`id` IN (?, ?, ?)');
    expect(built.params).toEqual(['1', '2', '3']);
  });

  it('含 NULL → 同组 OR：(IN … OR IS NULL)', () => {
    const plan = planInValues(splitInInput('1,NULL'));
    const m = appendFilterGroups(null, buildInGroups('id', plan, false).groups);
    expect(buildWhere(m).sql).toBe('(`id` IN (?) OR `id` IS NULL)');
  });

  /**
   * 这条是优先级守卫：
   * 若把 IN 与 IS NULL 拆成两个组、靠 join:'OR' 连接，buildWhere 会拼出
   * `other = ? AND (id IN (?)) OR id IS NULL` —— SQL 里 AND 优先于 OR，
   * 末尾的 IS NULL 会脱离其它条件，静默放宽结果集。
   */
  it('与既有条件叠加时，OR 分支必须整体带括号（不能被前面的 AND 抢走）', () => {
    const base = model(cond({ id: 'c1', column: 'other', value: '9' }));
    const plan = planInValues(splitInInput('1,NULL'));
    const m = appendFilterGroups(base, buildInGroups('id', plan, false).groups);
    const sql = buildWhere(m).sql;
    expect(sql).toBe('`other` = ? AND (`id` IN (?) OR `id` IS NULL)');
    // 反证：两组的写法会长成这样（末尾 OR 无括号包裹）
    const twoGroups: FilterModel = {
      groups: [
        { id: 'g1', logic: 'AND', conditions: [cond({ id: 'c1', column: 'other', value: '9' })] },
        { id: 'g2', logic: 'AND', join: 'AND', conditions: [{ id: 'c2', column: 'id', operator: 'in', values: ['1'] }] },
        { id: 'g3', logic: 'AND', join: 'OR', conditions: [{ id: 'c3', column: 'id', operator: 'isNull' }] },
      ],
    };
    expect(buildWhere(twoGroups).sql).toBe('`other` = ? AND `id` IN (?) OR `id` IS NULL');
    expect(buildWhere(twoGroups).sql).not.toBe(sql);
  });

  it.each([false, true])('全是 NULL 直接生成判空条件，排除=%s', (negated) => {
    const plan = planInValues(splitInInput('NULL,\\N'));
    const g = buildInGroups('id', plan, negated);
    expect(plan.ok).toBe(true);
    expect(g.ok).toBe(true);
    const m = appendFilterGroups(null, g.groups);
    const test = negated ? 'IS NOT NULL' : 'IS NULL';
    expect(buildWhere(m)).toEqual({ sql: '`id` ' + test, params: [], preview: 'WHERE `id` ' + test });
    expect(buildWhere(m).sql).not.toContain('IN ()');
    expect(describeInPlan(plan, QUICK_IN_LIMIT, negated)).toBe(test);
  });

  it('排除 1、NULL 只保留 2，普通 NOT IN 不附加判空条件', () => {
    const plan = planInValues(splitInInput('1,NULL'));
    const m = appendFilterGroups(null, buildInGroups('id', plan, true).groups);
    const { sql, params } = buildWhere(m);
    expect(params).toEqual(['1']);
    const db = new DatabaseSync(':memory:');
    try {
      const rows = db.prepare("SELECT * FROM (SELECT '1' id UNION ALL SELECT '2' UNION ALL SELECT NULL) WHERE " + sql)
        .all(...params as string[]);
      expect(rows.map((row) => row.id)).toEqual(['2']);
    } finally {
      db.close();
    }
    expect(sql).toBe('(`id` NOT IN (?) AND `id` IS NOT NULL)');
    const plain = buildInGroups('id', planInValues(splitInInput('1')), true);
    expect(buildWhere(appendFilterGroups(null, plain.groups)).sql).toBe('`id` NOT IN (?)');
  });

  it.each([false, true])('与已有筛选组合时，摘要和两种方言的分组及绑定一致，排除=%s', (negated) => {
    const base = model(cond({ id: 'c1', column: 'region', value: 'west' }));
    const plan = planInValues(splitInInput("O'Connor,NULL,''"));
    const m = appendFilterGroups(base, buildInGroups('name', plan, negated).groups);
    const suffix = negated ? 'AND IS NOT NULL' : 'OR IS NULL';
    expect(describeInPlan(plan, QUICK_IN_LIMIT, negated)).toContain(suffix);
    const params = ['west', "O'Connor", ''];
    const mysql = buildWhere(m);
    expect(mysql.params).toEqual(params);
    expect(mysql.sql).toBe(negated
      ? '`region` = ? AND (`name` NOT IN (?, ?) AND `name` IS NOT NULL)'
      : '`region` = ? AND (`name` IN (?, ?) OR `name` IS NULL)');
    const columns = ['region', 'name'].map((name, i) => ({
      ...col(name, 'text'),
      postgres: { oid: 25, attributeNumber: i + 1, typeKind: 'b', generated: false, insertable: true, updatable: true },
    }));
    const pg = buildWhere(m, { dialect: 'postgresql', columns, startAt: 3 });
    expect(pg.params).toEqual(params);
    expect(pg.sql).toBe(negated
      ? '"region" = $3 AND ("name" NOT IN ($4, $5) AND "name" IS NOT NULL)'
      : '"region" = $3 AND ("name" IN ($4, $5) OR "name" IS NULL)');
  });

  it('没选列 → 判不可用', () => {
    expect(buildInGroups('', planInValues(splitInInput('1')), false).ok).toBe(false);
  });
});

describe('appendFilterGroups：追加与 id 发放', () => {
  it('新 id 不与既有 id 撞车（撞车会让 React key 与删除逻辑同时失灵）', () => {
    const base = model(cond({ id: 'c1', column: 'a' }));
    const m = appendFilterGroups(base, [{ conditions: [{ column: 'b', operator: 'eq', value: '2' }] }]);
    const ids = m.groups.flatMap((g) => g.conditions.map((c) => c.id));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain('c1');
    expect(ids).toContain('c2');
  });

  it('追加默认 AND（与「在已有条件上再加一条」的直觉一致）', () => {
    const base = model(cond({ id: 'c1', column: 'a', value: '1' }));
    const m = appendFilterGroups(base, [{ conditions: [{ column: 'b', operator: 'eq', value: '2' }] }]);
    expect(buildWhere(m).sql).toContain('AND');
  });

  it('空组被清掉（留着会让筛选弹窗出现「这个组还没有条件」）', () => {
    const base: FilterModel = { groups: [{ id: 'g1', logic: 'AND', conditions: [] }] };
    const m = appendFilterGroups(base, [{ conditions: [{ column: 'a', operator: 'eq', value: '1' }] }]);
    expect(m.groups.length).toBe(1);
  });
});

// ---------- 条件条：草稿 vs 已生效 ----------

describe('planFilterChips：草稿与已生效必须能区分', () => {
  const applied = model(
    cond({ id: 'c1', column: 'status', value: 'active' }),
    cond({ id: 'c2', column: 'age', operator: 'gt', value: '18' }),
  );

  it('草稿没打开 → 没有任何草稿标记', () => {
    const chips = planFilterChips({ applied, draft: null });
    expect(chips.every((c) => c.draft === null)).toBe(true);
    expect(chips[0].text).toBe('`status` = \'active\'');
  });

  it('草稿改了同一条的值 → 标记 changed 并同时给出草稿值', () => {
    const draft = model(
      cond({ id: 'c1', column: 'status', value: 'banned' }),
      cond({ id: 'c2', column: 'age', operator: 'gt', value: '18' }),
    );
    const chips = planFilterChips({ applied, draft });
    const c1 = chips.find((c) => c.id === 'c1');
    // 证伪点：若组件按「值等不等于」以外的方式判（或干脆不判草稿），draft 会是 null
    expect(c1?.draft?.kind).toBe('changed');
    expect(c1?.draft?.text).toBe("`status` = 'banned'");
    expect(c1?.text).toBe("`status` = 'active'");
    expect(c1?.draft?.text).not.toBe(c1?.text);
  });

  it('草稿与已生效完全一致 → 不给草稿标记（改回原值要能收敛）', () => {
    const chips = planFilterChips({ applied, draft: applied });
    expect(chips.every((c) => c.draft === null)).toBe(true);
  });

  it('草稿里新增的条件 → kind=new，且没有已生效值', () => {
    const draft = model(
      cond({ id: 'c1', column: 'status', value: 'active' }),
      cond({ id: 'c2', column: 'age', operator: 'gt', value: '18' }),
      cond({ id: 'c3', column: 'name', operator: 'contains', value: 'li' }),
    );
    const chips = planFilterChips({ applied, draft });
    const c3 = chips.find((c) => c.id === 'c3');
    expect(c3?.draft?.kind).toBe('new');
    expect(c3?.text).toBe(null);
    expect(c3?.draft?.text).toContain('`name`');
  });

  it('草稿里删掉的条件 → kind=removed（徽标仍在，显示「草稿中已移除」）', () => {
    const draft = model(cond({ id: 'c1', column: 'status', value: 'active' }));
    const chips = planFilterChips({ applied, draft });
    expect(chips.find((c) => c.id === 'c2')?.draft?.kind).toBe('removed');
  });

  it('未填完的已生效条件：text=null 且 incomplete=true（不进 WHERE，但删得掉）', () => {
    const chips = planFilterChips({ applied: model(cond({ id: 'c1', column: '', value: 'x' })) });
    expect(chips[0].text).toBe(null);
    expect(chips[0].incomplete).toBe(true);
  });

  it('loading 中 → pending=true（条件已写入真值，但数据还没回来）', () => {
    const chips = planFilterChips({ applied, loading: true });
    expect(chips.every((c) => c.pending)).toBe(true);
  });

  it('多值 IN 条件会被标出来（isList）', () => {
    const chips = planFilterChips({
      applied: model(cond({ id: 'c1', column: 'id', operator: 'in', values: ['1', '2'] })),
    });
    expect(chips[0].isList).toBe(true);
    expect(chips[0].text).toBe("`id` IN ('1', '2')");
  });
});

describe('planBarStatus：整条状态与计数口径', () => {
  const applied = model(cond({ id: 'c1', column: 'a', value: '1' }));

  it('已生效：报生效条数', () => {
    const s = planBarStatus({ applied });
    expect(s.tone).toBe('ok');
    expect(s.effective).toBe(1);
    expect(s.label).toContain('1 条条件已生效');
  });

  it('重查在途 → pending（不让「新条件 + 旧数据」看起来已生效）', () => {
    const s = planBarStatus({ applied, loading: true });
    expect(s.tone).toBe('pending');
    expect(s.label).toContain('正在应用筛选');
  });

  it('有未应用的草稿 → draft 并报条数', () => {
    const s = planBarStatus({ applied, draft: model(cond({ id: 'c1', column: 'a', value: '2' })) });
    expect(s.tone).toBe('draft');
    expect(s.draftDiff).toBe(1);
  });

  it('未填完的行不算生效（与 buildWhere 同口径）', () => {
    const s = planBarStatus({ applied: model(cond({ id: 'c1', column: '', value: 'x' })) });
    expect(s.effective).toBe(0);
    expect(s.total).toBe(1);
    expect(s.label).toBe('无筛选条件');
  });

  it('空筛选（emptyFilter）→ 0 条', () => {
    expect(planBarStatus({ applied: emptyFilter() }).effective).toBe(0);
  });
});

describe('条件条区分已生效、停用与未填完', () => {
  const active = cond({ id: 'a', column: 'id', value: '2' });
  const paused = cond({ id: 'b', column: 'remark', value: 'hello', enabled: false });
  const resumed = { ...paused, enabled: true };
  const incomplete = cond({ id: 'c', column: '' });

  it('停用的已填和未填条件都没有空白徽标，仍保留可清空的记录', () => {
    const applied = model(paused, { ...incomplete, enabled: false });
    expect(planFilterChips({ applied })).toEqual([]);
    expect(planBarStatus({ applied })).toMatchObject({ label: '2 条已停用', effective: 0, total: 2, draftDiff: 0 });
    expect(planFilterChips({ applied, draft: applied })).toEqual([]);
    expect(planBarStatus({ applied, draft: applied, loading: true }).tone).toBe('pending');
  });

  it('混合时仅统计进入 WHERE 的条件，未填完仍能删除', () => {
    const applied = model(active, paused, incomplete);
    expect(planBarStatus({ applied })).toMatchObject({
      label: '1 条条件已生效 · 1 条已停用', effective: 1, total: 3,
    });
    expect(planFilterChips({ applied })).toMatchObject([
      { id: 'a', incomplete: false }, { id: 'c', incomplete: true, text: null },
    ]);
    expect(buildWhere(applied).params).toEqual(['2']);
  });

  it('草稿停用保留原始生效值，和删除、未填完分开标注', () => {
    const applied = model(resumed);
    const draft = model(paused);
    expect(planFilterChips({ applied, draft })[0]).toMatchObject({
      text: "`remark` = 'hello'", draft: { kind: 'changed', text: '已停用' },
    });
    expect(planBarStatus({ applied, draft })).toMatchObject({ effective: 1, draftDiff: 1, tone: 'draft' });
    expect(planFilterChips({ applied, draft: model() })[0].draft?.kind).toBe('removed');
    expect(planFilterChips({ applied, draft: model({ ...resumed, column: '' }) })[0].draft?.text).toBeNull();
  });

  it('草稿重新启用标为变更，应用后恢复原值，原模型不变', () => {
    const applied = model(active, paused);
    const draft = model(active, resumed);
    expect(planFilterChips({ applied, draft })[1]).toMatchObject({
      text: '已停用', draft: { kind: 'changed', text: expect.stringContaining('重新启用') },
    });
    expect(planBarStatus({ applied, draft })).toMatchObject({ effective: 1, draftDiff: 1, total: 2 });
    expect(planBarStatus({ applied: draft })).toMatchObject({ effective: 2, draftDiff: 0 });
    expect(planFilterChips({ applied: draft })[1].text).toBe("`remark` = 'hello'");
    expect(buildWhere(draft).params).toEqual(['2', 'hello']);
    expect(buildWhere(applied).params).toEqual(['2']);
  });

  it('草稿里新加后停用的条件不会产生空白徽标', () => {
    expect(planFilterChips({ applied: model(active), draft: model(active, paused) })).toMatchObject([
      { id: 'a', draft: null },
    ]);
  });
});

describe('PostgreSQL 条件条的方言与状态', () => {
  const columns = [{
    ...col('note', 'text'),
    postgres: { oid: 25, attributeNumber: 1, typeKind: 'b', generated: false, insertable: true, updatable: true },
  }];
  const applied = model(cond({ id: 'a', column: 'note', operator: 'ne', value: 'NULL' }));

  it('NULL 文字、空串与手输的单引号按 PostgreSQL 处理，MySQL 继续识别 NULL 标记', () => {
    const input = {
      applied, postgresColumns: columns,
      draft: model(
        cond({ id: 'a', column: 'note', operator: 'ne', value: '' }),
        cond({ id: 'b', column: 'note', operator: 'contains', value: "O'Reilly_%" }),
      ),
    };
    expect(planFilterChips(input)).toMatchObject([
      { text: "\"note\" <> 'NULL'", draft: { kind: 'changed', text: "\"note\" <> ''" } },
      { text: null, draft: { kind: 'new', text: String.raw`"note" LIKE E'%O''Reilly\\_\\%%'` } },
    ]);
    expect(planBarStatus(input)).toMatchObject({ effective: 1, draftDiff: 2, total: 2, tone: 'draft' });
    expect(planFilterChips({ applied })[0].text).toBe('`note` != NULL');
  });

  it('停用条件不校验已失效的列，草稿重新启用时使用 PostgreSQL 预览', () => {
    const paused = model(cond({ id: 'a', column: 'note', enabled: false, value: 'NULL', operator: 'ne' }));
    const input = { applied: paused, draft: applied, postgresColumns: columns };
    expect(planFilterChips(input)[0].draft?.text).toBe("重新启用 \"note\" <> 'NULL'");
    expect(planBarStatus({ ...input, draft: null, postgresColumns: [] })).toMatchObject({
      label: '1 条已停用', effective: 0, draftDiff: 0, tone: 'ok',
    });
  });

  it('列已失效时不生成其他方言的条件，不标为生效', () => {
    const input = { applied, postgresColumns: [] };
    expect(planFilterChips(input)[0]).toMatchObject({ invalid: true, text: '筛选条件无效' });
    expect(planBarStatus(input)).toMatchObject({ label: '筛选条件无效', effective: 0, tone: 'error' });
  });

  it('草稿不支持的运算符不影响原条件和生效计数', () => {
    const input = { applied, postgresColumns: columns, draft: model(cond({ id: 'a', column: 'note', operator: 'regexp' })) };
    expect(planFilterChips(input)[0].draft).toEqual({ kind: 'changed', text: '筛选条件无效' });
    expect(planBarStatus(input)).toMatchObject({ effective: 1, draftDiff: 1, tone: 'draft' });
  });
});

describe('单元格和列头快筛只在现有结果上追加 AND 条件组', () => {
  const pg = {
    dialect: 'postgresql' as const,
    columns: ['id', 'note'].map((name, i) => ({
      ...col(name, i ? 'text' : 'integer'),
      postgres: { oid: i ? 25 : 23, attributeNumber: i + 1, typeKind: 'b', generated: false, insertable: true, updatable: true },
    })),
  };
  const base: FilterModel = { groups: [{ id: 'g1', logic: 'OR', conditions: [
    cond({ id: 'c1', column: 'id' }), cond({ id: 'c2', column: 'id', value: '2' }),
  ] }] };
  const pending = [{ conditions: [{ column: 'note', operator: 'eq' as const, value: 'NULL', exactValue: 'literal' as const }] }];

  it('保留组内 OR，将单元格值作为独立组，删除后恢复原条件', () => {
    const before = structuredClone(base);
    const plan = planQuickFilterAppend(base);
    if (!plan.ok) throw new Error(plan.reason);
    const next = plan.append(pending);
    expect(next.groups[0]).toEqual(before.groups[0]);
    expect(next.groups[1]).toMatchObject({ id: 'g2', logic: 'AND', conditions: [{ id: 'c3', ...pending[0].conditions[0] }] });
    expect(buildWhere(next)).toMatchObject({
      sql: '(`id` = ? OR `id` = ?) AND `note` = ?', params: ['1', '2', 'NULL'],
    });
    expect(buildWhere(next, pg)).toMatchObject({
      sql: '("id" = $1 OR "id" = $2) AND "note" = $3', params: ['1', '2', 'NULL'],
    });
    expect(removeConditionFromModel(next, 'c3').model).toEqual(before);
    expect(base).toEqual(before);
  });

  it.each([false, true])('原筛选和新 IN/NULL 组合都保留括号，排除模式 %s', negated => {
    const original = appendFilterGroups(null, buildInGroups('note', planInValues(splitInInput('paid,NULL')), false).groups);
    const plan = planQuickFilterAppend(original);
    if (!plan.ok) throw new Error(plan.reason);
    const next = plan.append(buildInGroups('id', planInValues(splitInInput('1,2,NULL')), negated).groups);
    const expected = negated ? 'NOT IN (?, ?) AND "id" IS NOT NULL' : 'IN (?, ?) OR "id" IS NULL';
    const text = '("note" IN (?) OR "note" IS NULL) AND ("id" ' + expected + ')';
    expect(buildWhere(next).sql).toBe(text.replaceAll('"', '`'));
    let position = 0;
    expect(buildWhere(next, pg)).toMatchObject({
      sql: text.replace(/\?/g, () => '$' + ++position), params: ['paid', '1', '2'],
    });
  });

  it.each([
    cond({ id: 'c3', column: 'note', operator: 'ne', value: 'NULL', exactValue: 'literal' }),
    cond({ id: 'c3', column: 'note', enabled: false }),
    cond({ id: 'c3', column: 'note', operator: 'between', value2: '' }),
  ])('组间 OR 可追加，启用、停用和未完成条件恢复后仍限定前面整体 %j', criterion => {
    const or: FilterModel = { groups: [
      ...base.groups,
      { id: 'g2', logic: 'AND', join: 'OR', conditions: [criterion] },
    ] };
    const before = structuredClone(or);
    const plan = planQuickFilterAppend(or);
    if (!plan.ok) throw new Error(plan.reason);
    const next = plan.append(pending);
    expect(next.groups).toHaveLength(3);
    expect(next.groups.slice(0, 2)).toEqual(before.groups);
    expect(next.groups[2].joinAllPrevious).toBe(true);
    const restored = structuredClone(next);
    Object.assign(restored.groups[1].conditions[0], { enabled: true, value2: '2' });
    for (const model of [next, restored]) {
      const active = model === restored || criterion.operator === 'ne';
      for (const dialect of [undefined, pg]) {
        const prior = buildWhere({ groups: model.groups.slice(0, 2) }, dialect);
        const suffix = dialect ? '"note" = $' + (prior.params.length + 1) : '`note` = ?';
        expect(buildWhere(model, dialect)).toEqual({
          sql: (active ? '(' + prior.sql + ')' : prior.sql) + ' AND ' + suffix,
          preview: 'WHERE ' + (active ? '(' + prior.preview.slice(6) + ')' : prior.preview.slice(6)) +
            ' AND ' + (dialect ? '"note"' : '`note`') + " = 'NULL'",
          params: [...prior.params, 'NULL'],
        });
      }
    }
    expect(or).toEqual(before);
    expect(removeConditionFromModel(next, 'c4').model).toEqual(before);
    expect(buildWhere(removeConditionFromModel(next, 'c3').model, pg).sql).toBe('("id" = $1 OR "id" = $2) AND "note" = $3');
    expect(planQuickFilterAppend(before).ok).toBe(true);
  });

  it('忽略空组和首个组的 join，保留已选列停用值与行内连接方式', () => {
    const group = {
      id: 'g5', logic: 'AND' as const, join: 'OR' as const, conditions: [
        cond({ id: 'c5', column: 'note', value: '00ff', exactValue: 'hex', enabled: false }),
        cond({ id: 'c6', column: 'id', logic: 'OR', operator: 'between', value2: '' }),
      ],
    };
    const input: FilterModel = { groups: [
      { id: 'g0', logic: 'AND', conditions: [] },
      { id: 'g1', logic: 'AND', conditions: [cond({ id: 'c1', column: '' })] },
      group,
      { id: 'g2', logic: 'OR', join: 'OR', conditions: [] },
    ] };
    const plan = planQuickFilterAppend(input);
    if (!plan.ok) throw new Error(plan.reason);
    const next = plan.append(pending);
    expect(next.groups).toHaveLength(2);
    expect(next.groups[0]).toEqual(group);
    expect(buildWhere(next).params).toEqual(['NULL']);
    const withDisabled = planQuickFilterAppend({ groups: [group, { ...base.groups[0], join: 'OR' }] });
    if (!withDisabled.ok) throw new Error(withDisabled.reason);
    const joined = withDisabled.append(pending);
    expect(buildWhere(joined, pg).sql).toBe('("id" = $1 OR "id" = $2) AND "note" = $3');
    joined.groups[0].conditions[1] = { ...group.conditions[1], value2: '2' };
    expect(buildWhere(joined, pg).sql).toBe('("id" BETWEEN $1 AND $2 OR ("id" = $3 OR "id" = $4)) AND "note" = $5');
  });

  it('首个快筛不带空占位，通用追加函数仍允许显式组间 OR', () => {
    const plan = planQuickFilterAppend(null);
    if (!plan.ok) throw new Error(plan.reason);
    expect(plan.append(pending).groups).toHaveLength(1);
    const explicit = [{ ...pending[0], join: 'OR' as const }];
    expect(buildWhere(appendFilterGroups(base, explicit)).sql).toContain(') OR ');
    const quick = planQuickFilterAppend(base);
    if (!quick.ok) throw new Error(quick.reason);
    expect(buildWhere(quick.append(explicit)).sql).toContain(') AND ');
  });

  it('损坏的组间连接方式仍必须说明原因并拒绝两个入口', () => {
    const bad = appendFilterGroups(base, pending);
    bad.groups[1].join = 'INVALID' as 'OR';
    expect(planQuickFilterAppend(bad)).toMatchObject({ ok: false, reason: expect.stringMatching(/连接.*完整筛选器/) });
    const plan = planColumnQuickFilter(bad, 'id', 'eq', '2');
    expect(plan.applyReason).toContain('连接');
    expect(plan.build('draft')).toBeNull();
    expect(plan.build('apply')).toBeNull();
  });

  it('连续快筛、停用和删除中间快筛都约束前面整体，条件和括号不膨胀', () => {
    const original = appendFilterGroups(model(cond({ id: 'c1', column: 'id' })), [
      { join: 'OR', conditions: [{ column: 'id', operator: 'eq', value: '2' }] },
    ]);
    let next = original;
    for (let i = 0; i < 100; i++) {
      const plan = planQuickFilterAppend(next);
      if (!plan.ok) throw new Error(plan.reason);
      next = plan.append(pending);
    }
    expect(next.groups).toHaveLength(102);
    expect(next.groups.slice(2).every(g => g.joinAllPrevious)).toBe(true);
    const built = buildWhere(next, pg);
    expect(built.params).toEqual(['1', '2', ...Array(100).fill('NULL')]);
    expect(built.sql.match(/\(/g)).toHaveLength(1);
    expect(built.sql).toMatch(/^\("id" = \$1 OR "id" = \$2\) AND "note" = \$3/);
    expect(built.sql).toMatch(/AND "note" = \$102$/);
    next.groups[2].conditions[0].enabled = false;
    const without = removeConditionFromModel(next, 'c3').model;
    expect(buildWhere(next, pg)).toEqual(buildWhere(without, pg));
    expect(buildWhere(without).sql).toBe('(`id` = ? OR `id` = ?)' + ' AND `note` = ?'.repeat(99));
    expect(original.groups).toHaveLength(2);
  });

  it('混合手工 AND/OR 优先级、正反向清单和 NULL 由实际命中行验证', () => {
    const source = appendFilterGroups(model(cond({ id: 'c1', column: 'id' })), [
      { join: 'OR', conditions: [{ column: 'id', operator: 'eq', value: '2' }] },
      { join: 'AND', conditions: [{ column: 'note', operator: 'isNotNull' }] },
    ]);
    const db = new DatabaseSync(':memory:');
    try {
      for (const op of ['in', 'notIn'] as const) {
        const plan = planColumnQuickFilter(source, 'note', op, "'',NULL");
        const applied = plan.build('apply')!;
        expect(applied).toEqual(plan.build('draft'));
        const { sql, params } = buildWhere(applied);
        expect(sql).toBe('(`id` = ? OR `id` = ? AND `note` IS NOT NULL) AND (`note` ' +
          (op === 'in' ? 'IN (?) OR `note` IS NULL)' : 'NOT IN (?) AND `note` IS NOT NULL)'));
        expect(params).toEqual(['1', '2', '']);
        const stmt = db.prepare("WITH t(id,note) AS (VALUES ('1','a'),('2',''),('2',NULL),('3',NULL)) SELECT id FROM t WHERE " + sql);
        expect(stmt.all(...params as string[]).map(row => row.id)).toEqual(op === 'in' ? ['2'] : ['1']);
        expect(buildWhere(applied, { ...pg, startAt: 4 })).toMatchObject({
          sql: '("id" = $4 OR "id" = $5 AND "note" IS NOT NULL) AND ("note" ' +
            (op === 'in' ? 'IN ($6) OR "note" IS NULL)' : 'NOT IN ($6) AND "note" IS NOT NULL)'),
          params,
        });
      }
    } finally { db.close(); }
  });
});

describe('列头快筛转入完整筛选草稿', () => {
  const columns = ['id', 'note'].map((name, index) => ({
    ...col(name, 'text'),
    postgres: { oid: 25, attributeNumber: index + 1, typeKind: 'b', generated: false, insertable: true, updatable: true },
  }));
  const pg = { dialect: 'postgresql' as const, columns };
  const base = model(cond({ id: 'c1', column: 'id', value: '42' }), cond({ id: 'c2', column: 'note', enabled: false }));

  it.each(['eq', 'contains', 'in', 'notIn'] as const)('%s 快筛拒绝不可绑定的值，直接应用和转入草稿共用规则', operator => {
    const list = operator === 'in' || operator === 'notIn';
    const raw = (value: string) => list ? 'NULL,正常,' + value : value;
    for (const postgres of [false, true]) {
      for (const value of ['隐私\ud800', '\udfff隐私', ...(postgres ? ['隐私\0'] : [])]) {
        const plan = planColumnQuickFilter(base, 'note', operator, raw(value), postgres);
        expect(plan.applyReason).toMatch(value.includes('\0') ? /PostgreSQL.*NUL/ : /Unicode/);
        expect(plan.applyReason).not.toMatch(/隐私|正常/);
        expect(plan.draftReason).toBe(plan.applyReason);
        expect(plan.build('apply')).toBeNull();
        expect(plan.build('draft')).toBeNull();
      }
      for (const value of ['x�', 'x😺', ...(postgres ? [] : ['x\0'])]) {
        const plan = planColumnQuickFilter(base, 'note', operator, raw(value), postgres);
        expect(plan.applyReason).toBe('');
        const filter = plan.build('apply')!;
        expect(filter).toEqual(plan.build('draft'));
        expect(buildWhere(filter, postgres ? pg : undefined).params).toContain(operator === 'contains' ? '%' + value + '%' : value);
      }
    }
    const noValue = planColumnQuickFilter(base, 'note', 'isNull', '残留\0\ud800', true);
    expect(noValue.applyReason).toBe('');
    expect(buildWhere(noValue.build('apply')!, pg).params).toEqual(['42']);
  });

  it.each(['eq', 'contains', 'in', 'notIn'] as const)('%s 空输入预选列但不生效，原条件不被修改', operator => {
    const before = structuredClone(base);
    const plan = planColumnQuickFilter(base, 'note', operator, '');
    expect(plan.build('apply')).toBeNull();
    const draft = plan.build('draft')!;
    expect(draft.groups[1].conditions[0]).toMatchObject({ column: 'note', operator });
    expect(isConditionComplete(draft.groups[1].conditions[0])).toBe(false);
    expect(buildWhere(draft)).toEqual(buildWhere(base));
    expect(buildWhere(draft, pg)).toEqual(buildWhere(base, pg));
    expect(base).toEqual(before);
  });

  it.each([
    ['eq', 'NULL', 'isNull'], ['ne', '\\N', 'isNotNull'], ['eq', "''", 'eq'], ['ne', "''", 'ne'],
    ['contains', " O'Reilly% ", 'contains'], ['isNull', '', 'isNull'],
  ] as const)('%s 输入 %s 与直接应用使用同一条件', (operator, raw, resolved) => {
    const plan = planColumnQuickFilter(base, 'note', operator, raw);
    const draft = plan.build('draft')!;
    expect(draft).toEqual(plan.build('apply'));
    expect(draft.groups[1].conditions[0].operator).toBe(resolved);
    if (raw === "''") expect(buildWhere(draft, pg).params).toEqual(['42', '']);
    if (operator === 'contains') {
      expect(buildWhere(draft, pg).params).toEqual(['42', "% O'Reilly\\% %"]);
      expect(buildWhere(draft).params).toEqual(['42', "% O'Reilly% %"]);
    }
    const restored = removeConditionFromModel(draft, draft.groups[1].conditions[0].id);
    expect(restored.model).toEqual(base);
  });

  it.each(['in', 'notIn'] as const)('%s 保留混合 NULL、空串、去重和排除语义', operator => {
    const plan = planColumnQuickFilter(base, 'note', operator, "a, '', a, NULL");
    const draft = plan.build('draft')!;
    expect(draft).toEqual(plan.build('apply'));
    const negative = operator === 'notIn';
    const sql = negative ? 'NOT IN ($2, $3) AND "note" IS NOT NULL' : 'IN ($2, $3) OR "note" IS NULL';
    expect(buildWhere(draft, pg)).toMatchObject({ sql: '"id" = $1 AND ("note" ' + sql + ')', params: ['42', 'a', ''] });
    expect(buildWhere(draft).params).toEqual(['42', 'a', '']);
    expect(draft.groups[0]).toEqual(base.groups[0]);
  });

  it('非法输入和超限仍拦截，组间 OR 可预选空条件并在填写后约束前面整体', () => {
    for (const [op, raw] of [['contains', 'NULL'], ['gt', "''"], ['in', ' , , ']] as const) {
      const invalid = planColumnQuickFilter(base, 'note', op, raw);
      expect(invalid.draftReason).not.toBe('');
      expect(invalid.build('draft')).toBeNull();
      expect(invalid.build('apply')).toBeNull();
    }
    const or = appendFilterGroups(base, [{ join: 'OR', conditions: [{ column: 'note', operator: 'isNull' }] }]);
    const blank = planColumnQuickFilter(or, 'note', 'eq', '');
    expect(blank.draftReason).toBe('');
    expect(blank.build('apply')).toBeNull();
    const draft = blank.build('draft')!;
    expect(buildWhere(draft, pg)).toEqual(buildWhere(or, pg));
    draft.groups[2].conditions[0].value = 'ready';
    expect(buildWhere(draft, pg)).toMatchObject({ sql: '("id" = $1 OR "note" IS NULL) AND "note" = $2', params: ['42', 'ready'] });
    const values = Array.from({ length: QUICK_IN_LIMIT }, (_, i) => String(i)).join(',');
    expect(planColumnQuickFilter(null, 'id', 'in', values).build('draft')).not.toBeNull();
    const tooMany = planColumnQuickFilter(null, 'id', 'in', values + ',other');
    expect(tooMany.draftReason).toContain(String(QUICK_IN_LIMIT));
    expect(tooMany.build('draft')).toBeNull();
    expect(buildWhere(tooMany.build('apply')!).params).toHaveLength(QUICK_IN_LIMIT);
    expect(tooMany.summary).toContain('上限');
  });
});
