/** MySQL 目录新对象名称与重命名模板。渲染层预演和主进程核对使用同一规则。 */
import { quoteQualified } from '@dbstudio/core-sql-ident';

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
