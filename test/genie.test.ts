import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { openDb, type Db } from '../src/db.js';
import { setup } from '../src/seed.js';
import { createUser, type User } from '../src/auth.js';
import { chat, resetSession } from '../src/genie.js';
import { isYes, readLimits } from '../src/limits.js';

process.env.FIXED_NOW = '2026-12-27T13:00:00+05:30';

// Stand-in model: replays scripted tool calls, so the agent loop is tested without a real LLM.
let script: (null | { name: string; args: object })[] = [];
let requests: any[] = [];
let down = false;
const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    requests.push(JSON.parse(body));
    if (down) return void res.writeHead(429).end('rate limited');
    const next = script.shift();
    const delta = next
      ? { tool_calls: [{ index: 0, id: `c${requests.length}`, type: 'function', extra_content: { google: { thought_signature: 'sig' } }, function: { name: next.name, arguments: JSON.stringify(next.args) } }] }
      : { content: 'Done.' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`);
  });
});

let db: Db;
before(async () => {
  db = await openDb(); await setup(db);
  await new Promise<void>((r) => fake.listen(0, () => r()));
  process.env.LLM_BASE_URL = `http://127.0.0.1:${(fake.address() as any).port}`;
  process.env.LLM_API_KEY = 'test';
});
after(async () => { fake.close(); await db.close(); });

async function newUser(extra: object = {}): Promise<User> {
  const id = await createUser(db, { diet: 'nonveg', allergens: [], city: 'Bengaluru', ...extra } as any);
  return (await db.q<User>('SELECT * FROM users WHERE id=$1', [id]))[0];
}
async function send(user: User, input: { message?: string; confirm?: string; add?: string[] }) {
  const events: [string, any][] = [];
  await chat(db, user, input, (e, d) => events.push([e, d]));
  return { events, get: (n: string) => events.filter(([e]) => e === n).map(([, d]) => d) };
}
const dishes = async (where: string) => db.q(
  `SELECT d.id, d.price FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id
   WHERE r.city='Bengaluru' AND r.is_open AND r.open_hours='10:00-23:00' AND ${where} ORDER BY d.id LIMIT 1`);
const orders = async (u: User) => (await db.q('SELECT count(*)::int AS n FROM orders WHERE user_id=$1', [u.id]))[0].n;

test('reads limits from English and Hinglish', () => {
  assert.deepEqual(readLimits("something spicy under ₹300 that arrives in 30 minutes, no peanuts, I'm vegetarian"),
    { avoid: ['peanut'], diet: 'veg', maxTotal: 300, maxEta: 30 });
  assert.deepEqual(readLimits('kuch teekha, peanut nahi, 250 ke andar').avoid, ['peanut']);
  assert.equal(readLimits('250 ke andar').maxTotal, 250);
  assert.deepEqual(readLimits('allergic to nuts and dairy').avoid.sort(), ['dairy', 'peanut', 'tree_nut']);
  assert.deepEqual(readLimits('no, add the paneer').avoid, []);
  assert.ok(isYes('haan') && isYes('yes, place it') && !isYes('yes but make it two') && !isYes('no'));
});

test('the order is placed only after a yes, and the model cannot place it', async () => {
  const u = await newUser();
  const [d] = await dishes('d.price<300');
  script = [{ name: 'add_to_cart', args: { dish_id: d.id } }, { name: 'preview_order', args: {} }, null];
  requests = [];
  const first = await send(u, { message: 'order this' });
  assert.equal(first.get('preview')[0].status, 'READY');
  assert.equal(await orders(u), 0);
  assert.ok(!requests[0].tools.some((t: any) => t.function.name === 'place_order'));
  assert.equal(requests[1].messages.at(-2).tool_calls[0].extra_content.google.thought_signature, 'sig');
  script = [{ name: 'place_order', args: { confirmation_id: first.get('preview')[0].confirmation_id } }, null];
  await send(u, { message: 'what is in it?' });
  assert.equal(await orders(u), 0, 'a model call to place_order is refused');
  script = [{ name: 'preview_order', args: {} }, null];
  await send(u, { message: 'show me again' });
  const done = await send(u, { message: 'yes' });
  assert.equal(done.get('order').length, 1);
  assert.equal(await orders(u), 1);
});

test('limits said in chat are applied even when the model omits them', async () => {
  const u = await newUser();
  const [peanut] = await dishes(`d.allergens ? 'peanut'`);
  script = [{ name: 'add_to_cart', args: { dish_id: peanut.id } }, null];
  const r = await send(u, { message: 'order that one, no peanuts' });
  assert.equal(r.get('tool_result')[0].ok, false);
  await resetSession(db, u.id);
});

test('the model cannot approve a large order by itself', async () => {
  const u = await newUser();
  const [d] = await dishes('d.price>150');
  script = [{ name: 'add_to_cart', args: { dish_id: d.id, quantity: 20 } }, { name: 'preview_order', args: {} }, null];
  const first = await send(u, { message: 'twenty of these' });
  const approval = first.get('preview')[0].high_value_approval;
  script = [{ name: 'preview_order', args: { high_value_approval: approval } }, null];
  const again = await send(u, { message: 'hmm' });
  assert.equal(again.get('preview')[0].status, 'NEEDS_HIGH_VALUE_APPROVAL');
  const approved = await send(u, { message: 'yes' });
  assert.equal(approved.get('preview')[0].status, 'READY');
  assert.equal(await orders(u), 0);
  await send(u, { confirm: approved.get('preview')[0].confirmation_id });
  assert.equal(await orders(u), 1);
});

test('when the model is down, safe dishes are still offered and can be ordered', async () => {
  const u = await newUser({ diet: 'veg', allergens: ['peanut'] });
  down = true;
  const r = await send(u, { message: 'something spicy under ₹300' });
  down = false;
  assert.match(r.get('error')[0].message, /rate limit/);
  const found = r.get('dishes')[0].restaurants.flatMap((x: any) => x.dishes);
  assert.ok(found.length && found.every((d: any) => d.price <= 300 && d.veg_type === 'veg' && !d.allergens.includes('peanut')));
  requests = [];
  const added = await send(u, { add: [found[0].dish_id] });
  await send(u, { confirm: added.get('preview')[0].confirmation_id });
  assert.equal(await orders(u), 1);
  assert.equal(requests.length, 0, 'buttons never call the model');
});

test('a cuisine Twiggy does not have is stated plainly, with varied alternatives', async () => {
  const u = await newUser();
  requests = [];
  const first = await send(u, { message: 'I want italian food' });
  assert.match(first.get('token')[0].text, /doesn't serve italian/);
  const ids = (r: typeof first) => r.get('dishes')[0].restaurants.flatMap((x: any) => x.dishes.map((d: any) => d.dish_id));
  assert.equal(new Set(first.get('dishes')[0].restaurants.map((x: any) => x.cuisine)).size, 4);
  const second = await send(u, { message: 'pizza chahiye' });
  assert.match(second.get('token')[0].text, /nahi milta/);
  assert.notDeepEqual(ids(second), ids(first));
  assert.equal(requests.length, 0);
});

test('combos stay inside every limit and can be ordered', async () => {
  const u = await newUser({ diet: 'veg', allergens: ['peanut'] });
  requests = [];
  const r = await send(u, { message: 'dinner combo banakar do, 500 ke andar' });
  const list = r.get('combos')[0].combos;
  assert.ok(list.length >= 2);
  for (const c of list) {
    assert.ok(c.total <= 500 && c.items.length === 2);
    assert.ok(c.items.every((i: any) => !i.allergens.includes('peanut')));
  }
  const added = await send(u, { add: list[0].items.map((i: any) => i.dish_id) });
  assert.equal(added.get('preview')[0].total, list[0].total);
  await send(u, { confirm: added.get('preview')[0].confirmation_id });
  assert.equal(await orders(u), 1);
  assert.equal(requests.length, 0);
});
