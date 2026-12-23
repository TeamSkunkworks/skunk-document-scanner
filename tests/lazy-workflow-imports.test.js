import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const FORBIDDEN_STATIC_IMPORTS = [
  './actions.js',
  './actions/backup.js',
  './actions/export.js',
  './actions/recognition.js',
  './backup.js',
  './editor.js',
  './mode-change.js',
  './scanner.js',
  './vision.js',
  './vision/detect.js',
  './vision/render.js',
];

function staticImportSpecifiers(source) {
  const matches = [];
  const pattern = /^\s*import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]\s*;/gm;
  for (const match of source.matchAll(pattern)) {
    matches.push(match[1]);
  }
  return matches;
}

test('src/main.js avoids static imports of on-demand workflows and barrels remain intact', async () => {
  const mainSource = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
  const specifiers = staticImportSpecifiers(mainSource);

  for (const forbidden of FORBIDDEN_STATIC_IMPORTS) {
    assert.equal(
      specifiers.includes(forbidden),
      false,
      `src/main.js must not statically import ${forbidden}`,
    );
  }

  assert.equal(specifiers.includes('./diagnostics.js'), true);
  assert.equal(specifiers.includes('./actions/dialogs.js'), true);
  assert.equal(specifiers.includes('./actions/ocr-state.js'), true);
  assert.equal(specifiers.includes('./vision/decode.js'), true);

  const actionsBarrel = await import('../src/actions.js');
  assert.equal(typeof actionsBarrel.openRecognition, 'function');
  assert.equal(typeof actionsBarrel.openExport, 'function');
  assert.equal(typeof actionsBarrel.openBackupDialog, 'function');
  assert.equal(typeof actionsBarrel.openRestoreDialog, 'function');
  assert.equal(typeof actionsBarrel.openConfirm, 'function');
  assert.equal(typeof actionsBarrel.openRename, 'function');

  const visionBarrel = await import('../src/vision.js');
  assert.equal(typeof visionBarrel.fullCorners, 'function');
  assert.equal(typeof visionBarrel.detectDocument, 'function');
  assert.equal(typeof visionBarrel.renderPages, 'function');
  assert.equal(typeof visionBarrel.decodeImage, 'function');
});
