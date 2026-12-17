import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

async function createFixture(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-test-discovery-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  await mkdir(join(work, 'scripts'));
  await mkdir(join(work, 'tests', 'nested.test.js'), { recursive: true });
  await copyFile(new URL('../scripts/run-tests.js', import.meta.url), join(work, 'scripts', 'run-tests.js'));
  await writeFile(join(work, 'package.json'), '{"type":"module"}');
  return work;
}

function runTests(work) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [join('scripts', 'run-tests.js')], {
    cwd: work,
    env,
    encoding: 'utf8',
  });
  assert.ifError(result.error);
  return result;
}

function passingTest(name) {
  return `import test from 'node:test';\ntest(${JSON.stringify(name)}, () => console.log(${JSON.stringify(`ran: ${name}`)}));\n`;
}

test('the launcher runs only direct test files without shell glob expansion', async (t) => {
  const work = await createFixture(t);
  const tests = join(work, 'tests');
  const unexpected = 'throw new Error("This fixture must not run");\n';
  await writeFile(join(tests, 'zeta & spaces.test.js'), passingTest('fixture with shell metacharacters'));
  await writeFile(join(tests, 'alpha.test.js'), passingTest('ordinary fixture'));
  await writeFile(join(tests, 'helper.js'), unexpected);
  await writeFile(join(tests, '.hidden.test.js'), unexpected);
  await writeFile(join(tests, 'nested.test.js', 'nested.test.js'), unexpected);

  const { status, stdout, stderr } = runTests(work);
  assert.equal(status, 0, stdout + stderr);
  assert.match(stdout, /ran: ordinary fixture/);
  assert.match(stdout, /ran: fixture with shell metacharacters/);
});

test('the launcher does not run compat tests', async (t) => {
  const work = await createFixture(t);
  const tests = join(work, 'tests');
  await writeFile(join(tests, 'alpha.test.js'), passingTest('ordinary fixture'));
  await writeFile(join(tests, 'issue-example.compat.test.js'), 'throw new Error("compat probe must not run");\n');

  const { status, stdout, stderr } = runTests(work);
  assert.equal(status, 0, stdout + stderr);
  assert.match(stdout, /ran: ordinary fixture/);
  assert.doesNotMatch(stdout + stderr, /compat probe must not run/);
});

test('the launcher fails rather than falling back to recursive discovery', async (t) => {
  const work = await createFixture(t);
  await writeFile(join(work, 'tests', 'nested.test.js', 'nested.test.js'), passingTest('nested fixture'));

  const { status, stdout, stderr } = runTests(work);
  assert.equal(status, 1, stdout + stderr);
  assert.doesNotMatch(stdout, /ran: nested fixture/);
});
