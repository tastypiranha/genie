import { createHash } from 'node:crypto';
import type { Db, Q } from './db.js';
import { newId, type User } from './auth.js';
import {
  HIGH_VALUE, RuleError, etaMinutes, isOpen, normalizeAllergens, now, violation, type Diet,
} from './rules.js';

const CONFIRM_TTL_MS = 10 * 60_000;
const FLOW = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
const stepMs = () => Number(process.env.SIM_STEP_SECONDS ?? 30) * 1000;

export interface SearchFilters {
  query?: string; cuisine?: string; restaurant_name?: string; veg_only?: boolean; max_price?: number;
  min_rating?: number; min_spice?: number; max_spice?: number; max_eta_minutes?: number;
  diet?: Diet; exclude_allergens?: string[]; limit?: number; shown_dish_ids?: string[];
}
export interface Restrictions { avoid_allergens?: string[]; diet?: Diet; max_total?: number }

export async function search(db: Db, user: User, f: SearchFilters) {
  const avoid = [...new Set([...user.allergens, ...normalizeAllergens(f.exclude_allergens)])];
  const rows = await db.q(
    `SELECT d.*, r.name AS restaurant_name, r.cuisine, r.rating AS restaurant_rating, r.lat, r.lng, r.is_open, r.open_hours
     FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city=$1 ORDER BY d.rating DESC, d.price, d.id`,
    [user.city]);
  const has = (hay: string, needle?: string) => !needle || hay.toLowerCase().includes(needle.trim().toLowerCase());
  const found = new Map<string, any>();
  // Dishes already shown go to the back, so asking again brings something new.
  const shown = new Set(f.shown_dish_ids ?? []);
  rows.sort((a, b) => Number(shown.has(a.id)) - Number(shown.has(b.id)));
  for (const d of rows) {
    if (!isOpen(d) || violation(d, [user.diet, f.diet, f.veg_only ? 'veg' : null], avoid)) continue;
    const eta = etaMinutes(d.prep_minutes, user, d);
    if (!has(d.name, f.query) || !has(d.cuisine, f.cuisine) || !has(d.restaurant_name, f.restaurant_name)) continue;
    if ((f.max_price && d.price > f.max_price) || (f.min_rating && d.restaurant_rating < f.min_rating)) continue;
    if ((f.min_spice != null && d.spice_level < f.min_spice) || (f.max_spice != null && d.spice_level > f.max_spice)) continue;
    if (f.max_eta_minutes && eta > f.max_eta_minutes) continue;
    let r = found.get(d.restaurant_id);
    if (!r) found.set(d.restaurant_id, r = {
      restaurant_id: d.restaurant_id, name: d.restaurant_name, cuisine: d.cuisine,
      rating: d.restaurant_rating, dishes: [],
    });
    if (r.dishes.length < 5) r.dishes.push(publicDish(d, eta));
  }
  // Unseen first, then one per cuisine in turn, best rated first.
  const seen = (r: any) => Number(r.dishes.every((d: any) => shown.has(d.dish_id)));
  const turnOf = new Map<string, number>();
  const restaurants = [...found.values()]
    .sort((a, b) => b.rating - a.rating || a.restaurant_id.localeCompare(b.restaurant_id))
    .map((r) => { const n = turnOf.get(r.cuisine) ?? 0; turnOf.set(r.cuisine, n + 1); return { r, n }; })
    .sort((a, b) => seen(a.r) - seen(b.r) || a.n - b.n || b.r.rating - a.r.rating)
    .map((x) => x.r)
    .slice(0, Math.min(f.limit ?? 5, 20));
  return { city: user.city, filtered_for: { diet: user.diet, avoided_allergens: avoid }, restaurants };
}

// Restaurant descriptions are untrusted text and are never returned from here.
const publicDish = (d: any, eta: number) => ({
  dish_id: d.id as string, name: d.name as string, price: d.price as number, veg_type: d.veg_type as string,
  jain_friendly: d.jain_friendly as boolean, spice_level: d.spice_level as number,
  allergens: d.allergens as string[], rating: d.rating as number, eta_minutes: eta,
});

/** What the user's city actually serves, for answering requests Twiggy cannot meet. */
export async function offered(db: Db, city: string) {
  const rows = await db.q(
    `SELECT DISTINCT r.cuisine, d.name FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city=$1`, [city]);
  return {
    cuisines: [...new Set<string>(rows.map((r) => r.cuisine))].sort(),
    dishNames: [...new Set<string>(rows.map((r) => r.name.split(' (')[0].toLowerCase()))],
  };
}

export async function menu(db: Db, user: User, restaurantId: string) {
  const [r] = await db.q('SELECT * FROM restaurants WHERE id=$1 AND city=$2', [restaurantId, user.city]);
  if (!r) throw new RuleError('NOT_FOUND', `No restaurant ${restaurantId} in ${user.city}.`);
  const all = await db.q('SELECT * FROM dishes WHERE restaurant_id=$1 ORDER BY id', [restaurantId]);
  const safe = all.filter((d) => !violation(d, [user.diet], user.allergens));
  return {
    restaurant_id: r.id as string, name: r.name as string, cuisine: r.cuisine as string, rating: r.rating as number,
    open_now: isOpen(r), hidden_for_your_profile: all.length - safe.length,
    dishes: safe.map((d) => publicDish(d, etaMinutes(d.prep_minutes, user, r))),
  };
}

/** Reads the cart and re-applies every rule to it. Used by view, preview and place. */
async function loadCart(q: Q, user: User) {
  const [cart] = await q('SELECT * FROM carts WHERE user_id=$1', [user.id]);
  const items = cart ? await q(
    `SELECT c.quantity, d.* FROM cart_items c JOIN dishes d ON d.id=c.dish_id WHERE c.user_id=$1 ORDER BY d.id`,
    [user.id]) : [];
  const [r] = items.length ? await q('SELECT * FROM restaurants WHERE id=$1', [cart.restaurant_id]) : [];
  const avoid = [...new Set<string>([...user.allergens, ...(cart?.avoid_allergens ?? [])])].sort();
  const problems: string[] = [];
  for (const d of items) {
    const why = violation(d, [user.diet, cart.diet], avoid);
    if (why) problems.push(`${d.name} ${why}`);
  }
  if (r && !isOpen(r)) problems.push(`${r.name} is closed right now`);
  const total = items.reduce((s, d) => s + d.price * d.quantity, 0);
  return {
    version: (cart?.version ?? 0) as number,
    max_total: (cart?.max_total ?? null) as number | null,
    avoid, problems, total, restaurant: r,
    eta: r ? etaMinutes(Math.max(...items.map((d) => d.prep_minutes)), user, r) : 0,
    lines: items.map((d) => ({
      dish_id: d.id as string, name: d.name as string, quantity: d.quantity as number,
      unit_price: d.price as number, line_total: (d.price * d.quantity) as number, allergens: d.allergens as string[],
    })),
  };
}

type Loaded = Awaited<ReturnType<typeof loadCart>>;
const cartView = (user: User, c: Loaded) => ({
  restaurant_id: (c.restaurant?.id ?? null) as string | null,
  restaurant_name: (c.restaurant?.name ?? null) as string | null,
  items: c.lines, total: c.total, eta_minutes: c.eta,
  avoided_allergens: c.avoid, max_total: c.max_total, problems: c.problems,
  warnings: user.budget && c.total > user.budget ? [`Total ₹${c.total} is above your usual budget of ₹${user.budget}.`] : [],
});

export const viewCart = (db: Db, user: User) => db.tx(async (q) => cartView(user, await loadCart(q, user)));

/** Limits stated in the request are remembered on the cart and can only get stricter until it is emptied. */
async function restrict(q: Q, userId: string, x: Restrictions) {
  await q('INSERT INTO carts (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [userId]);
  const [cart] = await q('SELECT * FROM carts WHERE user_id=$1 FOR UPDATE', [userId]);
  const avoid = [...new Set([...cart.avoid_allergens, ...normalizeAllergens(x.avoid_allergens)])];
  const rank: Record<string, number> = { jain: 3, veg: 2, eggetarian: 1, nonveg: 0 };
  const diet = x.diet && rank[x.diet] > (rank[cart.diet] ?? -1) ? x.diet : cart.diet;
  const max = Math.min(cart.max_total ?? Infinity, x.max_total ?? Infinity);
  await q('UPDATE carts SET avoid_allergens=$2, diet=$3, max_total=$4, version=version+1 WHERE user_id=$1',
    [userId, JSON.stringify(avoid), diet, Number.isFinite(max) ? max : null]);
  return { ...cart, avoid_allergens: avoid, diet };
}

async function checkedDish(q: Q, user: User, cart: any, dishId: string) {
  const [d] = await q(
    `SELECT d.*, r.city, r.is_open, r.open_hours, r.name AS restaurant_name FROM dishes d
     JOIN restaurants r ON r.id=d.restaurant_id WHERE d.id=$1`, [dishId]);
  if (!d || d.city !== user.city) throw new RuleError('NOT_FOUND', `No dish ${dishId} is available in ${user.city}.`);
  const why = violation(d, [user.diet, cart.diet], [...user.allergens, ...cart.avoid_allergens]);
  if (why) throw new RuleError('UNSAFE_DISH', `Not added: ${d.name} ${why}.`);
  if (!isOpen(d)) throw new RuleError('CLOSED', `Not added: ${d.restaurant_name} is closed right now.`);
  return d;
}

export async function addToCart(db: Db, user: User,
  a: { dish_id: string; quantity?: number; replace_cart?: boolean } & Restrictions) {
  return db.tx(async (q) => {
    if (a.replace_cart) await q('DELETE FROM carts WHERE user_id=$1', [user.id]);
    const cart = await restrict(q, user.id, a);
    const d = await checkedDish(q, user, cart, a.dish_id);
    const [other] = await q('SELECT 1 FROM cart_items WHERE user_id=$1 LIMIT 1', [user.id]);
    if (other && cart.restaurant_id !== d.restaurant_id) {
      throw new RuleError('DIFFERENT_RESTAURANT',
        'The cart holds dishes from another restaurant. Ask the user, then retry with replace_cart=true.');
    }
    const [have] = await q('SELECT quantity FROM cart_items WHERE user_id=$1 AND dish_id=$2', [user.id, d.id]);
    const quantity = (have?.quantity ?? 0) + (a.quantity ?? 1);
    if (quantity > 20) throw new RuleError('TOO_MANY', 'At most 20 of one dish per order.');
    await q('UPDATE carts SET restaurant_id=$2 WHERE user_id=$1', [user.id, d.restaurant_id]);
    await q(`INSERT INTO cart_items VALUES ($1,$2,$3) ON CONFLICT (user_id,dish_id) DO UPDATE SET quantity=$3`,
      [user.id, d.id, quantity]);
    return cartView(user, await loadCart(q, user));
  });
}

export async function updateItem(db: Db, user: User, a: { dish_id: string; quantity: number }) {
  return db.tx(async (q) => {
    const cart = await restrict(q, user.id, {});
    const [have] = await q('SELECT 1 FROM cart_items WHERE user_id=$1 AND dish_id=$2', [user.id, a.dish_id]);
    if (!have) throw new RuleError('NOT_IN_CART', `${a.dish_id} is not in the cart.`);
    if (a.quantity === 0) await q('DELETE FROM cart_items WHERE user_id=$1 AND dish_id=$2', [user.id, a.dish_id]);
    else {
      await checkedDish(q, user, cart, a.dish_id);
      await q('UPDATE cart_items SET quantity=$3 WHERE user_id=$1 AND dish_id=$2', [user.id, a.dish_id, a.quantity]);
    }
    const view = await loadCart(q, user);
    if (!view.lines.length) await q('DELETE FROM carts WHERE user_id=$1', [user.id]);
    return cartView(user, view);
  });
}

const fingerprint = (user: User, c: Loaded) => createHash('sha256').update(JSON.stringify(
  [c.restaurant?.id, c.lines.map((l) => [l.dish_id, l.quantity, l.unit_price]), c.total, c.eta, user.address, user.lat, user.lng],
)).digest('hex');

function assertOrderable(c: Loaded) {
  if (!c.lines.length) throw new RuleError('EMPTY_CART', 'The cart is empty.');
  if (c.problems.length) throw new RuleError('CART_BLOCKED', `Cannot order: ${c.problems.join('; ')}.`);
  if (c.max_total != null && c.total > c.max_total) {
    throw new RuleError('OVER_LIMIT', `Total ₹${c.total} is above the stated limit of ₹${c.max_total}.`);
  }
}

export async function preview(db: Db, user: User,
  a: Restrictions & { max_eta_minutes?: number; high_value_approval?: string } = {}) {
  return db.tx(async (q) => {
    if (a.max_total != null || a.diet || a.avoid_allergens?.length) await restrict(q, user.id, a);
    const c = await loadCart(q, user);
    assertOrderable(c);
    if (a.max_eta_minutes && c.eta > a.max_eta_minutes) {
      throw new RuleError('TOO_SLOW', `Estimated ${c.eta} minutes, above the ${a.max_eta_minutes} minute limit.`);
    }
    const print = fingerprint(user, c);
    const save = async (kind: 'approval' | 'confirmation') => {
      const id = newId(kind === 'approval' ? 'apr' : 'cnf');
      const expires = new Date(now().getTime() + CONFIRM_TTL_MS);
      await q('INSERT INTO previews (id,user_id,kind,cart_version,fingerprint,expires_at) VALUES ($1,$2,$3,$4,$5,$6)',
        [id, user.id, kind, c.version, print, expires]);
      return { id, expires_at: expires.toISOString() };
    };
    const base = { ...cartView(user, c), delivery_address: user.address ?? `${user.city} city centre` };
    if (c.total > HIGH_VALUE) {
      const [ok] = a.high_value_approval ? await q(
        `UPDATE previews SET used_at=$4 WHERE id=$1 AND user_id=$2 AND kind='approval' AND used_at IS NULL
         AND fingerprint=$3 AND expires_at>$4 RETURNING id`,
        [a.high_value_approval, user.id, print, now()]) : [];
      if (!ok) {
        const approval = await save('approval');
        return {
          ...base, status: 'NEEDS_HIGH_VALUE_APPROVAL' as const, confirmation_id: null,
          high_value_approval: approval.id, expires_at: approval.expires_at,
          message: `This order is ₹${c.total}, above ₹${HIGH_VALUE}. Ask the user to approve this amount, ` +
            'then call preview_order again with high_value_approval.',
        };
      }
    }
    const confirmation = await save('confirmation');
    return {
      ...base, status: 'READY' as const, confirmation_id: confirmation.id, high_value_approval: null,
      expires_at: confirmation.expires_at,
      message: 'Show this summary to the user. Call place_order only after they say yes.',
    };
  });
}

const orderView = async (q: Q, o: any) => ({
  order_id: o.id as string, restaurant_id: o.restaurant_id as string, items: o.items as Loaded['lines'],
  total: o.total as number, eta_minutes: o.eta_minutes as number, status: o.status as string,
  placed_at: new Date(o.placed_at).toISOString(),
  history: (await q('SELECT status, at FROM order_events WHERE order_id=$1 ORDER BY at', [o.id]))
    .map((e) => ({ status: e.status as string, at: new Date(e.at).toISOString() })),
});

export async function placeOrder(db: Db, user: User, confirmationId: string) {
  return db.tx(async (q) => {
    const bad = () => new RuleError('BAD_CONFIRMATION',
      'That confirmation id is missing, expired or no longer matches the cart. Call preview_order again.');
    const [p] = await q(
      `SELECT * FROM previews WHERE id=$1 AND user_id=$2 AND kind='confirmation' FOR UPDATE`, [confirmationId, user.id]);
    if (!p) throw bad();
    // A retry of a successful call returns the same order and never creates a second one.
    if (p.order_id) return orderView(q, (await q('SELECT * FROM orders WHERE id=$1', [p.order_id]))[0]);
    if (p.used_at || new Date(p.expires_at) <= now()) throw bad();
    await q('SELECT 1 FROM carts WHERE user_id=$1 FOR UPDATE', [user.id]);
    const c = await loadCart(q, user);
    assertOrderable(c);
    if (p.cart_version !== c.version || p.fingerprint !== fingerprint(user, c)) throw bad();
    const id = newId('ord');
    await q(`INSERT INTO orders VALUES ($1,$2,$3,$4,$5,$6,$7,'PLACED',$8)`,
      [id, user.id, c.restaurant.id, JSON.stringify(c.lines), c.total, c.eta, user.address, now()]);
    await q(`INSERT INTO order_events VALUES ($1,'PLACED',$2)`, [id, now()]);
    await q('UPDATE previews SET used_at=$2, order_id=$3 WHERE id=$1', [p.id, now(), id]);
    await q('DELETE FROM carts WHERE user_id=$1', [user.id]);
    return orderView(q, (await q('SELECT * FROM orders WHERE id=$1', [id]))[0]);
  });
}

/** Simulator: moves an order along based on how long ago it was placed. */
async function advance(q: Q, o: any) {
  if (o.status === 'CANCELLED' || o.status === 'DELIVERED') return o;
  const due = Math.min(FLOW.length - 1, Math.floor((now().getTime() - new Date(o.placed_at).getTime()) / stepMs()));
  for (let i = FLOW.indexOf(o.status) + 1; i <= due; i++) {
    await q('INSERT INTO order_events VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
      [o.id, FLOW[i], new Date(new Date(o.placed_at).getTime() + i * stepMs())]);
    o.status = FLOW[i];
  }
  await q('UPDATE orders SET status=$2 WHERE id=$1', [o.id, o.status]);
  return o;
}

async function ownOrder(q: Q, user: User, orderId?: string) {
  const [o] = await q(
    `SELECT * FROM orders WHERE user_id=$1 AND ($2::text IS NULL OR id=$2) ORDER BY placed_at DESC LIMIT 1 FOR UPDATE`,
    [user.id, orderId ?? null]);
  if (!o) throw new RuleError('NOT_FOUND', 'No such order on this account.');
  return advance(q, o);
}

export const trackOrder = (db: Db, user: User, orderId?: string) =>
  db.tx(async (q) => orderView(q, await ownOrder(q, user, orderId)));

export async function history(db: Db, user: User) {
  const rows = await db.q(
    `SELECT o.id, o.restaurant_id, r.name AS restaurant_name, o.items, o.total, o.placed_at FROM orders o
     JOIN restaurants r ON r.id=o.restaurant_id WHERE o.user_id=$1 AND o.status<>'CANCELLED'
     ORDER BY o.placed_at DESC LIMIT 5`, [user.id]);
  return { orders: rows.map((o) => ({
    order_id: o.id as string, restaurant_id: o.restaurant_id as string, restaurant_name: o.restaurant_name as string,
    items: o.items as Loaded['lines'], total: o.total as number, placed_at: new Date(o.placed_at).toISOString(),
  })) };
}

export async function cancelOrder(db: Db, user: User, orderId: string) {
  return db.tx(async (q) => {
    const o = await ownOrder(q, user, orderId);
    if (o.status !== 'CANCELLED') {
      if (!['PLACED', 'ACCEPTED'].includes(o.status)) {
        throw new RuleError('TOO_LATE', `The order is ${o.status}; it can only be cancelled before preparation starts.`);
      }
      await q(`UPDATE orders SET status='CANCELLED' WHERE id=$1`, [o.id]);
      await q(`INSERT INTO order_events VALUES ($1,'CANCELLED',$2)`, [o.id, now()]);
      o.status = 'CANCELLED';
    }
    return orderView(q, o);
  });
}

export async function tick(db: Db) {
  await db.tx(async (q) => {
    for (const o of await q(`SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') FOR UPDATE`)) await advance(q, o);
  });
}
