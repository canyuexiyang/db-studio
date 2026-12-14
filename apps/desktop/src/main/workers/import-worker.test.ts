import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import ExcelJS from 'exceljs';
import { afterAll, describe, expect, it, vi } from 'vitest';

const testDirectory = join('.tmp', 'v0121-import');
mkdirSync(testDirectory, { recursive: true });
const fixtureDirectory = mkdtempSync(join(testDirectory, 'worker-'));
afterAll(() => rmSync(fixtureDirectory, { recursive: true, force: true }));

interface Column {
  name: string;
  dataType: string;
  nullable: boolean;
}

interface ImportJob {
  filePath: string;
  format: 'csv' | 'xlsx' | 'json';
  hasHeader: boolean;
  columns: Column[];
  emptyAsNull?: boolean;
  retryRows?: number[];
}

interface WorkerResult {
  type?: string;
  rowsDone?: number;
  invalidRows?: number;
  invalidDetail?: { fileRow: number; column: string }[];
  invalidDetailsTruncated?: boolean;
  preview?: { rows: (string | null)[][] };
}

function createFile(name: string, text: string) {
  const filePath = join(fixtureDirectory, name);
  writeFileSync(filePath, text);
  return filePath;
}

function runWorker(name: string, data: unknown, query = vi.fn(async (_sql: string, _params: unknown[]) => {})) {
  const url = new URL(name, import.meta.url);
  const source = readFileSync(url, 'utf8');
  const workerRequire = createRequire(url);
  const connectWorker = vi.fn(async () => ({ connection: { query }, close: async () => {} }));
  const result = new Promise<WorkerResult>((resolve) => {
    runInNewContext(source, {
      Error,
      TypeError,
      process: {
        parentPort: {
          once: (_event: string, receive: (message: unknown) => void) => receive({ data }),
          postMessage: (message: WorkerResult) => { if (message.type !== 'progress') resolve(message); },
        },
      },
      require: (specifier: string) => specifier === './worker-connection.cjs'
        ? { connectWorker }
        : workerRequire(specifier),
    }, { filename: url.pathname });
  });
  return { result, connectWorker, query };
}

function runImport(job: ImportJob) {
  return runWorker('./import-worker.cjs', {
    jobId: 'test-import', database: 'db', tableName: 'target',
    mapping: job.columns.map((column) => column.name), ...job,
  });
}

function readPreview(filePath: string, maxRows = 50) {
  return runWorker('./import-preview-worker.cjs', { filePath, maxRows }).result;
}

const integer = (name: string): Column => ({ name, dataType: 'bigint', nullable: false });
const text = (name: string): Column => ({ name, dataType: 'text', nullable: true });

describe('导入 worker 保真与失败行回执', () => {
  it('JSON 预览和 INSERT 参数保留大整数、嵌套数字、null、空字符串与 NULL 文本', async () => {
    const filePath = createFile('fidelity.json', String.raw`[{"id":9007199254740993,"empty":"","missing":null,"literal":"NULL","slash":"\\N","spaces":"  ","nested":{"n":9007199254740993,"dec":0.1234567890123456789}}]`);
    const columns = [integer('id'), ...['empty', 'missing', 'literal', 'slash', 'spaces', 'nested'].map(text)];
    const expected = ['9007199254740993', '', null, 'NULL', '\\N', '  ', '{"n":9007199254740993,"dec":0.1234567890123456789}'];
    const preview = await readPreview(filePath);
    const { result, query } = runImport({ filePath, format: 'json', hasHeader: false, columns });
    expect(await result).toMatchObject({ type: 'done', rowsDone: 1, invalidRows: 0 });
    expect(query.mock.calls[0]?.[1]).toEqual(expected);
    expect(preview.preview?.rows).toEqual([columns.map((column) => column.name), expected]);
  });

  it('JSON 显式空字段策略只转换空字符串，原生 null 和 NULL 文本保留', async () => {
    const filePath = createFile('empty.json', '{"empty":"","missing":null,"literal":"NULL"}');
    const columns = ['empty', 'missing', 'literal'].map(text);
    const { result, query } = runImport({ filePath, format: 'json', hasHeader: false, columns, emptyAsNull: true });
    expect(await result).toMatchObject({ type: 'done', rowsDone: 1 });
    expect(query.mock.calls[0]?.[1]).toEqual([null, null, 'NULL']);
  });

  it('JSON 中精确表示整数的小数和指数形式仍可导入整数列', async () => {
    const filePath = createFile('integers.json', '[{"id":1e2},{"id":1.00},{"id":9.007199254740993e15},{"id":9007199254740993.1},{"id":1e999999999999999999}]');
    const { result, query } = runImport({ filePath, format: 'json', hasHeader: false, columns: [integer('id')] });
    expect(await result).toMatchObject({ type: 'done', rowsDone: 3, invalidRows: 2 });
    expect(query.mock.calls[0]?.[1]).toEqual(['100', '1', '9007199254740993']);
  });

  it('非 UTC 时区也会按预览显示的 Excel 日期与毫秒写入', async () => {
    const filePath = join(fixtureDirectory, 'dates.xlsx');
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('dates').addRows([
      ['when'], [new Date('2026-12-14T03:04:05.123Z')], [new Date('2026-12-14T03:04:06Z')],
    ]);
    await workbook.xlsx.writeFile(filePath);
    vi.stubEnv('TZ', 'Asia/Shanghai');
    try {
      expect(new Date('2026-12-14T03:04:05.123Z').getHours()).toBe(11);
      const preview = await readPreview(filePath, 2);
      const { result, query } = runImport({
        filePath, format: 'xlsx', hasHeader: true,
        columns: [{ name: 'when', dataType: 'datetime(6)', nullable: false }],
      });
      const expected = ['2026-12-14 03:04:05.123'];
      expect(await result).toMatchObject({ type: 'done', rowsDone: 2 });
      expect(query.mock.calls[0]?.[1]).toEqual([...expected, '2026-12-14 03:04:06']);
      expect(preview).toEqual({ preview: expect.objectContaining({ rows: [['when'], expected] }) });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('重试名单同时含重复和越界行号时，只写入仍存在的唯一目标行', async () => {
    const filePath = createFile('retry-subset.csv', 'id\n1\n2\n3\n');
    const { result, query } = runImport({
      filePath, format: 'csv', hasHeader: true, columns: [integer('id')], retryRows: [99, 1, 1],
    });
    expect(await result).toMatchObject({ type: 'done', rowsDone: 1 });
    expect(query.mock.calls[0]?.[1]).toEqual(['2']);
  });

  it.each([[99], []].map((rows) => ({ rows })))('指定 $rows 无可重试的行时不会建连或导入全部', async ({ rows }) => {
    const filePath = createFile('retry.csv', 'id\n1\n2\n3\n');
    const { result, connectWorker } = runImport({
      filePath, format: 'csv', hasHeader: true, columns: [integer('id')], retryRows: rows,
    });
    expect(await result).toMatchObject({ type: 'done', rowsDone: 0 });
    expect(connectWorker).not.toHaveBeenCalled();
  });

  it('失败回执按行计数，千条明细截断时如实标记', async () => {
    const filePath = createFile('issues.csv', 'id,other\n1,2\nbad,bad\n' + 'bad,2\n'.repeat(1003));
    const { result } = runImport({ filePath, format: 'csv', hasHeader: true, columns: [integer('id'), integer('other')] });
    const report = await result;
    expect(report).toMatchObject({ type: 'done', rowsDone: 1, invalidRows: 1004, invalidDetailsTruncated: true });
    expect(report.invalidDetail).toHaveLength(1000);
    expect(report.invalidDetail?.slice(0, 2)).toMatchObject([
      { fileRow: 3, column: 'id' }, { fileRow: 3, column: 'other' },
    ]);
  });
});
