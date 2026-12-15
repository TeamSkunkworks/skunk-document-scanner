import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('../', import.meta.url);
const files = [];
for (const entry of readdirSync(new URL('tests/', root), { withFileTypes: true })) {
  if (entry.isFile() && !entry.name.startsWith('.') && entry.name.endsWith('.test.js')) {
    files.push(join('tests', entry.name));
  }
}

if (files.length === 0) {
  console.error('tests/에 실행할 .test.js 파일이 없습니다.');
  process.exitCode = 1;
} else {
  const { error, status } = spawnSync(process.execPath, ['--test', '--test-concurrency=4', ...files.sort()], {
    cwd: root,
    stdio: 'inherit',
  });
  if (error) throw error;
  process.exitCode = status ?? 1;
}
