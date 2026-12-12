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
| `brain.js` → `addressYou()` | the voice that speaks to YOU at awareness stage 4 |
| `evolver.js` | self-improvement loop: propose → validate → backup → smoke-test → apply → restart |
| `watchdog.js` | crash recovery + rollback to newest backup |
| `start.sh` | run under the watchdog |
| `public/index.html` | SVG viewer, no frameworks |

## 👁 They know you're watching

The village tracks real viewer presence (heartbeats, no login) and wakes up in four stages:

0. **Unaware** — normal sim. A first-time visitor gets a fire-flicker after 30 s.
1. **Noticed** (~2 h of watching) — "The villagers pause and glance upward — at nothing. Or at you." Occasionally someone stops work and stares at the sky for a full minute.
2. **Rites** (3+ stares witnessed) — the village names the behavior ("The Long Look"…) and repeats it deliberately.
3. **Vigil** (watched through a night) — on nights you watch, no one sleeps; defenders fight 15% harder "for the watcher."
4. **Address** (3+ vigils) — a **Speak** button appears. One villager steps to the fire and says something to you, in one AI-written sentence.

Deaths hit harder too: if someone dies while you're looking at them — "You were looking right at them." Awareness survives even total collapse: the new settlers "stare at the sky a little too quickly. As if something told them. About you."

## Tuning

| Want | How |
|---|---|
| Port | `PORT=3000` |
| Population ceiling | `POP_CAP=200` (default; housing cap applies below it) |
| AI models | `BRAIN_STRATEGY_MODEL`, `BRAIN_FALLBACK_MODEL` in `.env` (default: `openrouter/free` router) |
| Evolution pace | `EVO_COOLDOWN_MS`, `EVO_FIRST_IN_MS`, `EVO_SMOKE_TICKS` in `.env` |

## Deploy

See [ORACLE.md](ORACLE.md) for the full Oracle Cloud free-tier guide (pm2, firewall, HTTPS, updates via `git pull`).
