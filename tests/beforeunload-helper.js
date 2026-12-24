import assert from 'node:assert/strict';

export async function dismissBeforeUnload(page, action, { timeout = 10_000 } = {}) {
  const prompt = page.waitForEvent('dialog', { timeout });
  await Promise.all([
    prompt.then(async (dialog) => {
      assert.equal(dialog.type(), 'beforeunload');
      await dialog.dismiss();
    }),
    action(),
  ]);
}
