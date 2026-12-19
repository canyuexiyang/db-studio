import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInThisContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as exportCore from '@dbstudio/core-export';
import * as sqlIdent from '@dbstudio/core-sql-ident';
import * as fs from 'node:fs';

const source = readFileSync(new URL('./export-worker.cjs', import.meta.url), 'utf8');
const fields = [{ name: 'payload', type: 252 }];

function rowsStream(rows: unknown[][]): EventEmitter {
  const stream = new EventEmitter();
  queueMicrotask(() => {
    stream.emit('fields', fields);
    for (const row of rows) stream.emit('result', row);
    stream.emit('end');
  });
  return stream;
}

describe('导出 worker', () => {
  let directory: string;
  let outputPath: string;
  const nativeQuery = vi.fn((_sql: string) => rowsStream([[Buffer.from('c0ff00', 'hex')]]));
  const execute = vi.fn((_sql: string, values: string[]) => rowsStream([[values[0]]]));
  const metadataQuery = vi.fn(async (sql: string) => {
    if (sql === 'SHOW TABLES') return [[['base'], ['visible_view']]];
    if (sql === "SHOW FULL TABLES WHERE Table_type = 'BASE TABLE'") return [[['base', 'BASE TABLE']]];
    if (sql.startsWith('SHOW COLUMNS')) return [[['payload']]];
    if (sql.startsWith('SHOW CREATE TABLE')) return [[['base', 'CREATE TABLE `base` (`payload` blob)']]];
    throw new Error(`未预期的元数据查询 ${sql}`);
  });

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'dbstudio-export-worker-test-'));
    outputPath = join(directory, 'export');
    vi.clearAllMocks();
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  async function runWorker(job: object, chunks?: readonly unknown[][][]): Promise<string> {
    const parentPort = new EventEmitter();
    const run = runInThisContext(`(function(require, process) {\n${source}\n})`);
    const modules = new Map<string, unknown>([
      ['node:fs', fs],
      ['./export-core.cjs', exportCore],
      ['./sql-ident-core.cjs', sqlIdent],
      ['./worker-connection.cjs', { connectWorker: async () => ({
        connection: { connection: { query: nativeQuery, execute }, query: metadataQuery },
        close: async () => undefined,
      }) }],
    ]);
    const done = new Promise((resolve) => parentPort.on('output', (msg) => {
      if (msg.type === 'done' || msg.type === 'error') resolve(msg);
    }));
    run((id: string) => {
      if (!modules.has(id)) throw new Error(`未替换 worker 依赖 ${id}`);
      return modules.get(id);
    }, { parentPort: Object.assign(parentPort, { postMessage: (msg: unknown) => parentPort.emit('output', msg) }) });
    parentPort.emit('message', { data: {
      jobId: 'test', outputPath, connection: { database: 'db' }, tableName: 'base', ...job,
    } });
    if (chunks) {
      let offset = 0;
      for (const rows of chunks) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        const ack = new Promise((resolve) => parentPort.once('output', resolve));
        parentPort.emit('message', { data: { type: 'snapshot-batch', offset, rows } });
        offset += rows.length;
        expect(await ack).toMatchObject({ type: 'snapshot-ack', offset });
      }
    }
    expect(await done).toMatchObject({ type: 'done' });
    return readFileSync(outputPath, 'utf8');
  }

  it('有占位参数的重查经 mysql2 execute 绑定，并以事件逐行写出', async () => {
    const sql = 'SELECT `x?` AS `payload` FROM `base` WHERE `payload` = ?';
    const params = ["引号'和?"];
    const csv = await runWorker({ format: 'csv', sql, params });
    expect(execute).toHaveBeenCalledWith(sql, params);
    expect(nativeQuery).not.toHaveBeenCalled();
    expect(csv).toBe("payload\n引号'和?\n");
  });

  it.each(['snapshot', 'table', 'database'])('%s 导出 SQL 的文本与反斜杠模式无关，保留类型和分批', async (scope) => {
    const rows = [
      ["O'Reilly"], ['C:\\a\\b'], ["x\\'tail\n"],
      ['\0\x1a\t\r\n'], ['中文\\🌙'], ['\x7f\x85\u2028\u2029'],
      [null], [''], [new Date('2026-12-19T00:00:00.123Z')],
      [-1.25], ['9007199254740993'], [Uint8Array.of(0, 255)],
      [new Uint8Array()],
    ];
    if (scope !== 'snapshot') nativeQuery.mockImplementationOnce(() => rowsStream(rows));
    const sql = await runWorker({
      format: 'sql', scope, batchSize: 3, columns: [{ name: 'payload', dataType: 'text' }],
      rows: scope === 'snapshot' ? rows : undefined,
    });
    const target = scope === 'database' ? '`base`' : '`db`.`base`';
    const prefix = 'INSERT INTO ' + target + ' (`payload`) VALUES\n';
    const inserts = [
      "('O''Reilly'),\n(_utf8mb4 X'433a5c615c62'),\n(_utf8mb4 X'785c277461696c0a')",
      "(_utf8mb4 X'001a090d0a'),\n(_utf8mb4 X'e4b8ade696875cf09f8c99'),\n(_utf8mb4 X'7fc285e280a8e280a9')",
      "(NULL),\n(''),\n('2026-12-19T00:00:00.123Z')",
      "(-1.25),\n('9007199254740993'),\n(X'00ff')",
      "(X'')",
    ].map((values) => prefix + values + ';\n').join('');
    if (scope === 'database') {
      expect(sql).toContain('SET FOREIGN_KEY_CHECKS=0;\n');
      expect(sql.slice(sql.indexOf('INSERT INTO'))).toBe(inserts + '\nSET FOREIGN_KEY_CHECKS=1;\n');
    } else {
      expect(sql).toBe(inserts);
    }
    if (scope === 'snapshot') expect(nativeQuery).not.toHaveBeenCalled();
    else expect(nativeQuery).toHaveBeenCalledExactlyOnceWith('SELECT * FROM `db`.`base`');
    expect(execute).not.toHaveBeenCalled();
  });

  it('分块快照不重查，准确区分字面的反斜杠 n 和换行', async () => {
    const sql = await runWorker({
      format: 'sql', snapshotRowCount: 2, columns: [{ name: 'payload', dataType: 'text' }],
    }, [[['a\\nb']], [['a\nb']]]);
    expect(sql).toBe("INSERT INTO `db`.`base` (`payload`) VALUES\n(_utf8mb4 X'615c6e62'),\n(_utf8mb4 X'610a62');\n");
    expect(nativeQuery).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('参数重查仍绑定原值，只有 SQL 输出生成文本字面量', async () => {
    const sql = 'SELECT `payload` FROM `base` WHERE `payload` = ?';
    const params = ["x\\'tail\n"];
    const output = await runWorker({ format: 'sql', sql, params });
    expect(execute).toHaveBeenCalledExactlyOnceWith(sql, params);
    expect(nativeQuery).not.toHaveBeenCalled();
    expect(output).toBe("INSERT INTO `db`.`base` (`payload`) VALUES\n(_utf8mb4 X'785c277461696c0a');\n");
    const csv = await runWorker({ format: 'csv', sql, params });
    expect(csv).toBe("payload\n\"x\\'tail\n\"\n");
  });

  it('快照保留 Buffer、视图 Uint8Array、空二进制和 NULL', async () => {
    const bytes = Uint8Array.from([0x99, 0xff, 0x00, 0x88]);
    const sql = await runWorker({
      format: 'sql',
      columns: [{ name: 'payload', dataType: 'blob' }],
      rows: [[Buffer.from([0x27, 0x5c, 0x80])], [bytes.subarray(1, 3)], [new Uint8Array()], [null]],
    });
    expect(sql).toContain("(X'275c80'),\n(X'ff00'),\n(X''),\n(NULL);");
    expect(nativeQuery).not.toHaveBeenCalled();
  });

  it('整库 SQL 仅转储基础表并保持二进制字面量', async () => {
    const sql = await runWorker({ format: 'sql', scope: 'database' });
    expect(nativeQuery).toHaveBeenCalledExactlyOnceWith('SELECT * FROM `db`.`base`');
    expect(sql).not.toContain('visible_view');
    expect(sql).toContain("(X'c0ff00');");
  });

  it('按批消费并确认，快照不查库且保留大整数、微秒与二进制原值', async () => {
    const sql = await runWorker({
      format: 'sql', snapshotRowCount: 2,
      columns: ['id', 'stamp', 'blob', 'text'].map((name) => ({ name, dataType: '' })),
    }, [
      [['9007199254740993', '2020-10-10 00:00:00.123456', Uint8Array.of(39, 128), null]],
      [['9', '2020-10-10 00:00:00.000001', new Uint8Array(), '']],
    ]);
    expect(sql).toContain("('9007199254740993', '2020-10-10 00:00:00.123456', X'2780', NULL)");
    expect(sql).toContain("('9', '2020-10-10 00:00:00.000001', X'', '')");
    expect(nativeQuery).not.toHaveBeenCalled();
  });
});
