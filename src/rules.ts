/** Safety and availability rules. Pure functions, so every surface shares one definition. */
export const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'] as const;
export type Diet = (typeof DIETS)[number];
export const ALLERGENS = ['dairy', 'egg', 'gluten', 'peanut', 'shellfish', 'soy', 'tree_nut'] as const;
export const HIGH_VALUE = 2000;

const ALIASES: Record<string, string[]> = {
  peanuts: ['peanut'], groundnut: ['peanut'], groundnuts: ['peanut'],
  nut: ['peanut', 'tree_nut'], nuts: ['peanut', 'tree_nut'],
  tree_nuts: ['tree_nut'], cashew: ['tree_nut'], cashews: ['tree_nut'], almond: ['tree_nut'], almonds: ['tree_nut'],
  milk: ['dairy'], lactose: ['dairy'], paneer: ['dairy'], wheat: ['gluten'], soya: ['soy'],
  eggs: ['egg'], shell_fish: ['shellfish'], prawn: ['shellfish'], prawns: ['shellfish'], seafood: ['shellfish'],
};

/** Unknown allergens throw: silently dropping one could put it in someone's food. */
export function normalizeAllergens(list: string[] = []): string[] {
  const out = new Set<string>();
  for (const raw of list) {
    const key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (!key) continue;
    const mapped = (ALLERGENS as readonly string[]).includes(key) ? [key] : ALIASES[key];
    if (!mapped) throw new RuleError('UNKNOWN_ALLERGEN', `Unknown allergen "${raw}". Supported: ${ALLERGENS.join(', ')}.`);
    mapped.forEach((a) => out.add(a));
  }
  return [...out].sort();
}

export class RuleError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

export interface DishFacts { veg_type: string; jain_friendly: boolean; allergens: string[] }

export function dietAllows(diet: Diet, d: DishFacts): boolean {
  switch (diet) {
    case 'jain': return d.veg_type === 'veg' && d.jain_friendly;
    case 'veg': return d.veg_type === 'veg';
    case 'eggetarian': return d.veg_type === 'veg' || d.veg_type === 'egg';
    case 'nonveg': return true;
  }
}

/** Every diet given must allow the dish, so a request can tighten a profile but never loosen it. */
export function violation(d: DishFacts, diets: (Diet | null | undefined)[], avoid: string[]): string | null {
  for (const diet of diets) if (diet && !dietAllows(diet, d)) return `not suitable for a ${diet} diet`;
  const hit = d.allergens.filter((a) => avoid.includes(a));
  return hit.length ? `contains ${hit.join(', ')}` : null;
}

export const now = () => (process.env.FIXED_NOW ? new Date(process.env.FIXED_NOW) : new Date());

/** open_hours is "HH:MM-HH:MM" in Indian time and may wrap past midnight. */
export function isOpen(r: { is_open: boolean; open_hours: string }, at = now()): boolean {
  if (!r.is_open) return false;
  if (process.env.IGNORE_OPEN_HOURS === '1') return true;
  const ist = new Date(at.getTime() + 330 * 60_000);
  const m = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const [from, to] = r.open_hours.split('-').map((t) => { const [h, min] = t.split(':').map(Number); return h * 60 + min; });
  return from <= to ? m >= from && m < to : m >= from || m < to;
}

export function distanceKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = (x: number) => (x * Math.PI) / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

export const etaMinutes = (prep: number, user: { lat: number; lng: number }, r: { lat: number; lng: number }) =>
  Math.ceil(prep + (distanceKm(user, r) / 20) * 60);
