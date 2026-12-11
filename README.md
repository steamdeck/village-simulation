# 🏕️ Village Simulation

A persistent village simulation that runs 24/7 on a Node.js server. Browsers only watch through an SVG map — reloading the page never restarts the village.

Villagers chop wood, break stone, hunt, tame pets, craft weapons, build huts, raise babies, and fight monsters at night. An **AI council** (Mayor, Ecologist, Captain, Architect) steers the village via free OpenRouter models — and the **evolver** lets the village rewrite its own code, with backups, smoke tests, and automatic rollback.

## Quick start

```bash
npm install
cp .env.example .env   # paste your OpenRouter key (free at https://openrouter.ai/keys)
node server.js         # or: ./start.sh  (watchdog: auto-restart + rollback)
```

Watch at http://localhost:3000

Without an API key the village runs on coded rules only — the brain just stays quiet.

## Files

| File | Does |
|---|---|
| `server.js` | simulation + HTTP + WebSocket + save/load |
| `brain.js` | AI council (Mayor, Ecologist, Captain, Architect), personalities, names, flavor, memory |
| `evolver.js` | self-improvement loop: propose → validate → backup → smoke-test → apply → restart |
| `watchdog.js` | crash recovery + rollback to newest backup |
| `start.sh` | run under the watchdog |
| `public/index.html` | SVG viewer, no frameworks |

## Tuning

| Want | How |
|---|---|
| Port | `PORT=3000` |
| Population ceiling | `POP_CAP=200` (default; housing cap applies below it) |
| AI models | `BRAIN_STRATEGY_MODEL`, `BRAIN_FALLBACK_MODEL` in `.env` (default: `openrouter/free` router) |
| Evolution pace | `EVO_COOLDOWN_MS`, `EVO_FIRST_IN_MS`, `EVO_SMOKE_TICKS` in `.env` |

## Deploy

See [ORACLE.md](ORACLE.md) for the full Oracle Cloud free-tier guide (pm2, firewall, HTTPS, updates via `git pull`).
