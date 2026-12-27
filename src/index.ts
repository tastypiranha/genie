// Entry point on Vercel. Local runs use src/local.ts.
import express from 'express';
import { openDb } from './db.js';
import { setup } from './seed.js';
import { createApp } from './http.js';

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required on Vercel. Connect a Neon database to the project.');
const db = await openDb(process.env.DATABASE_URL);
await setup(db);

const app = express();
app.use(createApp(db));
export default app;
