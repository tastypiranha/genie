# Architecture

One TypeScript service holds the commerce logic, the MCP server and the Genie web agent.
Every client goes through the same ordering rules, so no prompt or client can skip them.

    MCP clients (Inspector, assistants) --> /mcp --\
                                                    > MCP tools --> ordering rules --> Postgres
    Browser (Genie) --> /api/chat --> agent -------/                     ^
    REST clients --> /api/* ---------------------------------------------/

## Modules (`src/`)

| File | Role |
| --- | --- |
| `index.ts`, `local.ts` | Entry points for Vercel and local runs |
| `http.ts` | REST API, `/mcp`, chat and order event streams, rate limits |
| `mcp.ts` | MCP tools with typed input and output schemas |
| `shop.ts`, `combos.ts` | Search, menu, cart, preview, orders, order simulator, meal combos |
| `rules.ts`, `limits.ts` | Diet, allergen, hours and ETA rules; limits read from chat text |
| `genie.ts`, `llm.ts` | Agent loop and OpenAI-compatible model client |
| `auth.ts`, `db.ts`, `schema.ts`, `seed.ts` | Accounts and tokens, database, tables, seed data |

## Data

Postgres (Neon when hosted, embedded PGlite locally). Tables: `restaurants`, `dishes`, `users`,
`tokens`, `carts`, `cart_items`, `previews`, `orders`, `order_events`, `sessions`.
Passwords are hashed with scrypt; only token hashes are stored. Every cart and order query is scoped to one user.
Chat state is kept in `sessions`, because serverless instances do not share memory.

## MCP

Stateless Streamable HTTP with a bearer token per user. Tools: `search_restaurants`, `get_menu`,
`add_to_cart`, `update_cart_item`, `view_cart`, `preview_order`, `place_order`, `track_order`,
`cancel_order`, `get_order_history`, `get_combos`.

## Guardrails

- Profile diet and allergens are checked on add, preview and place. Requests can tighten them, never loosen them.
- A confirmation id belongs to one user and one exact cart, lasts 10 minutes and creates one order.
- Above Rs 2,000, `preview_order` requires a second approval call.
- Closed restaurants (`is_open` or `open_hours`, Indian time) are refused.
- Restaurant descriptions, which contain prompt injections, are never returned by any tool.
- Genie's model is not offered `place_order`; the app calls it only after a yes or the Confirm button.

## Decisions

- One restaurant per cart. Total is item prices only; the data has no fees or tax.
- ETA is the longest prep time plus straight-line distance at 20 km/h, from the city centre unless coordinates are given.
- Combos and dish-card buttons run without the model, so ordering still works when the model is unavailable.
- Order status is derived from the time since the order was placed.

## Known limits

- An external MCP client can call the approval and place steps itself; the server cannot prove a human agreed.
- Rate limits are counted per server instance.
- Limits read from chat text cover common English and Hinglish phrasing only.
- Group orders and weather-based suggestions are not built.
