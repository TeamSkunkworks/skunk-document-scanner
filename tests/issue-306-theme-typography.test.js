import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

function parseRgb(value) {
  const match = value.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
  if (!match) return null;
  return {
    r: Number(match[1]),
    g: Number(match[2]),
    b: Number(match[3]),
    a: match[4] === undefined ? 1 : Number(match[4]),
  };
}

function relativeLuminance({ r, g, b }) {
  const channel = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(fg, bg) {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const light = Math.max(l1, l2);
  const dark = Math.min(l1, l2);
  return (light + 0.05) / (dark + 0.05);
}

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-306-'));
  const outDir = join(work, 'site');
  let server;
  let browser;
  t.after(async () => {
    await browser?.close();
    if (server) await new Promise((resolve) => {
      server.httpServer.close(resolve);
      server.httpServer.closeAllConnections();
    });
    await rm(work, { recursive: true, force: true });
  });
  await build({ logLevel: 'error', build: { outDir, emptyOutDir: true } });
  server = await preview({ logLevel: 'error', build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await launchChromium();
  return { browser, origin };
}

test('index.html and src/style.css declare dark mode, reduced motion, forced-colors, and keep-all rules', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const css = await readFile(new URL('../src/style.css', import.meta.url), 'utf8');

  assert.match(html, /<meta\s+name="theme-color"\s+content="#f4f6f2"\s+media="\(prefers-color-scheme:\s*light\)"\s*\/>/);
  assert.match(html, /<meta\s+name="theme-color"\s+content="#101512"\s+media="\(prefers-color-scheme:\s*dark\)"\s*\/>/);
  assert.match(html, /color-scheme:\s*light dark/);
  assert.match(html, /@media\s*\(prefers-color-scheme:\s*dark\)/);

  assert.match(css, /color-scheme:\s*light dark/);
  assert.match(css, /@media\s*\(prefers-color-scheme:\s*dark\)/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.match(css, /@media\s*\(forced-colors:\s*active\)/);
  assert.match(css, /\.export-mode-option:has\(input:checked\)/);
  assert.match(css, /\.corner-picker\s+\.button\[aria-pressed="true"\]/);

  const requiredKeepAllSelectors = [
    '.dialog-header p',
    '.editor-hint',
    '.inline-message',
    '.confirmation',
    '.resource-panel p',
    '.ocr-guard p',
    '.mode-change-note',
    '.mode-change-confirm p',
    '.scan-status',
    '.scanner-discard-confirm p',
    '.storage-panel p',
    '.empty-state p',
    '.rail-local p',
  ];
  for (const selector of requiredKeepAllSelectors) {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rule = new RegExp(`${escaped}[^{]*\\{[^}]*word-break:\\s*keep-all[^}]*overflow-wrap:\\s*break-word`, 'm');
    assert.match(css, rule, `expected ${selector} to set word-break: keep-all and overflow-wrap: break-word`);
  }
});

async function measurePairs(page) {
  await page.evaluate(() => {
    const host = document.createElement('div');
    host.id = 'contrast-samples';
    host.style.cssText = 'position: fixed; inset: 0; overflow: auto; z-index: 10; background: var(--page);';
    host.innerHTML = [
      '<div id="p-body" style="color: var(--ink); background: var(--page);">t</div>',
      '<div id="p-muted" style="color: var(--muted); background: var(--page);">t</div>',
      '<div id="p-subtle" style="color: var(--subtle); background: var(--white);">t</div>',
      '<div id="p-subtle-page" style="color: var(--subtle); background: var(--page);">t</div>',
      '<div id="p-primary" class="button primary">t</div>',
      '<div id="p-secondary" class="button secondary">t</div>',
      '<button id="p-danger" class="button danger">삭제</button>',
      '<div id="p-danger-ink" style="color: var(--danger-ink); background: var(--white);">t</div>',
      '<div id="p-danger-soft" style="color: var(--danger-ink); background: var(--danger-soft);">t</div>',
      '<div id="p-error" style="color: var(--error-text); background: var(--soft);">t</div>',
      '<div id="p-active-rail" class="rail-button active">t</div>',
      '<label id="p-export" class="export-mode-option"><input type="radio" checked>전체</label>',
      '<div class="corner-picker"><button id="p-corner" class="button secondary" aria-pressed="true">왼쪽 위</button></div>',
      '<button id="p-drop" class="drop-zone over"><span id="p-drop-icon" class="drop-icon">+</span><strong>사진 선택</strong><span>여러 장을 가져올 수 있어요.</span></button>',
      '<div id="p-warning" style="color: var(--warning-ink); background: var(--warning-bg);">t</div>',
      '<div id="p-badge" class="local-badge">t</div>',
      '<div id="p-count" class="count">t</div>',
      '<div id="p-ocr" class="ocr-chip">t</div>',
      '<div id="p-pdf" class="format-icon pdf">PDF</div>',
      '<div id="p-jpg" class="format-icon jpg">JPG</div>',
      '<div id="p-txt" class="format-icon txt">TXT</div>',
      '<div id="p-toast" class="toast" style="position: static; transform: none;">t</div>',
      '<div id="p-hero" style="color: var(--hero-ink); background: var(--hero-sec-bg);">t</div>',
      '<div id="p-hero-detail" style="color: var(--hero-detail); background: var(--hero-sec-bg);">t</div>',
    ].join('');
    document.body.appendChild(host);
  });
  const samples = page.locator('#contrast-samples');
  const pairs = await samples.locator('[id]').evaluateAll((elements) => elements.map((el) => {
    const style = getComputedStyle(el);
    return { id: el.id, color: style.color, background: style.backgroundColor };
  }));
  const danger = page.locator('#p-danger');
  await danger.hover();
  pairs.push(await danger.evaluate((el) => {
    const style = getComputedStyle(el);
    return { id: 'p-danger-hover', color: style.color, background: style.backgroundColor };
  }));
  return pairs;
}

test('light and dark modes meet WCAG AA contrast ratios in Chromium', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);

  for (const scheme of ['light', 'dark']) {
    const context = await browser.newContext({ colorScheme: scheme, viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    try {
      await page.goto(origin, { waitUntil: 'networkidle' });
      const bodyBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
      if (scheme === 'dark') {
        assert.equal(bodyBg, 'rgb(16, 21, 18)', 'dark mode body background should be #101512');
      } else {
        assert.equal(bodyBg, 'rgb(244, 246, 242)', 'light mode body background should be #f4f6f2');
      }

      const pairs = await measurePairs(page);
      for (const pair of pairs) {
        const fg = parseRgb(pair.color);
        const bg = parseRgb(pair.background);
        assert.ok(fg && bg, `${scheme} ${pair.id}: invalid rgb values ${pair.color} / ${pair.background}`);
        if (scheme === 'dark' && ['p-drop', 'p-drop-icon', 'p-export', 'p-corner'].includes(pair.id)) {
          assert.ok(relativeLuminance(bg) < 0.15, `${pair.id}: unexpectedly bright dark-mode background ${pair.background}`);
        }
        const ratio = contrastRatio(fg, bg);
        assert.ok(
          ratio >= 4.5,
          `${scheme} ${pair.id}: contrast ${ratio.toFixed(2)} below 4.5 (${pair.color} on ${pair.background})`,
        );
      }

      assert.notEqual(pairs.find(({ id }) => id === 'p-danger-hover').background, pairs.find(({ id }) => id === 'p-danger').background);
      for (const [width, opacity] of [[500, 0.63], [390, 0.42]]) {
        await page.setViewportSize({ width, height: 844 });
        const actual = await page.locator('.hero-art').evaluate((el) => Number(getComputedStyle(el).opacity));
        const expected = opacity * (scheme === 'dark' ? 0.35 : 1);
        assert.ok(Math.abs(actual - expected) < 0.001, `${scheme} at ${width}px: expected opacity ${expected}, got ${actual}`);
      }
      const themeMetaCount = await page.locator('meta[name="theme-color"][media]').count();
      assert.equal(themeMetaCount, 2, 'should include light and dark theme-color meta tags');
    } finally {
      await context.close();
    }
  }
});

test('prefers-reduced-motion disables animations and transitions and mobile dialog copy keeps Korean words intact', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext({
    colorScheme: 'dark',
    reducedMotion: 'reduce',
    forcedColors: 'none',
    viewport: { width: 390, height: 844 },
  });
  const page = await context.newPage();
  try {
    await page.goto(origin, { waitUntil: 'networkidle' });
    const motion = await page.evaluate(() => {
      const el = document.createElement('button');
      el.className = 'button primary';
      el.style.transition = 'background 200ms ease';
      el.style.animation = 'spin 1s linear infinite';
      document.body.appendChild(el);
      const style = getComputedStyle(el);
      const values = {
        transitionDuration: style.transitionDuration,
        animationDuration: style.animationDuration,
        scrollBehavior: style.scrollBehavior,
      };
      el.remove();
      return values;
    });
    assert.ok(parseFloat(motion.transitionDuration) <= 0.001, `expected reduced transitionDuration, got ${motion.transitionDuration}`);
    assert.ok(parseFloat(motion.animationDuration) <= 0.001, `expected reduced animationDuration, got ${motion.animationDuration}`);
    assert.equal(motion.scrollBehavior, 'auto');

    const typography = await page.evaluate(() => {
      const classes = [
        ['div', 'dialog-header', 'p'],
        ['p', 'editor-hint', null],
        ['p', 'inline-message', null],
        ['p', 'confirmation', null],
        ['div', 'resource-panel', 'p'],
        ['div', 'ocr-guard', 'p'],
        ['p', 'mode-change-note', null],
        ['p', 'scan-status', null],
      ];
      return classes.map(([tag, cls, child]) => {
        const outer = document.createElement(tag);
        outer.className = cls;
        const target = child ? document.createElement(child) : outer;
        if (child) outer.appendChild(target);
        document.body.appendChild(outer);
        const style = getComputedStyle(target);
        const result = {
          selector: child ? `.${cls} ${child}` : `.${cls}`,
          wordBreak: style.wordBreak,
          overflowWrap: style.overflowWrap,
        };
        outer.remove();
        return result;
      });
    });

    for (const item of typography) {
      assert.equal(item.wordBreak, 'keep-all', `${item.selector} word-break`);
      assert.equal(item.overflowWrap, 'break-word', `${item.selector} overflow-wrap`);
    }
  } finally {
    await context.close();
  }
});

test('forced-colors mode renders app without breaking layout or interactive elements', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext({
    forcedColors: 'active',
    viewport: { width: 1280, height: 800 },
  });
  const page = await context.newPage();
  try {
    await page.goto(origin, { waitUntil: 'networkidle' });
    const isForced = await page.evaluate(() => matchMedia('(forced-colors: active)').matches);
    assert.equal(isForced, true);
    const activeRail = page.locator('.rail-button.active');
    assert.equal(await activeRail.isVisible(), true);
    const outline = await activeRail.evaluate((el) => {
      const probe = document.createElement('span');
      probe.style.cssText = 'color: Highlight; forced-color-adjust: none;';
      document.body.appendChild(probe);
      const style = getComputedStyle(el);
      const result = { color: style.outlineColor, width: style.outlineWidth, highlight: getComputedStyle(probe).color };
      probe.remove();
      return result;
    });
    assert.equal(outline.width, '2px');
    assert.equal(outline.color, outline.highlight);
  } finally {
    await context.close();
  }
});
