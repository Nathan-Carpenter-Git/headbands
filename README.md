# Headbands

An online version of the classic "guess the card on your own forehead" party game.
Create a lobby, share the invite link, and everyone can see the card on your head except you.
Ask yes/no questions out loud over a voice call (Discord, FaceTime, whatever you use), then reveal once you've got it.

There is also a second game mode, Spybands, a Spyfall style game where everyone shares one card except a hidden spy, and the group votes to catch them.

See [RULES.md](./RULES.md) for how to play.

## Project layout

This is an npm workspaces monorepo:

- `client/` — React + Vite frontend.
- `server/` — Node.js + Express + WebSocket backend. Holds all game state in memory, no database.
- `shared/` — TypeScript types and the WebSocket message contract used by both sides.

## Card pools

Base categories are loaded when the server starts.
A few are written by hand in `server/src/baseCategories.ts`.
The rest are JSON files in `server/data/categories/`, one per category, so the pool can grow without touching code.
If a file shares an id with a hand written category, their cards are merged.
Every category must be listed under a picker section in `server/src/categorySections.ts` (Characters, People, Pop Culture, and so on).
Categories with more than 40 cards are dealt round robin into parts of at most 40, such as "Movies #1" and "Movies #2", so every part gets an even mix of the whole pool.
The deal is deterministic, so a part always holds the same cards.
The lobby picker shows each category as one row with its parts as toggles.

Every pool is written by hand.
A card belongs in a pool only if it clearly fits the category and a typical group could guess it with yes or no questions.
Skip obscure picks, near duplicates of another card in the same pool (such as "Cobweb" next to "Spider Web"), and numbered sequels.

`node scripts/check-card-pools.mjs` is the quality gate.
It prints only counts, never card text, and `--fix` removes flagged cards.
Run it after adding or changing any pool.

## Running it locally

```bash
npm install
npm run dev
```

This builds `shared` once, then runs `shared` in watch mode alongside the client (Vite dev server) and server (auto-restarting on change) together.
The client runs at `http://localhost:5173` and talks to the server on `http://localhost:8080`.

## Production build

```bash
npm run build
npm start
```

In production the server also serves the built client, so the whole app is a single deployable service on one port (no separate static host, no cross-origin WebSocket config needed).
The server reads its port from the `PORT` environment variable, defaulting to `8080`.

## Deploying

This repo includes a `render.yaml` [Render](https://render.com) Blueprint, set up for Render's free tier.
Connect the repo on Render and it picks up the build and start commands automatically.
