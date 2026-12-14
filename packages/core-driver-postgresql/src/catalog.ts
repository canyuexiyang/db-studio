import type { PgColumn, PgDatabase, PgExtension, PgIndex, PgOtherObject, PgRelation, PgSchema } from '@dbstudio/core-schema-cache';

type CatalogQuery = (sql: string, params?: unknown[]) => Promise<{ rows: unknown[][] }>;
type RelationKind = PgRelation['kind'];

const RELATIONS = `
SELECT c.oid, n.nspname, c.relname, c.relkind, c.relispartition, c.reltuples,
    obj_description(c.oid, 'pg_class'),
    EXISTS (SELECT 1 FROM pg_inherits i WHERE i.inhparent = c.oid OR i.inhrelid = c.oid),
    has_any_column_privilege(c.oid, 'INSERT'), has_any_column_privilege(c.oid, 'UPDATE'),
    has_table_privilege(c.oid, 'DELETE')
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = ANY($1::name[]) AND c.relkind IN ('r','p','v','m')
    AND has_schema_privilege(n.oid, 'USAGE')
    AND CASE WHEN c.relkind IN ('r','p','v','m') THEN has_any_column_privilege(c.oid, 'SELECT') ELSE false END
    AND ($2::name IS NULL OR c.relname = $2)
ORDER BY n.nspname, c.relname`;

const COLUMNS = `
SELECT a.attrelid, a.attnum, a.attname, a.atttypid, t.typtype,
    format_type(a.atttypid, a.atttypmod), (a.attnotnull OR t.typnotnull),
    col_description(a.attrelid, a.attnum), pg_get_expr(d.adbin, d.adrelid),
    a.attgenerated, a.attidentity, has_column_privilege(a.attrelid, a.attnum, 'INSERT'),
    has_column_privilege(a.attrelid, a.attnum, 'UPDATE'), coll.collname
FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
LEFT JOIN pg_collation coll ON coll.oid = a.attcollation
WHERE a.attrelid = ANY($1::oid[]) AND a.attnum > 0 AND NOT a.attisdropped
    AND CASE WHEN a.attrelid = ANY($1::oid[]) AND a.attnum > 0 AND NOT a.attisdropped
      THEN has_column_privilege(a.attrelid, a.attnum, 'SELECT') ELSE false END
ORDER BY a.attrelid, a.attnum`;

const INDEXES = `
SELECT i.indrelid, ci.relname, i.indisprimary, i.indisunique, i.indisvalid,
    i.indisready, i.indimmediate, i.indpred IS NOT NULL, a.attname
FROM pg_index i JOIN pg_class ci ON ci.oid = i.indexrelid
CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, position)
LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
WHERE i.indrelid = ANY($1::oid[]) AND k.position <= i.indnkeyatts
ORDER BY i.indrelid, i.indexrelid, k.position`;

// PostgreSQL 可以重排 WHERE 谓词，因此仅在 CASE 确认对象种类后调用对应的权限函数。
const OTHER_OBJECTS = `
SELECT c.oid, n.nspname, c.relname, 'sequence', obj_description(c.oid, 'pg_class'), NULL, NULL
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = ANY($1::name[]) AND c.relkind = 'S'
    AND CASE WHEN c.relkind = 'S' THEN has_sequence_privilege(c.oid, 'USAGE,SELECT,UPDATE') ELSE false END
UNION ALL
SELECT t.oid, n.nspname, t.typname, CASE t.typtype WHEN 'd' THEN 'domain' ELSE 'type' END,
    obj_description(t.oid, 'pg_type'), NULL, NULL
FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
LEFT JOIN pg_class c ON c.oid = t.typrelid
WHERE n.nspname = ANY($1::name[]) AND
    CASE WHEN t.typisdefined AND (t.typtype IN ('d','e','r','m') OR c.relkind = 'c' OR (t.typtype = 'b' AND t.typelem = 0))
      THEN has_type_privilege(t.oid, 'USAGE') ELSE false END
UNION ALL
SELECT p.oid, n.nspname, p.proname, CASE p.prokind WHEN 'p' THEN 'procedure' ELSE 'function' END,
    obj_description(p.oid, 'pg_proc'), pg_get_function_identity_arguments(p.oid), NULL
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = ANY($1::name[]) AND p.prokind IN ('f','p','w') AND has_function_privilege(p.oid, 'EXECUTE')
UNION ALL
SELECT t.oid, n.nspname, t.tgname, 'trigger', obj_description(t.oid, 'pg_trigger'), NULL, c.relname
FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = ANY($1::name[]) AND NOT t.tgisinternal
    AND CASE WHEN c.relkind IN ('r','p','v','m','f') THEN has_any_column_privilege(c.oid, 'SELECT') ELSE false END
ORDER BY 2, 4, 3, 6`;

export async function listPgDatabases(query: CatalogQuery): Promise<string[]> {
  const { rows } = await query(`
    SELECT datname FROM pg_database WHERE datallowconn AND NOT datistemplate
        AND has_database_privilege(oid, 'CONNECT') ORDER BY datname
  `);
  return rows.map(([name]) => String(name));
}

export async function readPgCatalog(query: CatalogQuery, database: string, schema?: string): Promise<PgDatabase> {
  const { rows } = await query(`
    SELECT nspname FROM pg_namespace
    WHERE has_schema_privilege(oid, 'USAGE')
      AND left(nspname, 3) <> 'pg_' AND nspname <> 'information_schema'
      AND ($1::name IS NULL OR nspname = $1)
    ORDER BY nspname
  `, [schema ?? null]);
  const schemas = new Map<string, PgSchema>(rows.map(([name]) => [String(name), { name: String(name), objects: [] }]));
  const names = Array.from(schemas.keys());
  for (const relation of await readRelations(query, names)) {
    schemas.get(relation.schema)?.objects.push(relation);
  }
  const objects = await query(OTHER_OBJECTS, [names]);
  for (const [oid, schemaName, name, kind, comment, signature, table] of objects.rows) {
    const object: PgOtherObject = {
      oid: Number(oid), schema: String(schemaName), name: String(name), kind: kind as PgOtherObject['kind'],
      comment: textOrNull(comment), signature: textOrNull(signature) ?? undefined, table: textOrNull(table) ?? undefined,
    };
    schemas.get(object.schema)?.objects.push(object);
  }
  const extensionsResult = await query(`
    SELECT e.extname, n.nspname, e.extversion
    FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
    WHERE has_schema_privilege(n.oid, 'USAGE') ORDER BY e.extname
  `);
  const extensions: PgExtension[] = extensionsResult.rows.map(([name, schemaName, version]) =>
    ({ name: String(name), schema: String(schemaName), version: String(version) }));
  return { name: database, schemas: Array.from(schemas.values()), extensions };
}

export async function readPgRelation(query: CatalogQuery, schema: string, table: string): Promise<PgRelation | null> {
  const [relation] = await readRelations(query, [schema], table);
  return relation ?? null;
}

async function readRelations(query: CatalogQuery, schemas: string[], table?: string): Promise<PgRelation[]> {
  const relations = new Map<number, PgRelation>();
  const { rows } = await query(RELATIONS, [schemas, table ?? null]);
  for (const [oid, schema, name, type, partition, reltuples, comment, inherited, canInsert, canUpdate, canDelete] of rows) {
    const kind: RelationKind = partition ? 'partition' :
      type === 'p' ? 'partitionedTable' : type === 'v' ? 'view' : type === 'm' ? 'materializedView' : 'table';
    const estimate = Number(reltuples);
    relations.set(Number(oid), {
      oid: Number(oid), name: String(name), schema: String(schema), kind,
      comment: textOrNull(comment), estimatedRows: Number.isFinite(estimate) && estimate >= 0 ? Math.round(estimate) : null,
      columns: [], indexes: [], inherited: inherited === true, canInsert: canInsert === true,
      canUpdate: canUpdate === true, canDelete: canDelete === true,
    });
  }
  if (relations.size === 0) return [];
  const oids = Array.from(relations.keys());
  const columnsResult = await query(COLUMNS, [oids]);
  const enumColumns = new Map<number, PgColumn[]>();
  for (const row of columnsResult.rows) {
    const [relationOid, attnum, name, oid, typeKind, dataType, notNull, comment, defaultValue, generated, identity, insert, update, collation] = row;
    const autoIncrement = identity === 'a' || identity === 'd' ||
      (typeof defaultValue === 'string' && defaultValue.startsWith('nextval('));
    const column: PgColumn = {
      name: String(name), dataType: String(dataType), nullable: notNull !== true, autoIncrement,
      defaultValue: textOrNull(defaultValue), comment: textOrNull(comment), collation: textOrNull(collation), charset: null,
      isPrimaryKey: false, isUnique: false,
      postgres: {
        oid: Number(oid), attributeNumber: Number(attnum), typeKind: String(typeKind),
        generated: Boolean(generated) || identity === 'a',
        insertable: insert === true && !generated && identity !== 'a',
        updatable: update === true && !generated && identity !== 'a',
      },
    };
    if (typeKind === 'e') {
      const columns = enumColumns.get(Number(oid)) ?? [];
      column.postgres.enumValues = [];
      columns.push(column);
      enumColumns.set(Number(oid), columns);
    }
    relations.get(Number(relationOid))?.columns.push(column);
  }
  if (enumColumns.size) {
    const labels = await query('SELECT enumtypid, enumlabel FROM pg_enum WHERE enumtypid = ANY($1::oid[]) ORDER BY enumtypid, enumsortorder',
      [Array.from(enumColumns.keys())]);
    for (const [type, label] of labels.rows) {
      for (const column of enumColumns.get(Number(type)) ?? []) column.postgres.enumValues?.push(String(label));
    }
  }
  const indexesResult = await query(INDEXES, [oids]);
  for (const [relationOid, name, primary, unique, valid, ready, immediate, partial, column] of indexesResult.rows) {
    const relation = relations.get(Number(relationOid));
    if (!relation) continue;
    let index = relation.indexes.at(-1);
    if (!index || index.name !== name) {
      index = {
        name: String(name), primary: primary === true, unique: unique === true, valid: valid === true,
        ready: ready === true, immediate: immediate === true, partial: partial === true, columns: [],
      } satisfies PgIndex;
      relation.indexes.push(index);
    }
    index.columns.push(textOrNull(column));
  }
  for (const relation of relations.values()) {
    for (const column of relation.columns) {
      column.isPrimaryKey = relation.indexes.some(index => index.primary && index.columns.includes(column.name));
      column.isUnique = relation.indexes.some(index => index.unique && index.columns.length === 1 && index.columns[0] === column.name);
    }
  }
  return Array.from(relations.values());
}

function textOrNull(value: unknown): string | null {
  return value == null ? null : String(value);
}
