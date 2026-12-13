const assetImporters = new Set([
  new URL('../src/output/ocr-engine.js', import.meta.url).href,
  new URL('../src/output/pdf-export.js', import.meta.url).href,
]);

function assetModule({ url }) {
  return {
    shortCircuit: true,
    format: 'module',
    url: `data:text/javascript,${encodeURIComponent(`export default ${JSON.stringify(url)}`)}`,
  };
}

export function resolve(specifier, context, nextResolve) {
  const query = specifier.indexOf('?');
  if (query < 1 || specifier.slice(query) !== '?url' || !assetImporters.has(context.parentURL)) {
    return nextResolve(specifier, context);
  }
  const resolved = nextResolve(specifier.slice(0, query), context);
  return typeof resolved.then === 'function' ? resolved.then(assetModule) : assetModule(resolved);
}
