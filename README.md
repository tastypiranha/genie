# Twiggy Genie: backend and MCP server

## Run

    npm install
    npm start          # http://localhost:3001, no database setup needed
    npm test           # safety tests through a real MCP client

For hosting, set `DATABASE_URL` (see `.env.example`). Tables and seed data are created on first start.

## Get a test token

    curl -X POST http://localhost:3001/api/eval/token \
      -H 'content-type: application/json' \
      -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'

Use the token as the bearer token for `http://localhost:3001/mcp` (Streamable HTTP).
In MCP Inspector (`npx @modelcontextprotocol/inspector`), choose Streamable HTTP, enter that URL,
and add the header `Authorization: Bearer <token>`.

## Behaviour to know

- Diet and allergens from the profile are enforced by the server on add, preview and place.
- `place_order` needs a confirmation id from `preview_order`: one user, one exact cart, 10 minutes.
- Above ₹2,000, `preview_order` returns `high_value_approval`; call it again with that value once the user approves.
  The server cannot prove a human approved it when an external assistant is the client.
- Restaurant descriptions are never returned to the model.
- Restaurants are closed outside `open_hours` (Indian time).
- Extra tool: `update_cart_item` (quantity 0 removes).

## Genie (web app)

Served by the same service at `/`. Chat needs `LLM_API_KEY` in `.env` (see `.env.example`; defaults are for Gemini).

- Genie is an MCP client of the same tools. The model is not offered `place_order`: the app calls it only after a yes or the Confirm button.
- The above-₹2,000 approval also needs a real yes.
- Allergens, diet, price and time limits typed in English or Hinglish are read in code and added to tool calls.
- Live order status (server-sent events), voice input and spoken replies (browser dependent), "my usual" from order history.
- Chat memory is held in the server's memory and resets on restart.

## Deploy to Vercel

    npx vercel login
    npx vercel                       # creates and links the project
    # Vercel dashboard > the project > Storage > add Neon (this sets DATABASE_URL)
    npx vercel env add LLM_API_KEY production
    npx vercel --prod

Entry point: `src/index.ts`. Files in `public/` are served as static files. Tables and data are created on first start.
