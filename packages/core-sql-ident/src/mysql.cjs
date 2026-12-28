'use strict';

// 导入预演和独立运行的导入 worker 都要引用名称，不能要求它们加载 TypeScript 或构建产物。
const MAX_IDENT_LEN = 64;

class IdentifierError extends Error {
  constructor(identifier, reason) {
    super(`非法标识符 ${JSON.stringify(identifier)}：${reason}`);
    this.identifier = identifier;
    this.name = 'IdentifierError';
  }
}

/** 预检与最终转义共用同一判定，编辑中只提示原因，不回显无效名字。 */
function identifierIssue(name) {
  if (typeof name !== 'string' || !name) return '不能为空';
  if (name.length > MAX_IDENT_LEN) return `超过 MySQL 标识符上限 ${MAX_IDENT_LEN} 字符`;
  if (name.includes('\0')) return '包含 NUL 字符';
}

function quoteIdentifier(name) {
  const issue = identifierIssue(name);
  if (issue) throw new IdentifierError(String(name), issue);
  return '`' + name.replaceAll('`', '``') + '`';
}

module.exports = { IdentifierError, identifierIssue, quoteIdentifier };
