import { encodeColumnar } from '@dbstudio/core-ipc-codec';
import { isValidElement, useRef } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { SqlEditorPanel, type SqlEditorPanelProps } from './SqlEditorPanel';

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
