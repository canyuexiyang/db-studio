import { encodeColumnar } from '@dbstudio/core-ipc-codec';
import { isValidElement, useRef } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { SqlEditorPanel, type SqlEditorPanelProps } from './SqlEditorPanel';
import { resolveExplainTarget } from './explainTarget';

// 直接点击面板的执行按钮并读取角标。只模拟编辑器句柄和跨渲染状态，不启动 DOM 或连接。
const hooks = vi.hoisted(() => ({ index: 0, state: [] as unknown[] }));
vi.mock('../backend', () => ({ pickBackend: () => ({}) }));
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useRef: vi.fn((current: unknown) => ({ current })),
  useId: () => 'test',
  useCallback: (fn: unknown) => fn,
  useMemo: (fn: () => unknown) => fn(),
  useEffect() {}, useLayoutEffect() {}, useImperativeHandle() {},
  useState(initial: unknown) {
    const i = hooks.index++;
    if (!(i in hooks.state)) hooks.state[i] = initial;
    return [hooks.state[i], (value: unknown) => {
      hooks.state[i] = typeof value === 'function' ? value(hooks.state[i]) : value;
    }];
  },
}));

type Control = { 'data-testid'?: string; children?: unknown; onClick(): void };
function find(view: unknown, testId: string): Control | undefined {
  if (Array.isArray(view)) return view.map(item => find(item, testId)).find(Boolean);
  if (!isValidElement<Control>(view)) return;
  return view.props['data-testid'] === testId ? view.props : find(view.props.children, testId);
}

afterEach(() => { hooks.state = []; vi.useRealTimers(); });

it.each([
  ['SELECT 11; SELECT 22; SELECT 33', '22', 'EXPLAIN FORMAT=JSON SELECT 22'],
  ['SELECT 11; SELECT 22; SELECT 33', '33', 'EXPLAIN FORMAT=JSON SELECT 33'],
  ['SELECT 11; -- 尾注', '尾注', null],
  ["; -- 说明;\nSELECT 'a;b';; # 尾注", '', "EXPLAIN FORMAT=JSON -- 说明;\nSELECT 'a;b'"],
  ['SELECT 1; SELECT 2', '', null],
  ['/* 开头 */ EXPLAIN SELECT 1;', '', '/* 开头 */ EXPLAIN SELECT 1'],
  ['EXPLAIN FORMAT=JSON SELECT 1;', '', 'EXPLAIN FORMAT=JSON SELECT 1'],
  ['EXPLAIN ANALYZE SELECT 1', '', null],
  ['explain /* 说明 */ aNaLyZe SELECT 1', '', null],
  ['EXPLAIN /*!80018 ANALYZE */ SELECT 1', '', null],
] as const)('执行计划只发送一个估算目标 %s（光标 %s）', async (sql, cursor, expected) => {
  vi.useFakeTimers();
  hooks.index = 0;
  const pos = sql.indexOf(cursor);
  const selection = () => ({ from: pos, to: cursor ? pos : sql.length });
  const handle = { getDoc: () => sql, selection, explainTarget: () => resolveExplainTarget(sql, selection()) };
  const onToast = vi.fn();
  const onRun = vi.fn<SqlEditorPanelProps['onRun']>(async () => ({
    payload: encodeColumnar([['{}']], ['EXPLAIN']), elapsedMs: 1, rowCount: 1,
    cancelled: false, truncated: false, queryId: null,
  }));
  vi.mocked(useRef).mockReturnValueOnce({ current: null }).mockReturnValueOnce({ current: handle });
  const panel = SqlEditorPanel({ connId: 'mysql', database: 'demo', databases: [], onRun, onCancel: vi.fn(), onToast });
  find(panel, 'sql-run-explain')!.onClick();
  await vi.advanceTimersByTimeAsync(0);
  expect(onRun.mock.calls.map(([req]) => req.sql)).toEqual(expected ? [expected] : []);
  if (!expected) expect(onToast).toHaveBeenCalledWith(expect.stringMatching(/执行计划|估算计划/));
});

it('MySQL 运行全部或选区不单发注释，光标落在尾注时不执行上一条', async () => {
  vi.useFakeTimers();
  const sql = 'SELECT 11; --\t sample; SELECT 99;\nSELECT 22; /* 尾注 */';
  const onRun = vi.fn<SqlEditorPanelProps['onRun']>(async () => ({
    payload: encodeColumnar([[1]], ['n']), elapsedMs: 2, rowCount: 1,
    cancelled: false, truncated: false, queryId: null,
  }));
  async function run(mode: 'all' | 'selection', from: number, to = from) {
    hooks.index = 0;
    onRun.mockClear();
    const handle = { getDoc: () => sql, selection: () => ({ from, to }) };
    vi.mocked(useRef).mockReturnValueOnce({ current: null }).mockReturnValueOnce({ current: handle });
    const panel = SqlEditorPanel({ connId: 'mysql', database: 'demo', databases: [], onRun, onCancel: vi.fn() });
    find(panel, 'sql-run-' + mode)!.onClick();
    await vi.advanceTimersByTimeAsync(0);
    return onRun.mock.calls.map(([req]) => req.sql);
  }
  const second = '--\t sample; SELECT 99;\nSELECT 22';
  expect(await run('all', sql.length)).toEqual(['SELECT 11', second]);
  expect(await run('selection', sql.indexOf('--'), sql.length)).toEqual([second]);
  expect(await run('selection', sql.indexOf('22'))).toEqual([second]);
  expect(await run('selection', sql.indexOf('/*'), sql.length)).toEqual([]);
  expect(await run('selection', sql.length)).toEqual([]);
});

it.each([false, true])('PG 校验失败角标与本次记录一致（已有成功记录 %s）', async previous => {
  vi.useFakeTimers();
  let sql = 'SELECT 8*7';
  const handle = { getDoc: () => sql, selection: () => ({ from: 0, to: 0 }) };
  const record = vi.fn();
  const onRun = vi.fn<SqlEditorPanelProps['onRun']>(async () => ({
    payload: encodeColumnar([[56]], ['n']), elapsedMs: 2, rowCount: 1,
    cancelled: false, truncated: false, queryId: null,
  }));
  const props: SqlEditorPanelProps = {
    connId: 'pg', database: 'demo', databases: [], onRun, onCancel: vi.fn(),
    postgres: {
      catalog: null, databases: ['demo'], schema: 'public', onSchemaChange: vi.fn(), record,
      async prepare(text) {
        if (!text.includes('unsupported')) return null;
        vi.advanceTimersByTime(37);
        throw new Error('位置 21 校验失败');
      },
    },
  };
  function render() {
    hooks.index = 0;
    // 前两处引用分别是宿主元素和 CodeMirror 句柄。
    vi.mocked(useRef).mockReturnValueOnce({ current: null }).mockReturnValueOnce({ current: handle });
    return SqlEditorPanel(props);
  }
  async function run() {
    find(render(), 'sql-run-all')!.onClick();
    await vi.advanceTimersByTimeAsync(0);
    return find(render(), 'sql-elapsed')?.children;
  }
  if (previous) expect(await run()).toBe('耗时 2 ms · 返回 1 行');
  sql = "SELECT 12 AS never; SELECT 'c'::interval AS unsupported; SELECT 24 AS never2";
  const elapsed = await run();
  expect(onRun).toHaveBeenCalledTimes(previous ? 1 : 0);
  expect(record).toHaveBeenLastCalledWith(expect.objectContaining({
    sql: "SELECT 'c'::interval AS unsupported", success: false, durationMs: 37, error: '位置 21 校验失败',
  }));
  expect(elapsed).toBe('耗时 37 ms · 执行失败');
  sql = 'SELECT 8*7';
  expect(await run()).toBe('耗时 2 ms · 返回 1 行');
});
