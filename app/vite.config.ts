import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import basicSsl from '@vitejs/plugin-basic-ssl';
import type { IncomingMessage, ServerResponse } from 'node:http';

// Mount the shared Hono app (server/api.ts) inside the Vite dev server so that
// `npm run dev` serves both the React frontend AND /api/* routes from one
// process on port 5173. Production uses the same app via server/index.ts.
export default defineConfig(({ mode }) => {
  // Pull non-VITE_-prefixed vars from .env into process.env so server-side code
  // (the Hono handlers loaded via ssrLoadModule) can read them with process.env.
  const env = loadEnv(mode, process.cwd(), '');
  for (const [k, v] of Object.entries(env)) {
    if (process.env[k] === undefined) process.env[k] = v;
  }
  // HTTPS via auto-generated self-signed cert so `getUserMedia` works on the
  // phone over LAN (browsers refuse camera access on http://LAN-ip — only
  // https://* and http://localhost are considered secure contexts).
  // The basicSsl() plugin both generates the cert and enables https. First
  // visit on each device shows a "not private" warning — click through.
  //
  // Set NO_SSL=1 to run a plain-http instance (used for headless MCP testing
  // since Chrome can't auto-accept the self-signed cert).
  const useSsl = !process.env.NO_SSL;
  return {
  server: {
    host: true,
    // To open the dev server by another hostname (a phone on your network, say),
    // set DEV_ALLOWED_HOSTS to a comma-separated list.
    allowedHosts: ['localhost', '127.0.0.1', ...(process.env.DEV_ALLOWED_HOSTS?.split(',') ?? [])],
  },
  plugins: [
    react(),
    ...(useSsl ? [basicSsl()] : []),
    {
      name: 'mount-hono-api',
      async configureServer(server) {
        const { default: api } = await server.ssrLoadModule('/server/api.ts');
        server.middlewares.use(async (req: IncomingMessage, res: ServerResponse, next) => {
          if (!req.url?.startsWith('/api/')) return next();
          // Build a fetch Request from the Node IncomingMessage and let Hono
          // do its thing. Body is buffered up front — fine for our small JSON payloads.
          const url = `http://${req.headers.host || 'localhost'}${req.url}`;
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(chunk as Buffer);
          const body = chunks.length ? Buffer.concat(chunks) : undefined;
          const headers = new Headers();
          for (const [k, v] of Object.entries(req.headers)) {
            // Skip HTTP/2 pseudo-headers (`:method`, `:path`, `:scheme`, …) — the
            // Fetch API rejects any header name that isn't a valid token, and
            // colons are forbidden. Node delivers these as plain header entries
            // when serving over HTTPS+H2.
            if (k.startsWith(':')) continue;
            if (typeof v === 'string') headers.set(k, v);
            else if (Array.isArray(v)) headers.set(k, v.join(','));
          }
          const request = new Request(url, {
            method: req.method,
            headers,
            body: body && req.method !== 'GET' && req.method !== 'HEAD' ? body : undefined,
            duplex: 'half',
          } as RequestInit);
          const response: Response = await api.fetch(request);
          res.statusCode = response.status;
          // Set-Cookie needs special handling: Headers.forEach coalesces
          // multiple Set-Cookie values into one comma-joined string, which is
          // invalid (cookie Expires dates contain commas). Pull them out via
          // getSetCookie() and set the array directly.
          const setCookies =
            (response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
          response.headers.forEach((value, key) => {
            if (key.toLowerCase() === 'set-cookie') return;
            res.setHeader(key, value);
          });
          if (setCookies.length) res.setHeader('set-cookie', setCookies);
          const buf = Buffer.from(await response.arrayBuffer());
          res.end(buf);
        });
      },
    },
  ],
  };
});
