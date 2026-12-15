import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

export function launchChromium(options) {
  const endpoint = process.env.SKUNK_TEST_CHROMIUM_ENDPOINT;
  const sharedBrowserPath = process.env.SKUNK_TEST_BROWSER_PATH;
  const canReuse = endpoint
    && sharedBrowserPath !== undefined
    && (process.env.BROWSER_PATH || '') === sharedBrowserPath
    && !options?.args?.length
    && Object.keys(options ?? {}).every((key) => key === 'args');
  if (canReuse) return chromium.connect(endpoint);
  return chromium.launch({ headless: true, ...options, executablePath: process.env.BROWSER_PATH || undefined });
}

export async function downloadBytes(download) {
  const dir = await mkdtemp(join(tmpdir(), 'skunk-download-'));
  const path = join(dir, 'download');
  try {
    await download.saveAs(path);
    return await readFile(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
