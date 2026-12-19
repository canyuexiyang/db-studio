import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterAll, describe, expect, it, vi } from 'vitest';

const testDirectory = join('.tmp', 'v016', 'import');
mkdirSync(testDirectory, { recursive: true });
const fixtureDirectory = mkdtempSync(join(testDirectory, 'script-'));
afterAll(() => rmSync(fixtureDirectory, { recursive: true, force: true }));

interface ScriptEvent {
  type: string;
  jobId: string;
  executed?: number;
  failed?: number;
  committed?: number;
  rolledBack?: number;
  unknown?: number;
  affectedRows?: number;
  aborted?: boolean;
  code?: string;
  errors?: { no: number }[];
  stats?: { hasDropDatabase: boolean };
}

function runScript(sql: string, options: {
  onError?: 'stop' | 'continue';
  afterScan?: (filePath: string) => void;
  onQuery?: (sql: string, filePath: string) => void;
} = {}) {
  const filePath = join(fixtureDirectory, `file-${Math.random().toString(36).slice(2)}.sql`);
  writeFileSync(filePath, sql);
  let confirm: (data: { data: { type: string } }) => void;
  let inTx = false;
  const query = vi.fn(async (statement: string) => {
    options.onQuery?.(statement, filePath);
    if (statement === 'START TRANSACTION' || statement === 'START /*!80000 TRANSACTION */') inTx = true;
    if (statement === 'COMMIT' || statement === 'ROLLBACK') inTx = false;
    if (statement.includes('VALUES (999)')) throw Object.assign(new Error('duplicate key'), { errno: 1062 });
    return [{ serverStatus: inTx ? 3 : 2, affectedRows: statement.startsWith('INSERT') ? statement.split('), (').length : 0 }];
  });
  const connectWorker = vi.fn(async () => ({ connection: { query }, close: async () => {} }));
  const sourceUrl = new URL('./sql-script-worker.cjs', import.meta.url);
  const workerRequire = createRequire(sourceUrl);
  const coreImport = workerRequire('../../../../../packages/core-import/src/runtime.cjs');
  const messages: ScriptEvent[] = [];
  const result = new Promise<ScriptEvent>((resolve, reject) => {
    let started = false;
    runInNewContext(readFileSync(sourceUrl, 'utf8'), {
      Buffer,
      TextDecoder,
      process: {
        parentPort: {
          once: (_event: string, receive: typeof confirm) => {
            if (started) confirm = receive;
            else {
              started = true;
              receive({ data: { jobId: 'script-test', filePath, onError: options.onError ?? 'stop' } } as unknown as Parameters<typeof receive>[0]);
            }
          },
          postMessage: (message: ScriptEvent) => {
            messages.push(message);
            if (message.type === 'scan') {
              queueMicrotask(() => {
                try {
                  options.afterScan?.(filePath);
                  confirm({ data: { type: 'execute' } });
                } catch (error) { reject(error); }
              });
            }
            if (message.type === 'done' || message.type === 'error') resolve(message);
          },
        },
      },
      require: (specifier: string) => specifier === './worker-connection.cjs'
        ? { connectWorker }
        : specifier === '@dbstudio/core-import' ? coreImport : workerRequire(specifier),
    }, { filename: sourceUrl.pathname });
  });
  return { result, query, connectWorker, messages };
}

describe('SQL 脚本 worker 的执行边界', () => {
  const insert = (table: string, id: number) => `INSERT INTO ${table} (id) VALUES (${id})`;

  it.each([['//', '/*', '*/'], ['-!-', '--\f', ''], ['##!', '#', '']])(
    '分隔符 %s 与注释 %s 起点在读取块末尾相遇，扫描和执行均只有三条语句', async (delimiter, start, end) => {
      const head = 'DELIMITER ' + delimiter + '\nSELECT 1' + delimiter + '\n';
      const note = start + ' 说明 ' + delimiter + ' SELECT 99' + delimiter + ' ' + end;
      const sql = head.padEnd(256 * 1024 - 1) + note + '\nSELECT 2' + delimiter + '\nDELIMITER ;\nSELECT 3;';
      const { result, query, messages } = runScript(sql);
      expect(await result).toMatchObject({ type: 'done', executed: 3, failed: 0 });
      expect(messages.find(({ type }) => type === 'scan')?.stats).toMatchObject({
        statements: 3, session: 3, dml: 0, ddl: 0, hasDropDatabase: false,
      });
      expect(query.mock.calls.map(([statement]) => statement)).toEqual(['SELECT 1', 'SELECT 2', 'SELECT 3']);
    },
  );

  it.each([1, 2])('双减号第 %i 个字符落在 256 KiB 块末时，扫描和执行均跳过注释中的 SQL', async count => {
    const sql = 'SELECT 2 AS n'.padEnd(256 * 1024 - count) + '--\f note; SELECT 90; \n;\nSELECT 3;--';
    const { result, query, messages } = runScript(sql);
    expect(await result).toMatchObject({ type: 'done', executed: 2, failed: 0 });
    expect(messages.find(({ type }) => type === 'scan')?.stats).toMatchObject({
      statements: 2, session: 2, dml: 0, ddl: 0, hasDropDatabase: false,
    });
    expect(query.mock.calls.map(([statement]) => statement)).toEqual(['SELECT 2 AS n', 'SELECT 3']);
  });

  it.each(['INSERT INTO child (parent_id) VALUES (LAST_INSERT_ID())', 'SELECT ROW_COUNT ()',
    'SELECT /*!80000 FOUND_ROWS() */', 'GET DIAGNOSTICS @affected = ROW_COUNT', 'SHOW WARNINGS'])
  ('依赖上一条语句的 %s 禁止合并 INSERT 或插入额外事务语句', async (dependent) => {
    const statements = ["INSERT INTO parent (name) VALUES ('甲')", "INSERT INTO parent (name) VALUES ('乙')", dependent];
    const { result, query } = runScript(statements.join(';\n') + ';');
    expect(await result).toMatchObject({ type: 'done', executed: 3, failed: 0 });
    expect(query.mock.calls.map(([statement]) => statement)).toEqual(statements);
  });

  it('脚本开启的事务含内嵌版本注释时也不在文件末尾擅自提交', async () => {
    const statements = ['START /*!80000 TRANSACTION */', insert('data', 1)];
    const { result, query } = runScript(statements.join(';\n') + ';');
    expect(await result).toMatchObject({ type: 'done', executed: 2, committed: 0, rolledBack: 1, failed: 0 });
    expect(query.mock.calls.map(([statement]) => statement)).toEqual([...statements, 'ROLLBACK']);
  });

  it('保留脚本中的表锁，不额外注入会释放表锁的事务', async () => {
    const statements = ['LOCK TABLES data WRITE', insert('data', 1), 'UNLOCK TABLES'];
    const { result, query } = runScript(statements.join(';\n') + ';');
    expect(await result).toMatchObject({ type: 'done', executed: 3, failed: 0 });
    expect(query.mock.calls.map(([statement]) => statement)).toEqual(statements);
  });

  it('内嵌可执行注释中的数据库对象类型纳入危险摘要，执行 SQL 保留原文', async () => {
    const statement = ['DROP', '/*!80000 SCHEMA */', '`isolated_fixture`'].join(' ');
    const { result, query, messages } = runScript(statement + ';');
    expect(await result).toMatchObject({ type: 'done', executed: 1, failed: 0 });
    expect(messages.find(({ type }) => type === 'scan')?.stats?.hasDropDatabase).toBe(true);
    expect(query.mock.calls.map(([sql]) => sql)).toEqual([statement]);
  });

  it.each([false, true])('合批在 50 条提交点或文件末尾失败都停止并回滚（提交点 %s）', async (atBoundary) => {
    const sent = [insert('first', 1), insert('bad', 999), ...Array.from({ length: atBoundary ? 48 : 1 }, (_, i) => insert('bad', i + 1))];
    if (atBoundary) sent.push(insert('later', 1));
    const { query, result } = runScript(sent.join(';\n') + ';');
    expect(await result).toMatchObject({ type: 'done', aborted: true, executed: 1, committed: 0,
      failed: atBoundary ? 49 : 2, rolledBack: 1, unknown: 0, affectedRows: 0, errors: [{ no: 2 }] });
    const statements = query.mock.calls.map(([sql]) => sql);
    expect(statements.at(-1)).toBe('ROLLBACK');
    expect(statements).not.toContain('COMMIT');
    expect(statements.some((sql) => sql.includes('INTO later '))).toBe(false);
  });

  it('继续模式按原始语句执行，失败不吞掉相邻有效行，也不自动重放', async () => {
    const statements = [insert('data', 1), insert('data', 999), insert('data', 2)];
    const { result, query } = runScript(statements.join(';\n') + ';', { onError: 'continue' });
    expect(await result).toMatchObject({ type: 'done', executed: 2, committed: 2, rolledBack: 0,
      unknown: 0, affectedRows: 2, aborted: false, failed: 1, errors: [{ no: 2 }] });
    expect(query.mock.calls.map(([sql]) => sql).filter((sql) => sql.startsWith('INSERT'))).toEqual(statements);
  });

  it('提交回执丢失时把整段列为未知，不把它算作执行失败或回滚成功', async () => {
    const { result } = runScript([insert('data', 1), insert('data', 2)].join(';') + ';', {
      onQuery(sql) { if (sql === 'COMMIT') throw Object.assign(new Error('connection lost'), { fatal: true }); },
    });
    expect(await result).toMatchObject({ type: 'done', executed: 2, committed: 0, rolledBack: 0,
      unknown: 2, affectedRows: 0, aborted: true, failed: 0 });
  });

  it('脚本自带 BEGIN / ROLLBACK 时不额外注入事务，回滚条数不算已提交', async () => {
    const statements = ['START TRANSACTION', insert('data', 1), 'ROLLBACK', insert('data', 2)];
    const { result, query } = runScript(statements.join(';\n') + ';');
    expect(await result).toMatchObject({ type: 'done', executed: 4, committed: 1, rolledBack: 1,
      unknown: 0, affectedRows: 1, failed: 0 });
    expect(query.mock.calls.map(([sql]) => sql)).toEqual(statements);
  });

  it('COMMIT AND CHAIN 提交上一段，后续 ROLLBACK 只回滚新事务', async () => {
    const statements = ['START TRANSACTION', insert('data', 1), 'COMMIT AND CHAIN', insert('data', 2), 'ROLLBACK'];
    const { result, query } = runScript(statements.join(';\n') + ';');
    expect(await result).toMatchObject({ type: 'done', executed: 5, committed: 1, rolledBack: 1,
      unknown: 0, affectedRows: 1, failed: 0 });
    expect(query.mock.calls.map(([sql]) => sql)).toEqual(statements);
  });

  it('扫描后同样大小的文件被改写，确认时拒绝执行和建连', async () => {
    const { result, connectWorker } = runScript(`${insert('data', 1)};`, {
      afterScan(filePath) { writeFileSync(filePath, `${insert('data', 2)};`); },
    });
    expect(await result).toMatchObject({ type: 'error', code: 'SOURCE_CHANGED' });
    expect(connectWorker).not.toHaveBeenCalled();
  });

  it('确认之后的外部改写不会改变实际执行的字节', async () => {
    const first = insert('first', 1);
    const second = insert('second', 2);
    const { result, query } = runScript(`${first};\n${second};`, {
      onQuery(sql, filePath) { if (sql === 'START TRANSACTION') writeFileSync(filePath, 'SELECT 7;'); },
    });
    expect(await result).toMatchObject({ type: 'done', committed: 2, failed: 0 });
    expect(query.mock.calls.map(([sql]) => sql)).toContain(second);
  });
});
