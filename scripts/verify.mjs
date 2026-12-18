import { detectSkip } from './verify-status.mjs';
import { spawn } from 'node:child_process';

const stages = [
  ['typecheck'],
  ['gen:actions', '--', '--check'],
  ['test'],
  ['check:bundle'],
  ['build:runtime'],
  ['check:resources'],
  ['e2e'],
  ['e2e:transfer'],
  ['e2e:ssh'],
  ['e2e:grid'],
  ['e2e:idle'],
  ['e2e:keepalive'],
  ['e2e:idle:ui'],
  ['e2e:ui'],
  ['e2e:query'],
  ['e2e:workspace'],
  ['verify:toolbar-fit'],
  ['e2e:script:data'],
  ['e2e:affected'],
  ['e2e:conflict'],
  ['e2e:ddl:real'],
  ['e2e:script:ui'],
  ['e2e:transfer:ui'],
  ['e2e:app'],
  ['e2e:keys'],
  ['e2e:perf'],
  ['e2e:pg'],
  ['e2e:redis'],
  ['e2e:mongodb'],
];

const outcomes = { 通过: [], 失败: [], 跳过: [] };
for (const args of stages) {
  const stage = args[0];
  const status = await new Promise((resolve) => {
    let skipped = false;
    const processStage = spawn('npm', ['run', ...args], {
      stdio: ['inherit', 'pipe', 'pipe'],
      env: { ...process.env, DB_STUDIO_USE_DIST: '1', DB_STUDIO_E2E_KEYCHAIN: '0' },
    });
    for (const name of ['stdout', 'stderr']) {
      let carry = '';
      processStage[name].setEncoding('utf8');
      processStage[name].on('data', (data) => {
        process[name].write(data);
        const lines = (carry + data).split('\n');
        carry = lines.pop() ?? '';
        skipped ||= lines.some(detectSkip);
      });
      processStage[name].on('end', () => { skipped ||= detectSkip(carry); });
    }
    processStage.on('error', (error) => {
      console.error(error.message);
      resolve('失败');
    });
    processStage.on('close', (code) => {
      resolve(code === 0 ? (skipped ? '跳过' : '通过') : '失败');
    });
  });
  outcomes[status].push(stage);
  if (status === '失败') break;
}
for (const [status, names] of Object.entries(outcomes)) {
  console.log(`\n${status} ${names.length} 项${names.length ? ' · ' + names.join('、') : ''}`);
}
const pending = stages.length - Object.values(outcomes).flat().length;
if (pending) console.log(`待运行 ${pending} 项`);
process.exitCode = outcomes.失败.length || outcomes.跳过.length || pending ? 1 : 0;
