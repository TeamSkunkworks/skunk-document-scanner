import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const distRoot = fileURLToPath(new URL('../dist/', import.meta.url));
const mimeTypes = {
  '.css': 'text/css; charset=utf-8',
  '.gz': 'application/gzip',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json',
};

export async function startSubpathApp(t) {
  let server;
  t.after(async () => {
    if (server) await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  });
  const sendMissing = (response, pathname) => {
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    response.end(`server-404 ${pathname}`);
  };
  server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/app') {
      response.writeHead(302, { location: '/app/' });
      response.end();
      return;
    }
    if (!url.pathname.startsWith('/app/')) {
      sendMissing(response, url.pathname);
      return;
    }
    let relative = decodeURIComponent(url.pathname.slice('/app/'.length));
    if (relative === '' || relative.endsWith('/')) relative += 'index.html';
    const safe = normalize(relative).replace(/^[/\\]+/, '');
    if (safe.startsWith('..')) {
      sendMissing(response, url.pathname);
      return;
    }
    try {
      const body = await readFile(join(distRoot, safe));
      response.writeHead(200, { 'content-type': mimeTypes[extname(safe)] ?? 'application/octet-stream' });
      response.end(body);
    } catch {
      sendMissing(response, url.pathname);
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, base: `${origin}/app/` };
}
