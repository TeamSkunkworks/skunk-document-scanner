import { chromium } from 'playwright-core';

export function launchChromium(options) {
  return chromium.launch({ headless: true, ...options, executablePath: process.env.BROWSER_PATH || undefined });
}
