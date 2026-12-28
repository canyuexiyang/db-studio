import { describe, it, expect } from 'vitest';
import { quoteIdentifier } from '@dbstudio/core-sql-ident';
import {
  newTableDesign,
  emptyColumn,
  emptyIndex,
  emptyForeignKey,
  validateDesign,
  buildCreateTable,
  buildDesignPreview,
  buildAlterStatements,
  designFromTableMeta,
  rebaseColumns,
  retryDesign,
  parseDataType,
  typeSupportsLength,
  typeSupportsScale,
  TYPE_GROUPS,
  runAlterStatements,
  describeAlterFailure,
  remainingAlterCount,
  type AlterRunFailure,
  type TableDesign,
  type DesignColumn,
} from './index.js';

const col = (over: Partial<DesignColumn> = {}): DesignColumn => ({ ...emptyColumn(), ...over });

describe('newTableDesign', () => {
  it('预置 id 主键列', () => {
    const d = newTableDesign('t1');
    expect(d.columns).toHaveLength(1);
    expect(d.columns[0].name).toBe('id');
    expect(d.columns[0].isPrimaryKey).toBe(true);
    expect(d.columns[0].autoIncrement).toBe(true);
    expect(d.columns[0].unsigned).toBe(true);
    expect(d.tableName).toBe('t1');
  });
});

describe('validateDesign', () => {
  it('空表名校验', () => {
    const d = newTableDesign('');
    const issues = validateDesign(d);
    expect(issues.some((i) => i.field === 'tableName' && i.level === 'error')).toBe(true);
  });

  it('非法表名字符', () => {
    const d = newTableDesign('1-bad name');
    expect(validateDesign(d).some((i) => i.field === 'tableName')).toBe(true);
  });

  it('字段重名校验', () => {
    const d = newTableDesign('t');
    d.columns.push(col({ name: 'id' }));
    expect(validateDesign(d).some((i) => i.message.includes('重复'))).toBe(true);
  });

  it('主键不能 NULL', () => {
    const d = newTableDesign('t');
    d.columns[0].nullable = true;
    expect(validateDesign(d).some((i) => i.message.includes('不能为 NULL'))).toBe(true);
  });

  it('非整数不能自增', () => {
    const d = newTableDesign('t');
    d.columns[0].type = 'varchar';
    d.columns[0].autoIncrement = true;
    expect(validateDesign(d).some((i) => i.message.includes('只有整数类型可以自增'))).toBe(true);
  });

  it('两个自增字段被拒', () => {
    const d = newTableDesign('t');
    // id 已是自增；再加一个自增 sid → 两个
    d.columns.push(col({ name: 'sid', type: 'int', autoIncrement: true }));
    expect(validateDesign(d).some((i) => i.message.includes('一个自增'))).toBe(true);
  });

  it('小数位不能超长度', () => {
    const d = newTableDesign('t');
    d.columns.push(col({ name: 'price', type: 'decimal', length: '5', scale: '7' }));
    expect(validateDesign(d).some((i) => i.message.includes('小数位不能超过'))).toBe(true);
  });

  it('索引引用不存在字段被拒', () => {
    const d = newTableDesign('t');
    const idx = emptyIndex();
    idx.columns.push({ column: 'nope', prefixLength: '' });
    d.indexes.push(idx);
    expect(validateDesign(d).some((i) => i.message.includes('不存在的字段'))).toBe(true);
  });

  it('外键字段数量不一致被拒', () => {
    const d = newTableDesign('t');
    const fk = emptyForeignKey();
    fk.columns = ['id'];
    fk.refTable = 'other';
    fk.refColumns = ['a', 'b'];
    d.foreignKeys.push(fk);
    expect(validateDesign(d).some((i) => i.message.includes('数量必须一致'))).toBe(true);
  });

  it('合法设计无 error', () => {
    const d = newTableDesign('orders');
    d.columns.push(col({ name: 'name', type: 'varchar', length: '64', nullable: false, comment: '名称' }));
    const issues = validateDesign(d).filter((i) => i.level === 'error');
    expect(issues).toEqual([]);
  });
});

describe('buildCreateTable', () => {
  it('生成完整 CREATE TABLE（主键 + 索引 + 外键 + 表注释）', () => {
    const d = newTableDesign('orders');
    d.comment = '订单表';
    d.columns.push(col({ name: 'name', type: 'varchar', length: '64', nullable: false, comment: "it's" }));

    const idx = emptyIndex();
    idx.columns.push({ column: 'name', prefixLength: '10' });
    d.indexes.push(idx);

    const fk = emptyForeignKey();
    fk.columns = ['id'];
    fk.refTable = 'users';
    fk.refColumns = ['id'];
    fk.onDelete = 'CASCADE';
    d.foreignKeys.push(fk);

    const r = buildCreateTable('db', d);
    expect(r.sql).toBeTruthy();
    expect(r.sql).toContain('CREATE TABLE `db`.`orders`');
    expect(r.sql).toContain('`id` bigint UNSIGNED NOT NULL AUTO_INCREMENT');
    expect(r.sql).toContain('PRIMARY KEY (`id`)');
    expect(r.sql).toContain('`name` varchar(64) NOT NULL');
    expect(r.sql).toContain("COMMENT 'it''s'"); // 单引号转义
    expect(r.sql).toContain('INDEX `idx_name` (`name`(10))'); // 前缀长度
    expect(r.sql).toContain('FOREIGN KEY (`id`) REFERENCES `db`.`users` (`id`) ON DELETE CASCADE');
    expect(r.sql).toContain("COMMENT='订单表'");
    expect(r.sql!.trimEnd().endsWith(';')).toBe(true);
  });

  it('校验失败返回 null + issues', () => {
    const d = newTableDesign(''); // 无表名
    const r = buildCreateTable('db', d);
    expect(r.sql).toBeNull();
    expect(r.issues.length).toBeGreaterThan(0);
  });

  it('数值默认值不加引号，字符串加引号，函数不加', () => {
    const d = newTableDesign('t');
    d.columns[0].isPrimaryKey = false;
    d.columns[0].autoIncrement = false;
    d.columns.push(
      col({ name: 'cnt', type: 'int', defaultValue: '5', nullable: true }),
      col({ name: 'label', type: 'varchar', length: '16', defaultValue: 'abc', nullable: true }),
      col({ name: 'created', type: 'timestamp', defaultValue: 'CURRENT_TIMESTAMP', nullable: true }),
    );
    const r = buildCreateTable('db', d);
    expect(r.sql).toContain('`cnt` int NULL DEFAULT 5');
    expect(r.sql).toContain("`label` varchar(16) NULL DEFAULT 'abc'");
    expect(r.sql).toContain('`created` timestamp NULL DEFAULT CURRENT_TIMESTAMP');
  });
});

describe('buildAlterStatements', () => {
  const original = {
    columns: [
      { name: 'id', dataType: 'bigint unsigned', nullable: false, defaultValue: null, comment: null, isPrimaryKey: true, isUnique: false, autoIncrement: true, charset: null, collation: null },
      { name: 'name', dataType: 'varchar(64)', nullable: false, defaultValue: null, comment: null, isPrimaryKey: false, isUnique: false, autoIncrement: false, charset: null, collation: null },
      { name: 'legacy', dataType: 'int', nullable: true, defaultValue: null, comment: null, isPrimaryKey: false, isUnique: false, autoIncrement: false, charset: null, collation: null },
    ],
  };

  function baseDesign(): TableDesign {
    const d = designFromTableMeta('t', {
      comment: null,
      engine: 'InnoDB',
      collation: null,
      columns: original.columns,
    });
    return d;
  }

  it('无改动 → 空 diff', () => {
    const d = baseDesign();
    const diff = buildAlterStatements('db', 't', original, d);
    expect(diff.statements).toEqual([]);
    expect(diff.summary).toEqual([]);
  });

  it.each([
    'tinyint(1)', 'smallint(6)', 'mediumint(9)', 'int(11)', 'integer(10)', 'bigint(20)',
    'year(4)', 'bit(64)', 'float(12,0)', 'double(10,3)', 'double(7,6)', 'real(8,0)',
    'decimal(65,0)', 'decimal(65,30)', 'numeric(7,2)', 'numeric(4,0)',
  ])('已存在的 %s 保留参数，不因备注或可空切换产生额外的类型变更', type => {
    for (const sign of /^(year|bit)/.test(type) ? [''] : ['', ' UNSIGNED']) {
      const dataType = type.toUpperCase() + sign.toLowerCase();
      const meta = { name: 't', comment: null, engine: null, collation: null,
        columns: [original.columns[0], { ...original.columns[1], dataType }] };
      const d = designFromTableMeta('t', meta);
      const preview = () => buildDesignPreview('db', d, meta);
      const definition = '`name` ' + type + sign;
      expect(preview().create.sql).toContain(definition + ' NOT NULL');
      expect(preview().alter).toEqual({ statements: [], summary: [] });
      d.columns[0].comment = '其他列';
      expect(preview().alter.statements).toEqual(["ALTER TABLE `db`.`t` MODIFY `id` bigint UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '其他列'"]);
      d.columns[0].comment = '';
      d.columns[1].comment = '说明';
      expect(preview().alter).toEqual({
        statements: ['ALTER TABLE `db`.`t` MODIFY ' + definition + " NOT NULL COMMENT '说明'"],
        summary: ['修改字段 name'],
      });
      d.columns[1].comment = '';
      d.columns[1].nullable = true;
      expect(preview().alter).toEqual({
        statements: ['ALTER TABLE `db`.`t` MODIFY ' + definition + ' NULL'], summary: ['修改字段 name（可空）'],
      });
      d.columns[1].nullable = false;
      expect(preview().alter.statements).toEqual([]);
    }
  });

  it('保留原数值参数不开放新建列的显示宽度，也不拼入未校验的文本', () => {
    const d = baseDesign();
    d.columns.push(col({ name: 'n', type: 'int', length: '10' }));
    expect(buildCreateTable('db', d).sql).toContain('`n` int NULL');
    expect(buildAlterStatements('db', 't', original, d).statements).toEqual(['ALTER TABLE `db`.`t` ADD COLUMN `n` int NULL']);
    const meta = { comment: null, engine: null, collation: null, columns: [{ ...original.columns[2], dataType: 'double(7,0)' }] };
    for (const key of ['length', 'scale'] as const) {
      const edited = designFromTableMeta('t', meta);
      edited.columns[0][key] = '0) COMMENT';
      expect(buildCreateTable('db', edited).sql).toBeNull();
      expect(buildAlterStatements('db', 't', meta, edited).statements).toEqual([]);
    }
  });

  it.each(['tinyint(3)', 'smallint(5)', 'mediumint(9)', 'int(10)', 'integer', 'bigint(20)',
    'decimal(11,0)', 'numeric(7,3)', 'float(9,2)', 'double(10,3)', 'real'])(
    '已有 %s 的 ZEROFILL 隐含无符号，仅保留在自己的声明中', type => {
      for (const suffix of [' UNSIGNED ZEROFILL', ' zerofill', '  Unsigned\tZeroFill  ']) {
        const meta = { name: 't', comment: null, engine: null, collation: null,
          columns: [original.columns[0], { ...original.columns[1], dataType: type + suffix }] };
        const d = designFromTableMeta('t', meta);
        const column = d.columns[1];
        const preview = () => buildDesignPreview('db', d, meta);
        const declaration = '`name` ' + type + ' UNSIGNED ZEROFILL NOT NULL';
        expect(column.unsigned).toBe(true);
        expect(preview().create.sql).toContain(declaration);
        expect(preview().alter).toEqual({ statements: [], summary: [] });
        d.columns[0].comment = '其他';
        expect(preview().alter.statements).toEqual(["ALTER TABLE `db`.`t` MODIFY `id` bigint UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '其他'"]);
        d.columns[0].comment = '';
        column.comment = '保留';
        expect(preview().alter).toEqual({ statements: ['ALTER TABLE `db`.`t` MODIFY ' + declaration + " COMMENT '保留'"],
          summary: ['修改字段 name'] });
        column.comment = '';
        column.unsigned = false;
        expect(preview().alter.statements).toEqual(['ALTER TABLE `db`.`t` MODIFY `name` ' + type + ' NOT NULL']);
        column.unsigned = true;
        expect(preview().alter.statements).toEqual([]);
      }
    },
  );

  it('只接受已知数值类型的完整补零声明，字符串、相似词与尾随片段不能变成类型修饰符', () => {
    for (const dataType of ["enum('unsigned','zerofill')", "set('unsigned zerofill')", 'bit(3) zerofill',
      'char(24) unsigned zerofill', 'year(4) zerofill', 'int(10) unsigned zerofillx',
      'int(10) zerofill unsigned', 'int(10) unsigned zerofill EXTRA', 'int(/* other */) zerofill',
      'int(10) unsigned zerofill; SELECT 2', 'int(10) extra unsigned zerofill']) {
      const meta = { name: 't', comment: null, engine: null, collation: null,
        columns: [{ ...original.columns[1], dataType }] };
      const d = designFromTableMeta('t', meta);
      expect(d.columns[0].unsigned, dataType).toBe(false);
      expect(buildCreateTable('db', d).sql).not.toMatch(/ ZEROFILL| EXTRA|SELECT 2/);
    }
    expect(buildCreateTable('db', newTableDesign('t')).sql).not.toContain('ZEROFILL');
  });

  it.each(['next', 'NAME', ' name', 'name ', 'name\t', 'id', '', '  '])('原列改名为 %j 时阻止整批生成，恢复后只修改长度', name => {
    const d = baseDesign();
    const column = d.columns[1];
    column.name = name;
    column.length = '99';
    const issues = validateDesign(d).filter(i => i.field === 'col:' + column.key && i.level === 'error');
    if (!name.trim()) expect(issues.some(i => i.message === '字段名不能为空')).toBe(true);
    expect(issues.some(i => /不支持.*(改名|重命名)/.test(i.message))).toBe(true);
    expect(buildCreateTable('db', d).sql).toBeNull();
    expect(buildAlterStatements('db', 't', original, d)).toEqual({ statements: [], summary: [] });
    column.name = 'name';
    expect(validateDesign(d)).toEqual([]);
    expect(buildAlterStatements('db', 't', original, d).statements).toEqual(['ALTER TABLE `db`.`t` MODIFY `name` varchar(99) NOT NULL']);
  });

  it('主键列与普通列交换名字、移动顺序且同时增删列也不能产生部分语句', () => {
    const d = baseDesign();
    const [id, name] = d.columns;
    d.columns = [{ ...name, name: 'id' }, col({ name: 'extra', type: 'int' }), { ...id, name: 'name' }];
    expect(validateDesign(d).filter(i => i.level === 'error').map(i => i.field)).toEqual(['col:' + name.key, 'col:' + id.key]);
    expect(buildCreateTable('db', d).sql).toBeNull();
    expect(buildAlterStatements('db', 't', original, d)).toEqual({ statements: [], summary: [] });
    d.columns[0].name = 'name';
    d.columns[2].name = 'id';
    expect(validateDesign(d)).toEqual([]);
    expect(buildAlterStatements('db', 't', original, d).statements).toEqual([
      'ALTER TABLE `db`.`t` ADD COLUMN `extra` int NULL', 'ALTER TABLE `db`.`t` DROP COLUMN `legacy`',
    ]);
  });

  it('已有主键及普通字段名中的前导空白参与匹配，删掉空格也须拒绝', () => {
    const meta = { comment: null, engine: null, collation: null, columns: [
      { ...original.columns[0], name: ' id' }, { ...original.columns[1], name: ' name' }, original.columns[1],
    ] };
    const d = designFromTableMeta('t', meta);
    expect(validateDesign(d)).toEqual([]);
    const diff = () => buildAlterStatements('db', 't', meta, d);
    expect(diff().statements).toEqual([]);
    d.columns[1].comment = '新备注';
    expect(diff().statements).toEqual(["ALTER TABLE `db`.`t` MODIFY ` name` varchar(64) NOT NULL COMMENT '新备注'"]);
    d.columns[0].name = 'id';
    expect(diff().statements).toEqual([]);
    expect(buildCreateTable('db', d).sql).toBeNull();
    d.columns[0].name = ' id';
    expect(buildCreateTable('db', d).sql).toContain('PRIMARY KEY (` id`)');
  });

  it('新建表的预置主键与自行新增列可以命名', () => {
    const d = newTableDesign('t');
    d.columns[0].name = 'uid';
    d.columns.push(col({ name: 'new_name', type: 'int' }));
    expect(validateDesign(d)).toEqual([]);
    expect(buildCreateTable('db', d).sql).toContain('PRIMARY KEY (`uid`)');
  });

  it('部分成功后只绑定已落表新增列，未执行的仍可命名，拒绝后可恢复原名', () => {
    const d = baseDesign();
    d.columns.push(col({ name: 'added', type: 'int' }), col({ name: 'pending', type: 'int' }));
    const fresh = { columns: [...original.columns, { ...original.columns[2], name: 'added' }] };
    const next = rebaseColumns(d, fresh);
    expect(buildAlterStatements('db', 't', fresh, next).statements).toEqual(['ALTER TABLE `db`.`t` ADD COLUMN `pending` int NULL']);
    next.columns[4].name = 'pending2';
    expect(validateDesign(next)).toEqual([]);
    next.columns[3].name = 'renamed';
    expect(buildAlterStatements('db', 't', fresh, next)).toEqual({ statements: [], summary: [] });
    expect(buildCreateTable('db', next).sql).toBeNull();
    next.columns[3].name = 'added';
    expect(buildAlterStatements('db', 't', fresh, next).statements).toEqual(['ALTER TABLE `db`.`t` ADD COLUMN `pending2` int NULL']);
  });

  function designWithKeys() {
    const d = baseDesign();
    for (const name of ['id', 'name']) {
      d.indexes.push({ ...emptyIndex(), columns: [{ column: name, prefixLength: '' }] });
      d.foreignKeys.push({ ...emptyForeignKey(), columns: [name], refTable: 'other', refColumns: [name] });
    }
    return d;
  }

  async function interrupt(sql: string[], executed: number) {
    const result = await runAlterStatements(sql, async (_, i) => {
      if (i === executed) throw Error('模拟中断');
    });
    if (result.ok) throw Error('缺少中断');
    return result.failure;
  }

  function hiddenTable() {
    return { name: 't', comment: null, engine: 'InnoDB', collation: null, columns: [
      original.columns[0], { ...original.columns[1], dataType: 'smallint(5) unsigned zerofill',
        defaultValue: '00007', mysqlInvisible: true as const }, original.columns[2],
    ] };
  }

  it('隐藏列在完整建表、克隆、改可空或注释时保留可见性，不制造其他变更', () => {
    const base = hiddenTable();
    const d = designFromTableMeta('t', base);
    const preview = () => buildDesignPreview('db', d, base);
    const def = '`name` smallint(5) UNSIGNED ZEROFILL NOT NULL DEFAULT 00007 INVISIBLE';
    expect(d.columns[1].mysqlInvisible).toBe(true);
    expect(preview().create.sql).toContain(def);
    expect(buildCreateTable('db', { ...structuredClone(d), tableName: 'copy' }).sql).toContain(def);
    expect(preview().alter.statements).toEqual([]);
    d.columns[2].comment = '别列';
    expect(preview().alter.statements).toEqual(["ALTER TABLE `db`.`t` MODIFY `legacy` int NULL COMMENT '别列'"]);
    d.columns[2].comment = '';
    d.columns[1].comment = '备注';
    expect(preview().alter.statements).toEqual(["ALTER TABLE `db`.`t` MODIFY " + def + " COMMENT '备注'"]);
    d.columns[1].nullable = true;
    expect(buildAlterStatements('db', 't', base, d).statements).toEqual([
      "ALTER TABLE `db`.`t` MODIFY `name` smallint(5) UNSIGNED ZEROFILL NULL DEFAULT 00007 INVISIBLE COMMENT '备注'",
    ]);
  });

  it('不能改动已有列的可见性标记，也不能在新列或克隆中拼接任意属性', () => {
    const base = hiddenTable();
    for (const [index, mysqlInvisible] of [[0, true], [1, undefined]] as const) {
      const d = designFromTableMeta('t', base);
      d.columns[2].comment = '不应部分提交';
      d.columns[index] = { ...d.columns[index], mysqlInvisible };
      const { create, alter } = buildDesignPreview('db', d, base);
      expect(create.issues.some(i => i.level === 'error' && /隐藏|可见/.test(i.message))).toBe(true);
      expect(create.sql).toBeNull();
      expect(alter.statements).toEqual([]);
      expect(buildAlterStatements('db', 't', base, d).statements).toEqual([]);
    }
    const clone = designFromTableMeta('copy', base);
    clone.columns[1] = { ...clone.columns[1], mysqlInvisible: 'INVISIBLE UNKNOWN' as unknown as true };
    expect(buildCreateTable('db', clone).sql).toBeNull();
    clone.columns[1] = { ...clone.columns[1], mysqlInvisible: true, originalName: undefined };
    expect(buildCreateTable('db', clone).sql).toBeNull();
  });

  it('重读核对已修改与未修改的隐藏列，拒绝可见性漂移', async () => {
    const base = hiddenTable();
    const d = designFromTableMeta('t', base);
    d.columns[1].comment = '已修改';
    d.columns[2].comment = '未完成';
    const sql = buildDesignPreview('db', d, base).alter.statements;
    const failure = await interrupt(sql, 1);
    const fresh = { ...base, columns: [base.columns[0], { ...base.columns[1], comment: '已修改' }, base.columns[2]] };
    const next = retryDesign('db', d, base, fresh, failure);
    expect(buildDesignPreview('db', next, fresh).alter.statements).toEqual(sql.slice(1));
    for (const [index, mysqlInvisible] of [[0, true], [1, undefined], [2, true]] as const) {
      const changed = { ...fresh, columns: fresh.columns.map((c, i) => i === index ? { ...c, mysqlInvisible } : c) };
      expect(() => retryDesign('db', d, base, changed, failure)).toThrow();
    }
  });

  it('已有隐藏自增主键、时间默认值、普通空串和可见列均保留各自属性', () => {
    const base = { ...hiddenTable(), columns: [
      { ...original.columns[0], mysqlInvisible: true as const },
      { ...original.columns[1], defaultValue: '' },
      { ...original.columns[2], dataType: 'timestamp', defaultValue: 'CURRENT_TIMESTAMP', mysqlInvisible: true as const },
    ] };
    const d = designFromTableMeta('t', base);
    const { create, alter } = buildDesignPreview('db', d, base);
    expect(alter.statements).toEqual([]);
    expect(create.sql).toContain([
      '`id` bigint UNSIGNED NOT NULL INVISIBLE AUTO_INCREMENT,',
      "  `name` varchar(64) NOT NULL DEFAULT '',",
      '  `legacy` timestamp NULL DEFAULT CURRENT_TIMESTAMP INVISIBLE,',
    ].join('\n'));
    d.columns[2].comment = "时间'戳";
    expect(buildAlterStatements('db', 't', base, d).statements).toEqual([
      "ALTER TABLE `db`.`t` MODIFY `legacy` timestamp NULL DEFAULT CURRENT_TIMESTAMP INVISIBLE COMMENT '时间''戳'",
    ]);
  });

  it('已经执行的可见列若在重读时意外隐藏，不因仅剩新增索引就放行', async () => {
    const base = hiddenTable();
    const d = designFromTableMeta('t', base);
    d.columns[0].comment = '已改';
    d.indexes.push({ ...emptyIndex(), columns: [{ column: 'legacy', prefixLength: '' }] });
    const sql = buildDesignPreview('db', d, base).alter.statements;
    const failure = await interrupt(sql, 1);
    const fresh = { ...base, columns: [{ ...base.columns[0], comment: '已改' }, ...base.columns.slice(1)] };
    expect(retryDesign('db', d, base, fresh, failure).indexes).toEqual(d.indexes);
    const drift = { ...fresh, columns: [{ ...fresh.columns[0], mysqlInvisible: true as const }, ...fresh.columns.slice(1)] };
    expect(() => retryDesign('db', d, base, drift, failure)).toThrow();
  });

  it.each(['virtual', 'stored', 'default'] as const)('隐藏的 %s 仍受生成列和默认表达式保护', kind => {
    const base = expressionTable(kind);
    const hidden = { ...base, columns: base.columns.map((c, i) => i === 2 ? { ...c, mysqlInvisible: true as const } : c) };
    const d = designFromTableMeta('t', hidden);
    expect(d.columns[2].mysqlInvisible).toBe(true);
    expect(buildDesignPreview('db', d, hidden).create.sql).toBeNull();
    d.columns[1].comment = '别列';
    expect(buildDesignPreview('db', d, hidden).alter.statements).toHaveLength(1);
    d.columns[2].comment = '禁止';
    expect(buildDesignPreview('db', d, hidden).alter.statements).toEqual([]);
  });

  function expressionTable(mysqlExpression: 'virtual' | 'stored' | 'default') {
    const special = { ...original.columns[2], mysqlExpression,
      defaultValue: mysqlExpression === 'default' ? '(`id` + 5)' : null };
    return { name: 't', comment: null, engine: 'InnoDB', collation: null,
      columns: [original.columns[0], original.columns[1], special] };
  }

  it.each(['virtual', 'stored', 'default'] as const)('保护 %s 列，保留普通差异、显式删除，拒绝不完整复制', kind => {
    const base = expressionTable(kind);
    const d = designFromTableMeta('t', base);
    const preview = () => buildDesignPreview('db', d, base);
    const direct = () => buildAlterStatements('db', 't', base, d);
    expect(d.columns[2].mysqlExpression).toBe(kind);
    expect(preview().create.sql).toBeNull();
    expect(preview().create.issues).toEqual([]);
    expect(preview().alter.statements).toEqual([]);
    expect(direct()).toEqual(preview().alter);
    const copy = buildCreateTable('db', { ...structuredClone(d), tableName: 'copy' });
    expect(copy.sql).toBeNull();
    expect(copy.issues[0].message).toMatch(/生成列|表达式/);
    d.columns[1].comment = '普通列';
    expect(direct().statements).toEqual(["ALTER TABLE `db`.`t` MODIFY `name` varchar(64) NOT NULL COMMENT '普通列'"]);
    expect(preview().alter).toEqual(direct());
    expect(preview().create.issues).toEqual([]);
    const protectedColumn = d.columns[2];
    for (const patch of [{ comment: '修改' }, { nullable: false }, { type: 'bigint' },
      { isPrimaryKey: true, nullable: false }, { defaultValue: '' }, { defaultValue: '0' },
      { mysqlExpression: undefined }, { originalName: undefined }, { charset: 'utf8mb4' }]) {
      d.columns[2] = { ...protectedColumn, ...patch };
      expect(preview().create.issues.some(i => i.level === 'error' && /生成列|表达式/.test(i.message))).toBe(true);
      expect(preview().create.sql).toBeNull();
      expect(direct()).toEqual({ statements: [], summary: [] });
      expect(preview().alter).toEqual(direct());
    }
    d.columns[2] = protectedColumn;
    expect(direct().statements).toHaveLength(1);
    d.columns.pop();
    d.columns[1].comment = '';
    expect(preview().alter.statements).toEqual(['ALTER TABLE `db`.`t` DROP COLUMN `legacy`']);
    d.columns.push({ ...protectedColumn, name: 'new_name', originalName: undefined });
    expect(direct().statements).toEqual([]);
    expect(preview().create.sql).toBeNull();
  });

  it('部分成功后可继续修改普通列，受保护标志新增、变化或消失时必须重新打开', async () => {
    const base = expressionTable('virtual');
    const d = designFromTableMeta('t', base);
    d.columns[0].comment = '已改';
    d.columns[1].comment = '待改';
    const sql = buildDesignPreview('db', d, base).alter.statements;
    expect(sql).toHaveLength(2);
    const failure = await interrupt(sql, 1);
    const fresh = { ...base, columns: [{ ...base.columns[0], comment: '已改' }, ...base.columns.slice(1)] };
    const next = retryDesign('db', d, base, fresh, failure);
    expect(buildDesignPreview('db', next, fresh).alter.statements).toEqual(sql.slice(1));
    next.columns[2].comment = '不应写入';
    expect(buildAlterStatements('db', 't', fresh, next).statements).toEqual([]);
    expect(() => retryDesign('db', next, fresh, fresh, failure)).toThrow();
    for (const [index, mysqlExpression] of [[0, 'default'], [1, 'virtual'], [2, 'stored'], [2, undefined]] as const) {
      const changed = { ...fresh, columns: fresh.columns.map((c, i) => i === index ? { ...c, mysqlExpression } : c) };
      expect(() => retryDesign('db', d, base, changed, failure)).toThrow();
    }
  });

  it('仅凭普通字符串长得像函数或表达式，不能禁止编辑或将该文本当成可执行默认值', () => {
    const normal = { ...original.columns[1], defaultValue: 'concat(1,2)' };
    const base = { name: 't', engine: null, collation: null, comment: null, columns: [normal] };
    const d = designFromTableMeta('t', base);
    d.columns[0].comment = '文本';
    const { create, alter } = buildDesignPreview('db', d, base);
    expect(create.sql).toContain("DEFAULT 'concat(1,2)'");
    expect(alter.statements).toEqual(["ALTER TABLE `db`.`t` MODIFY `name` varchar(64) NOT NULL DEFAULT 'concat(1,2)' COMMENT '文本'"]);
  });

  it('部分成功后只重试待修改列，不重写已生效的数值声明，外部变更仍须拒绝', async () => {
    const base = { name: 't', comment: null, engine: null, collation: null, columns: [
      { ...original.columns[0], dataType: 'integer(11) unsigned' },
      { ...original.columns[1], dataType: 'double(12,0)' },
    ] };
    const d = designFromTableMeta('t', base);
    d.columns[0].comment = '编号';
    d.columns[1].nullable = true;
    const sql = buildDesignPreview('db', d, base).alter.statements;
    expect(sql).toEqual([
      "ALTER TABLE `db`.`t` MODIFY `id` integer(11) UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '编号'",
      'ALTER TABLE `db`.`t` MODIFY `name` double(12,0) NULL',
    ]);
    const error = await interrupt(sql, 1);
    const fresh = { ...base, columns: [{ ...base.columns[0], comment: '编号' }, base.columns[1]] };
    const next = retryDesign('db', d, base, fresh, error);
    expect(buildDesignPreview('db', next, fresh).alter.statements).toEqual(sql.slice(1));
    const drift = { ...fresh, columns: [fresh.columns[0], { ...fresh.columns[1], dataType: 'double(12,2)' }] };
    expect(() => retryDesign('db', d, base, drift, error)).toThrow();
  });

  it('补零列修改后重读保留待执行定义，已生效的补零属性若丢失则禁止直接重试', async () => {
    const base = { name: 't', comment: null, engine: null, collation: null, columns: [
      { ...original.columns[0], dataType: 'bigint(20) unsigned zerofill' },
      { ...original.columns[1], dataType: 'decimal(8,2) unsigned zerofill' },
    ] };
    const d = designFromTableMeta('t', base);
    d.columns[0].comment = '标识';
    d.columns[1].nullable = true;
    const sql = buildDesignPreview('db', d, base).alter.statements;
    expect(sql).toEqual([
      "ALTER TABLE `db`.`t` MODIFY `id` bigint(20) UNSIGNED ZEROFILL NOT NULL AUTO_INCREMENT COMMENT '标识'",
      'ALTER TABLE `db`.`t` MODIFY `name` decimal(8,2) UNSIGNED ZEROFILL NULL',
    ]);
    const error = await interrupt(sql, 1);
    const fresh = { ...base, columns: [{ ...base.columns[0], comment: '标识' }, base.columns[1]] };
    const next = retryDesign('db', d, base, fresh, error);
    expect(buildDesignPreview('db', next, fresh).alter.statements).toEqual(sql.slice(1));
    const changed = { ...fresh, columns: [{ ...fresh.columns[0], dataType: 'bigint(20) unsigned' }, fresh.columns[1]] };
    expect(() => retryDesign('db', d, base, changed, error)).toThrow();
  });

  it.each([0, 1])('添加复合唯一索引后成功 %i 条，重读仅接受本次变更内的唯一键标志', async executed => {
    const d = designWithKeys();
    d.indexes[0].kind = 'unique';
    d.indexes[0].columns.push({ column: 'name', prefixLength: '' });
    const base = { ...original, name: 't' };
    const plan = buildDesignPreview('db', d, base).alter.statements;
    const failure = await interrupt(plan, executed);
    const fresh = { ...base, columns: base.columns.map((c, i) => ({ ...c, isUnique: executed === 1 && i < 2 })) };
    const next = retryDesign('db', d, base, fresh, failure);
    expect(buildDesignPreview('db', next, fresh).alter.statements).toEqual(plan.slice(executed));
    const unknown = { ...fresh, columns: fresh.columns.map(({ isUnique: _omitted, ...column }) => column) };
    expect(retryDesign('db', d, base, unknown, failure)).toEqual(next);
    for (const i of [0, 1, 2]) {
      const changed = { ...fresh, columns: fresh.columns.map((c, n) => i === n ? { ...c, isUnique: !c.isUnique } : c) };
      expect(() => retryDesign('db', d, base, changed, failure)).toThrow();
    }
    expect(base.columns.every(c => !c.isUnique)).toBe(true);
  });

  it.each([0, 1, 2, 3, 4, 5, 6])('新增列及复合主键、索引和外键成功 %i 条后，重读仅保留剩余差异', async executed => {
    const d = designWithKeys();
    d.columns.push(col({ name: 'code', type: 'varchar', length: '32', nullable: false, isPrimaryKey: true }));
    const sql = buildAlterStatements('db', 't', original, d);
    expect(sql.statements.map(s => s.slice('ALTER TABLE `db`.`t` '.length))).toEqual([
      'ADD COLUMN `code` varchar(32) NOT NULL', 'DROP PRIMARY KEY', 'ADD PRIMARY KEY (`id`, `code`)',
      'ADD INDEX `idx_id` (`id`)', 'ADD INDEX `idx_name` (`name`)',
      'ADD CONSTRAINT `fk_id` FOREIGN KEY (`id`) REFERENCES `db`.`other` (`id`) ON DELETE NO ACTION ON UPDATE NO ACTION',
      'ADD CONSTRAINT `fk_name` FOREIGN KEY (`name`) REFERENCES `db`.`other` (`name`) ON DELETE NO ACTION ON UPDATE NO ACTION',
    ]);
    const fresh = { name: 't', columns: [
      ...original.columns.map(c => c.name === 'id' && executed === 2 ? { ...c, isPrimaryKey: false } : c),
      ...(executed ? [{ ...original.columns[1], name: 'code', dataType: 'varchar(32)',
        isPrimaryKey: executed >= 3, charset: 'utf8mb4', collation: 'utf8mb4_general_ci' }] : []),
    ] };
    const next = rebaseColumns(d, fresh, await interrupt(sql.statements, executed));
    expect(next.columns[3]).toMatchObject({ key: d.columns[3].key, isPrimaryKey: true, charset: executed ? 'utf8mb4' : '',
      collation: executed ? 'utf8mb4_general_ci' : '' });
    expect(next.columns[3].originalName).toBe(executed ? 'code' : undefined);
    expect(next.indexes).toEqual(d.indexes.slice(Math.max(0, executed - 3)));
    expect(next.foreignKeys).toEqual(d.foreignKeys.slice(Math.max(0, executed - 5)));
    const preview = buildDesignPreview('db', next, fresh);
    expect(preview.create.issues).toEqual([]);
    expect(preview.alter.statements).toEqual(sql.statements.slice(executed));
    expect(preview.alter.summary).toEqual(sql.summary.slice(executed));
    expect(d.indexes).toHaveLength(2);
    expect(d.foreignKeys).toHaveLength(2);
  });

  it('第二次失败从本次计划继续，保留失败的外键，不重试已成功的索引与外键', async () => {
    let d = designWithKeys();
    const diff = () => buildAlterStatements('db', 't', original, d).statements;
    const full = diff();
    for (const executed of [1, 2]) {
      const pending = diff();
      d = rebaseColumns(d, original, await interrupt(pending, executed));
      expect(diff()).toEqual(pending.slice(executed));
    }
    expect(diff()).toEqual(full.slice(3));
    expect(d.foreignKeys.map(fk => fk.columns)).toEqual([['name']]);
  });

  it('重读结果出现未执行的同名字段也不替换设计值或绑定原名', async () => {
    const d = baseDesign();
    d.columns.push(col({ name: 'a' }), col({ name: 'b', comment: '仍在编辑', length: '36' }));
    const sql = buildAlterStatements('db', 't', original, d).statements;
    const fresh = { columns: [...original.columns, ...['a', 'b'].map(name => ({ ...original.columns[1], name,
      charset: 'utf8mb4', collation: 'utf8mb4_bin' }))] };
    const next = rebaseColumns(d, fresh, await interrupt(sql, 1));
    expect(next.columns[3].originalName).toBe('a');
    expect(next.columns[4]).toEqual(d.columns[4]);
    expect(next.columns[4].originalName).toBeUndefined();
  });

  it('新增字段 → ADD COLUMN', () => {
    const d = baseDesign();
    d.columns.push(col({ name: 'remark', type: 'varchar', length: '255', nullable: true }));
    const diff = buildAlterStatements('db', 't', original, d);
    expect(diff.statements).toHaveLength(1);
    expect(diff.statements[0]).toContain('ADD COLUMN `remark` varchar(255) NULL');
    expect(diff.summary[0]).toContain('新增字段 remark');
  });

  it('删除字段 → DROP COLUMN', () => {
    const d = baseDesign();
    d.columns = d.columns.filter((c) => c.name !== 'legacy');
    const diff = buildAlterStatements('db', 't', original, d);
    expect(diff.statements.some((s) => s.includes('DROP COLUMN `legacy`'))).toBe(true);
  });

  it('改类型 → MODIFY', () => {
    const d = baseDesign();
    const name = d.columns.find((c) => c.name === 'name')!;
    name.length = '128';
    const diff = buildAlterStatements('db', 't', original, d);
    expect(diff.statements.some((s) => s.includes('MODIFY') && s.includes('varchar(128)'))).toBe(true);
  });

  it('改可空 → MODIFY', () => {
    const d = baseDesign();
    const name = d.columns.find((c) => c.name === 'name')!;
    name.nullable = true;
    const diff = buildAlterStatements('db', 't', original, d);
    expect(diff.statements.some((s) => s.includes('MODIFY') && s.includes('NULL'))).toBe(true);
  });

  it('主键变化 → DROP PRIMARY KEY + ADD PRIMARY KEY', () => {
    const d = baseDesign();
    const id = d.columns.find((c) => c.name === 'id')!;
    id.isPrimaryKey = false;
    const name = d.columns.find((c) => c.name === 'name')!;
    name.isPrimaryKey = true;
    const diff = buildAlterStatements('db', 't', original, d);
    expect(diff.statements.some((s) => s.includes('DROP PRIMARY KEY'))).toBe(true);
    expect(diff.statements.some((s) => s.includes('ADD PRIMARY KEY (`name`)'))).toBe(true);
  });

  it('新增索引 → ADD INDEX', () => {
    const d = baseDesign();
    const idx = emptyIndex();
    idx.kind = 'unique';
    idx.columns.push({ column: 'name', prefixLength: '' });
    d.indexes.push(idx);
    const diff = buildAlterStatements('db', 't', original, d);
    expect(diff.statements.some((s) => s.includes('ADD UNIQUE INDEX `idx_name` (`name`)'))).toBe(true);
  });

  it('新增外键 → ADD CONSTRAINT', () => {
    const d = baseDesign();
    const fk = emptyForeignKey();
    fk.columns = ['id'];
    fk.refTable = 'users';
    fk.refColumns = ['id'];
    d.foreignKeys.push(fk);
    const diff = buildAlterStatements('db', 't', original, d);
    expect(
      diff.statements.some((s) => s.includes('ADD CONSTRAINT') && s.includes('FOREIGN KEY (`id`) REFERENCES `db`.`users`')),
    ).toBe(true);
  });

  it('复合索引保留前缀与类型，仅建表预览附索引注释', () => {
    const d = baseDesign();
    d.indexes.push({ ...emptyIndex(), kind: 'unique', comment: "it's", columns: [
      { column: 'name', prefixLength: '16' }, { column: 'id', prefixLength: '' },
    ] });
    const index = 'UNIQUE INDEX `idx_name_id` (`name`(16), `id`)';
    expect(buildCreateTable('db', d).sql).toContain(index + " COMMENT 'it''s'");
    expect(buildAlterStatements('db', 't', original, d).statements).toEqual(['ALTER TABLE `db`.`t` ADD ' + index]);
  });

  it.each(['', '  ', '\t　'])('索引未选列 %j 时拦下其他改动，补齐、清空和删除后重新生成', blank => {
    const d = baseDesign();
    d.columns[1].length = '77';
    const modify = 'ALTER TABLE `db`.`t` MODIFY `name` varchar(77) NOT NULL';
    const alter = () => buildAlterStatements('db', 't', original, d);
    const idx = emptyIndex();
    d.indexes.push(idx);
    expect(alter()).toEqual({ statements: [], summary: [] });
    idx.columns = [{ column: 'name', prefixLength: '7' }, { column: blank, prefixLength: '' }];
    expect(alter()).toEqual({ statements: [], summary: [] });
    expect(buildCreateTable('db', d).sql).toBeNull();
    expect(validateDesign(d)).toContainEqual({ field: 'idx:' + idx.key, level: 'error', message: expect.stringMatching(/选.*索引字段/) });
    idx.columns[1].column = 'id';
    expect(alter().statements).toEqual([modify, 'ALTER TABLE `db`.`t` ADD INDEX `idx_name_id` (`name`(7), `id`)']);
    idx.columns[0].column = '';
    expect(alter()).toEqual({ statements: [], summary: [] });
    d.indexes.pop();
    expect(alter().statements).toEqual([modify]);
  });

  it.each(['columns', 'refColumns'] as const)('外键 %s 未选时新建和改表都不预演部分语句', field => {
    for (const blank of ['', '  ', '\t　']) {
      const d = baseDesign();
      d.columns[1].length = '77';
      const fk = { ...emptyForeignKey(), columns: ['id', 'name'], refTable: 'users', refColumns: ['uid', ' alias'] };
      d.foreignKeys.push(fk);
      fk[field][1] = blank;
      const alter = () => buildAlterStatements('db', 't', original, d);
      expect(alter()).toEqual({ statements: [], summary: [] });
      const create = buildCreateTable('db', d);
      expect(create.sql).toBeNull();
      expect(create.issues).toContainEqual({ field: 'fk:' + fk.key, level: 'error',
        message: expect.stringMatching(field === 'columns' ? /选.*本表字段/ : /选.*引用字段/) });
      fk[field][1] = field === 'columns' ? 'name' : ' alias';
      const definition = 'FOREIGN KEY (`id`, `name`) REFERENCES `db`.`users` (`uid`, ` alias`)';
      expect(buildCreateTable('db', d).sql).toContain(definition);
      expect(alter().statements).toHaveLength(2);
      expect(alter().statements[1]).toContain(definition);
      fk.refColumns[0] = '';
      expect(alter().statements).toEqual([]);
      d.foreignKeys.pop();
      expect(alter().statements).toEqual(['ALTER TABLE `db`.`t` MODIFY `name` varchar(77) NOT NULL']);
    }
  });

  it('已有列前导空白按原文引用，只有 SET NULL 警告时不拦预览', () => {
    const originalColumns = [...original.columns, { ...original.columns[1], name: ' name' }];
    const meta = { comment: null, engine: null, collation: null, columns: originalColumns };
    const d = designFromTableMeta('t', meta);
    d.indexes.push({ ...emptyIndex(), name: 'idx', columns: [{ column: ' name', prefixLength: '5' }] });
    d.foreignKeys.push({ ...emptyForeignKey(), columns: [' name'], refTable: 'users', refColumns: [' id'], onDelete: 'SET NULL' });
    expect(validateDesign(d)).toEqual([expect.objectContaining({ level: 'warning', message: expect.stringContaining('SET NULL') })]);
    expect(buildCreateTable('db', d).sql).toContain('INDEX `idx` (` name`(5))');
    const alter = buildAlterStatements('db', 't', meta, d);
    expect(alter.statements[0]).toContain('ADD INDEX `idx` (` name`(5))');
    expect(alter.statements[1]).toContain('FOREIGN KEY (` name`) REFERENCES `db`.`users` (` id`)');
    d.indexes[0].columns[0].prefixLength = 'x';
    expect(buildAlterStatements('db', 't', meta, d)).toEqual({ statements: [], summary: [] });
  });

  it.each(['表名', '字段名', '索引名', '外键名', '引用库', '引用表', '引用字段'] as const)(
    '%s 使用实际标识符长度，非法时所有预览都不产出语句', target => {
      for (const name of ['x'.repeat(64), 'x'.repeat(65), 'x\0y', '中文`'.repeat(21) + '字', ' ' + '字'.repeat(63)]) {
        if (target === '表名' && !name.startsWith('x')) continue;
        const d = baseDesign();
        d.columns[1].comment = '保留草稿';
        const fk = { ...emptyForeignKey(), columns: ['name'], refTable: 'users', refColumns: ['user_id'] };
        if (target === '表名') d.tableName = name;
        else if (target === '字段名') d.columns.push(col({ name, type: 'int' }));
        else if (target === '索引名') d.indexes.push({ ...emptyIndex(), name, columns: [{ column: 'id', prefixLength: '' }] });
        else {
          if (target === '外键名') fk.name = name;
          if (target === '引用库') fk.refDatabase = name;
          if (target === '引用表') fk.refTable = name;
          if (target === '引用字段') fk.refColumns = [name];
          d.foreignKeys.push(fk);
        }
        const issues = validateDesign(d);
        const create = buildCreateTable('db', d);
        const alter = buildAlterStatements('db', 't', original, d);
        if (name.length <= 64 && !name.includes('\0')) {
          expect(issues).toEqual([]);
          expect(create.sql).toContain(quoteIdentifier(['字段名', '引用字段'].includes(target) ? name : name.trim()));
          expect(alter.statements.length).toBeGreaterThan(0);
        } else {
          expect(() => quoteIdentifier(name)).toThrow();
          expect(issues.some(i => i.level === 'error' && i.message.includes(name.includes('\0') ? 'NUL' : '64'))).toBe(true);
          expect(create.sql).toBeNull();
          expect(alter).toEqual({ statements: [], summary: [] });
        }
      }
    },
  );

  it.each(['索引', '复合索引', '外键'])('自动%s名过长时提示显式命名，保留字段原文', kind => {
    const d = baseDesign();
    const name = '字'.repeat(kind === '复合索引' ? 58 : 64);
    d.columns.push(col({ name, type: 'int' }));
    if (kind === '外键') d.foreignKeys.push({ ...emptyForeignKey(), columns: [name], refTable: 'users', refColumns: ['uid'] });
    else d.indexes.push({ ...emptyIndex(), columns: (kind === '复合索引' ? [name, 'id'] : [name])
      .map(column => ({ column, prefixLength: '' })) });
    const preview = () => buildDesignPreview('db', d, { ...original, name: 't' });
    const invalid = preview();
    expect(invalid.create.sql).toBeNull();
    expect(invalid.create.issues[0].message).toMatch(kind === '外键' ? /外键名.*64/ : /索引名.*64/);
    expect(invalid.alter).toEqual({ statements: [], summary: [] });
    const short = '短`名';
    (d.foreignKeys[0] ?? d.indexes[0]).name = short;
    const corrected = preview();
    expect(corrected.create.issues).toEqual([]);
    expect(corrected.alter.statements[1]).toContain(quoteIdentifier(short));
    expect(corrected.alter.statements[1]).toContain(quoteIdentifier(name));
    expect(corrected.create.sql).toContain(quoteIdentifier(name));
  });

  it.each([' '.repeat(63) + 'id', '未'.repeat(65), '未\0选'])('索引和外键引用本表字段时直接检查原文 %j', long => {
    const d = baseDesign();
    d.indexes.push({ ...emptyIndex(), name: 'idx', columns: [{ column: long, prefixLength: '' }] });
    d.foreignKeys.push({ ...emptyForeignKey(), name: 'fk', columns: [long], refTable: 'users', refColumns: ['uid'] });
    expect(validateDesign(d).filter(i => i.level === 'error' && i.message.includes(long.includes('\0') ? 'NUL' : '64'))).toHaveLength(2);
    expect(buildCreateTable('db', d).sql).toBeNull();
    expect(buildAlterStatements('db', 't', original, d).statements).toEqual([]);
  });

  it('目标库、原表与删除列名非法时也不输出部分语句', () => {
    const d = baseDesign();
    d.columns[1].comment = '变更';
    for (const name of ['x\0y', '表'.repeat(65)]) {
      expect(buildCreateTable(name, d).sql).toBeNull();
      expect(buildAlterStatements(name, 't', original, d).statements).toEqual([]);
      expect(buildAlterStatements('db', name, original, d).statements).toEqual([]);
      const base = { name: 't', columns: [...original.columns, { ...original.columns[1], name }] };
      const result = buildDesignPreview('db', d, base);
      expect(result.create.sql).toBeNull();
      expect(result.alter).toEqual({ statements: [], summary: [] });
      expect(buildAlterStatements('db', 't', base, d).statements).toEqual([]);
    }
  });
});

describe('已有 ENUM 和 SET 的成员只读保真', () => {
  function design(dataType: string) {
    const column = { name: 'choice', dataType, nullable: true, defaultValue: null, comment: null,
      isPrimaryKey: false, isUnique: false, autoIncrement: false, charset: null, collation: null };
    const meta = { comment: null, engine: 'InnoDB', collation: null,
      columns: [column, { ...column, name: 'note', dataType: 'varchar(72)' }] };
    const d = designFromTableMeta('orders', meta);
    return { d, alter: () => buildAlterStatements('db', 'orders', meta, d), create: () => buildCreateTable('db', d) };
  }

  it.each([
    "enum('paid','unpaid','refunded')",
    "ENUM('Yes','No','NULL','x,y','','unsigned',' ⏰  ⛱️','O''Brien','''()''')",
    "set('Manager','Signed','UNSIGNED','a  b','a\tb','X''Y','𠮷')",
    "SeT ( '首项' ,  '末项' )",
  ])('未改不产生语句，修改注释只保留目标列与完整声明 %s', dataType => {
    const { d, alter, create } = design(dataType);
    const choice = d.columns[0];
    const declaration = dataType.replace(/^[a-z]+/i, word => word.toLowerCase());
    const definition = '`choice` ' + declaration + ' NULL';
    expect(choice.unsigned).toBe(false);
    expect(validateDesign(d)).toEqual([]);
    expect(create().sql).toContain(definition);
    expect(alter()).toEqual({ statements: [], summary: [] });
    d.columns[1].comment = '只改备注列';
    expect(alter().statements).toEqual(["ALTER TABLE `db`.`orders` MODIFY `note` varchar(72) NULL COMMENT '只改备注列'"]);
    d.columns[1].comment = '';
    choice.comment = '只改选择列';
    expect(alter()).toEqual({ statements: [`ALTER TABLE \`db\`.\`orders\` MODIFY ${definition} COMMENT '只改选择列'`],
      summary: ['修改字段 choice'] });
  });

  it.each(['enum', 'set'])('%s 缺失、截断、尾随语法或模式不明时整份设计禁止生成', kind => {
    for (const list of ['', '()', '( )', '(4)', '(a)', '("a")', "('x',)", "('x','y)", "('x' 'y')",
      "('x') unsigned", "('x') DEFAULT 'extra'", "('x') /* extra */", "('x',, 'y')", "('a\\b')",
      "('a\0b')", "('a\ud800b')", "('x''y') extra", "('单引号''未闭合)"]) {
      const { d, create, alter } = design(kind + list);
      d.columns[1].comment = '不能产生部分语句';
      expect(validateDesign(d).some(i => i.level === 'error' && i.message.includes('成员')), list).toBe(true);
      expect(create().sql).toBeNull();
      expect(alter().statements).toEqual([]);
    }
    expect(typeSupportsLength(kind)).toBe(false);
  });

  it.each([['set', 64], ['enum', 65_535]] as const)('%s 接受 %i 项，再多一项拒绝', (kind, max) => {
    const values = Array.from({ length: max }, (_, i) => `'v${i}'`).join(',');
    const legal = design(`${kind}(${values})`);
    expect(legal.create().sql).toContain(`${kind}(${values})`);
    expect(legal.alter().statements).toEqual([]);
    const over = design(`${kind}(${values},'extra')`);
    over.d.columns[0].comment = 'changed';
    expect(over.create().sql).toBeNull();
    expect(over.alter().statements).toEqual([]);
  });

  it('切换类型不会借用旧清单，SET 不接受含逗号的成员', () => {
    const { d, create, alter } = design("enum('x','y')");
    d.columns[0].type = 'set';
    expect(create().sql).toBeNull();
    expect(alter().statements).toEqual([]);
    d.columns[0].type = 'text';
    expect(alter().statements).toEqual(['ALTER TABLE `db`.`orders` MODIFY `choice` text NULL']);
    expect(design("set('x,y')").create().sql).toBeNull();
  });
});

describe('designFromTableMeta / parseDataType', () => {
  it('bigint unsigned → unsigned 标志 + 无长度', () => {
    const d = designFromTableMeta('t', {
      comment: '备注',
      engine: 'InnoDB',
      collation: 'utf8mb4_general_ci',
      columns: [
        { name: 'id', dataType: 'bigint unsigned', nullable: false, defaultValue: null, comment: null, isPrimaryKey: true, isUnique: false, autoIncrement: true, charset: null, collation: null },
      ],
    });
    expect(d.columns[0].type).toBe('bigint');
    expect(d.columns[0].unsigned).toBe(true);
    expect(d.columns[0].length).toBe('');
    expect(d.tableName).toBe('t');
    expect(d.comment).toBe('备注');
  });

  it('decimal(12,2) → length=12 scale=2', () => {
    const p = parseDataType('decimal(12,2)');
    expect(p).toEqual({ base: 'decimal', length: '12', scale: '2' });
  });

  it('varchar(64) → length=64', () => {
    expect(parseDataType('varchar(64)')).toEqual({ base: 'varchar', length: '64', scale: '' });
  });
});

describe('类型工具', () => {
  it('typeSupportsLength', () => {
    expect(typeSupportsLength('varchar')).toBe(true);
    expect(typeSupportsLength('int')).toBe(false);
    expect(typeSupportsLength('decimal')).toBe(true);
  });
  it('typeSupportsScale', () => {
    expect(typeSupportsScale('decimal')).toBe(true);
    expect(typeSupportsScale('varchar')).toBe(false);
  });
});

it('保留五组下拉项顺序、长度与小数位控件的可用性', () => {
  expect(TYPE_GROUPS.map(g => [g.group, ...g.types.map(t => t.name)])).toEqual([
    ['数值', 'tinyint', 'smallint', 'mediumint', 'int', 'bigint', 'decimal', 'float', 'double', 'bit'],
    ['字符串', 'char', 'varchar', 'tinytext', 'text', 'mediumtext', 'longtext', 'binary', 'varbinary', 'enum', 'set'],
    ['日期时间', 'date', 'datetime', 'timestamp', 'time', 'year'],
    ['二进制', 'tinyblob', 'blob', 'mediumblob', 'longblob'],
    ['JSON / 空间', 'json', 'geometry', 'point', 'linestring', 'polygon'],
  ]);
  for (const {name, hasLength, hasScale} of TYPE_GROUPS.flatMap(g => g.types)) {
    expect(hasLength).toBe(['decimal', 'float', 'bit', 'char', 'varchar', 'binary', 'varbinary', 'datetime', 'timestamp', 'time'].includes(name));
    expect(hasScale).toBe(['decimal', 'float'].includes(name));
    expect(typeSupportsScale(name)).toBe(hasScale);
    expect(typeSupportsLength(name)).toBe(hasLength);
  }
  for (const type of ['UNKNOWN', 'toString', 'char ', 'DATETIME', 'integer']) {
    expect(typeSupportsLength(type)).toBe(false);
    expect(typeSupportsScale(type)).toBe(false);
  }
});

describe('typeDefaultLength', () => {
  it('varchar 默认 255，timestamp 无长度，decimal 10', async () => {
    const { typeDefaultLength } = await import('./index.js');
    expect(typeDefaultLength('varchar')).toBe('255');
    expect(typeDefaultLength('timestamp')).toBe('');
    expect(typeDefaultLength('decimal')).toBe('10');
    expect(typeDefaultLength('bigint')).toBe('');
  });
});

/**
 * P1-12：ALTER 批量执行的失败语义。
 *
 * MySQL 的 DDL 隐式提交，一批 ALTER 中途失败时前几条**已经落库**且无法回滚。
 * 旧实现只 toast 一句错误就完事，用户再点一次保存会把已成功的语句重跑一遍
 * （ADD COLUMN 重复 → 1060）。下面钉住的就是修复所需的两个事实：
 *  ① 失败后**不许继续执行**后续语句（否则错误定位会指向后面那条）；
 *  ② `executed` 必须精确，它是「重拉结构 → 重建 diff」的唯一依据。
 */
describe('runAlterStatements（P1-12）', () => {
  const stmts = [
    'ALTER TABLE `db`.`t` ADD COLUMN `a` INT',
    'ALTER TABLE `db`.`t` ADD COLUMN `b` INT',
    'ALTER TABLE `db`.`t` ADD COLUMN `c` INT',
  ];

  it('全部成功：executed = 总条数', async () => {
    const seen: string[] = [];
    const r = await runAlterStatements(stmts, async (sql) => {
      seen.push(sql);
    });
    expect(r).toEqual({ ok: true, executed: 3, total: 3 });
    expect(seen).toEqual(stmts);
  });

  it('🔴 第 2 条失败后立刻停止，第 3 条不许被执行', async () => {
    const seen: string[] = [];
    const r = await runAlterStatements(stmts, async (sql, i) => {
      if (i === 1) throw new Error("Duplicate column name 'b'");
      seen.push(sql);
    });
    expect(r.ok).toBe(false);
    if (r.ok) return; // 类型收窄
    expect(seen).toEqual([stmts[0]]); // 只有第 1 条真的跑了
    expect(r.failure.executed).toBe(1);
    expect(r.failure.failedAt).toBe(2); // 1 基序号，给人看的
    expect(r.failure.total).toBe(3);
    expect(r.failure.sql).toBe(stmts[1]); // 原文要能回显给用户
    expect(r.failure.message).toContain('Duplicate column name');
  });

  it('第一条就失败：executed = 0（结构一行没动）', async () => {
    const r = await runAlterStatements(stmts, async () => {
      throw new Error('boom');
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.failure.executed).toBe(0);
    expect(r.failure.failedAt).toBe(1);
    expect(remainingAlterCount(r.failure)).toBe(3);
  });

  it('非 Error 抛出也要有 message（不能变成 undefined 文案）', async () => {
    const r = await runAlterStatements(['x'], async () => {
      throw 'table is locked'; // eslint-disable-line no-throw-literal
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.failure.message).toBe('table is locked');
  });

  it('失败报告同时说清「已执行」与「失败于」', () => {
    const f: AlterRunFailure = { executed: 2, failedAt: 3, total: 5, sql: 'ALTER ...', message: 'err' };
    const line = describeAlterFailure(f);
    expect(line).toContain('已执行 2 条');
    expect(line).toContain('第 3 条失败');
    expect(line).toContain('共 5 条');
    expect(line).toContain('err');
    // 剩余条数 = 总数 - 已执行（重建 diff 后应正好等于它）
    expect(remainingAlterCount(f)).toBe(3);
  });

  it('空语句集：成功且 0 条（不抛也不误报失败）', async () => {
    const r = await runAlterStatements([], async () => {
      throw new Error('不该被调用');
    });
    expect(r).toEqual({ ok: true, executed: 0, total: 0 });
  });
});
