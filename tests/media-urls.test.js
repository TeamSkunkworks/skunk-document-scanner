import assert from 'node:assert/strict';
import test from 'node:test';
import { createDocumentMediaUrls } from '../src/main/media-urls.js';
import { documentPageState, pageOcrChipMarkup, syncPageOcrChip } from '../src/views.js';

function createTracker() {
  let serial = 0;
  const live = new Set();
  const created = [];
  const revoked = [];
  const mediaUrls = createDocumentMediaUrls({
    createObjectURL() {
      serial += 1;
      const url = `blob:test-${serial}`;
      live.add(url);
      created.push(url);
      return url;
    },
    revokeObjectURL(url) {
      revoked.push(url);
      live.delete(url);
    },
  });
  return { mediaUrls, live, created, revoked };
}

test('createDocumentMediaUrls shares thumbnail and preview URLs without early or double revocation', () => {
  const { mediaUrls, live, created, revoked } = createTracker();
  const p1Thumb = { id: 'p1-thumb' };
  const p1Image = { id: 'p1-image' };
  const p2Image = { id: 'p2-image' };
  const p3Thumb = { id: 'p3-thumb' };
  const p3Image = { id: 'p3-image' };
  const p1 = { id: 'p-1', thumbnail: p1Thumb, image: p1Image };
  const p2 = { id: 'p-2', image: p2Image };
  const p3 = { id: 'p-3', thumbnail: p3Thumb, image: p3Image };
  const doc = { pages: [p1, p2, p3] };

  let renderedUrls = {};
  mediaUrls.reconcile(doc, p1, (imageURL) => {
    renderedUrls = {
      p1Thumb: imageURL(p1Thumb),
      p2Thumb: imageURL(p2Image),
      p3Thumb: imageURL(p3Thumb),
      preview: imageURL(p1Image),
    };
  });

  assert.equal(created.length, 4);
  assert.deepEqual(revoked, []);
  assert.equal(live.size, 4);

  const p2Preview = mediaUrls.setPreview(p2Image);
  assert.equal(p2Preview, renderedUrls.p2Thumb);
  assert.equal(created.length, 4);
  assert.deepEqual(revoked, [renderedUrls.preview]);
  assert.equal(live.has(renderedUrls.p2Thumb), true);

  let afterRenameUrls = {};
  mediaUrls.reconcile(doc, p2, (imageURL) => {
    afterRenameUrls = {
      p1Thumb: imageURL(p1Thumb),
      p2Thumb: imageURL(p2Image),
      p3Thumb: imageURL(p3Thumb),
      preview: imageURL(p2Image),
    };
  });

  assert.deepEqual(afterRenameUrls, {
    p1Thumb: renderedUrls.p1Thumb,
    p2Thumb: renderedUrls.p2Thumb,
    p3Thumb: renderedUrls.p3Thumb,
    preview: renderedUrls.p2Thumb,
  });
  assert.equal(created.length, 4);
  assert.deepEqual(revoked, [renderedUrls.preview]);
  assert.equal(live.has(renderedUrls.p2Thumb), true);

  const p3Preview = mediaUrls.setPreview(p3Image);
  assert.equal(created.length, 5);
  assert.equal(live.has(renderedUrls.p2Thumb), true);
  assert.equal(live.has(p3Preview), true);
  assert.deepEqual(revoked, [renderedUrls.preview]);

  assert.equal(mediaUrls.setPreview(p3Image), p3Preview);
  assert.equal(created.length, 5);
  assert.deepEqual(revoked, [renderedUrls.preview]);

  assert.equal(mediaUrls.setPreview(null), '');
  assert.deepEqual(revoked, [renderedUrls.preview, p3Preview]);
  assert.equal(live.has(renderedUrls.p2Thumb), true);

  assert.equal(mediaUrls.setPreview(p2Image), renderedUrls.p2Thumb);
  assert.equal(mediaUrls.setPreview(null), '');
  assert.equal(live.has(renderedUrls.p2Thumb), true);

  assert.equal(mediaUrls.setPreview(p2Image), renderedUrls.p2Thumb);
  mediaUrls.release();
  assert.equal(live.size, 0);
  assert.equal(revoked.filter((url) => url === renderedUrls.p2Thumb).length, 1);
  assert.equal(new Set(revoked).size, revoked.length);
});

test('createDocumentMediaUrls keeps preview URL alive when shared page later gains a thumbnail', () => {
  const { mediaUrls, live, revoked } = createTracker();
  const p2Image = { id: 'p2-image' };
  const p2Thumb = { id: 'p2-thumb' };
  const p1Thumb = { id: 'p1-thumb' };
  const p1Image = { id: 'p1-image' };
  const p1 = { id: 'p-1', thumbnail: p1Thumb, image: p1Image };
  const p2NoThumb = { id: 'p-2', image: p2Image };
  const p2WithThumb = { id: 'p-2', thumbnail: p2Thumb, image: p2Image };

  let sharedUrl = '';
  mediaUrls.reconcile({ pages: [p1, p2NoThumb] }, p2NoThumb, (imageURL) => {
    sharedUrl = imageURL(p2Image);
  });

  let afterBackfill = {};
  mediaUrls.reconcile({ pages: [p1, p2WithThumb] }, p2WithThumb, (imageURL) => {
    afterBackfill = {
      p2Thumb: imageURL(p2Thumb),
      p2Preview: imageURL(p2Image),
    };
  });

  assert.equal(afterBackfill.p2Preview, sharedUrl);
  assert.notEqual(afterBackfill.p2Thumb, sharedUrl);
  assert.equal(live.has(sharedUrl), true);
  assert.deepEqual(revoked, []);

  mediaUrls.setPreview(p1Image);
  assert.deepEqual(revoked, [sharedUrl]);
  assert.equal(live.has(afterBackfill.p2Thumb), true);

  mediaUrls.release();
  assert.equal(live.size, 0);
  assert.equal(new Set(revoked).size, revoked.length);
});

test('createDocumentMediaUrls revokes shared blob once when page is removed during reconcile', () => {
  const { mediaUrls, live, revoked } = createTracker();
  const p1Thumb = { id: 'p1-thumb' };
  const p1Image = { id: 'p1-image' };
  const p2Image = { id: 'p2-image' };
  const p1 = { id: 'p-1', thumbnail: p1Thumb, image: p1Image };
  const p2 = { id: 'p-2', image: p2Image };

  let p2Url = '';
  mediaUrls.reconcile({ pages: [p1, p2] }, p2, (imageURL) => {
    p2Url = imageURL(p2Image);
  });

  mediaUrls.reconcile({ pages: [p1] }, p1, (imageURL) => {
    imageURL(p1Thumb);
    imageURL(p1Image);
  });

  assert.deepEqual(revoked, [p2Url]);
  assert.equal(live.has(p2Url), false);

  mediaUrls.release();
  assert.equal(live.size, 0);
  assert.equal(new Set(revoked).size, revoked.length);
});

test('pageOcrChipMarkup and syncPageOcrChip keep OCR chip markup consistent', () => {
  const withOcr = documentPageState(0, 2, { ocr: { text: '인식 텍스트' } });
  const withoutOcr = documentPageState(1, 2, { ocr: null });

  assert.equal(pageOcrChipMarkup(withOcr), '<span class="ocr-chip">텍스트 있음</span>');
  assert.equal(pageOcrChipMarkup(withoutOcr), '');

  const children = [];
  const container = {
    ownerDocument: {
      createElement(tag) {
        const node = {
          tagName: tag.toUpperCase(),
          className: '',
          textContent: '',
          remove() {
            const index = children.indexOf(node);
            if (index >= 0) children.splice(index, 1);
          },
        };
        return node;
      },
    },
    querySelector(selector) {
      return selector === '.ocr-chip' ? children.find((node) => node.className === 'ocr-chip') ?? null : null;
    },
    append(node) {
      children.push(node);
    },
  };

  syncPageOcrChip(container, withOcr);
  assert.equal(children.length, 1);
  assert.equal(children[0].tagName, 'SPAN');
  assert.equal(children[0].className, 'ocr-chip');
  assert.equal(children[0].textContent, '텍스트 있음');

  syncPageOcrChip(container, withOcr);
  assert.equal(children.length, 1);

  syncPageOcrChip(container, withoutOcr);
  assert.equal(children.length, 0);
});
