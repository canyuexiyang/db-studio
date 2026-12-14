// 与 worker 从同一份实现导出，浏览器入口只暴露向导用到的能力。
import type * as CoreImport from './index';

const preview: Pick<typeof CoreImport, 'buildInsertBatches' | 'filterRetryRows' | 'guessMapping' | 'issuesToCsv' | 'validatePreview'> = require('./preview-runtime.cjs');
export const { buildInsertBatches, filterRetryRows, guessMapping, issuesToCsv, validatePreview } = preview;
export type { ImportCell, ImportParseAs } from './index';
