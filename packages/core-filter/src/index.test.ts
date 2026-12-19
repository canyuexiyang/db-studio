import { describe, it, expect } from 'vitest';
import {
  operatorsForColumn,
  suggestMultiSelect,
  enumOptions,
  emptyFilter,
  blankFilter,
  stripPlaceholderConditions,
  isFilterEmpty,
  conditionCount,
  effectiveConditionCount,
  nextId,
  formatListInput,
  parseListInput,
  isConditionComplete,
  isConditionActive,
  textToParam,
  buildWhere,
  filterByCellValue,
  quickFiltersForColumn,
  toOpenTableFilter,
  filterableColumns,
  needsValue,
  isRangeOperator,
  isListOperator,
  OPERATOR_LABELS,
  type FilterModel,
} from './index.js';
import type { ColumnMeta, TableMeta } from '@dbstudio/core-schema-cache';

function col(name: string, over: Partial<ColumnMeta> = {}): ColumnMeta {
  return {
    name,
    dataType: 'varchar(64)',
    nullable: true,
    defaultValue: null,
    comment: null,
    isPrimaryKey: false,
    isUnique: false,
    autoIncrement: false,
    charset: null,
    collation: null,
    ...over,
  };
}

function cond(over: Partial<Parameters<typeof buildWhere>[0]['groups'][0]['conditions'][0]> = {}) {
  return { id: 'c1', column: 'status', operator: 'eq' as const, value: 'paid', ...over };
}

function model(conditions: ReturnType<typeof cond>[], groupOver: Partial<{ id: string; logic: 'AND' | 'OR'; join: 'AND' | 'OR' }> = {}) {
  return { groups: [{ id: 'g1', logic: 'AND' as const, conditions, ...groupOver }] };
}

describe('操作符按字段类型动态变化', () => {
  it('MySQL ENUM/SET 逐项反转义，PG 沿用已有数组，声明损坏时不提供半截选项', () => {
    const data = String.raw` ( 'a,b', 'it''s', 'a\'b', 'C:\\temp', '', ' 前 后 ', '🐋', 'NULL' ) `;
    for (const kind of ['ENUM', 'sEt']) {
      const column = col('v', { dataType: ' ' + kind + data });
      expect(suggestMultiSelect(column)).toBe(true);
      expect(enumOptions(column)).toEqual(['a,b', "it's", "a'b", 'C:\\temp', '', ' 前 后 ', '🐋', 'NULL']);
      expect(enumOptions(col('v', { dataType: kind + "('ok', 'bad'x)" }))).toEqual([]);
      expect(enumOptions({ ...column, postgres: {
        oid: 12345, attributeNumber: 1, typeKind: 'e', generated: false, insertable: true, updatable: true,
        enumValues: ['pg,a', "pg'b", '', 'NULL'],
      } })).toEqual(['pg,a', "pg'b", '', 'NULL']);
    }
  });

  it.each([['in', 'IN'], ['notIn', 'NOT IN']] as const)('%s 的枚举选择保留字面值，手填仍识别空值标记', (operator, op) => {
    const values = ['NULL', '\\N', '', 'a,b', "it's", ' 前 后 '];
    const choice = model([cond({ operator, values, exactValue: 'literal' })]);
    const sql = '`status` ' + op + ' (?, ?, ?, ?, ?, ?)';
    expect(buildWhere(choice)).toEqual({ sql, params: values,
      preview: 'WHERE `status` ' + op + " ('NULL', _utf8mb4 X'5c4e', '', 'a,b', 'it''s', ' 前 后 ')" });
    expect(buildWhere(choice, { dialect: 'mysql', view: true })).toMatchObject({ sql, params: values });
    expect(buildWhere(model([cond({ operator, values })]))).toEqual({ sql, params: [null, null, ...values.slice(2)],
      preview: 'WHERE `status` ' + op + " (NULL, NULL, '', 'a,b', 'it''s', ' 前 后 ')" });
  });

  it('数值字段不给"包含"', () => {
    const ops = operatorsForColumn(col('amount', { dataType: 'decimal(12,2)' }));
    expect(ops).not.toContain('contains');
    expect(ops).toContain('gt');
    expect(ops).toContain('between');
  });

  it('文本字段给包含/开头/结尾/正则', () => {
    const ops = operatorsForColumn(col('name', { dataType: 'varchar(64)' }));
    for (const o of ['contains', 'notContains', 'startsWith', 'endsWith', 'regexp']) {
      expect(ops).toContain(o);
    }
  });

  it('日期字段给范围比较', () => {
    const ops = operatorsForColumn(col('created_at', { dataType: 'datetime' }));
    expect(ops).toContain('gte');
    expect(ops).not.toContain('contains');
  });

  it('BLOB/二进制字段只给 NULL 判定', () => {
    expect(operatorsForColumn(col('data', { dataType: 'blob' }))).toEqual(['isNull', 'isNotNull']);
    expect(operatorsForColumn(col('g', { dataType: 'geometry' }))).toEqual(['isNull', 'isNotNull']);
  });

  it('ENUM 走文本分支（可做包含匹配）', () => {
    expect(operatorsForColumn(col('s', { dataType: "enum('a','b')" }))).toContain('contains');
  });

  it('未知类型给最保守集合', () => {
    expect(operatorsForColumn(col('x', { dataType: 'weird_type' }))).toEqual(['eq', 'ne', 'isNull', 'isNotNull']);
  });

  it('ENUM/SET 建议下拉多选并给出候选值', () => {
    expect(suggestMultiSelect(col('s', { dataType: "enum('a','b')" }))).toBe(true);
    expect(suggestMultiSelect(col('v', { dataType: 'varchar(10)' }))).toBe(false);
    expect(enumOptions(col('s', { dataType: "enum('paid','unpaid')" }))).toEqual(['paid', 'unpaid']);
    expect(enumOptions(col('v', { dataType: 'varchar(10)' }))).toEqual([]);
  });
});

describe('条件模型', () => {
  it('空模型有一行待填条件', () => {
    const m = emptyFilter();
    expect(conditionCount(m)).toBe(1);
    expect(isFilterEmpty(m)).toBe(false);
  });

  it('无条件的模型视为空', () => {
    expect(isFilterEmpty({ groups: [{ id: 'g', logic: 'AND', conditions: [] }] })).toBe(true);
    expect(isFilterEmpty({ groups: [] })).toBe(true);
  });

  it('nextId 不撞已有 id', () => {
    expect(nextId('c', ['c1', 'c2'])).toBe('c3');
    // 有空洞时补最小可用 id，而不是按长度 +1（那会永远跳过洞）
    expect(nextId('c', ['c1', 'c3'])).toBe('c2');
    expect(nextId('c', [])).toBe('c1');
  });

  it('列表输入按逗号与换行拆分', () => {
    expect(parseListInput('a, b\nc,,')).toEqual(['a', 'b', 'c']);
    expect(parseListInput('')).toEqual([]);
  });

  it('只将明确的两个单引号作为空串，保留重复、普通引号和 NULL 原文', () => {
    expect(parseListInput(",, '', \n  , NULL, \\N, O'Reilly, '', ,")).toEqual(['', 'NULL', '\\N', "O'Reilly", '']);
    expect(parseListInput("'one',\"two\",', '''',NOW()")).toEqual(["'one'", '"two"', "'", "''''", 'NOW()']);
    expect(parseListInput(' , \r\n,, ')).toEqual([]);
  });

  it('单行回显原模型中的两个引号、分隔符、空白、反斜杠与转义前缀，再追加不会改变已有值', () => {
    const values = ['', "''", 'a,b', ' 前后 ', 'a\nb\r\nc', 'C:\\x', '@"x"', 'x"y', '  ', '\t', '@"a,b"', '尾巴'];
    const text = formatListInput(values);
    expect(text).toContain("'',@\"''\",@\"a,b\"");
    expect(text).not.toMatch(/[\r\n]/);
    expect(parseListInput(text)).toEqual(values);
    expect(parseListInput(text + ',next')).toEqual([...values, 'next']);
    expect(formatListInput([])).toBe('');
    expect(formatListInput(["O'Reilly", '"abc"', "''", ''])).toBe("O'Reilly,\"abc\",@\"''\",''");
  });

  it('只解码整项的 JSON 字符串，未完成、尾随文字和无效转义都作为普通输入', () => {
    expect(parseListInput(' @"a,b" , @" a " ,@"a\\nb" , @"x\\"y\\\\z", tail')).toEqual(['a,b', ' a ', 'a\nb', 'x"y\\z', 'tail']);
    expect(parseListInput('@"abc')).toEqual(['@"abc']);
    expect(parseListInput('@"abc"tail,@"bad\\q",@""x,@null')).toEqual(['@"abc"tail', '@"bad\\q"', '@""x', '@null']);
    expect(parseListInput('@"x,y')).toEqual(['@"x', 'y']);
    expect(parseListInput('@"unfinished,'.repeat(20000))).toEqual(Array(20000).fill('@"unfinished'));
  });

  it('完整性判定：为空不需要值，between 需要两个', () => {
    expect(isConditionComplete(cond({ operator: 'isNull' }))).toBe(true);
    // 空串对"等于"有意义（查空串），算已填
    expect(isConditionComplete(cond({ operator: 'eq', value: '' }))).toBe(true);
    expect(isConditionComplete(cond({ operator: 'between', value: '1', value2: '' }))).toBe(false);
    expect(isConditionComplete(cond({ operator: 'in', values: [] }))).toBe(false);
    expect(isConditionComplete(cond({ column: '' }))).toBe(false);
  });

  it('NULL 字面量转为参数 null', () => {
    expect(textToParam('NULL')).toBeNull();
    expect(textToParam('\\N')).toBeNull();
    expect(textToParam('abc')).toBe('abc');
  });

  it('操作符分类辅助', () => {
    expect(needsValue('isNull')).toBe(false);
    expect(needsValue('eq')).toBe(true);
    expect(isRangeOperator('between')).toBe(true);
    expect(isListOperator('in')).toBe(true);
    expect(OPERATOR_LABELS.eq).toBe('等于');
  });
});

/**
 * 🔴 `effectiveConditionCount` 是「UI 说筛了几条」的唯一口径来源
 *    （工具栏徽标、状态栏、WHERE 预览的「N 条有效条件」都读它）。
 *
 * 它必须与 `buildWhere` 的**跳过判据**逐字一致，否则出现最难自查的一类缺陷：
 * 界面宣称「筛选 (2)」，实际 WHERE 里只有 1 条甚至 0 条 —— 数据没变，
 * 而所有单测都绿（因为两边各自"正确"）。所以这里既有分场景断言，
 * 也有一条**跨全部用例的不变量**：生效数 0 ⇔ 生成不出 WHERE。
 */
describe('生效条件数（与 buildWhere 同口径）', () => {
  /** 各种半截行：界面上存在，但不该被算作"已筛选" */
  const halfRows = [
    cond({ id: 'h1', column: '' }),                                    // 没选字段
    cond({ id: 'h2', operator: 'between', value: '1', value2: '' }),   // 缺一端
    cond({ id: 'h3', operator: 'in', values: [] }),                    // 空列表
  ];

  it('半截行不计入生效数，但计入总行数', () => {
    const m = model(halfRows);
    expect(conditionCount(m)).toBe(3);
    expect(effectiveConditionCount(m)).toBe(0);
  });

  it('生效行与半截行混排时只数生效的', () => {
    const m = model([
      cond({ id: 'c1' }),                 // 生效
      ...halfRows,                        // 三条半截
      cond({ id: 'c2', operator: 'isNull', value: undefined }), // 生效（无需填值）
    ]);
    expect(conditionCount(m)).toBe(5);
    expect(effectiveConditionCount(m)).toBe(2);
  });

  it('空模型有一行待填 → 生效数 0（徽标不该亮）', () => {
    // 这条是"点开筛选弹窗、什么都没填就应用"的真实场景：
    // 若生效数跟着 conditionCount 报 1，工具栏会显示「筛选 (1)」而数据一行没变。
    expect(effectiveConditionCount(emptyFilter())).toBe(0);
  });

  it('跨分组累加', () => {
    const m = {
      groups: [
        { id: 'g1', logic: 'AND' as const, conditions: [cond({ id: 'c1' }), cond({ id: 'h', column: '' })] },
        { id: 'g2', logic: 'AND' as const, join: 'OR' as const, conditions: [cond({ id: 'c2', column: 'amount', operator: 'gt', value: '9' })] },
      ],
    };
    expect(effectiveConditionCount(m)).toBe(2);
  });

  it('🔴 不变量：生效数为 0 ⇔ 生成不出 WHERE（口径未漂移）', () => {
    const cases = [
      emptyFilter(),
      model(halfRows),
      model([cond({ id: 'c1' })]),
      model([cond({ id: 'c1' }), ...halfRows]),
      model([cond({ id: 'c1', operator: 'isNull', value: undefined })]),
      {
        groups: [
          { id: 'g1', logic: 'AND' as const, conditions: halfRows },
          { id: 'g2', logic: 'OR' as const, join: 'OR' as const, conditions: [cond({ id: 'c9' })] },
        ],
      },
      // P1-15：全停用的模型同样必须两边一致（否则界面说「筛选 (1)」而数据没变）
      model([cond({ id: 'c1', enabled: false })]),
      model([cond({ id: 'c1', enabled: false }), cond({ id: 'c2', enabled: false, column: 'amount' })]),
    ];
    for (const m of cases) {
      const eff = effectiveConditionCount(m);
      const { sql } = buildWhere(m);
      // 双向蕴含：任一侧变化而另一侧没跟上，就说明两处判据漂移了
      expect(eff === 0 ? sql === '' : sql !== '').toBe(true);
    }
  });
});

describe('临时停用条件（P1-15）', () => {
  /**
   * 语义分界（最容易被写错的一条）：
   *  - **完整性** = 值填够了没有（`isConditionComplete`）
   *  - **启用性** = 用户是否临时关掉它（`enabled !== false`）
   *
   * 停用一条**填得完整**的条件，它在界面上仍然是"填完了"的（不该出现"未填完已跳过"），
   * 只是不参与 WHERE。若某处用 `isConditionComplete` 当唯一判据，停用就会伪装成漏填。
   */
  it('停用不改完整性，只改"是否生效"', () => {
    const off = cond({ id: 'c1', enabled: false });
    expect(isConditionComplete(off)).toBe(true); // 值都在
    expect(isConditionActive(off)).toBe(false); // 但不生效
    expect(isConditionActive(cond({ id: 'c2' }))).toBe(true); // 缺省 = 启用
    expect(isConditionActive(cond({ id: 'c3', enabled: true }))).toBe(true);
    // 停用 + 没填完：仍然不生效（两个条件任一不满足即不生效）
    expect(isConditionActive(cond({ id: 'c4', enabled: false, column: '' }))).toBe(false);
  });

  it('停用条件不计入生效数，但计入总行数', () => {
    const m = model([cond({ id: 'c1' }), cond({ id: 'c2', enabled: false, column: 'amount', operator: 'gt', value: '9' })]);
    expect(conditionCount(m)).toBe(2);
    expect(effectiveConditionCount(m)).toBe(1);
    // 全停用 → 0（工具栏徽标不该亮）
    expect(effectiveConditionCount(model([cond({ id: 'c1', enabled: false })]))).toBe(0);
  });

  it('停用条件不进 SQL，其值也不进参数表', () => {
    const b = buildWhere(
      model([
        cond({ id: 'c1' }),
        cond({ id: 'c2', enabled: false, column: 'amount', operator: 'gt', value: '9' }),
      ]),
    );
    expect(b.sql).toBe('`status` = ?');
    expect(b.params).toEqual(['paid']); // 若把停用条件也编译进来，这里会多一个 '9'
    expect(b.preview).not.toContain('amount');
    expect(b.preview).not.toContain('9');
  });

  it('组首条件被停用时不留前导连接符（SQL 合法性）', () => {
    // 老实现按数组下标取 logic，第一条生效后面跟着 'AND `amount` > ?' 就会生成 "AND ..."
    const b = buildWhere(
      model([
        cond({ id: 'c1', enabled: false }),
        cond({ id: 'c2', column: 'amount', operator: 'gt', value: '9' }),
      ]),
    );
    expect(b.sql).toBe('`amount` > ?');
    expect(b.sql.startsWith('AND')).toBe(false);
    expect(b.sql.startsWith('OR')).toBe(false);
  });

  it('括号只按生效条数决定（一条停用后不该再套括号）', () => {
    const two = buildWhere(model([cond({ id: 'c1' }), cond({ id: 'c2', column: 'amount', operator: 'gt', value: '9' })]));
    expect(two.sql).toBe('(`status` = ? AND `amount` > ?)');

    const oneOff = buildWhere(
      model([
        cond({ id: 'c1' }),
        cond({ id: 'c2', column: 'amount', operator: 'gt', value: '9', enabled: false }),
      ]),
    );
    expect(oneOff.sql).toBe('`status` = ?');
  });

  it('停用跨分组：整组全停用则该组整段消失', () => {
    const b = buildWhere({
      groups: [
        { id: 'g1', logic: 'AND' as const, conditions: [cond({ id: 'c1', enabled: false })] },
        { id: 'g2', logic: 'AND' as const, join: 'OR' as const, conditions: [cond({ id: 'c2', column: 'amount', operator: 'gt', value: '9' })] },
      ],
    });
    expect(b.sql).toBe('`amount` > ?'); // 不留悬空的 OR
    expect(b.preview.startsWith('WHERE `amount`')).toBe(true);
  });
});

describe('WHERE 生成', () => {
  it('单条件：不套多余括号', () => {
    const b = buildWhere(model([cond()]));
    expect(b.sql).toBe('`status` = ?');
    expect(b.params).toEqual(['paid']);
    expect(b.preview).toBe("WHERE `status` = 'paid'");
  });

  it('多条件 AND：加括号', () => {
    const b = buildWhere(
      model([
        cond({ id: 'c1', column: 'status', operator: 'eq', value: 'paid' }),
        cond({ id: 'c2', column: 'amount', operator: 'gt', value: '100', logic: 'AND' }),
      ]),
    );
    expect(b.sql).toBe('(`status` = ? AND `amount` > ?)');
    expect(b.params).toEqual(['paid', '100']);
  });

  it('组内 OR', () => {
    const b = buildWhere(
      model(
        [
          cond({ id: 'c1', column: 'status', operator: 'eq', value: 'paid' }),
          cond({ id: 'c2', column: 'status', operator: 'eq', value: 'unpaid', logic: 'OR' }),
        ],
        { logic: 'OR' },
      ),
    );
    expect(b.sql).toBe('(`status` = ? OR `status` = ?)');
  });

  it('多分组：一层括号，组间用 join 连接', () => {
    const b = buildWhere({
      groups: [
        {
          id: 'g1',
          logic: 'AND',
          conditions: [
            cond({ id: 'c1', column: 'status', operator: 'eq', value: 'paid' }),
            cond({ id: 'c2', column: 'amount', operator: 'gt', value: '100', logic: 'AND' }),
          ],
        },
        {
          id: 'g2',
          logic: 'OR',
          join: 'OR',
          conditions: [
            cond({ id: 'c3', column: 'channel', operator: 'eq', value: 'web' }),
            cond({ id: 'c4', column: 'channel', operator: 'eq', value: 'app', logic: 'OR' }),
          ],
        },
      ],
    });
    expect(b.sql).toBe('(`status` = ? AND `amount` > ?) OR (`channel` = ? OR `channel` = ?)');
    expect(b.params).toEqual(['paid', '100', 'web', 'app']);
  });

  it('仅生效的整体 AND 分组收束顶层 OR，手工旧模型维持原有优先级', () => {
    const old: FilterModel = { groups: ['a', 'b', 'c'].map((value, index) => ({
      id: 'g' + value, logic: 'AND', join: index === 1 ? 'OR' : 'AND',
      conditions: [cond({ id: 'c' + value, value })],
    })) };
    expect(buildWhere(old).sql).toBe('`status` = ? OR `status` = ? AND `status` = ?');
    const added: FilterModel = { groups: [...old.groups, {
      id: 'gd', logic: 'AND', joinAllPrevious: true, conditions: [cond({ id: 'cd', value: 'd' })],
    }] };
    const expected = {
      sql: '(`status` = ? OR `status` = ? AND `status` = ?) AND `status` = ?',
      preview: "WHERE (`status` = 'a' OR `status` = 'b' AND `status` = 'c') AND `status` = 'd'",
      params: ['a', 'b', 'c', 'd'],
    };
    expect(buildWhere(added)).toEqual(expected);
    expect(buildWhere(stripPlaceholderConditions(added)!)).toEqual(expected);
    added.groups[3].conditions[0].enabled = false;
    expect(buildWhere(added)).toEqual(buildWhere(old));
    for (const group of added.groups) group.conditions[0].enabled = false;
    expect(buildWhere(added)).toEqual({ sql: '', preview: '', params: [] });
    added.groups[3].conditions[0].enabled = true;
    expect(buildWhere(added)).toEqual({ sql: '`status` = ?', preview: "WHERE `status` = 'd'", params: ['d'] });
  });

  it('LIKE 系列把 % 拼进参数而非拼进 SQL', () => {
    expect(buildWhere(model([cond({ operator: 'contains', value: 'abc' })])).params).toEqual(['%abc%']);
    expect(buildWhere(model([cond({ operator: 'startsWith', value: 'abc' })])).params).toEqual(['abc%']);
    expect(buildWhere(model([cond({ operator: 'endsWith', value: 'abc' })])).params).toEqual(['%abc']);
    expect(buildWhere(model([cond({ operator: 'notContains', value: 'abc' })])).sql).toBe('`status` NOT LIKE ?');
  });

  it('BETWEEN 用两个参数', () => {
    const b = buildWhere(model([cond({ operator: 'between', value: '10', value2: '20' })]));
    expect(b.sql).toBe('`status` BETWEEN ? AND ?');
    expect(b.params).toEqual(['10', '20']);
  });

  it('IN 按候选值数量生成占位符', () => {
    const b = buildWhere(model([cond({ operator: 'in', values: ['a', 'b', 'c'] })]));
    expect(b.sql).toBe('`status` IN (?, ?, ?)');
    expect(b.params).toEqual(['a', 'b', 'c']);
  });

  it('IN 无候选值 → 不生成条件（绝不产出 IN ()）', () => {
    const b = buildWhere(model([cond({ operator: 'in', values: [] })]));
    expect(b.sql).toBe('');
    expect(b.params).toEqual([]);
  });

  it('IS NULL / IS NOT NULL 不带参数', () => {
    expect(buildWhere(model([cond({ operator: 'isNull' })])).sql).toBe('`status` IS NULL');
    expect(buildWhere(model([cond({ operator: 'isNotNull' })])).params).toEqual([]);
  });

  it('NULL 字面量变成参数 null，SQL 仍是 = ?（MySQL 需要 IS NULL 的场合由操作符决定）', () => {
    const b = buildWhere(model([cond({ operator: 'eq', value: 'NULL' })]));
    expect(b.params).toEqual([null]);
    expect(b.preview).toBe('WHERE `status` = NULL');
  });

  it('不完整的条件被静默跳过（用户边填边看）', () => {
    const b = buildWhere(
      model([
        cond({ id: 'c1', column: 'status', operator: 'eq', value: 'paid' }),
        cond({ id: 'c2', column: '', operator: 'eq', value: 'x', logic: 'AND' }),
        cond({ id: 'c3', column: 'amount', operator: 'between', value: '', value2: '', logic: 'AND' }),
      ]),
    );
    expect(b.sql).toBe('`status` = ?');
    expect(b.params).toEqual(['paid']);
  });

  it('空模型 → 空 WHERE，不产出 "WHERE " 这种半截串', () => {
    const b = buildWhere({ groups: [] });
    expect(b.sql).toBe('');
    expect(b.preview).toBe('');
  });

  it('注入面：值里的引号与分号只做参数，不进 SQL 原文', () => {
    const evil = "x'; DROP TABLE t; --";
    const b = buildWhere(model([cond({ value: evil })]));
    expect(b.sql).toBe('`status` = ?');
    expect(b.params).toEqual([evil]);
    expect(b.sql).not.toContain('DROP');
  });

  it('字段名走 quoteIdentifier，反引号被转义', () => {
    const b = buildWhere(model([cond({ column: 'we`ird' })]));
    expect(b.sql).toBe('`we``ird` = ?');
  });

  it('预览里的单引号翻倍（可直接展示给用户）', () => {
    const b = buildWhere(model([cond({ value: "O'Brien" })]));
    expect(b.preview).toBe("WHERE `status` = 'O''Brien'");
  });
});

describe('筛选参数不能静默丢失字符', () => {
  const column = col('status', {
    postgres: { oid: 25, attributeNumber: 1, typeKind: 'b', generated: false, insertable: true, updatable: true },
  });
  const pg = { dialect: 'postgresql' as const, columns: [column] };

  it.each(['\ud800', '\udbff', '\udc00', '\udfff', '\udc00\ud800', '\ud800x\udc00'])(
    '两种方言拒绝不完整的 Unicode 字符 %j，错误不含原文', malformed => {
      const value = '保密' + malformed + '内容';
      const conditions = [
        cond({ value }), cond({ value, operator: 'ne', exactValue: 'literal' }),
        cond({ value, operator: 'contains', exactValue: 'literal' }),
        cond({ value, operator: 'between', value2: 'z' }),
        cond({ value: 'a', operator: 'between', value2: value }),
        cond({ operator: 'in', values: ['正常', value] }),
        cond({ operator: 'notIn', values: [value, '正常'] }),
      ];
      for (const options of [undefined, pg]) {
        for (const condition of conditions) {
          const filter = model([cond({ id: 'first' }), condition]);
          expect(() => buildWhere(filter, options)).toThrow(/Unicode/);
          expect(() => toOpenTableFilter(filter, options)).toThrow(/Unicode/);
          expect(() => buildWhere(filter, options)).not.toThrow(/保密|内容|正常/);
        }
      }
      expect(() => buildWhere(model([cond({ operator: 'regexp', value })]))).toThrow(/Unicode/);
    },
  );

  it('只校验真正参与绑定的参数，停用、不完整、空占位和无值操作符保留原语义', () => {
    const value = 'x\ud809\0';
    const filter = model([
      cond({ id: 'off', value, enabled: false }), cond({ id: 'empty', value, column: '' }),
      cond({ id: 'half', operator: 'between', value, value2: '' }),
      cond({ id: 'none', operator: 'isNull', value }),
      cond({ id: 'one', operator: 'eq', value: '正常', value2: value, values: [value] }),
      cond({ id: 'list', operator: 'in', value, values: ['😺', '\ufffd', '\ud800\udc00', '\udbff\udfff'] }),
    ]);
    for (const options of [undefined, pg]) {
      expect(buildWhere(filter, options).params).toEqual(['正常', '😺', '\ufffd', '\ud800\udc00', '\udbff\udfff']);
      expect(toOpenTableFilter(emptyFilter(), options)).toBeNull();
    }
    filter.groups[0].conditions[0].enabled = true;
    expect(() => buildWhere(filter)).toThrow(/Unicode/);
  });

  it('PostgreSQL 拒绝参数中的真实 NUL，合法 bytea 与 MySQL NUL 保留', () => {
    const value = 'x\0y';
    for (const condition of [
      cond({ value }), cond({ value, operator: 'notContains' }), cond({ operator: 'between', value: 'a', value2: value }),
      cond({ operator: 'in', values: ['a', value] }),
    ]) {
      const filter = model([condition]);
      expect(() => buildWhere(filter, pg)).toThrow(/PostgreSQL.*NUL/);
      expect(buildWhere(filter).params.some(x => typeof x === 'string' && x.includes(value))).toBe(true);
      expect(buildWhere(filter).preview).not.toContain('\0');
    }
    const bytes = { ...pg, columns: [{ ...column, postgres: { ...column.postgres!, oid: 17 } }] };
    expect(buildWhere(model([cond({ value: '00ff', exactValue: 'hex' })]), bytes).params).toEqual(['\\x00ff']);
    expect(buildWhere(model([cond({ value: '\\x00ff', exactValue: 'literal' })]), bytes).params).toEqual(['\\x00ff']);
  });

  it('清单回显孤立代理项时保留可修订的 JSON 转义，不混淆真实替换符和配对字符', () => {
    const text = '@"x\\ud809",@"x\\udfee",x�,x😺';
    const parsed = parseListInput(text);
    expect(parsed).toEqual(['x\ud809', 'x\udfee', 'x�', 'x😺']);
    expect(formatListInput(parsed)).toBe(text);
  });
});

describe('MySQL 视图筛选预览', () => {
  const view = { dialect: 'mysql', view: true } as const;
  it.each([
    ["O'Brien", '1327972978,6907246'], ['\\', '92'], ['A\r\nB', '1091373634'],
    ['x\0a', '7864417'], ['\0\0😺☀', '0,0,4036991162,14850176'],
    ['\r\n\0\0', '218759168'], ['´°\u0085\u2028\u2029', '3266626224,3263554176,2833416361'],
  ])('特殊值 %j 以无符号大端字节表示，普通表和真正执行的内容不变', (value, decimal) => {
    const filter = model([cond({ column: 'a?`b', value })]);
    const sql = '`a?``b` = ?';
    const ordinary = value === "O'Brien" ? "'O''Brien'" : "_utf8mb4 X'" + Buffer.from(value).toString('hex') + "'";
    expect(buildWhere(filter, view)).toEqual({ sql, params: [value], preview: 'WHERE `a?``b` = CHAR(' + decimal + ' USING utf8mb4)' });
    expect(buildWhere(filter)).toEqual({ sql, params: [value], preview: 'WHERE `a?``b` = ' + ordinary });
    expect(buildWhere(filter, { dialect: 'mysql', view: false })).toEqual(buildWhere(filter));
    expect(toOpenTableFilter(filter)).toEqual({ where: sql, params: [value] });
  });

  it('区间、清单和精确包含仅转义特殊参数，保留 NULL 和普通字面量', () => {
    const filter = model([
      cond({ operator: 'between', value: 'a\n', value2: '客户🐱' }),
      cond({ operator: 'in', values: ['x\\y', '', 'NULL', "a'b"] }),
      cond({ operator: 'contains', value: 'a%_\\!', exactValue: 'literal' }),
    ]);
    expect(buildWhere(filter, view)).toEqual({
      sql: "(`status` BETWEEN ? AND ? AND `status` IN (?, ?, ?, ?) AND `status` LIKE ? ESCAPE '!')",
      params: ['a\n', '客户🐱', 'x\\y', '', null, "a'b", '%a!%!_\\!!%'],
      preview: "WHERE (`status` BETWEEN CHAR(24842 USING utf8mb4) AND '客户🐱' " +
        "AND `status` IN (CHAR(7887993 USING utf8mb4), '', NULL, CHAR(6367074 USING utf8mb4)) " +
        "AND `status` LIKE CHAR(627122469,559897633,8485 USING utf8mb4) ESCAPE '!')",
    });
  });

  it('长输入跨块保留尾部与每个前置零，不让无效 Unicode 在预览中被替换', () => {
    const value = '\0💡'.repeat(32_768) + '\\';
    const filter = model([cond({ value })]);
    expect(buildWhere(filter, view)).toEqual({
      sql: '`status` = ?', params: [value],
      preview: 'WHERE `status` = CHAR(' + '0,4036989601,'.repeat(32_768) + '92 USING utf8mb4)',
    });
    expect(() => buildWhere(model([cond({ value: "'\ud800" })]), view)).toThrow(/Unicode/);
  });
});

describe('PostgreSQL 预览同时适用于标准与非标准字符串模式', () => {
  const column = col('status', {
    postgres: { oid: 25, attributeNumber: 1, typeKind: 'b', generated: false, insertable: true, updatable: true },
  });
  const options = { dialect: 'postgresql' as const, columns: [column], startAt: 7 };

  it.each([
    ['contains', 'LIKE', '%', '%'], ['notContains', 'NOT LIKE', '%', '%'],
    ['startsWith', 'LIKE', '', '%'], ['endsWith', 'LIKE', '%', ''],
  ] as const)('%s 先按 LIKE 规则处理，再对预览文本转义', (operator, op, start, end) => {
    const value = "O'_%\\\n";
    const built = buildWhere(model([cond({ operator, value })]), options);
    expect(built).toEqual({
      sql: '"status" ' + op + ' $7',
      params: [start + "O'\\_\\%\\\\\n" + end],
      preview: 'WHERE "status" ' + op + " E'" + start + String.raw`O''\\_\\%\\\\\u000a` + end + "'",
    });
    expect(buildWhere(model([cond({ operator, value: "O'Reilly" })]), options).preview)
      .toBe('WHERE "status" ' + op + " '" + start + "O''Reilly" + end + "'");
  });

  it.each([['eq', '='], ['ne', '<>'], ['lt', '<'], ['lte', '<='], ['gt', '>'], ['gte', '>=']] as const)(
    '%s 保留路径、尾反斜杠、引号及混合控制字符的绑定', (operator, op) => {
      const value = "a\\'尾\r\n\x1a\u0085\u2028\u2029\\";
      expect(buildWhere(model([cond({ operator, value })]), options)).toEqual({
        sql: '"status" ' + op + ' $7', params: [value],
        preview: 'WHERE "status" ' + op + String.raw` E'a\\''尾\u000d\u000a\u001a\u0085\u2028\u2029\\'`,
      });
    },
  );

  it.each([['in', 'IN'], ['notIn', 'NOT IN']] as const)('%s 和区间逐值转义，保持占位顺序', (operator, op) => {
    const values = ['', 'NULL', '\\N', 'x\\n', 'x\n', "O'Brien"];
    const result = buildWhere(model([
      cond({ id: 'a', operator: 'between', value: '首\t', value2: '尾' }),
      cond({ id: 'b', operator, values }),
    ]), options);
    expect(result).toEqual({
      sql: '("status" BETWEEN $7 AND $8 AND "status" ' + op + ' ($9, $10, $11, $12, $13, $14))',
      params: ['首\t', '尾', ...values],
      preview: String.raw`WHERE ("status" BETWEEN E'首\u0009' AND '尾' AND "status" ` + op +
        String.raw` ('', 'NULL', E'\\N', E'x\\n', E'x\u000a', 'O''Brien'))`,
    });
  });

  it('bytea 的显式十六进制和历史文本都只绑定一条反斜杠', () => {
    const bytes = { ...options, columns: [{ ...column, postgres: { ...column.postgres!, oid: 17 } }] };
    for (const value of ['', '00ff']) {
      const filter = model([cond({ value, exactValue: 'hex' })]);
      const expected = { sql: '"status" = $7', params: ['\\x' + value], preview: "WHERE \"status\" = E'\\\\x" + value + "'" };
      expect(buildWhere(filter, bytes)).toEqual(expected);
      expect(buildWhere(model([cond({ value: '\\x' + value, exactValue: 'literal' })]), bytes)).toEqual(expected);
    }
  });
});

describe('快捷筛选', () => {
  it.each([
    ['discount 10%', '%discount 10!%%'],
    ['x_y', '%x!_y%'],
    ['!%_', '%!!!%!_%'],
    ['!!', '%!!!!%'],
    ['a\\b', '%a\\b%'],
    ['x\\', '%x\\%'],
    ['中_🌙', '%中!_🌙%'],
    ["O'Reilly", "%O'Reilly%"],
    ['\n%\\_!', '%\n!%\\!_!!%'],
    ['  a  ', '%  a  %'],
    ['NULL', '%NULL%'],
    ['\\N', '%\\N%'],
    ['', '%%'],
  ])('MySQL 单元格包含 %j 只在两端添加通配符，旧模型仍使用原模式', (value, pattern) => {
    const entry = cond({ ...filterByCellValue('status', value), operator: 'contains' });
    const literal = /[\\\n]/.test(pattern)
      ? "_utf8mb4 X'" + Buffer.from(pattern).toString('hex') + "'"
      : "'" + pattern.replaceAll("'", "''") + "'";
    const filter = model([entry]);
    const result = buildWhere(filter);
    expect(result).toEqual({
      sql: "`status` LIKE ? ESCAPE '!'",
      params: [pattern],
      preview: 'WHERE `status` LIKE ' + literal + " ESCAPE '!'",
    });
    expect(toOpenTableFilter(filter)).toEqual({ where: result.sql, params: [pattern] });
    expect(entry.value).toBe(value);
    const legacy = buildWhere(model([cond({ operator: 'contains', value })]));
    expect(legacy.sql).toBe('`status` LIKE ?');
    expect(legacy.params).toEqual(['%' + value + '%']);
    expect(legacy.preview).not.toContain(' ESCAPE ');
  });

  it('PostgreSQL 包含匹配始终沿用原来的反斜杠转义', () => {
    const column = col('status', {
      postgres: { oid: 25, attributeNumber: 1, typeKind: 'b', generated: false, insertable: true, updatable: true },
    });
    const options = { dialect: 'postgresql' as const, columns: [column], startAt: 3 };
    const entry = cond({ operator: 'contains', value: '!%_\\' });
    const original = buildWhere(model([entry]), options);
    expect(original).toEqual({
      sql: '"status" LIKE $3',
      params: ['%!\\%\\_\\\\%'],
      preview: String.raw`WHERE "status" LIKE E'%!\\%\\_\\\\%'`,
    });
    expect(buildWhere(model([{ ...entry, exactValue: 'literal' }]), options)).toEqual(original);
  });

  it.each(['NULL', '\\N', ' NULL '])('精确快筛保留字符串 %j，不当作 SQL NULL', (value) => {
    for (const operator of ['eq', 'ne'] as const) {
      const condition = { ...filterByCellValue('status', value), operator };
      const result = buildWhere(model([cond(condition)]));
      expect(result.params).toEqual([value]);
      expect(result.preview).toContain("'");
    }
  });
  it('按单元格值筛选：NULL 走 isNull', () => {
    expect(filterByCellValue('status', null)).toMatchObject({ column: 'status', operator: 'isNull' });
    expect(filterByCellValue('status', 'paid')).toMatchObject({ column: 'status', operator: 'eq', value: 'paid' });
    expect(filterByCellValue('n', 0)).toMatchObject({ operator: 'eq', value: '0' });
  });

  it('列头漏斗只给常用条件', () => {
    expect(quickFiltersForColumn(col('name', { dataType: 'varchar(10)' }))).toEqual(['eq', 'contains', 'isNull', 'isNotNull']);
    // 数值字段没有 contains
    expect(quickFiltersForColumn(col('n', { dataType: 'int' }))).toEqual(['eq', 'isNull', 'isNotNull']);
  });

  it('MySQL 表查询只包装正则参数，问号列名、分组、其他绑定和可读预览不变', () => {
    const pattern = '^utf8mb[34]$';
    const filter = model([
      cond({ column: 'a?`b', operator: 'regexp', value: pattern }),
      cond({ column: 'REGEXP ?', operator: 'eq', value: '?' }),
      cond({ operator: 'regexp', value: 'NULL', logic: 'OR' }),
      cond({ operator: 'regexp', enabled: false, value: 'ignored' }),
    ]);
    const params = [pattern, '?', 'NULL'];
    const ordinary = {
      sql: '(`a?``b` REGEXP ? AND `REGEXP ?` = ? OR `status` REGEXP ?)',
      preview: "WHERE (`a?``b` REGEXP '^utf8mb[34]$' AND `REGEXP ?` = '?' OR `status` REGEXP 'NULL')",
      params,
    };
    expect(buildWhere(filter)).toEqual(ordinary);
    expect(buildWhere(filter, { dialect: 'mysql', view: true })).toEqual(ordinary);
    expect(toOpenTableFilter(filter)).toEqual({
      where: '(`a?``b` REGEXP CONCAT(?) AND `REGEXP ?` = ? OR `status` REGEXP CONCAT(?))',
      params,
    });
  });

  it('正则原文不进入执行 SQL，保留 Unicode 校验和 PostgreSQL 操作符限制', () => {
    const value = "^(O'Reilly|\\\\|中文\\?)$";
    const filter = model([cond({ operator: 'regexp', value })]);
    expect(toOpenTableFilter(filter)).toEqual({ where: '`status` REGEXP CONCAT(?)', params: [value] });
    expect(() => toOpenTableFilter(model([cond({ operator: 'regexp', value: '\ud800' })]))).toThrow(/Unicode/);
    const pg = { dialect: 'postgresql' as const, startAt: 4, columns: [col('status', {
      postgres: { oid: 25, attributeNumber: 1, typeKind: 'b', generated: false, insertable: true, updatable: true },
    })] };
    expect(() => toOpenTableFilter(filter, pg)).toThrow(/不支持/);
    expect(toOpenTableFilter(model([cond({ value })]), pg)).toEqual({ where: '"status" = $4', params: [value] });
  });

  it('toOpenTableFilter：无有效条件返回 null', () => {
    expect(toOpenTableFilter({ groups: [] })).toBeNull();
    expect(toOpenTableFilter(model([cond()]))).toEqual({ where: '`status` = ?', params: ['paid'] });
  });

  it('filterableColumns 排除二进制列', () => {
    const t: TableMeta = {
      name: 't',
      kind: 'table',
      comment: null,
      estimatedRows: 10,
      engine: 'InnoDB',
      collation: null,
      columns: [col('a'), col('b', { dataType: 'blob' })],
    };
    expect(filterableColumns(t).map((c) => c.name)).toEqual(['a']);
  });

  /**
   * T24 回归：`emptyFilter()` 自带的占位条件**只能**给筛选器当种子。
   * 一旦它被追加进已生效模型，条件条上就会永久挂一条「未填完」——
   * 它不进 WHERE，用户会以为筛选没生效（本次 e2e 就是这么红的）。
   */
  it('blankFilter 不带占位条件（不像 emptyFilter）', () => {
    expect(conditionCount(blankFilter())).toBe(0);
    expect(effectiveConditionCount(blankFilter())).toBe(0);
    // 正向对照：emptyFilter 就是带一条占位行的种子模型
    expect(conditionCount(emptyFilter())).toBe(1);
    expect(effectiveConditionCount(emptyFilter())).toBe(0);
  });

  it('stripPlaceholderConditions 剔掉空列条件、保留「有列但未填完」的条件', () => {
    const model = {
      groups: [
        {
          id: 'g1',
          logic: 'AND' as const,
          conditions: [
            { id: 'c1', column: '', operator: 'eq' as const, value: '' },
            { id: 'c2', column: 'status', operator: 'eq' as const, value: 'paid' },
          ],
        },
      ],
    };
    const out = stripPlaceholderConditions(model);
    expect(out?.groups[0].conditions.map((c) => c.id)).toEqual(['c2']);
    // 负向对照：不清洗时 buildWhere 会静默跳过占位条件，但条件计数会多算
    expect(conditionCount(model)).toBe(2);
    expect(effectiveConditionCount(model)).toBe(1);
  });

  it('stripPlaceholderConditions 全是占位条件时返回 null（等价于没有筛选）', () => {
    expect(stripPlaceholderConditions(emptyFilter())).toBeNull();
    expect(stripPlaceholderConditions(null)).toBeNull();
    expect(stripPlaceholderConditions(blankFilter())).toBeNull();
    // 有列但值为空 —— 用户写了一半的条件，不能被当成占位剔掉
    const half = model([{ id: 'c1', column: 'status', operator: 'eq' as const, value: '' }]);
    expect(stripPlaceholderConditions(half)?.groups[0].conditions).toHaveLength(1);
  });
});

describe('MySQL 预览按完整绑定值生成，不依赖会话的反斜杠转义规则', () => {
  const hexText = (s: string) => `_utf8mb4 X'${Buffer.from(s).toString('hex')}'`;

  it('含 NUL 或反斜杠的条件使用文本字面量，让列决定排序规则', () => {
    const result = buildWhere(model([
      cond({ id: 'a', value: 'x\0a' }),
      cond({ id: 'b', operator: 'in', values: ['X\\a', 'X\\b', 'x\0a'] }),
      cond({ id: 'c', operator: 'startsWith', value: 'x\\%' }),
    ]));
    expect(result).toEqual({
      sql: '(`status` = ? AND `status` IN (?, ?, ?) AND `status` LIKE ?)',
      params: ['x\0a', 'X\\a', 'X\\b', 'x\0a', 'x\\%%'],
      preview: "WHERE (`status` = _utf8mb4 X'780061' AND `status` IN (_utf8mb4 X'585c61', _utf8mb4 X'585c62', " +
        "_utf8mb4 X'780061') AND `status` LIKE _utf8mb4 X'785c2525')",
    });
  });

  it.each([
    ['contains', 'LIKE', '%', '%'],
    ['notContains', 'NOT LIKE', '%', '%'],
    ['startsWith', 'LIKE', '', '%'],
    ['endsWith', 'LIKE', '%', ''],
    ['regexp', 'REGEXP', '', ''],
  ] as const)('%s 正确处理单引号、问号和通配符，保留原参数', (operator, op, prefix, suffix) => {
    const value = "O'Reilly?%_";
    const result = buildWhere(model([cond({ column: 's?t', operator, value })]));
    expect(result.sql).toBe('`s?t` ' + op + ' ?');
    expect(result.params).toEqual([prefix + value + suffix]);
    expect(result.preview).toBe("WHERE `s?t` " + op + " '" + prefix + "O''Reilly?%_" + suffix + "'");

    const special = "路径\\'_%";
    const pattern = prefix + special + suffix;
    const escaped = buildWhere(model([cond({ operator, value: special })]));
    expect(escaped.params).toEqual([pattern]);
    expect(escaped.preview).toBe('WHERE `status` ' + op + ' ' + hexText(pattern));
  });

  it.each(['\\', '\0', '\b', '\t', '\n', '\r', '\x1a', '\x1f', '\x7f', '\u0085', '\u2028', '\u2029'])(
    '预览中的特殊字符 %j 连同中文及补充平面字符按 UTF-8 展示', (separator) => {
      const value = "中文" + separator + "𠮷'尾";
      expect(buildWhere(model([cond({ value })]))).toEqual({
        sql: '`status` = ?', params: [value], preview: 'WHERE `status` = ' + hexText(value),
      });
    },
  );

  it.each([['ne', '!='], ['gt', '>'], ['gte', '>='], ['lt', '<'], ['lte', '<=']] as const)(
    '%s 预览处理末尾反斜杠', (operator, op) => {
      const value = 'tail\\';
      const result = buildWhere(model([cond({ operator, value })]));
      expect(result.sql).toBe('`status` ' + op + ' ?');
      expect(result.params).toEqual([value]);
      expect(result.preview).toBe('WHERE `status` ' + op + ' ' + hexText(value));
    },
  );

  it.each([['in', 'IN'], ['notIn', 'NOT IN']] as const)('%s 与 BETWEEN 混用仍保留参数顺序、NULL 和空串', (operator, op) => {
    const values = ["O'Brien", 'NULL', '', 'a\tb'];
    const result = buildWhere(model([
      cond({ id: 'a', operator: 'between', value: 'a\n', value2: 'z' }),
      cond({ id: 'b', operator, values }),
    ]));
    expect(result.sql).toBe('(`status` BETWEEN ? AND ? AND `status` ' + op + ' (?, ?, ?, ?))');
    expect(result.params).toEqual(['a\n', 'z', "O'Brien", null, '', 'a\tb']);
    expect(result.preview).toBe("WHERE (`status` BETWEEN _utf8mb4 X'610a' AND 'z' AND `status` " +
      op + " ('O''Brien', NULL, '', _utf8mb4 X'610962'))");
  });

  it('精确文本反斜杠 N 与 NULL、二进制值互不混淆', () => {
    const result = buildWhere(model([
      cond({ id: 'a', value: '\\N', exactValue: 'literal' }),
      cond({ id: 'b', value: '\\N' }),
      cond({ id: 'c', value: '0027', exactValue: 'hex' }),
    ]));
    expect(result).toEqual({
      sql: '(`status` = ? AND `status` = ? AND `status` = UNHEX(?))',
      params: ['\\N', null, '0027'],
      preview: "WHERE (`status` = _utf8mb4 X'5c4e' AND `status` = NULL AND `status` = UNHEX('0027'))",
    });
  });

  it('PostgreSQL 继续使用原来的模式转义和参数编号', () => {
    const column = col('status', {
      postgres: { oid: 25, attributeNumber: 1, typeKind: 'b', generated: false, insertable: true, updatable: true },
    });
    const result = buildWhere(model([cond({ operator: 'contains', value: "O'_%\\" })]), {
      dialect: 'postgresql', columns: [column], startAt: 3,
    });
    expect(result).toEqual({
      sql: '"status" LIKE $3',
      params: ["%O'\\_\\%\\\\%"],
      preview: String.raw`WHERE "status" LIKE E'%O''\\_\\%\\\\%'`,
    });
  });
});
