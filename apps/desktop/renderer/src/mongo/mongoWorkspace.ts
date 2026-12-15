import { MONGO_BSON_TYPES, type MongoBsonType, type MongoDocumentDetail, type MongoDocumentLeaf, type MongoEdit, type MongoPage } from '@dbstudio/core-driver-mongodb/protocol';

const appendPointer = (parent: string, field: string) => `${parent}/${field.replace(/~/g, '~0').replace(/\//g, '~1')}`;

export function mongoRowScrollTop(rowTop: number, rowHeight: number, scrollTop: number, viewportHeight: number, headerHeight: number): number {
  if (rowTop < scrollTop) return rowTop;
  const bottom = Math.ceil(rowTop + rowHeight + headerHeight - viewportHeight);
  return Math.max(scrollTop, bottom);
}

const SCALAR_WRAPPERS = {
  int: '$numberInt', long: '$numberLong', double: '$numberDouble', decimal: '$numberDecimal',
  objectId: '$oid', date: '$date',
} as const;

export const MONGO_CONDITION_TYPES = ['string', 'bool', 'null', 'int', 'long', 'double', 'decimal', 'date', 'objectId', 'binData'] as const;
export type MongoConditionType = typeof MONGO_CONDITION_TYPES[number];
export const MONGO_CONDITION_OPERATORS = {
  $eq: '等于', $ne: '不等于', $gt: '大于', $gte: '大于等于', $lt: '小于', $lte: '小于等于',
  $in: '属于列表', $nin: '不属于列表', $exists: '存在性',
} as const;
export type MongoConditionOperator = keyof typeof MONGO_CONDITION_OPERATORS;
export type MongoConditionLogic = '$and' | '$or';

export function addMongoCondition(
  previous: string, path: string, operator: MongoConditionOperator, type: MongoConditionType, text: string, logic: MongoConditionLogic,
): string {
  const field = path.trim();
  if (!field || field.split('.').some((part) => !part || part.startsWith('$') || part.includes('\0'))) {
    throw new Error('请输入有效字段路径，例如 delivery.city');
  }
  let value: unknown;
  if (operator === '$in' || operator === '$nin') value = text.split(/\r?\n/).map((item) => conditionValue(type, item));
  else value = conditionValue(operator === '$exists' ? 'bool' : type, text);
  const condition = JSON.stringify({ [field]: { [operator]: value } });
  const existing = previous.trim();
  if (!existing || existing === '{}') return condition;
  const parsed: unknown = JSON.parse(existing);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('筛选条件必须是 JSON 对象');
  // 原字面量直接进入请求，避免普通 JSON.parse() 将 Long 或超安全整数舍入。
  return `{"${logic}":[${existing},${condition}]}`;
}

function conditionValue(type: MongoConditionType, text: string): unknown {
  if (type === 'string') return text;
  if (type === 'null') return null;
  if (type === 'bool') {
    const value = text.trim();
    if (value !== 'true' && value !== 'false') throw new Error('布尔值请输入 true 或 false');
    return value === 'true';
  }
  if (type === 'binData') {
    const binary: unknown = JSON.parse(text);
    return { $binary: binary };
  }
  return { [SCALAR_WRAPPERS[type]]: text.trim() };
}

/** 编辑按钮只和主进程明确返回的可写路径配对，JSON Pointer 仅用于树定位。 */
export function editableLeafIndex(leaves: readonly MongoDocumentLeaf[]): Map<string, MongoDocumentLeaf> {
  return new Map(leaves.map((leaf) => [leaf.path.reduce(appendPointer, ''), leaf]));
}

export function mongoDraftEdits(leaves: readonly MongoDocumentLeaf[], draft: ReadonlyMap<string, string>): MongoEdit[] {
  return Array.from(editableLeafIndex(leaves)).flatMap(([pointer, leaf]) => {
    const value = draft.get(pointer);
    return value === undefined || value === leaf.value ? [] : [{ path: leaf.path, value }];
  });
}

type DocumentSnapshot = Pick<MongoDocumentDetail, 'canonical' | 'leaves'>;

export async function rebaseMongoEdits(before: DocumentSnapshot, after: DocumentSnapshot, draft: ReadonlyMap<string, string>) {
  const { parseJsonRoot, childrenOf } = await import('../detail/jsonTreeModel');
  const old = editableLeafIndex(before.leaves);
  const fresh = editableLeafIndex(after.leaves);
  const oldRoot = parseJsonRoot(before.canonical);
  const newRoot = parseJsonRoot(after.canonical);
  const edits = new Map<string, string>();
  const removed: string[] = [];
  const arraysChanged: string[] = [];
  for (const [pointer, value] of draft) {
    const leaf = fresh.get(pointer);
    if (!leaf || leaf.type !== old.get(pointer)?.type || !oldRoot || !newRoot) { removed.push(pointer); continue; }
    if (leaf.value === value) continue;
    let oldNode = oldRoot;
    let newNode = newRoot;
    for (const segment of leaf.path) {
      const arrayAncestor = oldNode.kind === 'array' || newNode.kind === 'array';
      if (arrayAncestor && before.canonical.slice(oldNode.start, oldNode.end) !== after.canonical.slice(newNode.start, newNode.end)) {
        arraysChanged.push(pointer);
        break;
      }
      const matchingSegment = (node: { key: string | null; index: number | null }) => (node.key ?? String(node.index)) === segment;
      const previous = childrenOf(before.canonical, oldNode).find(matchingSegment);
      const latest = childrenOf(after.canonical, newNode).find(matchingSegment);
      if (!previous || !latest) { removed.push(pointer); break; }
      oldNode = previous;
      newNode = latest;
    }
    if (arraysChanged.at(-1) !== pointer && removed.at(-1) !== pointer) edits.set(pointer, value);
  }
  return { edits, removed, arraysChanged };
}

export function mongoRowIdType(page: MongoPage, row: number): MongoBsonType | undefined {
  const column = page.payload.columns.findIndex(({ name }) => name === '_id');
  const missing = !!(page.missing[column]?.[row >> 3] & (1 << (row & 7)));
  return missing ? undefined : MONGO_BSON_TYPES[page.types[column]?.[row]];
}

/** Canonical EJSON 的包装外观也可能来自真实嵌入对象，必须使用独立 BSON 类型。 */
export function exactReadbackFilter(literal: string, type: MongoBsonType | undefined): string | null {
  const exactTypes: readonly MongoBsonType[] = MONGO_CONDITION_TYPES;
  return type && exactTypes.includes(type) ? `{"_id":{"$eq":${literal}}}` : null;
}

export function sameMongoCollection(original: string | undefined, current: string | undefined): boolean {
  return !!original && original === current;
}
