import { pageThumbnail } from '../store.js';

export function createDocumentMediaUrls({
  createObjectURL = (blob) => URL.createObjectURL(blob),
  revokeObjectURL = (url) => URL.revokeObjectURL(url),
} = {}) {
  let urls = new Map();
  let previewBlob = null;
  let previewUrl = '';

  const revokeIfUnshared = (blob, url, excluded = urls, preservedBlob = null) => {
    if (!url || !blob) return;
    if (blob === preservedBlob || excluded.has(blob)) return;
    revokeObjectURL(url);
  };

  return {
    reconcile(doc, page, renderMarkup) {
      const nextUrls = new Map();
      const resolveExisting = (blob) => urls.get(blob) ?? (blob === previewBlob && previewUrl ? previewUrl : undefined);
      for (const item of doc.pages) {
        const thumb = pageThumbnail(item);
        if (thumb && !nextUrls.has(thumb)) nextUrls.set(thumb, resolveExisting(thumb) ?? createObjectURL(thumb));
      }
      const nextPreviewBlob = page?.image ?? null;
      const nextPreviewUrl = nextPreviewBlob
        ? (nextUrls.get(nextPreviewBlob) ?? resolveExisting(nextPreviewBlob) ?? createObjectURL(nextPreviewBlob))
        : '';
      renderMarkup((blob) => {
        if (!blob) return '';
        if (blob === nextPreviewBlob) return nextPreviewUrl;
        if (!nextUrls.has(blob)) nextUrls.set(blob, resolveExisting(blob) ?? createObjectURL(blob));
        return nextUrls.get(blob);
      });
      for (const [blob, url] of urls) {
        revokeIfUnshared(blob, url, nextUrls, nextPreviewBlob);
      }
      if (!urls.has(previewBlob)) {
        revokeIfUnshared(previewBlob, previewUrl, nextUrls, nextPreviewBlob);
      }
      urls = nextUrls;
      previewBlob = nextPreviewBlob;
      previewUrl = nextPreviewUrl;
    },

    setPreview(blob) {
      if (!blob) {
        revokeIfUnshared(previewBlob, previewUrl);
        previewBlob = null;
        previewUrl = '';
        return '';
      }
      if (blob === previewBlob && previewUrl) return previewUrl;
      const previousBlob = previewBlob;
      const previousUrl = previewUrl;
      previewBlob = blob;
      previewUrl = urls.get(blob) ?? createObjectURL(blob);
      revokeIfUnshared(previousBlob, previousUrl, urls, previewBlob);
      return previewUrl;
    },

    release() {
      for (const url of urls.values()) revokeObjectURL(url);
      revokeIfUnshared(previewBlob, previewUrl);
      urls.clear();
      previewBlob = null;
      previewUrl = '';
    },
  };
}
