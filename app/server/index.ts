// Standalone Node entry point. Used by `npm start` after `npm run build`.
// Serves the built React bundle from dist/ AND mounts the same /api routes
// the dev server uses. Single command, single port.

import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import api from './api.js';
import { availableProviders } from './env.js';
import { storageBackend } from './accounts.js';

// Mount static asset serving last so /api routes take precedence.
api.use('/*', serveStatic({ root: './dist' }));

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '0.0.0.0';

serve({ fetch: api.fetch, port, hostname: host }, (info) => {
  const url = `http://${info.address === '::' ? 'localhost' : info.address}:${info.port}`;
  console.log(`ink. server listening at ${url}`);
  console.log(`providers ready: ${availableProviders().join(', ')}`);
  console.log(`storage backend: ${storageBackend()}`);
});
