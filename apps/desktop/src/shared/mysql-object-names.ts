/** MySQL 目录新对象名称与重命名、复制模板。渲染层预演和主进程核对使用同一规则。 */
import { identifierIssue, joinIdentifiers, quoteQualified } from '@dbstudio/core-sql-ident';
import type { ColumnMeta } from '@dbstudio/core-schema-cache';

/** MySQL 标识符上限（与 core-sql-ident 同值；这里只用于提前给中文提示） */
export const MAX_IDENT_LEN = 64;

// ---------- 名称校验 ----------

export interface NameRules {
  /** 中文名（「库名」「表名」「分组名」），进错误文案 */
  label?: string;
  /** 已存在的名字（重名检查，大小写不敏感 —— MySQL 在 macOS 上常见大小写不敏感） */
  existing?: readonly string[];
  /** 重名时的补充说明（「该库下」等） */
  conflictSuffix?: string;
  /**
   * 是否禁止 `.` `/` `:`。
   *
   * 🔴 这三个字符在本产品里有结构含义：`.` 是限定名分隔符、`/` 是分组路径分隔符、
   *    `:` 是树节点 key 分隔符。允许它们会让「`db`.`a.b`」这类名字在树上/导出身份里错位。
   *    数据库对象名默认禁止；分组名只允许 `/`（它本身就是路径分隔符）。
   */
  forbid?: readonly string[];
}

export interface NameCheck {
  ok: boolean;
  /** 归一后的名字（去首尾空白）；不合法时为空串 */
  value: string;
  /** 不合法原因（中文，可直接展示）；合法为 null */
  error: string | null;
}

const OBJECT_FORBIDDEN = ['.', ':', '/'] as const;

/**
 * 校验「要新建/重命名的对象名」。
 *
 * 只做**名字本身**的判定，不碰连接与权限 —— 那些由调用方按上下文补齐，
 * 但错误文案要能直接贴到输入框下面，所以一律返回中文原因。
 */
export function validateNewName(raw: string, rules: NameRules = {}): NameCheck {
  const label = rules.label ?? '名称';
  const value = (raw ?? '').trim();
  const existing = rules.existing ?? [];
  const forbid = rules.forbid ?? OBJECT_FORBIDDEN;

  const fail = (error: string): NameCheck => ({ ok: false, value: '', error });

  if (value.length === 0) return fail(`${label}不能为空`);
  if (value.length > MAX_IDENT_LEN) return fail(`${label}不能超过 ${MAX_IDENT_LEN} 个字符（MySQL 标识符上限）`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(value)) return fail(`${label}不能包含控制字符或换行`);
  for (const ch of forbid) {
    if (value.includes(ch)) {
      return fail(
        ch === '/'
          ? `${label}不能包含斜杠（分组路径用斜杠分隔）`
          : ch === ':'
            ? `${label}不能包含冒号（对象标识用冒号分段）`
            : `${label}不能包含英文句点（会与「库.表」限定名混淆）`,
      );
    }
  }
  const lower = value.toLowerCase();
  if (existing.some((n) => n.toLowerCase() === lower)) {
    return fail(`${rules.conflictSuffix ?? ''}已存在同名对象「${value}」`);
  }
  return { ok: true, value, error: null };
}

/** `RENAME TABLE` 原文（同一库内改名；跨库改名不在本入口范围） */
export function buildRenameTableSql(database: string, from: string, to: string): string {
  const target = validateNewName(to, { label: '新表名' });
  if (!target.ok) throw new Error(target.error ?? '新表名不合法');
  return `RENAME TABLE ${quoteQualified([database, from])} TO ${quoteQualified([database, target.value])};`;
}

export interface CopyTableInput {
  /** 源库 */
  database: string;
  /** 源表 */
  table: string;
  /** 新表名 */
  newTable: string;
  /** 目标库（默认同库）；跨库复制用 `CREATE TABLE 目标库.新表 LIKE 源库.源表` */
  targetDatabase?: string | null;
  /** 新入口传完整目录列，包括隐藏列。仅兼容旧模板调用时允许不传。 */
  columns?: readonly (Pick<ColumnMeta, 'name'> & Partial<ColumnMeta>)[];
  withData: boolean;
}

/** INSERT 和 SELECT 共用同一份列表。隐藏列仍需复制，默认表达式不能覆盖源行的实际值。 */
function copyColumnList(columns: CopyTableInput['columns']): string {
  if (!Array.isArray(columns)) throw new Error('缺少源表列信息，请刷新表结构');
  const seen = new Set<string>();
  const writable: string[] = [];
  let hasAuto = false;
  for (const c of columns) {
    if (identifierIssue(c?.name) || /\p{Cs}/u.test(c.name) || seen.has(c.name) ||
        (c.mysqlInvisible !== undefined && c.mysqlInvisible !== true) ||
        (c.mysqlExpression !== undefined && !['default', 'stored', 'virtual'].includes(c.mysqlExpression)) ||
        (c.autoIncrement !== undefined && typeof c.autoIncrement !== 'boolean') ||
        (c.autoIncrement && (hasAuto || c.mysqlExpression))) {
      throw new Error('源表列信息无效，请刷新表结构');
    }
    seen.add(c.name);
    if (c.autoIncrement) hasAuto = true;
    if (c.mysqlExpression !== 'stored' && c.mysqlExpression !== 'virtual') writable.push(c.name);
  }
  if (!writable.length) throw new Error('源表没有可写列，无法复制数据');
  return joinIdentifiers(writable);
}

/**
 * 复制表：`CREATE TABLE … LIKE` +（可选）`INSERT … SELECT`。
 *
 * 🔴 返回**数组**而不是一条拼接串：`mutationApply` 的 ddl 入口只收单条语句，
 *    而第二条 INSERT 走的是另一套（写语句）白名单 —— 两条必须分别发。
 */
export function buildCopyTableSql(input: CopyTableInput): string[] {
  const target = validateNewName(input.newTable, { label: '新表名' });
  if (!target.ok) throw new Error(target.error ?? '新表名不合法');
  if (/[\p{Cc}\p{Cs}]/u.test(target.value)) throw new Error('新表名含控制字符或无效字符');
  // 库名来自目录。显式空值不能回退，去空白可能把写入导向另一个已存在的库。
  const targetDb = input.targetDatabase ?? input.database;
  if (typeof targetDb !== 'string' || targetDb !== targetDb.trim() || /[\p{Cc}\p{Cs}]/u.test(targetDb)) {
    throw new Error('目标库名含首尾空白或无效字符，请重新选择目标库');
  }
  // 目标库名同样走标识符校验（它是从下拉里选的，但入口不因此放松）
  const dbCheck = validateNewName(targetDb, { label: '目标库名' });
  if (!dbCheck.ok) throw new Error(dbCheck.error ?? '目标库名不合法');

  if (input.database === targetDb && input.table === target.value) throw new Error('同库复制时新表名不能与源表相同');

  const from = quoteQualified([input.database, input.table]);
  const to = quoteQualified([targetDb, target.value]);
  const create = `CREATE TABLE ${to} LIKE ${from};`;
  if (!input.withData) return [create];
  if (!('columns' in input)) return [create, `INSERT INTO ${to} SELECT * FROM ${from};`];
  const list = copyColumnList(input.columns);
  return [create, `INSERT INTO ${to} (${list}) SELECT ${list} FROM ${from};`];
}
