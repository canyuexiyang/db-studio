/** 无运行时依赖的单元格校验，由导入和网格共用。 */
interface ValidatedColumn {
  name: string;
  dataType: string;
  nullable: boolean;
  postgres?: { oid: number };
}

interface ValidationIssue {
  reasonCode: 'unicode' | 'not-null' | 'empty' | 'number' | 'integer' | 'range' | 'decimal' | 'datetime' | 'enum' | 'length';
  reason: string;
}

declare const validation: {
  baseType(dataType: string): string;
  isNumericType(dataType: string): boolean;
  isIntegerType(dataType: string): boolean;
  exactMySqlNumberKind(col: ValidatedColumn): 'integer' | 'decimal' | null;
  compactDecimal(text: string): string;
  isTemporalType(dataType: string): boolean;
  enumValues(dataType: string, includeSet?: boolean): string[];
  charMaxLength(dataType: string): number | null;
  validateValue(text: string | null, col: ValidatedColumn, source: 'grid' | 'import', raw?: string | null): ValidationIssue | null;
};
export = validation;
