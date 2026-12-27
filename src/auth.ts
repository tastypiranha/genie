import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { Db } from './db.js';
import { DIETS, RuleError, normalizeAllergens, type Diet } from './rules.js';

const derive = promisify(scrypt) as (p: string, s: Buffer, n: number) => Promise<Buffer>;
const sha = (t: string) => createHash('sha256').update(t).digest('hex');
export const newId = (prefix: string) => `${prefix}_${randomBytes(12).toString('base64url')}`;

export interface User {
  id: string; email: string | null; name: string | null; diet: Diet; allergens: string[];
  city: string; budget: number | null; address: string | null; lat: number; lng: number;
}

export const ProfileInput = z.object({
  diet: z.enum(DIETS),
  allergens: z.array(z.string()).max(20).default([]),
  city: z.string().min(1),
  budget: z.number().int().positive().max(100_000).optional(),
  name: z.string().max(80).optional(),
  address: z.string().max(300).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
});
export const Credentials = z.object({ email: z.email().max(200), password: z.string().min(8).max(200) });

async function cityPoint(db: Db, city: string) {
  const [c] = await db.q(
    'SELECT city, avg(lat) AS lat, avg(lng) AS lng FROM restaurants WHERE lower(city)=lower($1) GROUP BY city',
    [city === 'Bangalore' ? 'Bengaluru' : city.trim()]);
  if (!c) throw new RuleError('UNKNOWN_CITY', 'Twiggy serves Bengaluru, Mumbai, Delhi, Hyderabad, Chennai and Pune.');
  return c as { city: string; lat: number; lng: number };
}

export async function createUser(db: Db, profile: z.infer<typeof ProfileInput>, creds?: z.infer<typeof Credentials>) {
  const point = await cityPoint(db, profile.city);
  let hash: string | null = null;
  if (creds) {
    const salt = randomBytes(16);
    hash = `${salt.toString('hex')}:${(await derive(creds.password, salt, 32)).toString('hex')}`;
  }
  const id = newId('usr');
  const rows = await db.q(
    `INSERT INTO users (id,email,password_hash,name,diet,allergens,city,budget,address,lat,lng)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (email) DO NOTHING RETURNING id`,
    [id, creds?.email.toLowerCase() ?? null, hash, profile.name ?? null, profile.diet,
      JSON.stringify(normalizeAllergens(profile.allergens)), point.city, profile.budget ?? null,
      profile.address ?? null, profile.lat ?? point.lat, profile.lng ?? point.lng]);
  if (!rows.length) throw new RuleError('EMAIL_TAKEN', 'An account with this email already exists.');
  return id;
}

export async function issueToken(db: Db, userId: string, days = 30) {
  const token = `twg_${randomBytes(32).toString('base64url')}`;
  await db.q('INSERT INTO tokens VALUES ($1,$2,$3)', [sha(token), userId, new Date(Date.now() + days * 864e5)]);
  return token;
}

export async function login(db: Db, { email, password }: z.infer<typeof Credentials>) {
  const [u] = await db.q('SELECT id, password_hash FROM users WHERE email=$1', [email.toLowerCase()]);
  const [salt, key] = (u?.password_hash ?? `${'00'.repeat(16)}:${'00'.repeat(32)}`).split(':');
  const got = await derive(password, Buffer.from(salt, 'hex'), 32);
  if (!timingSafeEqual(got, Buffer.from(key, 'hex')) || !u) throw new RuleError('BAD_LOGIN', 'Wrong email or password.');
  return issueToken(db, u.id);
}

export async function userFromToken(db: Db, header: string | undefined): Promise<User | null> {
  const token = /^Bearer\s+(\S+)$/i.exec(header ?? '')?.[1];
  if (!token) return null;
  const [u] = await db.q<User>(
    `SELECT u.id,u.email,u.name,u.diet,u.allergens,u.city,u.budget,u.address,u.lat,u.lng
     FROM tokens t JOIN users u ON u.id=t.user_id WHERE t.token_hash=$1 AND t.expires_at > now()`, [sha(token)]);
  return u ?? null;
}
