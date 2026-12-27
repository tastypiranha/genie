import { openDb } from './db.js';
import { setup } from './seed.js';
import { createApp } from './http.js';
import { tick } from './shop.js';

if (process.env.NODE_ENV === 'production' && !process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
const db = await openDb(process.env.DATABASE_URL, process.env.DATA_DIR ?? '.localdb');
await setup(db);
const port = Number(process.env.PORT ?? 3001);
createApp(db).listen(port, () => console.log(`Twiggy API and MCP listening on :${port}`));
setInterval(() => tick(db).catch((e) => console.error('simulator', e.message)), 5000);
