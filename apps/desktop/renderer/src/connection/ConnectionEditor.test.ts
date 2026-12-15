import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { defaultConnectionConfig } from '@dbstudio/core-connection';
import { ConnectionEditor, type ConnectionEditorProps } from './ConnectionEditor';

describe('连接副本的只读策略', () => {
  it.each(['redis', 'mongodb'] as const)('只在创建 %s 副本时锁定只读并说明原因', (type) => {
    const editing = defaultConnectionConfig({ id: 'source', type, readOnly: false });
    const props: ConnectionEditorProps = {
      editing,
      groupPaths: [],
      onCancel: () => {},
      onSave: async () => null,
      onTest: async () => ({ ok: true, serverVersion: null, elapsedMs: 0, message: null }),
      onPickKeyFile: async () => null,
    };
    const render = (duplicateOf?: string) => renderToStaticMarkup(createElement(ConnectionEditor, { ...props, duplicateOf }));
    const readOnlyControl = (markup: string) => markup.match(/<input[^>]+\/><span>只读模式，禁止写入/)?.[0];
    const duplicate = render(editing.id);
    expect(readOnlyControl(duplicate)).toMatch(/disabled="".*checked=""|checked="".*disabled=""/);
    expect(duplicate).toContain('创建副本时强制只读');
    expect(readOnlyControl(render())).not.toContain('disabled');
  });
});
