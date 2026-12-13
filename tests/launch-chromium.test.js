import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';

test('an invalid BROWSER_PATH fails instead of falling back to bundled Chromium', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'skunk-browser-path-'));
  const previousPath = process.env.BROWSER_PATH;
  t.after(async () => {
    if (previousPath === undefined) delete process.env.BROWSER_PATH;
    else process.env.BROWSER_PATH = previousPath;
    await rm(dir, { recursive: true });
  });

  const missingPath = join(dir, 'missing-chromium.exe');
  process.env.BROWSER_PATH = missingPath;
  await assert.rejects(async () => {
    const browser = await launchChromium();
    await browser.close();
  }, (error) => error.message.includes(`executable doesn't exist at ${missingPath}`));
});
