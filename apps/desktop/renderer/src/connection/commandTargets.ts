import type { ConnectionConfig } from '@dbstudio/core-connection';
import type { TreeNode } from '@dbstudio/core-tree-view';

/** null 表示没有选定某个连接，undefined 表示选中节点已不在当前树中。 */
export function treeCommandConnectionId(
  nodes: readonly TreeNode[], key: string | null, parentConnection: string | null = null,
): string | null | undefined {
  if (key === null) return null;
  for (const node of nodes) {
    const connection = node.connection?.id ?? parentConnection;
    if (node.key === key) return connection;
    const child = node.children && treeCommandConnectionId(node.children, key, connection);
    if (child !== undefined) return child;
  }
  return undefined;
}

export function readOnlyCommandTarget(
  connections: readonly ConnectionConfig[],
  treeConnection: string | null | undefined,
  tabConnection: string | null | undefined,
): ConnectionConfig | undefined {
  if (treeConnection === undefined) return undefined;
  if (treeConnection && tabConnection && treeConnection !== tabConnection) return undefined;
  const id = treeConnection ?? tabConnection;
  return connections.find((connection) => connection.id === id);
}

export function createDatabaseCommandTarget(
  connections: readonly ConnectionConfig[],
  treeConnection: string | null | undefined,
  tabConnection: string | null | undefined,
  defaultConnection: string | null,
): ConnectionConfig | undefined {
  if (treeConnection === undefined) return undefined;
  const id = treeConnection ?? tabConnection ?? defaultConnection;
  const connection = connections.find((item) => item.id === id);
  return supportsDatabaseCreation(connection) ? connection : undefined;
}

export function supportsDatabaseCreation(connection: ConnectionConfig | undefined): connection is ConnectionConfig {
  return connection?.type === 'mysql';
}
