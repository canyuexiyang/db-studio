import type { BSON, Document } from 'mongodb';
import { badInput, MongoDriverError } from './errors';
import type { MongoQueryOptions } from './protocol';

const MAX_QUERY_BYTES = 64 * 1024;
const MAX_PATH_DEPTH = 16;
const MAX_PATHS = 32;
const MAX_FILTER_DEPTH = 8;
const MAX_LIST_ITEMS = 100;
const MAX_PIPELINE_STAGES = 20;
const FORBIDDEN_KEY = new Set(['__proto__', 'prototype', 'constructor']);
const QUERY_KEYS = new Set(['filter', 'projection', 'sort', 'pipeline', 'paths']);
const SCALAR_OPERATORS = new Set(['$eq', '$ne', '$gt', '$gte', '$lt', '$lte']);
const LOGICAL_OPERATORS = new Set(['$and', '$or', '$nor']);
const EJSON_KEYS = new Set([
  '$oid', '$numberInt', '$numberLong', '$numberDouble', '$numberDecimal', '$date', '$binary',
  '$timestamp', '$minKey', '$maxKey',
]);
const INTEGER = /^-?(?:0|[1-9]\d*)$/;
const DOUBLE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const DATE_TEXT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

type BsonApi = typeof BSON;
interface FindQuery {
  mode: 'find';
  filter: Document;
  projection?: Document;
  sort: Document;
  paths: string[];
}
interface AggregateQuery {
  mode: 'aggregate';
  pipeline: Document[];
  /** 空数组表示按首批聚合结果推断展示列。 */
  paths: string[];
}
export type ValidatedQuery = FindQuery | AggregateQuery;

export function validateQuery(bson: BsonApi, options: MongoQueryOptions): ValidatedQuery {
  if (!isRecord(options) || Object.keys(options).some(key => !QUERY_KEYS.has(key))) badInput('查询参数无效');
  const { filter, projection, sort, pipeline, paths } = options;
  const browsePaths = paths === undefined ? [] : validatePaths(paths);
  if (pipeline !== undefined) {
    if (filter !== undefined || projection !== undefined || sort !== undefined) {
      badInput('聚合管道不能同时使用查询条件、投影或排序');
    }
    return { mode: 'aggregate', pipeline: validatePipeline(bson, parseJson(pipeline)), paths: browsePaths };
  }
  const displayPaths = browsePaths.includes('_id') ? browsePaths : ['_id', ...browsePaths];
  if (displayPaths.length > MAX_PATHS) badInput(`显示路径包含自动添加的 _id，最多允许 ${MAX_PATHS} 列`);
  const ordering = sort === undefined ? {} : validateSort(parseJson(sort));
  if (!Object.hasOwn(ordering, '_id')) ordering._id = 1;
  return {
    mode: 'find',
    filter: filter === undefined ? {} : validateFilter(bson, parseJson(filter), 0),
    projection: projection === undefined ? undefined : validateProjection(parseJson(projection)),
    sort: ordering,
    paths: displayPaths,
  };
}

export function validatePaths(paths: unknown): string[] {
  if (!Array.isArray(paths) || paths.length > MAX_PATHS || paths.some(path => !validPath(path))) {
    badInput('字段路径无效或数量过多');
  }
  return [...new Set<string>(paths)];
}

export function validPath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length > 512) return false;
  const segments = path.split('.');
  return segments.length <= MAX_PATH_DEPTH && segments.every(validSegment);
}

export function validSegment(segment: unknown): segment is string {
  return typeof segment === 'string' && segment.length > 0 && segment.length <= 128 &&
    !segment.startsWith('$') && !segment.includes('.') && !FORBIDDEN_KEY.has(segment) &&
    !/[\u0000-\u001f\u007f]/.test(segment);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

export function parseJson(text: unknown, maxBytes = MAX_QUERY_BYTES): unknown {
  if (typeof text !== 'string' || Buffer.byteLength(text) > maxBytes) badInput('JSON 输入为空或超过大小限制');
  try {
    return JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) => {
      if (typeof value === 'number') {
        const mantissa = context?.source?.split(/[eE]/, 1)[0] ?? '';
        if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)) ||
            (value === 0 && /[1-9]/.test(mantissa)) ||
            (Number.isInteger(value) && !equalsIntegerLiteral(context?.source, value))) {
          badInput('数值超出安全范围，请使用显式 Extended JSON 数值类型');
        }
      }
      return value;
    });
  } catch (error) {
    if (error instanceof MongoDriverError) throw error;
    return badInput('只接受合法 JSON 与支持的 Extended JSON');
  }
}

/** 拒绝经舍入变成整数的字面量，例如 1.0000000000000001。 */
function equalsIntegerLiteral(source: string | undefined, value: number): boolean {
  if (!source || INTEGER.test(source)) return true;
  const [mantissa, exponent = '0'] = source.split(/[eE]/);
  const [integer, fraction = ''] = mantissa.split('.');
  const shift = Number(exponent) - fraction.length;
  const digits = BigInt(integer + fraction);
  if (digits === 0n) return value === 0;
  if (!Number.isSafeInteger(shift) || Math.abs(shift) > MAX_QUERY_BYTES) return false;
  const expected = BigInt(value);
  return shift >= 0 ? digits * 10n ** BigInt(shift) === expected : digits === expected * 10n ** BigInt(-shift);
}

export function typedScalar(bson: BsonApi, value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value))) {
    return Number.isInteger(value) && !Object.is(value, -0) && value >= -2147483648 && value <= 2147483647
      ? new bson.Int32(value) : new bson.Double(value);
  }
  const [key, argument] = onlyEntry(value);
  try {
    switch (key) {
      case '$oid':
        if (typeof argument === 'string' && /^[0-9a-fA-F]{24}$/.test(argument)) return new bson.ObjectId(argument);
        break;
      case '$numberInt':
        if (typeof argument === 'string' && argument.length <= 11 && INTEGER.test(argument)) {
          const number = Number(argument);
          if (number >= -2147483648 && number <= 2147483647) return new bson.Int32(number);
        }
        break;
      case '$numberLong': {
        const long = signedLong(argument);
        if (long !== null) return bson.Long.fromBigInt(long);
        break;
      }
      case '$numberDouble':
        if (typeof argument === 'string') {
          if (argument === 'NaN' || argument === 'Infinity' || argument === '-Infinity') return new bson.Double(Number(argument));
          if (argument.length <= 64 && DOUBLE.test(argument)) {
            const number = Number(argument);
            const mantissa = argument.split(/[eE]/, 1)[0];
            if (Number.isFinite(number) && (number !== 0 || !/[1-9]/.test(mantissa)) &&
                (!Number.isInteger(number) || equalsExplicitDoubleInteger(argument, number))) return new bson.Double(number);
          }
        }
        break;
      case '$numberDecimal':
        if (typeof argument === 'string' && argument.length <= 128) return bson.Decimal128.fromString(argument);
        break;
      case '$date': {
        const date = parseDate(argument);
        if (date !== null) return date;
        break;
      }
      case '$binary':
        if (isRecord(argument) && Object.keys(argument).length === 2 &&
            typeof argument.base64 === 'string' && typeof argument.subType === 'string' &&
            /^[0-9a-fA-F]{2}$/.test(argument.subType)) {
          const bytes = Buffer.from(argument.base64, 'base64');
          const subtype = Number.parseInt(argument.subType, 16);
          if (bytes.toString('base64') === argument.base64 && (subtype !== 4 || bytes.length === 16)) {
            return new bson.Binary(bytes, subtype);
          }
        }
        break;
      case '$timestamp':
        if (isRecord(argument) && Object.keys(argument).length === 2 &&
            uint32(argument.t) && uint32(argument.i)) return new bson.Timestamp({ t: argument.t, i: argument.i });
        break;
      case '$minKey':
        if (argument === 1) return new bson.MinKey();
        break;
      case '$maxKey':
        if (argument === 1) return new bson.MaxKey();
        break;
    }
  } catch {
    return badInput('Extended JSON 标量类型或取值无效');
  }
  return badInput('Extended JSON 标量类型或取值无效');
}

function equalsExplicitDoubleInteger(source: string, value: number): boolean {
  if (Number.isSafeInteger(value)) return equalsIntegerLiteral(source, value);
  // 接受 EJSON 的 Double 往返输出，也允许可精确表示的大整数字面量。
  if (Number(source).toString() === source) return true;
  if (INTEGER.test(source)) return BigInt(source) === BigInt(value);
  return equalsIntegerLiteral(source, value);
}

function signedLong(value: unknown): bigint | null {
  if (typeof value !== 'string' || value.length > 20 || !INTEGER.test(value)) return null;
  const long = BigInt(value);
  return long >= -9223372036854775808n && long <= 9223372036854775807n ? long : null;
}

function parseDate(value: unknown): Date | null {
  if (typeof value === 'string' && DATE_TEXT.test(value)) {
    const day = value.slice(0, 10);
    const nominalDay = new Date(`${day}T00:00:00.000Z`);
    if (!Number.isFinite(+nominalDay) || nominalDay.toISOString().slice(0, 10) !== day) return null;
    const date = new Date(value);
    return Number.isFinite(+date) && value.slice(11, 13) !== '24' ? date : null;
  }
  if (isRecord(value) && Object.keys(value).length === 1) {
    const long = signedLong(value.$numberLong);
    if (long !== null && long >= -8640000000000000n && long <= 8640000000000000n) return new Date(Number(long));
  }
  return null;
}

function uint32(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

function onlyEntry(value: unknown): [string, unknown] {
  if (!isRecord(value)) badInput('操作符必须是单字段 JSON 对象');
  const entries = Object.entries(value);
  if (entries.length !== 1) badInput('操作符必须是单字段 JSON 对象');
  return entries[0];
}

function validateFilter(bson: BsonApi, value: unknown, depth: number): Document {
  if (depth > MAX_FILTER_DEPTH || !isRecord(value)) badInput('筛选必须是受限的 JSON 对象');
  const output: Document = {};
  for (const [key, test] of Object.entries(value)) {
    if (LOGICAL_OPERATORS.has(key)) {
      if (!Array.isArray(test) || test.length === 0 || test.length > MAX_LIST_ITEMS) badInput('逻辑组合条件数量无效');
      output[key] = test.map(item => validateFilter(bson, item, depth + 1));
    } else {
      if (!validPath(key)) badInput('筛选字段路径或操作符无效');
      output[key] = fieldFilter(bson, test);
    }
  }
  return output;
}

function fieldFilter(bson: BsonApi, test: unknown): unknown {
  if (!isRecord(test) || Object.keys(test).some(key => EJSON_KEYS.has(key))) return typedScalar(bson, test);
  const output: Document = {};
  const entries = Object.entries(test);
  if (!entries.length) badInput('筛选条件须为支持的标量或比较操作');
  for (const [operator, value] of entries) {
    if (SCALAR_OPERATORS.has(operator)) {
      output[operator] = operator === '$eq' || operator === '$ne' ? typedLiteral(bson, value, 0) : typedScalar(bson, value);
    } else if (operator === '$in' || operator === '$nin') {
      if (!Array.isArray(value) || value.length > MAX_LIST_ITEMS) badInput('筛选列表数量超限');
      output[operator] = value.map(item => typedScalar(bson, item));
    } else if (operator === '$exists' && typeof value === 'boolean') {
      output[operator] = value;
    } else {
      badInput('筛选操作符无效');
    }
  }
  return output;
}

function typedLiteral(bson: BsonApi, value: unknown, depth: number): unknown {
  if (depth > MAX_FILTER_DEPTH) badInput('筛选字面量嵌套过深');
  if (Array.isArray(value)) {
    if (value.length > MAX_LIST_ITEMS) badInput('筛选列表数量超限');
    return value.map(item => typedLiteral(bson, item, depth + 1));
  }
  if (isRecord(value) && !Object.keys(value).some(key => EJSON_KEYS.has(key))) {
    const entries = Object.entries(value);
    if (entries.length > MAX_PATHS || entries.some(([key]) => !validSegment(key) || key === '_bsontype')) {
      badInput('筛选字面量含无效字段');
    }
    return Object.fromEntries(entries.map(([key, child]) => [key, typedLiteral(bson, child, depth + 1)]));
  }
  return typedScalar(bson, value);
}

function validateProjection(value: unknown): Document {
  if (!isRecord(value)) badInput('投影必须是选择字段的 JSON 对象');
  const entries = Object.entries(value);
  if (entries.length === 0 || entries.length > MAX_PATHS) badInput('投影字段数量无效');
  const result: Document = {};
  let inclusion: boolean | undefined;
  for (const [path, flag] of entries) {
    if (!validPath(path) || (flag !== 0 && flag !== 1 && typeof flag !== 'boolean')) badInput('投影仅支持明确选择字段');
    if (entries.some(([other]) => other.startsWith(path + '.'))) badInput('投影字段路径相互重叠');
    if (path !== '_id') {
      if (inclusion !== undefined && inclusion !== Boolean(flag)) badInput('投影不能混用包含和排除字段');
      inclusion = Boolean(flag);
    }
    result[path] = flag;
  }
  return result;
}

function validateSort(value: unknown): Document {
  if (!isRecord(value)) badInput('排序必须是 JSON 对象');
  const entries = Object.entries(value);
  if (entries.length > 16) badInput('排序字段数量超限');
  const output: Document = {};
  for (const [path, direction] of entries) {
    if (!validPath(path) || (direction !== 1 && direction !== -1)) badInput('排序路径或方向无效');
    output[path] = direction;
  }
  return output;
}

function validatePipeline(bson: BsonApi, value: unknown): Document[] {
  if (!Array.isArray(value) || value.length > MAX_PIPELINE_STAGES) badInput('聚合管道必须是有界的 JSON 数组');
  return value.map(stage => {
    const [name, arg] = onlyEntry(stage);
    switch (name) {
      case '$match': return { $match: validateFilter(bson, arg, 0) };
      case '$project': return { $project: validateProjection(arg) };
      case '$sort': {
        const sort = validateSort(arg);
        if (!Object.keys(sort).length) badInput('聚合排序不能为空');
        return { $sort: sort };
      }
      case '$limit':
        if (typeof arg === 'number' && Number.isInteger(arg) && arg >= 1 && arg <= 1000) return { $limit: arg };
        return badInput('聚合数量限制应为 1 至 1000');
      case '$group': return { $group: validateGroup(arg) };
      default: return badInput('聚合阶段不受支持');
    }
  });
}

function fieldExpression(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('$') && validPath(value.slice(1));
}

function validateGroup(value: unknown): Document {
  if (!isRecord(value) || !Object.hasOwn(value, '_id') || (value._id !== null && !fieldExpression(value._id))) {
    badInput('分组键仅支持 null 或明确字段');
  }
  if (Object.keys(value).length > MAX_PATHS) badInput('分组输出字段数量超限');
  const result: Document = { _id: value._id };
  for (const [field, expression] of Object.entries(value)) {
    if (field === '_id') continue;
    if (!validSegment(field)) badInput('分组输出字段无效');
    const [operator, input] = onlyEntry(expression);
    if ((operator === '$sum' && (input === 1 || fieldExpression(input))) ||
        (operator === '$avg' && fieldExpression(input))) {
      result[field] = { [operator]: input };
    } else {
      badInput('分组只支持计数、求和与平均值');
    }
  }
  return result;
}
