import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import type { Db } from './db.js';
import { Credentials, ProfileInput, createUser, issueToken, login, userFromToken, type User } from './auth.js';
import { RuleError } from './rules.js';
import { handleMcp } from './mcp.js';
import * as shop from './shop.js';
import { chat, resetSession } from './genie.js';
import { llmConfig } from './llm.js';
import { fileURLToPath } from 'node:url';

const STATUS: Record<string, number> = { NOT_FOUND: 404, BAD_LOGIN: 401, EMAIL_TAKEN: 409 };

function rateLimit(perMinute: number) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const key = req.ip ?? 'unknown';
    let h = hits.get(key);
    if (!h || h.reset < Date.now()) hits.set(key, h = { n: 0, reset: Date.now() + 60_000 });
    if (++h.n > perMinute) return void res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Slow down.' } });
    next();
  };
}

export function createApp(db: Db) {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '64kb' }));
  app.get('/health', (_req, res) => void res.json({ ok: true }));

  app.use(express.static(fileURLToPath(new URL('../public', import.meta.url))));

  app.post('/api/eval/token', rateLimit(120), async (req, res) => {
    const profile = ProfileInput.parse(req.body);
    res.json({ token: await issueToken(db, await createUser(db, profile), 7) });
  });
  app.post('/api/signup', rateLimit(20), async (req, res) => {
    const id = await createUser(db, ProfileInput.parse(req.body), Credentials.parse(req.body));
    res.status(201).json({ token: await issueToken(db, id) });
  });
  app.post('/api/login', rateLimit(20), async (req, res) => {
    res.json({ token: await login(db, Credentials.parse(req.body)) });
  });

  const authed = (run: (user: User, req: Request, res: Response) => Promise<unknown>) =>
    async (req: Request, res: Response) => {
      const user = await userFromToken(db, req.headers.authorization);
      if (!user) {
        res.set('WWW-Authenticate', 'Bearer').status(401)
          .json({ error: { code: 'UNAUTHORIZED', message: 'Send a valid bearer token.' } });
        return;
      }
      const out = await run(user, req, res);
      if (!res.headersSent && out !== undefined) res.json(out);
    };

  app.all('/mcp', authed(async (user, req, res) => {
    if (req.method !== 'POST') return void res.status(405).set('Allow', 'POST').end();
    await handleMcp(db, user, req, res);
  }));

  const id = (req: Request) => String(req.params.id);
  app.get('/api/me', authed(async (u) => u));
  app.get('/api/search', authed((u, req) => {
    const num = z.coerce.number().optional();
    const flag = z.enum(['true', 'false']).transform((v) => v === 'true').optional();
    const f = z.object({
      query: z.string().optional(), cuisine: z.string().optional(), restaurant_name: z.string().optional(),
      veg_only: flag, max_price: num, min_rating: num, min_spice: num, max_spice: num, max_eta_minutes: num, limit: num,
    }).parse(req.query);
    return shop.search(db, u, f);
  }));
  app.get('/api/restaurants/:id/menu', authed((u, req) => shop.menu(db, u, id(req))));
  app.get('/api/cart', authed((u) => shop.viewCart(db, u)));
  app.post('/api/cart/items', authed((u, req) => shop.addToCart(db, u,
    z.object({ dish_id: z.string(), quantity: z.number().int().min(1).max(20).optional(), replace_cart: z.boolean().optional() })
      .parse(req.body))));
  app.patch('/api/cart/items/:id', authed((u, req) => shop.updateItem(db, u,
    { dish_id: id(req), quantity: z.number().int().min(0).max(20).parse(req.body?.quantity) })));
  app.post('/api/orders/preview', authed((u, req) => shop.preview(db, u,
    z.object({ max_total: z.number().int().positive().optional(), high_value_approval: z.string().optional() })
      .parse(req.body ?? {}))));
  app.post('/api/orders', authed((u, req) => shop.placeOrder(db, u, z.string().parse(req.body?.confirmation_id))));
  app.get('/api/orders/:id', authed((u, req) => shop.trackOrder(db, u, id(req))));
  app.post('/api/orders/:id/cancel', authed((u, req) => shop.cancelOrder(db, u, id(req))));

  // Server-sent events: the reply stream and live order tracking.
  const stream = (res: Response) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
    return (event: string, data: unknown) => void res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  app.post('/api/chat', rateLimit(60), authed(async (u, req, res) => {
    const body = z.object({
      message: z.string().max(1000).optional(), confirm: z.string().max(100).optional(),
      add: z.array(z.string().max(20)).min(1).max(5).optional(), replace: z.boolean().optional(),
    }).parse(req.body);
    if (body.message && !llmConfig().apiKey) {
      return void res.status(503).json({ error: { code: 'NO_MODEL', message: 'Set LLM_API_KEY to turn on chat.' } });
    }
    await chat(db, u, body, stream(res));
    res.end();
  }));
  app.post('/api/chat/reset', authed(async (u) => { await resetSession(db, u.id); return { ok: true }; }));
  app.get('/api/orders/:id/events', authed(async (u, req, res) => {
    let order = await shop.trackOrder(db, u, id(req));
    const send = stream(res);
    send('status', order);
    const timer = setInterval(async () => {
      try {
        const next = await shop.trackOrder(db, u, order.order_id);
        if (next.status !== order.status) send('status', order = next);
        if (order.status === 'DELIVERED' || order.status === 'CANCELLED') { clearInterval(timer); res.end(); }
      } catch { clearInterval(timer); res.end(); }
    }, 1000);
    res.on('close', () => clearInterval(timer));
  }));

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof RuleError) return void res.status(STATUS[err.code] ?? 400).json({ error: { code: err.code, message: err.message } });
    if (err instanceof z.ZodError) return void res.status(400).json({ error: { code: 'BAD_REQUEST', message: z.prettifyError(err) } });
    const status = (err as any)?.status;
    if (status >= 400 && status < 500) return void res.status(status).json({ error: { code: 'BAD_REQUEST', message: 'Invalid request.' } });
    console.error(err);
    res.status(500).json({ error: { code: 'INTERNAL', message: 'Something went wrong.' } });
  });
  return app;
}
