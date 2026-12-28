export class IdentifierError extends Error {
  readonly identifier: string;
  constructor(identifier: string, reason: string);
}

export function identifierIssue(name: string): string | undefined;

/** 校验并转义单个标识符。名字为空、超长或含 NUL 时抛出 IdentifierError。 */
export function quoteIdentifier(name: string): string;
