/** Meal combos: a main and a side from one restaurant, inside every limit. Chosen in code, so no model is needed. */
import type { Db } from './db.js';
import type { User } from './auth.js';
import { etaMinutes, isOpen, normalizeAllergens, violation, type Diet } from './rules.js';

// What goes with what, using the dish names in the dataset.
const PAIRS: Record<string, [string[], string[]]> = {
  'North Indian': [['Paneer Butter Masala', 'Kadai Paneer', 'Dal Makhani', 'Butter Chicken', 'Rogan Josh'], ['Jeera Rice', 'Aloo Paratha']],
  'South Indian': [['Masala Dosa', 'Mysore Masala Dosa', 'Idli Sambar', 'Chettinad Chicken'], ['Medu Vada', 'Lemon Rice', 'Rava Upma']],
  Chinese: [['Veg Hakka Noodles', 'Schezwan Fried Rice', 'Egg Fried Rice'], ['Veg Manchurian', 'Chilli Paneer', 'Kung Pao Chicken']],
  'Street Food': [['Pav Bhaji', 'Chicken Kathi Roll', 'Vada Pav', 'Dabeli'], ['Pani Puri', 'Bhel Puri']],
  Healthy: [['Millet Khichdi', 'Grilled Chicken Bowl', 'Quinoa Salad'], ['Sprouts Chaat', 'Paneer Tikka Salad']],
  Seafood: [['Prawn Curry', 'Crab Masala', 'Veg Thali'], ['Fish Fry']],
  Desserts: [['Chocolate Brownie', 'Rasmalai', 'Gulab Jamun'], ['Fruit Custard', 'Peanut Chikki']],
};

export interface ComboFilters {
  max_total?: number; max_eta_minutes?: number; diet?: Diet; exclude_allergens?: string[];
  cuisine?: string; min_spice?: number; shown_dish_ids?: string[]; limit?: number;
}

export async function combos(db: Db, user: User, f: ComboFilters) {
  const avoid = [...new Set([...user.allergens, ...normalizeAllergens(f.exclude_allergens)])];
  const ceiling = f.max_total ?? user.budget ?? 600;
  const rows = await db.q(
    `SELECT d.*, r.name AS restaurant_name, r.cuisine, r.rating AS restaurant_rating, r.lat, r.lng, r.is_open, r.open_hours
     FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city=$1 ORDER BY d.id`, [user.city]);
  const shown = new Set(f.shown_dish_ids ?? []);
  const byPlace = new Map<string, any[]>();
  for (const d of rows) {
    if (!isOpen(d) || violation(d, [user.diet, f.diet], avoid)) continue;
    if (f.cuisine && !d.cuisine.toLowerCase().includes(f.cuisine.toLowerCase())) continue;
    d.eta = etaMinutes(d.prep_minutes, user, d);
    if (f.max_eta_minutes && d.eta > f.max_eta_minutes) continue;
    byPlace.set(d.restaurant_id, [...(byPlace.get(d.restaurant_id) ?? []), d]);
  }
  const best: any[] = [];
  for (const dishes of byPlace.values()) {
    const [mains, sides] = PAIRS[dishes[0].cuisine] ?? [[], []];
    const of = (names: string[]) => dishes.filter((d) => names.includes(d.name.split(' (')[0]));
    let top: any = null;
    for (const a of of(mains)) for (const b of of(sides)) {
      const total = a.price + b.price;
      if (total > ceiling) continue;
      if (f.min_spice && Math.max(a.spice_level, b.spice_level) < f.min_spice) continue;
      const stale = Number(shown.has(a.id)) + Number(shown.has(b.id));
      const score = a.rating + b.rating - stale * 10;
      if (!top || score > top.score || (score === top.score && total < top.total)) top = { a, b, total, score, stale };
    }
    if (top) best.push(top);
  }
  // Unseen first, then one per cuisine in turn, best rated first.
  const turn = new Map<string, number>();
  const picked = best
    .sort((x, y) => y.score - x.score || x.total - y.total)
    .map((c) => { const n = turn.get(c.a.cuisine) ?? 0; turn.set(c.a.cuisine, n + 1); return { c, n }; })
    .sort((x, y) => x.c.stale - y.c.stale || x.n - y.n || y.c.score - x.c.score)
    .slice(0, f.limit ?? 3)
    .map(({ c }) => ({
      restaurant_id: c.a.restaurant_id as string, restaurant_name: c.a.restaurant_name as string, cuisine: c.a.cuisine as string,
      total: c.total as number, eta_minutes: Math.max(c.a.eta, c.b.eta) as number,
      items: [c.a, c.b].map((d) => ({ dish_id: d.id as string, name: d.name as string, price: d.price as number, allergens: d.allergens as string[] })),
    }));
  return { city: user.city, max_total: ceiling, combos: picked };
}
