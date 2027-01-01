// Keep the origin stable across restarts. The browser keeps the notebook in IndexedDB.
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import serveStatic from 'serve-static';

const dist = fileURLToPath(new URL('../dist/', import.meta.url));

/** Serves a web export: dist unless told otherwise. */
export function webServer(directory = dist) {
  if (!existsSync(directory + 'index.html')) throw new Error('Сначала соберите веб-версию командой npm run build:web');
  const serve = serveStatic(directory, { redirect: false, maxAge: 0 });
  return createServer((request, response) => {
    serve(request, response, () => {
      response.writeHead(404);
      response.end();
    });
  });
}

if (import.meta.main) {
  const port = 4173;
  webServer().listen(port, '127.0.0.1', () => {
    console.log(`mael открывается по адресу http://localhost:${port}`);
  });
}
