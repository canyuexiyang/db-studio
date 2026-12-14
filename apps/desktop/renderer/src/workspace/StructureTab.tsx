/**
 * 表结构页（0.10.0 P1-04）—— 表标签的只读 Structure 视图。
 *
 * 设计边界：
 *  - **只读**：任何修改仍走既有「设计」弹窗 + DDL 预演；这里不生成 ALTER。
 *  - **按需加载**：进页签才查 information_schema.STATISTICS 与外键；
 *    打开表本身不长这条查询（表首屏性能预算优先）。
 *  - **失败不阻塞**：索引/外键任一失败只影响对应分区，不让整页变成错误页。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ColumnMeta, PgRelation, TableMeta } from '@dbstudio/core-schema-cache';
import type { Backend } from '../backend';
import type { ForeignKeyDto, PgForeignKeysResult, PgTableTarget, TableInfoDto } from '../../../src/shared/ipc-channels.js';
import { formatResultBytes } from './resultMeta';
import { IconDesign, IconRefresh, IconSearch, IconX } from '../ui/icons';
import { isImeComposing } from '../ui/imeGuard';

export interface StructureTabProps {
  backend: Backend;
  connId: string;
  database: string;
  table: TableMeta;
  onEdit: () => void;
  pgRelation?: PgRelation | null;
  onOpenPgReference?: (target: PgTableTarget) => void;
  onToast?: (message: string) => void;
}

function count(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return '—';
  return `约 ${Math.round(n).toLocaleString('zh-CN')}`;
}

function orDash(v: string | null | undefined): string {
  return v === null || v === undefined || v === '' ? '—' : v;
}

export async function readStructure(
  backend: Pick<Backend, 'schemaGetTableInfo' | 'schemaGetForeignKeys'>,
  connId: string, database: string, table: string,
) {
  // SessionRegistry 同一连接只允许一个查询在途。任一分区失败仍要读取另一分区。
  const req = { connId, database, table };
  const [info] = await Promise.allSettled([backend.schemaGetTableInfo({ ...req, includeIndexes: true })]);
  const [fks] = await Promise.allSettled([backend.schemaGetForeignKeys(req)]);
  return [info, fks] as const;
}

export function searchStructureFields(columns: ColumnMeta[], text: string): ColumnMeta[] {
  const query = text.trim().toLowerCase();
  if (!query) return columns;
  return columns.filter((column) => [column.name, column.dataType, column.comment].some((value) => value?.toLowerCase().includes(query)));
}

export function StructureTab({ backend, connId, database, table, onEdit, onToast, pgRelation, onOpenPgReference }: StructureTabProps) {
  const [info, setInfo] = useState<TableInfoDto | null>(null);
  const [fks, setFks] = useState<ForeignKeyDto[] | null>(null);
  const [pgFks, setPgFks] = useState<PgForeignKeysResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldQuery, setFieldQuery] = useState('');
  const fieldSearchRef = useRef<HTMLInputElement>(null);
  const schema = table.postgres?.schema;

  // onToast 是宿主内联函数（每次渲染新引用）；放进 load 依赖会让 effect 反复拉结构。
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;

  const load = useMemo(
    () => async () => {
      if (table.postgres) return;
      setLoading(true);
      setError(null);
      const [infoRes, fkRes] = await readStructure(backend, connId, database, table.name);
      if (infoRes.status === 'fulfilled') setInfo(infoRes.value);
      else {
        setInfo(null);
        setError(infoRes.reason instanceof Error ? infoRes.reason.message : String(infoRes.reason));
      }
      setFks(fkRes.status === 'fulfilled' ? fkRes.value : null);
      if (fkRes.status === 'rejected' && infoRes.status === 'fulfilled') {
        onToastRef.current?.(`外键读取失败：${fkRes.reason instanceof Error ? fkRes.reason.message : String(fkRes.reason)}`);
      }
      setLoading(false);
    },
    [backend, connId, database, table.name, table.postgres],
  );

  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (!schema) return;
    let active = true;
    setPgFks(null);
    void backend.pgForeignKeys({ connId, target: { database, schema, table: table.name } }).then(
      (result) => { if (active) setPgFks(result); },
      (error: unknown) => { if (active) setError(error instanceof Error ? error.message : String(error)); },
    );
    return () => { active = false; };
  }, [backend, connId, database, schema, table.name]);

  const indexes = pgRelation?.indexes.map((index) => ({
    ...index, kind: index.primary ? 'primary' : 'index', type: index.partial ? '部分索引' : null,
  })) ?? info?.indexes ?? null;
  const fields = useMemo(() => searchStructureFields(table.columns, fieldQuery), [table.columns, fieldQuery]);

  return (
    <div className="structure-tab" data-testid="structure-tab">
      <div className="structure-bar">
        <span className="structure-title">表结构</span>
        <span className="structure-sub">{database}.{table.postgres ? `${table.postgres.schema}.` : ''}{table.name}</span>
        <span className="spacer" />
        <button type="button" onClick={() => void load()} disabled={loading || !!table.postgres}
          title={table.postgres ? '使用连接树的刷新操作重新读取 PostgreSQL 目录' : '重新读取结构'}>
          <IconRefresh size={11} />
          刷新
        </button>
        <button type="button" onClick={onEdit} disabled={!!table.postgres}
          title={table.postgres ? 'PostgreSQL 结构只读' : '打开表设计器（DDL 仍会预演）'}>
          <IconDesign size={11} />
          设计
        </button>
      </div>

      {loading && !info ? <div className="detail-empty">正在读取结构…</div> : null}
      {error && !info ? <div className="detail-empty">结构读取失败：{error}</div> : null}

      <div className="structure-scroll">
        <section className="structure-section">
          <h4>概览</h4>
          <dl className="structure-kv">
            <dt>引擎</dt><dd>{orDash(info?.engine ?? table.engine)}</dd>
            <dt>估算行数</dt><dd>{count(info?.rowsEstimate ?? table.estimatedRows)}</dd>
            <dt>数据大小</dt><dd>{info?.dataLength == null ? '—' : formatResultBytes(info.dataLength)}</dd>
            <dt>索引大小</dt><dd>{info?.indexLength == null ? '—' : formatResultBytes(info.indexLength)}</dd>
            <dt>字符集</dt><dd>{orDash(info?.charset)}</dd>
            <dt>排序规则</dt><dd>{orDash(info?.collation ?? table.collation)}</dd>
            <dt>创建时间</dt><dd>{orDash(info?.createTime)}</dd>
            <dt>注释</dt><dd>{orDash(info?.comment ?? table.comment)}</dd>
          </dl>
        </section>

        <section className="structure-section">
          <div className="structure-field-header">
            <h4 role="status">字段（{fieldQuery.trim() ? `${fields.length} / ` : ''}{table.columns.length}）</h4>
            <div className="ri-search structure-field-search">
              <IconSearch size={11} />
              <input ref={fieldSearchRef} type="search" aria-label="搜索表结构字段" data-testid="structure-field-search"
                placeholder="名称、类型或注释" value={fieldQuery} onChange={(event) => setFieldQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== 'Escape' || isImeComposing(event) || !fieldQuery) return;
                  event.preventDefault();
                  event.stopPropagation();
                  setFieldQuery('');
                }} />
              {fieldQuery ? <button type="button" className="ri-icon-btn" aria-label="清空字段搜索" onClick={() => {
                setFieldQuery('');
                fieldSearchRef.current?.focus();
              }}><IconX size={11} /></button> : null}
            </div>
          </div>
          {fields.length === 0 && fieldQuery.trim() ? <div className="detail-empty" data-testid="structure-field-empty">没有匹配的字段。</div> : (
          <div className="structure-table-wrap">
            <table className="structure-table">
              <thead>
                <tr><th>名称</th><th>类型</th><th>可空</th><th>默认</th><th>键</th><th>注释</th></tr>
              </thead>
              <tbody>
                {fields.map((c) => (
                  <tr key={c.name} data-testid="structure-field" data-column={c.name}>
                    <td className="mono">{c.name}</td>
                    <td className="mono dim">{c.dataType}</td>
                    <td>{c.nullable ? '是' : '否'}</td>
                    <td className="mono dim">{c.defaultValue ?? '—'}</td>
                    <td className="keys">
                      {c.isPrimaryKey ? <em className="structure-tag pk">PK</em> : null}
                      {c.isUnique && !c.isPrimaryKey ? <em className="structure-tag uq">UQ</em> : null}
                      {c.autoIncrement ? <em className="structure-tag ai">AI</em> : null}
                    </td>
                    <td className="dim">{orDash(c.comment)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          )}
        </section>

        <section className="structure-section">
          <h4>索引{indexes ? `（${indexes.length}）` : ''}</h4>
          {indexes === null ? (
            <div className="detail-empty">{table.postgres ? `定位键 ${table.postgres.key?.columns.join('、') ?? '无'}` : '索引信息未返回；可点「刷新」重试，或到设计器查看完整定义。'}</div>
          ) : indexes.length === 0 ? (
            <div className="detail-empty">这张表没有索引。</div>
          ) : (
            <div className="structure-table-wrap">
              <table className="structure-table">
                <thead>
                  <tr><th>名称</th><th>类型</th><th>唯一</th><th>列</th></tr>
                </thead>
                <tbody>
                  {indexes.map((idx) => (
                    <tr key={idx.name}>
                      <td className="mono">{idx.name}</td>
                      <td className="dim">{idx.type ?? '—'}</td>
                      <td>{idx.kind === 'primary' ? '主键' : idx.unique ? '唯一' : '普通'}</td>
                      <td className="mono">{idx.columns.map((c) => c ?? '(表达式)').join(', ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="structure-section">
          <h4>外键{fks ? `（${fks.length}）` : ''}</h4>
          {schema ? (
            !pgFks ? <div className="detail-empty">{error ?? '正在读取外键…'}</div>
              : pgFks.incoming.length + pgFks.outgoing.length === 0 ? <div className="detail-empty">这张表没有可见外键。</div>
                : <ul>
                  {[
                    ...pgFks.outgoing.map((link) => ({ link, target: link.referenced, direction: '引用' })),
                    ...pgFks.incoming.map((link) => ({ link, target: link.source, direction: '被引用' })),
                  ].map(({ link, target, direction }) => <li key={JSON.stringify([direction, target.schema, target.table, link.name])}>
                    <button type="button" disabled={!onOpenPgReference} onClick={() => onOpenPgReference?.(target)}>
                      {direction} {target.schema}.{target.table}
                    </button>
                    {' '}{link.name}（{link.sourceColumns.join('、')} → {link.referencedColumns.join('、')}）
                  </li>)}
                </ul>
          ) : fks === null ? (
            <div className="detail-empty">{loading ? '正在读取外键…' : '外键读取失败，请刷新重试。'}</div>
          ) : fks.length === 0 ? (
            <div className="detail-empty">这张表没有外键。</div>
          ) : (
            <div className="structure-table-wrap">
              <table className="structure-table">
                <thead>
                  <tr><th>名称</th><th>列</th><th>引用</th><th>删除时</th><th>更新时</th></tr>
                </thead>
                <tbody>
                  {fks.map((fk) => (
                    <tr key={fk.constraintName}>
                      <td className="mono">{fk.constraintName}</td>
                      <td className="mono">{fk.columns.join(', ')}</td>
                      <td className="mono">
                        {fk.referencedDatabase}.{fk.referencedTable}({fk.referencedColumns.join(', ')})
                      </td>
                      <td className="dim">{orDash(fk.onDelete)}</td>
                      <td className="dim">{orDash(fk.onUpdate)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
