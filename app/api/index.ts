// Vercel Function entry. The whole Hono app (server/api.ts) is served from a
// single function; vercel.json rewrites every /api/* path here, and Hono does
// its own routing on the original URL.
//
// IMPORTANT: this runs on Vercel's *Node.js* runtime, where a function is
// invoked Node-style as (req, res) and must WRITE to res. hono/vercel's
// `handle` is a Web handler (returns a Response) meant for the Edge runtime /
// Next.js — under Node it returns a Response that's silently dropped, hanging
// the request until it times out. `getRequestListener` adapts app.fetch into a
// proper Node (req, res) listener, which is what the Node runtime expects.
import { getRequestListener } from '@hono/node-server';
import app from '../server/api.js';

export default getRequestListener(app.fetch);
