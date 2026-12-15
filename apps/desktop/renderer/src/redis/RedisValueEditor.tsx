import { useState } from 'react';
import { REDIS_EDIT_BYTES, type RedisEdit, type RedisValueEntry } from '@dbstudio/core-driver-redis/protocol';
import type { RedisReadResult } from '@dbstudio/shared-ipc';
import { readRedisBytes, redisByteLabel, redisHex, showRedisBytes, type RedisByteEncoding } from './redisWorkspace';

type FieldDraft = { text: string; encoding: RedisByteEncoding };
type DraftField = { label: string; value: FieldDraft; numeric?: 'score' | 'ttl' };
export type RedisForm = { label: string; fields: DraftField[]; edit: (values: FieldDraft[]) => RedisEdit };

const blank = (): FieldDraft => ({ text: '', encoding: 'text' });
const valueField = (label: string, bytes?: Uint8Array): DraftField => ({ label, value: bytes ? showRedisBytes(bytes) : blank() });
const bytesOf = ({ text, encoding }: FieldDraft) => {
  const bytes = readRedisBytes(text, encoding);
  if (bytes.length > REDIS_EDIT_BYTES) throw new Error('单个值的编辑上限为 1 MiB');
  return bytes;
};

export function redisEntryForm(entry: RedisValueEntry, fullString?: Uint8Array): RedisForm | null {
  const single = (label: string, value: Uint8Array | undefined, edit: (value: Uint8Array) => RedisEdit): RedisForm | null => (
    value && value.length <= REDIS_EDIT_BYTES ? { label, fields: [valueField('值', value)], edit: ([input]) => edit(bytesOf(input)) } : null
  );
  switch (entry.type) {
    case 'string': return fullString && fullString.byteLength <= REDIS_EDIT_BYTES ? {
      label: '编辑字符串',
      fields: [valueField('值', fullString)],
      edit: ([input]) => ({ kind: 'set-string', before: fullString, value: bytesOf(input) }),
    } : null;
    case 'hash': return single('修改字段', entry.field.length <= REDIS_EDIT_BYTES ? entry.value : undefined,
      (value) => ({ kind: 'set-hash-field', field: entry.field, value }));
    case 'list': return single('修改此项', entry.value, (value) => ({ kind: 'set-list-item', index: entry.index, value }));
    case 'set': return entry.member.length <= REDIS_EDIT_BYTES ? { label: '移除此成员', fields: [], edit: () => ({ kind: 'remove-set-member', member: entry.member }) } : null;
    case 'zset': return entry.member.length <= REDIS_EDIT_BYTES ? {
      label: '修改分值', fields: [{ label: '分值', value: { ...blank(), text: entry.score }, numeric: 'score' }],
      edit: ([input]) => ({ kind: 'set-zset-score', member: entry.member, score: input.text.trim() }),
    } : null;
    case 'stream': return null;
  }
}

export function redisDetailForms(detail: RedisReadResult): RedisForm[] {
  const forms: RedisForm[] = [];
  if (detail.type === 'set') forms.push({
    label: '添加成员', fields: [valueField('成员')], edit: ([value]) => ({ kind: 'add-set-member', member: bytesOf(value) }),
  });
  if (detail.type === 'stream') forms.push({
    label: '追加条目', fields: [valueField('字段'), valueField('值')], edit: ([field, value]) => ({
      kind: 'append-stream', fields: [{ field: bytesOf(field), value: bytesOf(value) }],
    }),
  });
  if (detail.type !== 'none' && detail.type !== 'other') {
    forms.push({ label: '设置 TTL', fields: [{ label: 'TTL（毫秒）', value: blank(), numeric: 'ttl' }], edit: ([input]) => {
      const ttlMs = Number(input.text);
      if (!/^[0-9]+$/.test(input.text.trim()) || !Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new Error('请输入正整数毫秒');
      return { kind: 'expire', ttlMs };
    } });
    if (typeof detail.ttlMs === 'string' || detail.ttlMs > 0) forms.push({ label: '设为永久', fields: [], edit: () => ({ kind: 'persist' }) });
  }
  return forms;
}

export function redisEntryLabel(entry: RedisValueEntry): string {
  switch (entry.type) {
    case 'string': return `字节偏移 ${entry.offset}`;
    case 'hash': return redisByteLabel(entry.field.subarray(0, 128));
    case 'list': return String(entry.index);
    case 'set': return '成员';
    case 'zset': return `分值 ${entry.score}`;
    case 'stream': return entry.id;
  }
}

export function redisEntryId(entry: RedisValueEntry): string {
  switch (entry.type) {
    case 'string': return String(entry.offset);
    case 'hash': return redisHex(entry.field);
    case 'list': return String(entry.index);
    case 'set': case 'zset': return redisHex(entry.member);
    case 'stream': return entry.id;
  }
}

export function RedisEntryValue({ entry }: { entry: RedisValueEntry }) {
  if (entry.type === 'stream') return <dl>{entry.fields.map(({ field, value }, index) => <div key={index}>
    <dt><RedisBytes value={field} complete /></dt><dd><RedisBytes value={value} complete /></dd>
  </div>)}</dl>;
  return <RedisBytes value={entry.type === 'set' || entry.type === 'zset' ? entry.member : entry.value} complete />;
}

export function RedisBytes({ value, complete = false }: { value: Uint8Array; complete?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const [hex, setHex] = useState(false);
  const [feedback, setFeedback] = useState('');
  const short = value.subarray(0, 256);
  const current = showRedisBytes(expanded ? value : short);
  const shortView = showRedisBytes(short);
  const shortText = shortView.encoding === 'hex' ? `0x${shortView.text}` : JSON.stringify(shortView.text);
  const truncated = short.length !== value.length;
  if (!complete) return <code>{shortText}{truncated ? '…' : ''}</code>;
  const copy = (text: string) => {
    if (!navigator.clipboard) { setFeedback('剪贴板不可用'); return; }
    void navigator.clipboard.writeText(text).then(() => setFeedback('已复制')).catch(() => setFeedback('写入剪贴板失败'));
  };
  return <details className="redis-bytes" onToggle={(event) => setExpanded(event.currentTarget.open)}>
    <summary><code>{shortText}{truncated ? '…' : ''}</code>{truncated && <span>（{value.length} 字节）</span>}</summary>
    {expanded && <>
      <div className="native-data-actions" aria-label="字节视图">
        {current.encoding === 'text' && <button type="button" aria-pressed={hex} onClick={() => { setHex(!hex); setFeedback(''); }}>{hex ? '查看 UTF-8' : '查看十六进制'}</button>}
        <button type="button" onClick={() => copy(redisHex(value))}>复制十六进制</button>
        {current.encoding === 'text' && !hex && <button type="button" onClick={() => copy(current.text)}>复制文本</button>}
        {feedback && <span role="status">{feedback}</span>}
      </div>
      <pre><code>{hex && current.encoding === 'text' ? redisHex(value) : current.text || '（零字节）'}</code></pre>
    </>}
  </details>;
}

export function fieldsFrom(form: RedisForm): FieldDraft[] {
  return form.fields.map(({ value }) => value);
}

export function RedisValueEditor({ form, values, onChange, onCancel, onPreview, disabled }: {
  form: RedisForm;
  values: FieldDraft[];
  onChange: (fields: FieldDraft[]) => void;
  onCancel: () => void;
  onPreview: () => void;
  disabled: boolean;
}) {
  const patch = (index: number, field: FieldDraft) => onChange(values.map((value, slot) => slot === index ? field : value));
  return <section aria-label={form.label} className="native-data-edit">
    <strong>{form.label}</strong>
    {form.fields.map(({ label, numeric }, index) => {
      const value = values[index];
      return <div className="redis-edit-field" key={label}>
        <label>{label}
          {numeric ? <input inputMode="decimal" data-testid="input-redis-value" value={value.text} disabled={disabled}
            onChange={(event) => patch(index, { ...value, text: event.target.value })} />
            : <textarea rows={3} data-testid={label === '字段' ? 'input-redis-field' : 'input-redis-value'}
              spellCheck={false} disabled={disabled} value={value.text}
              onChange={(event) => patch(index, { ...value, text: event.target.value })} />}
        </label>
        {!numeric && <select aria-label={`${label}编码`} value={value.encoding} disabled={disabled}
          onChange={(event) => {
            const encoding = event.target.value as RedisByteEncoding;
            try {
              const bytes = bytesOf(value);
              const next = encoding === 'hex' ? redisHex(bytes) : showRedisBytes(bytes);
              if (typeof next !== 'string' && next.encoding !== 'text') return;
              patch(index, { encoding, text: typeof next === 'string' ? next : next.text });
            } catch {
              // 输入尚未组成完整字节，先保留当前草稿和编码。
            }
          }}>
          <option value="text">UTF-8</option><option value="hex">十六进制</option>
        </select>}
      </div>;
    })}
    <div className="native-data-actions">
      <button type="button" onClick={onCancel} disabled={disabled}>取消编辑</button>
      <button type="button" className="primary" data-testid="btn-redis-preview" onClick={onPreview} disabled={disabled}>预览命令</button>
    </div>
  </section>;
}
