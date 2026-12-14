import { useSyncExternalStore } from 'react';
import type { ResultMemory } from './resultMemory';

export function ResultMemoryUsage({ memory }: { memory: ResultMemory }) {
  const used = useSyncExternalStore(memory.subscribe, memory.bytes);
  if (!used) return null;
  const over = used > memory.limit;
  return (
    <span data-testid="result-memory" data-over={over}
      title="本窗口表数据、查询结果和快照的列式载荷。超过预算时按最近使用时间释放后台结果，不释放当前、固定、编辑中的数据或快照。">
      结果缓存 {Math.ceil(used / 1048576)} / {memory.limit / 1048576} MiB{over ? '（受保护数据超出预算）' : ''}
    </span>
  );
}
