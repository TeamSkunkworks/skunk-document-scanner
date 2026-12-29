import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { drawOutline } from '../src/editor/overlay.js';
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
  const work = await mkdtemp(join(tmpdir(), 'skunk-non-text-contrast-'));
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

test('src/style.css defines high-contrast control and drop-zone border tokens while preserving decorative --line dividers', async () => {
  const css = await readFile(new URL('../src/style.css', import.meta.url), 'utf8');

  assert.match(css, /--control-border:\s*#6e8175;/);
  assert.match(css, /--control-border:\s*#738a7c;/);
  assert.match(css, /--drop-border:\s*#4f785c;/);
  assert.match(css, /--drop-border:\s*#6b997c;/);

  const decorativeSelectors = [
    '.desktop-rail',
    '.dialog-header',
    '.dialog-footer',
    '.mobile-header',
    '.mobile-nav',
    '.document-card',
  ];
  for (const selector of decorativeSelectors) {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rule = new RegExp(`${escaped}\\s*\\{[^}]*border(?:-(?:right|bottom|top))?:\\s*1px solid var\\(--line\\)`, 'm');
    assert.match(css, rule, `expected ${selector} to keep using --line`);
  }

  assert.match(css, /\.camera-outline polygon\s*\{[^}]*vector-effect:\s*non-scaling-stroke/);
  assert.match(css, /\.crop-outline polygon\s*\{[^}]*vector-effect:\s*non-scaling-stroke/);
});

test('drawOutline synchronizes points across both dual-stroke polygon layers', () => {
  const attrs = [{}, {}];
  const polygons = attrs.map((store) => ({
    setAttribute(name, value) {
      store[name] = value;
    },
  }));
  const handles = Array.from({ length: 4 }, () => ({ style: {} }));
  let selected = -1;
  const corners = [
    { x: 0.1, y: 0.2 },
    { x: 0.9, y: 0.2 },
    { x: 0.85, y: 0.85 },
    { x: 0.15, y: 0.8 },
  ];

  drawOutline({
    polygons,
    handles,
    corners,
    selectedCorner: 2,
    onSelectCorner(index) {
      selected = index;
    },
  });

  assert.equal(attrs[0].points, '100,200 900,200 850,850 150,800');
  assert.equal(attrs[1].points, attrs[0].points);
  assert.equal(selected, 2);
  assert.equal(handles[0].style.left, '10%');
  assert.equal(handles[0].style.top, '20%');
});

test('interactive control borders, drop-zone borders, and dual-stroke SVG outlines meet WCAG 1.4.11 >= 3:1 contrast in light and dark modes', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const white = { r: 255, g: 255, b: 255 };
  const black = { r: 0, g: 0, b: 0 };

  for (const scheme of ['light', 'dark']) {
    const context = await browser.newContext({ colorScheme: scheme, viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    try {
      await page.goto(origin, { waitUntil: 'networkidle' });
      const data = await page.evaluate(() => {
        const host = document.createElement('div');
        host.id = 'non-text-contrast-samples';
        host.style.cssText = 'position: fixed; inset: 0; overflow: auto; z-index: 10; background: var(--page);';
        host.innerHTML = [
          '<button id="c-secondary" class="button secondary">보조</button>',
          '<div class="hero-actions"><button id="c-hero-secondary" class="button secondary">가져오기</button></div>',
          '<label id="c-search" class="search-field"><input type="search" value=""></label>',
          '<select id="c-select"><option>최신순</option></select>',
          '<div class="field"><input id="c-field-input" type="text"><textarea id="c-field-textarea"></textarea></div>',
          '<fieldset id="c-segmented" class="segmented"><label><input type="radio" checked><span>문서</span></label></fieldset>',
          '<label id="c-export-option" class="export-mode-option"><input type="radio"><span>전체</span></label>',
          '<div class="export-range-field"><input id="c-export-range" type="text"></div>',
          '<label id="c-export-chip" class="export-page-chip"><input type="checkbox"><span>1</span></label>',
          '<button id="c-format-row" class="format-row"><span class="format-icon pdf">PDF</span><span><strong>PDF</strong></span></button>',
          '<button id="c-drop-zone" class="drop-zone"><span>사진 선택</span></button>',
          '<button id="c-drop-zone-hover" class="drop-zone over"><span>사진 선택</span></button>',
          '<svg class="camera-outline"><polygon id="svg-camera-backing" class="outline-backing"/><polygon id="svg-camera-stroke" class="outline-stroke"/></svg>',
          '<svg class="crop-outline"><polygon id="svg-crop-backing" class="outline-backing"/><polygon id="svg-crop-stroke" class="outline-stroke"/></svg>',
          '<div class="camera-guides"><b id="c-camera-guide"></b></div>',
        ].join('');
        document.body.appendChild(host);

        const resolveToken = (token) => {
          const probe = document.createElement('div');
          probe.style.backgroundColor = `var(${token})`;
          host.appendChild(probe);
          const color = getComputedStyle(probe).backgroundColor;
          probe.remove();
          return color;
        };

        const surfaces = {
          white: resolveToken('--white'),
          surface: resolveToken('--surface'),
          controlBg: resolveToken('--control-bg'),
          page: resolveToken('--page'),
          soft: resolveToken('--soft'),
          heroSecBg: resolveToken('--hero-sec-bg'),
          segmentedBg: resolveToken('--segmented-bg'),
          dropBg: resolveToken('--drop-bg'),
          dropHover: resolveToken('--drop-hover'),
          line: resolveToken('--line'),
        };

        const controls = [
          'c-secondary',
          'c-hero-secondary',
          'c-search',
          'c-select',
          'c-field-input',
          'c-field-textarea',
          'c-segmented',
          'c-export-option',
          'c-export-range',
          'c-export-chip',
          'c-format-row',
        ].map((id) => {
          const style = getComputedStyle(document.getElementById(id));
          return { id, border: style.borderTopColor, background: style.backgroundColor };
        });

        const dropStyle = getComputedStyle(document.getElementById('c-drop-zone'));
        const dropHoverStyle = getComputedStyle(document.getElementById('c-drop-zone-hover'));

        const svgStyle = (id) => {
          const style = getComputedStyle(document.getElementById(id));
          return {
            stroke: style.stroke,
            strokeWidth: parseFloat(style.strokeWidth),
            vectorEffect: style.vectorEffect,
          };
        };

        const guideStyle = getComputedStyle(document.getElementById('c-camera-guide'));
        const railStyle = getComputedStyle(document.querySelector('.desktop-rail'));

        return {
          surfaces,
          controls,
          drop: {
            border: dropStyle.borderTopColor,
            borderStyle: dropStyle.borderTopStyle,
            bg: dropStyle.backgroundColor,
            hoverBg: dropHoverStyle.backgroundColor,
          },
          svg: {
            cameraBacking: svgStyle('svg-camera-backing'),
            cameraStroke: svgStyle('svg-camera-stroke'),
            cropBacking: svgStyle('svg-crop-backing'),
            cropStroke: svgStyle('svg-crop-stroke'),
          },
          guide: {
            borderLeftColor: guideStyle.borderLeftColor,
            boxShadow: guideStyle.boxShadow,
          },
          railBorderRight: railStyle.borderRightColor,
        };
      });

      const controlSurfaceMap = {
        'c-secondary': ['white', 'surface', 'page', 'soft'],
        'c-hero-secondary': ['heroSecBg'],
        'c-search': ['white', 'page'],
        'c-select': ['white', 'page'],
        'c-field-input': ['white'],
        'c-field-textarea': ['white'],
        'c-segmented': ['segmentedBg', 'white'],
        'c-export-option': ['controlBg', 'white'],
        'c-export-range': ['white', 'soft'],
        'c-export-chip': ['white', 'soft'],
        'c-format-row': ['controlBg', 'white'],
      };

      for (const control of data.controls) {
        const borderRgb = parseRgb(control.border);
        const bgRgb = parseRgb(control.background);
        assert.ok(borderRgb && bgRgb, `${scheme} ${control.id}: invalid colors ${control.border} / ${control.background}`);
        const ownRatio = contrastRatio(borderRgb, bgRgb);
        assert.ok(ownRatio >= 3, `${scheme} ${control.id}: border contrast ${ownRatio.toFixed(2)} < 3`);
        for (const surfaceKey of controlSurfaceMap[control.id]) {
          const surface = data.surfaces[surfaceKey];
          const surfaceRatio = contrastRatio(borderRgb, parseRgb(surface));
          assert.ok(surfaceRatio >= 3, `${scheme} ${control.id}: border vs ${surfaceKey} (${surface}) contrast ${surfaceRatio.toFixed(2)} < 3`);
        }
      }

      const dropBorderRgb = parseRgb(data.drop.border);
      assert.equal(data.drop.borderStyle, 'dashed');
      for (const [label, bg] of [
        ['--drop-bg', data.surfaces.dropBg],
        ['--drop-hover', data.surfaces.dropHover],
        ['--white', data.surfaces.white],
      ]) {
        const ratio = contrastRatio(dropBorderRgb, parseRgb(bg));
        assert.ok(ratio >= 3, `${scheme} .drop-zone border vs ${label}: contrast ${ratio.toFixed(2)} < 3`);
      }

      for (const [name, backing, stroke] of [
        ['camera-outline', data.svg.cameraBacking, data.svg.cameraStroke],
        ['crop-outline', data.svg.cropBacking, data.svg.cropStroke],
      ]) {
        assert.equal(backing.vectorEffect, 'non-scaling-stroke', `${scheme} ${name} backing vector-effect`);
        assert.equal(stroke.vectorEffect, 'non-scaling-stroke', `${scheme} ${name} stroke vector-effect`);
        assert.ok(backing.strokeWidth > stroke.strokeWidth, `${scheme} ${name} backing should be wider than inner stroke`);
        const backingOnWhite = contrastRatio(parseRgb(backing.stroke), white);
        const strokeOnBlack = contrastRatio(parseRgb(stroke.stroke), black);
        assert.ok(backingOnWhite >= 3, `${scheme} ${name} backing on white contrast ${backingOnWhite.toFixed(2)} < 3`);
        assert.ok(strokeOnBlack >= 3, `${scheme} ${name} stroke on black contrast ${strokeOnBlack.toFixed(2)} < 3`);
      }

      const guideStrokeRgb = parseRgb(data.guide.borderLeftColor);
      assert.ok(contrastRatio(guideStrokeRgb, black) >= 3, `${scheme} .camera-guides b stroke on black < 3`);
      assert.ok(data.guide.boxShadow.includes('rgb(16, 56, 43)'), `${scheme} .camera-guides b should include dark backing shadow`);

      assert.equal(data.railBorderRight, data.surfaces.line, `${scheme} .desktop-rail should keep using --line`);
    } finally {
      await context.close();
    }
  }
});

test('crop editor keeps both dual-stroke SVG polygons synchronized when moving a corner', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  try {
    await page.goto(origin, { waitUntil: 'networkidle' });
    const base64 = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 400;
      canvas.height = 520;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#202624';
      ctx.fillRect(0, 0, 400, 520);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(40, 40, 320, 440);
      return canvas.toDataURL('image/png').split(',')[1];
    });
    await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
    const importDialog = page.getByRole('dialog');
    await importDialog.locator('input[type=file]').setInputFiles([{
      name: 'contrast-crop.png',
      mimeType: 'image/png',
      buffer: Buffer.from(base64, 'base64'),
    }]);
    await importDialog.getByRole('button', { name: '완료 · 1장' }).click();
    await importDialog.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: '자르기 · 보정' }).click();
    const editorDialog = page.getByRole('dialog');
    await editorDialog.locator('.crop-stage').waitFor();

    const readPolygons = () => editorDialog.locator('.crop-outline polygon').evaluateAll((elements) => elements.map((el) => ({
      className: el.getAttribute('class'),
      points: el.getAttribute('points'),
    })));

    const initial = await readPolygons();
    assert.equal(initial.length, 2);
    assert.equal(initial[0].className, 'outline-backing');
    assert.equal(initial[1].className, 'outline-stroke');
    assert.ok(initial[0].points && initial[0].points.length > 0);
    assert.equal(initial[0].points, initial[1].points);

    await editorDialog.locator('[data-nudge="1,0"]').click();
    const updated = await readPolygons();
    assert.equal(updated.length, 2);
    assert.notEqual(updated[0].points, initial[0].points);
    assert.equal(updated[0].points, updated[1].points);
  } finally {
    await context.close();
  }
});
