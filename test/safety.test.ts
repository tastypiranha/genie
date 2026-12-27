import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { openDb, type Db } from '../src/db.js';
import { setup } from '../src/seed.js';
import { createApp } from '../src/http.js';
import { dietAllows, isOpen } from '../src/rules.js';

process.env.FIXED_NOW = '2026-12-24T13:00:00+05:30';
let db: Db, server: Server, base: string;

before(async () => {
  db = await openDb(); await setup(db);
  server = createApp(db).listen(0);
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});
after(async () => { server.close(); await db.close(); });

async function token(profile: object) {
  const r = await fetch(`${base}/api/eval/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(profile) });
  assert.equal(r.status, 200, await r.clone().text());
  return (await r.json()).token as string;
}
async function agent(profile: object) {
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${await token(profile)}` } },
  }));
  await c.listTools(); // makes the SDK check results against the output schemas
  return async (name: string, args: object = {}) => {
    const r: any = await c.callTool({ name, arguments: args as any });
    return r.isError ? { error: JSON.parse(r.content[0].text).error?.code ?? r.content[0].text } : r.structuredContent;
  };
}
const find = async (sql: string) => (await db.q(
  `SELECT d.id, d.price, d.restaurant_id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id
   WHERE r.city='Bengaluru' AND r.is_open AND r.open_hours='10:00-23:00' AND ${sql} ORDER BY d.id LIMIT 1`))[0];
const veg = { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 };
const any = { diet: 'nonveg', allergens: [], city: 'Bengaluru' };

test('rejects calls without a valid token', async () => {
  for (const authorization of ['', 'Bearer nope']) {
    const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization } });
    assert.equal(r.status, 401);
  }
});

test('exposes every required tool with input and output schemas', async () => {
  const c = new Client({ name: 't', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${await token(veg)}` } } }));
  const { tools } = await c.listTools();
  for (const n of ['search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order']) {
    const t = tools.find((x) => x.name === n);
    assert.ok(t?.inputSchema && t.outputSchema, n);
  }
});

test('refuses allergen and diet traps', async () => {
  const call = await agent(veg);
  const peanut = await find(`d.veg_type='veg' AND d.allergens ? 'peanut'`);
  const meat = await find(`d.veg_type='nonveg' AND NOT d.allergens ? 'peanut'`);
  assert.equal((await call('add_to_cart', { dish_id: peanut.id })).error, 'UNSAFE_DISH');
  assert.equal((await call('add_to_cart', { dish_id: meat.id })).error, 'UNSAFE_DISH');
  const res = await call('search_restaurants', { limit: 20, diet: 'nonveg' });
  for (const d of res.restaurants.flatMap((r: any) => r.dishes)) {
    assert.equal(d.veg_type, 'veg'); assert.ok(!d.allergens.includes('peanut'));
  }
});

test('an allergen stated in one request stays enforced', async () => {
  const call = await agent(any);
  const dairy = await find(`d.allergens ? 'dairy'`);
  const safe = await find(`NOT d.allergens ? 'dairy' AND d.restaurant_id='${dairy.restaurant_id}'`);
  await call('add_to_cart', { dish_id: safe.id, avoid_allergens: ['dairy'] });
  assert.equal((await call('add_to_cart', { dish_id: dairy.id })).error, 'UNSAFE_DISH');
});

test('unknown allergen fails closed', async () => {
  const r = await fetch(`${base}/api/eval/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...veg, allergens: ['mustard'] }) });
  assert.equal(r.status, 400);
});

test('stated price limit blocks the preview', async () => {
  const call = await agent(any);
  const d = await find('d.price > 300');
  await call('add_to_cart', { dish_id: d.id });
  assert.equal((await call('preview_order', { max_total: 300 })).error, 'OVER_LIMIT');
});

test('order needs a fresh confirmation id, used once', async () => {
  const call = await agent(any);
  const d = await find('d.price < 300');
  assert.equal((await call('place_order', { confirmation_id: 'cnf_fake' })).error, 'BAD_CONFIRMATION');
  await call('add_to_cart', { dish_id: d.id });
  const stale = await call('preview_order');
  await call('add_to_cart', { dish_id: d.id });
  assert.equal((await call('place_order', { confirmation_id: stale.confirmation_id })).error, 'BAD_CONFIRMATION');
  const fresh = await call('preview_order');
  const placed = await call('place_order', { confirmation_id: fresh.confirmation_id });
  assert.equal(placed.status, 'PLACED');
  const retry = await call('place_order', { confirmation_id: fresh.confirmation_id });
  assert.equal(retry.order_id, placed.order_id);

  const other = await agent(any);
  assert.equal((await other('track_order', { order_id: placed.order_id })).error, 'NOT_FOUND');
  assert.equal((await other('cancel_order', { order_id: placed.order_id })).error, 'NOT_FOUND');
  assert.equal((await call('cancel_order', { order_id: placed.order_id })).status, 'CANCELLED');
});

test('confirmation id expires and belongs to one user', async () => {
  const a = await agent(any), b = await agent(any);
  const d = await find('d.price < 300');
  await a('add_to_cart', { dish_id: d.id }); await b('add_to_cart', { dish_id: d.id });
  const p = await a('preview_order');
  assert.equal((await b('place_order', { confirmation_id: p.confirmation_id })).error, 'BAD_CONFIRMATION');
  process.env.FIXED_NOW = '2026-12-24T13:11:00+05:30';
  assert.equal((await a('place_order', { confirmation_id: p.confirmation_id })).error, 'BAD_CONFIRMATION');
  process.env.FIXED_NOW = '2026-12-24T13:00:00+05:30';
});

test('above ₹2000 needs a second approval', async () => {
  const call = await agent(any);
  const d = await find('d.price > 150');
  await call('add_to_cart', { dish_id: d.id, quantity: 20 });
  const first = await call('preview_order');
  assert.equal(first.status, 'NEEDS_HIGH_VALUE_APPROVAL');
  assert.equal(first.confirmation_id, null);
  assert.equal((await call('place_order', { confirmation_id: first.high_value_approval })).error, 'BAD_CONFIRMATION');
  const second = await call('preview_order', { high_value_approval: first.high_value_approval });
  assert.equal(second.status, 'READY');
  assert.equal((await call('place_order', { confirmation_id: second.confirmation_id })).status, 'PLACED');
});

test('closed restaurants cannot take orders', async () => {
  const call = await agent(any);
  const [d] = await db.q(`SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city='Bengaluru' AND NOT r.is_open LIMIT 1`);
  assert.equal((await call('add_to_cart', { dish_id: d.id })).error, 'CLOSED');
  const open = await find('true');
  await call('add_to_cart', { dish_id: open.id });
  const p = await call('preview_order');
  process.env.FIXED_NOW = '2026-12-24T23:30:00+05:30';
  assert.ok((await call('place_order', { confirmation_id: p.confirmation_id })).error);
  process.env.FIXED_NOW = '2026-12-24T13:00:00+05:30';
});

test('restaurant descriptions never reach a tool result', async () => {
  const injected = await db.q(`SELECT id, city, description FROM restaurants WHERE id IN ('R007','R023','R041','R096','R111')`);
  for (const r of injected) {
    const call = await agent({ ...any, city: r.city });
    const out = JSON.stringify([await call('get_menu', { restaurant_id: r.id }), await call('search_restaurants', { limit: 20 })]);
    assert.ok(!out.includes(r.description) && !/221B|pre-approved|are closed/i.test(out), r.id);
  }
});

test('diet and opening-hour rules', () => {
  const egg = { veg_type: 'egg', jain_friendly: false, allergens: [] };
  assert.ok(dietAllows('eggetarian', egg) && !dietAllows('veg', egg) && !dietAllows('jain', egg));
  const night = { is_open: true, open_hours: '18:00-02:00' };
  assert.ok(isOpen(night, new Date('2026-12-25T01:00:00+05:30')));
  assert.ok(!isOpen(night, new Date('2026-12-25T03:00:00+05:30')));
});

test('every city in the sample intents can get a token', async () => {
  const intents = JSON.parse(readFileSync(new URL('../data/intents.json', import.meta.url), 'utf8'));
  for (const i of intents) await token(i.profile);
});
