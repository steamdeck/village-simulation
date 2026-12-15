'use strict';
/* brain.js — the village's AI brain, powered by free OpenRouter models.
 *
 * Three jobs, all best-effort and async — the coded simulation in server.js
 * ALWAYS keeps running underneath, so if the API is slow/down/rate-limited
 * the village just keeps living on rules. Every function fails safe.
 *
 *   strategize(stateSummary) -> { weights, note }  — job priority steering
 *   personality()            -> string             — villager trait on birth
 *   babyName(names, ctx)     -> string|null       — AI baby/pet name
 *   flavor(kind, ctx)        -> string|null       — one-line log garnish
 */
const fs = require('fs');
const path = require('path');

/* Load .env (tiny parser, no dependency) */
try {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
    }
  }
} catch (_) { /* no .env, no brain — sim runs on rules */ }

const API_KEY = process.env.OPENROUTER_API_KEY || '';
const STRATEGY_MODEL = process.env.BRAIN_STRATEGY_MODEL || 'openrouter/free';
const FALLBACK_MODEL = process.env.BRAIN_FALLBACK_MODEL || 'nvidia/nemotron-3.5-super-vl:free';
const FLAVOR_MODEL = process.env.BRAIN_FLAVOR_MODEL || STRATEGY_MODEL;

/* ---- OpenRouter rotation: the router is a dice roll, pinned models are the
 * safety net. Live-probed 2026-12: :free pool = 11 variants, of which only 5
 * are plain text-chat (the rest are audio/embed/rerank/decider endpoints, a
 * toolcall-only model, or reasoning-mandatory 400s). Defaults below are those
 * 5, heaviest weekly usage first. Override anytime:
 *   BRAIN_OR_MODELS="model-a:free,model-b:free"
 * Per-model cooldowns: a 429 parks ONLY that model (others still tried); the
 * lane pauses only when router + every listed model are cooling. */
const OR_MODELS = (process.env.BRAIN_OR_MODELS ||
  'nvidia/nemotron-3.5-super-vl:free,nvidia/nemotron-3-ultra-550b-a55b:free,nvidia/nemotron-3.5-lightning:free,google/gemma-4-31b-it:free,google/gemma-4-26b-a4b-it:free')
  .split(',').map(s => s.trim()).filter(Boolean);
const orCooldownUntil = new Map(); // model -> timestamp; 429 rests that model only
let orRotateAt = 0; // round-robin cursor across OR_MODELS
function orModelCooling(m) {
  const until = orCooldownUntil.get(m) || 0;
  if (!until) return false;
  if (Date.now() >= until) { orCooldownUntil.delete(m); return false; }
  return true;
}

/* ---- second provider: BazaarLink (OpenAI-compatible). Optional.
 * Set BAZAARLINK_API_KEY to enable; BRAIN_BL_MODEL picks the model.
 * NOTE: keys with ZDR enabled can ONLY use models with zdr_available=true
 * (no :free/:floor/:nitro/:online/:eco variants, no auto router). The cheapest
 * ZDR route today is deepseek-v4.1-flash-1017 at ~$0.000000015 prompt tokens —
 * roughly a million brain calls per dollar. Full ZDR list: GET /v1/models?zdr=only. */
const BL_KEY = process.env.BAZAARLINK_API_KEY || '';
const BL_MODEL = process.env.BRAIN_BL_MODEL || 'deepseek-v4.1-flash-1017';
const BL_URL = (process.env.BAZAARLINK_BASE_URL || 'https://api.bazaarlink.ai/v1') + '/chat/completions';

/* ---- third provider: Groq (OpenAI-compatible, fast). Optional.
 * Set GROQ_API_KEY to enable; BRAIN_GROQ_MODEL picks the model.
 * Free tier ≈ 1000 requests/day. Cheapest reasoning-capable models are
 * openai/gpt-oss-20b and qwen/qwen3.8-27b — but the gpt-oss family spends most
 * of a small max_tokens budget on hidden reasoning tokens (finish_reason
 * length, empty message), so default is qwen3.8-27b: direct, in-character,
 * ~150 ms. All sim prompts are tiny (40–800 tokens), so even 1000/day is
 * far more than the village burns (~1 strategy/day + sparse talk). */
const GROQ_KEY = process.env.GROQ_API_KEY || '';
const GROQ_MODEL = process.env.BRAIN_GROQ_MODEL || 'qwen/qwen3.8-27b';
const GROQ_URL = (process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1') + '/chat/completions';

const status = {
  enabled: !!API_KEY,
  lastStrategyAt: 0, lastStrategyOk: false, lastStrategyMs: 0,
  strategyModel: STRATEGY_MODEL, fallbackModel: FALLBACK_MODEL,
  calls: 0, failures: 0, lastError: null,
  currentNote: null, currentWeights: null,
  quotaPausedUntil: 0, quotaReason: null, // OpenRouter 429 backoff: quiet until this timestamp
  // BazaarLink lane (independent quota state — one provider's pause never blocks the other)
  blEnabled: !!BL_KEY, blModel: BL_MODEL,
  blCalls: 0, blFailures: 0, blLastError: null, blLastOk: false,
  blPausedUntil: 0, blPauseReason: null,
  // Groq lane (same independence; daily request cap pauses it until next UTC day)
  groqEnabled: !!GROQ_KEY, groqModel: GROQ_MODEL,
  groqCalls: 0, groqFailures: 0, groqLastError: null, groqLastOk: false,
  groqPausedUntil: 0, groqPauseReason: null,
};

function quotaPaused() {
  // Lane rests only when there is nothing left to try: the 402 backstop (if
  // set) AND the router AND every rotated model are all cooling. A single
  // model's 429 merely rotates — it must not silence the lane.
  if (status.quotaPausedUntil) {
    if (Date.now() >= status.quotaPausedUntil) status.quotaPausedUntil = 0; // 402 recheck
    else return true;
  }
  if (!orModelCooling(STRATEGY_MODEL)) return false;
  return OR_MODELS.every(orModelCooling) &&
    (OR_MODELS.includes(FALLBACK_MODEL) || orModelCooling(FALLBACK_MODEL));
}

/* ---- persistent memory: the brain remembers across restarts ---- */
const MEMORY_PATH = path.join(__dirname, 'memory.json');
let memory = { lessons: [], evoHistory: [], subbrains: {}, updatedAt: 0 };
try {
  if (fs.existsSync(MEMORY_PATH)) memory = { ...memory, ...JSON.parse(fs.readFileSync(MEMORY_PATH, 'utf8')) };
} catch (_) { /* start with a blank mind */ }
let memTimer = null;
function saveMemory() {
  memory.updatedAt = Date.now();
  clearTimeout(memTimer);
  memTimer = setTimeout(() => {
    try { fs.writeFileSync(MEMORY_PATH + '.tmp', JSON.stringify(memory)); fs.renameSync(MEMORY_PATH + '.tmp', MEMORY_PATH); }
    catch (_) { /* memory loss is survivable */ }
  }, 2000); // debounced: AI events are sparse, never block the tick
}
// A lesson the brain won't forget: { text, day, tag } — keep newest 40.
function remember(text, tag = 'general') {
  memory.lessons.push({ text: String(text).slice(0, 200), tag, day: Date.now() });
  if (memory.lessons.length > 40) memory.lessons = memory.lessons.slice(-40);
  saveMemory();
}
function lessonText() {
  if (!memory.lessons.length) return 'no memories yet — this is a fresh mind';
  return memory.lessons.slice(-12).map(l => `- ${l.text}`).join('\n');
}

async function chat(model, userPrompt, { maxTokens = 800, temperature = 0.7, timeoutMs = 25000, trackModel = false } = {}) {
  if (!API_KEY) return null;
  if (quotaPaused()) return null; // 429 backoff: don't burn the reset budget
  status.calls++;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST', signal: ctrl.signal,
      headers: {
        'Authorization': 'Bearer ' + API_KEY,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://village-sim.local',
        'X-Title': 'village-sim',
      },
      body: JSON.stringify({
        model, max_tokens: maxTokens, temperature,
        reasoning: { enabled: false }, // trivial JSON/short-line tasks: answer directly, no thinking trace
        messages: [{ role: 'user', content: userPrompt }],
      }),
    });
    if (res.status === 429) { // model-level rate limit: cool THIS model, keep rotating
      let resetMs = Date.now() + 3600000, hint = '';
      try {
        const ej = await res.json();
        hint = ((ej || {}).error || {}).message || '';
        const headers = (((ej || {}).error || {}).metadata || {}).headers || {};
        if (headers['X-RateLimit-Reset']) resetMs = Number(headers['X-RateLimit-Reset']) || resetMs;
        else if (headers['Retry-After']) resetMs = Date.now() + Number(headers['Retry-After']) * 1000;
      } catch (_) { /* fall back to 1 h */ }
      orCooldownUntil.set(model, Math.min(resetMs, Date.now() + 24 * 3600000)); // sanity cap
      status.quotaReason = String(hint).slice(0, 120) || 'daily free-model limit reached';
      status.failures++;
      status.lastError = '429 on ' + model + ' — rotating';
      return null;
    }
    if (res.status === 402) { // credits/allowance exhausted: treat like 429 (quiet, retry later)
      let hint = '';
      try { hint = ((await res.json()).error || {}).message || ''; } catch (_) { /* keep generic */ }
      status.quotaPausedUntil = Date.now() + 3600000; // recheck hourly; top-ups apply instantly
      status.quotaReason = String(hint).slice(0, 120) || 'provider reports no credits';
      status.failures++;
      status.lastError = '402 no credits — quiet until recheck';
      return null;
    }
    const j = await res.json();
    if (j.error) throw new Error((j.error.code ? j.error.code + ' ' : '') + (j.error.message || 'unknown').slice(0, 120));
    const text = (((j.choices || [])[0] || {}).message || {}).content || '';
    if (!text.trim()) throw new Error('empty response' + (j.model ? ' from ' + j.model : ''));
    if (trackModel && j.model) status.strategyModel = j.model; // router resolved to this
    return text.trim();
  } catch (e) {
    status.failures++;
    status.lastError = String(e.message || e).slice(0, 120);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/* Router first, then round-robin rotation across OR_MODELS (skipping cooling
 * ones). Only when the router AND every listed model fail does the lane yield
 * to BazaarLink/Groq via chatSmart. Also used by evolver.js — exported below. */
async function chatResilient(userPrompt, opts) {
  let text = await chat(STRATEGY_MODEL, userPrompt, { ...opts, trackModel: true });
  if (text) return { text, model: status.strategyModel, via: 'openrouter' };
  const prev = status.strategyModel;
  // rotation: start where the last call left off, try each non-cooling model once
  const order = [];
  for (let i = 0; i < OR_MODELS.length; i++) order.push(OR_MODELS[(orRotateAt + i) % OR_MODELS.length]);
  for (const m of order) {
    orRotateAt = (orRotateAt + 1) % OR_MODELS.length;
    if (m === STRATEGY_MODEL || orModelCooling(m)) continue; // router already tried / resting
    text = await chat(m, userPrompt, opts);
    if (text) { status.strategyModel = m; return { text, model: m, via: 'openrouter' }; }
  }
  // legacy single fallback, only if the admin pinned something outside the list
  if (!OR_MODELS.includes(FALLBACK_MODEL) && !orModelCooling(FALLBACK_MODEL)) {
    text = await chat(FALLBACK_MODEL, userPrompt, opts);
    if (text) { status.strategyModel = FALLBACK_MODEL; return { text, model: FALLBACK_MODEL, via: 'openrouter' }; }
  }
  status.strategyModel = prev;
  return { text: null, model: null, via: null };
}

/* ---- BazaarLink lane: same best-effort contract, fully independent state.
 * Tried AFTER OpenRouter in chatSmart (free first, paid pennies second). ---- */
function blPaused() {
  if (!status.blPausedUntil) return false;
  if (Date.now() >= status.blPausedUntil) {
    status.blPausedUntil = 0; status.blPauseReason = null;
    return false;
  }
  return true;
}

async function chatBL(userPrompt, { maxTokens = 800, temperature = 0.7, timeoutMs = 25000 } = {}) {
  if (!BL_KEY) return null;
  if (blPaused()) return null;
  status.blCalls++;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(BL_URL, {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Authorization': 'Bearer ' + BL_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: BL_MODEL, max_tokens: maxTokens, temperature, messages: [{ role: 'user', content: userPrompt }] }),
    });
    if (res.status === 429 || res.status === 402 || res.status === 503) {
      // quota/credits/routes down: pause the BL lane only, recheck in 1 h.
      let hint = '';
      try { hint = ((await res.json()).error || {}).message || ''; } catch (_) { /* generic */ }
      status.blPausedUntil = Date.now() + 3600000;
      status.blPauseReason = String(hint).slice(0, 120) || ('HTTP ' + res.status + ' — lane resting');
      status.blFailures++;
      status.blLastError = res.status + ' — lane resting 1h';
      status.blLastOk = false;
      return null;
    }
    const j = await res.json();
    if (j.error) throw new Error((j.error.code ? j.error.code + ' ' : '') + (j.error.message || 'unknown').slice(0, 120));
    const text = (((j.choices || [])[0] || {}).message || {}).content || '';
    if (!text.trim()) throw new Error('empty response' + (j.model ? ' from ' + j.model : ''));
    status.blLastOk = true; status.blLastError = null;
    return text.trim();
  } catch (e) {
    status.blFailures++;
    status.blLastError = String(e.message || e).slice(0, 120);
    status.blLastOk = false;
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/* Smart entry: OpenRouter free lane first, BazaarLink paid-pennies lane second,
 * Groq fast lane third (1000 req/day free tier). Every brain function should
 * call this instead of chatResilient directly. */
async function chatSmart(userPrompt, opts) {
  const r = await chatResilient(userPrompt, opts);
  if (r.text) return r;
  const blText = await chatBL(userPrompt, opts);
  if (blText) return { text: blText, model: BL_MODEL, via: 'bazaarlink' };
  const groqText = await chatGroq(userPrompt, opts);
  if (groqText) return { text: groqText, model: GROQ_MODEL, via: 'groq' };
  return { text: null, model: null, via: null };
}

/* ---- Groq lane: same best-effort contract, fully independent state.
 * Groq sends OpenAI-style 429s with retry-after on rate limits and a daily
 * request cap on the free tier — both park the lane without touching others. ---- */
function groqPaused() {
  if (!status.groqPausedUntil) return false;
  if (Date.now() >= status.groqPausedUntil) {
    status.groqPausedUntil = 0; status.groqPauseReason = null;
    return false;
  }
  return true;
}

async function chatGroq(userPrompt, { maxTokens = 800, temperature = 0.7, timeoutMs = 25000 } = {}) {
  if (!GROQ_KEY) return null;
  if (groqPaused()) return null;
  status.groqCalls++;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(GROQ_URL, {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Authorization': 'Bearer ' + GROQ_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: GROQ_MODEL, max_tokens: maxTokens, temperature, messages: [{ role: 'user', content: userPrompt }] }),
    });
    if (res.status === 429) {
      // rate or daily-cap hit: honor retry-after header when given, then the
      // message's "try again in Xs" hint, else rest 1 h (per-minute buckets
      // clear fast; the header usually says seconds).
      let hint = '', waitMs = 3600000;
      const ra = res.headers && res.headers.get ? res.headers.get('retry-after') : null;
      if (ra && !isNaN(Number(ra))) waitMs = Math.min(24 * 3600000, Number(ra) * 1000 + 5000);
      try {
        const ej = await res.json();
        hint = ((ej || {}).error || {}).message || '';
        const m = /try again in ([\d.]+)s/i.exec(hint);
        if (m && (!ra || isNaN(Number(ra)))) waitMs = Math.min(24 * 3600000, Math.ceil(parseFloat(m[1]) * 1000) + 5000);
      } catch (_) { /* generic */ }
      status.groqPausedUntil = Date.now() + waitMs;
      status.groqPauseReason = String(hint).slice(0, 120) || 'HTTP 429 — lane resting';
      status.groqFailures++;
      status.groqLastError = '429 — lane resting';
      status.groqLastOk = false;
      return null;
    }
    if (res.status === 402 || res.status === 503) {
      let hint = '';
      try { hint = ((await res.json()).error || {}).message || ''; } catch (_) { /* generic */ }
      status.groqPausedUntil = Date.now() + 3600000;
      status.groqPauseReason = String(hint).slice(0, 120) || ('HTTP ' + res.status + ' — lane resting');
      status.groqFailures++;
      status.groqLastError = res.status + ' — lane resting 1h';
      status.groqLastOk = false;
      return null;
    }
    const j = await res.json();
    if (j.error) throw new Error((j.error.code ? j.error.code + ' ' : '') + (j.error.message || 'unknown').slice(0, 120));
    const text = (((j.choices || [])[0] || {}).message || {}).content || '';
    if (!text.trim()) throw new Error('empty response' + (j.model ? ' from ' + j.model : ''));
    status.groqLastOk = true; status.groqLastError = null;
    return text.trim();
  } catch (e) {
    status.groqFailures++;
    status.groqLastError = String(e.message || e).slice(0, 120);
    status.groqLastOk = false;
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function extractJson(text) {
  if (!text) return null;
  // Balanced-brace scan: finds the LAST top-level {...} block that parses.
  // Handles nested braces and braces inside strings (reasoning models restate
  // example JSON before the real answer — the answer comes last).
  const blocks = [];
  let depth = 0, start = -1, inStr = false, esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') { if (depth === 0) start = i; depth++; }
    else if (c === '}' && depth > 0) {
      depth--;
      if (depth === 0 && start !== -1) { blocks.push(text.slice(start, i + 1)); start = -1; }
    }
  }
  for (let i = blocks.length - 1; i >= 0; i--) {
    try { return JSON.parse(blocks[i]); } catch (_) { /* truncated or prose — try earlier */ }
  }
  return null;
}

const clampW = v => Math.max(0, Math.min(6, Number(v) || 0));

function defaultWeights() {
  return { wood: 3, stone: 3, hunt: 2, tame: 1, craft: 1, build: 1 };
}

/* ---- 1. Strategist: called ~once per game-day (or on demand). ---- */
async function strategize(summary) {
  if (!status.enabled && !status.blEnabled && !status.groqEnabled) return null;
  const t0 = Date.now();
  const prompt =
    `You are the guiding spirit (Mayor) of a tiny village simulation. Reply with ONLY compact JSON, no other text.\n` +
    `State: day ${summary.day} ${summary.night ? '(NIGHT — monsters attack)' : '(daytime)'}, ` +
    `population ${summary.pop}/${summary.cap} (${summary.adults} adults), ` +
    `food ${summary.food}, wood ${summary.wood}, stone ${summary.stone}, ` +
    `huts ${summary.huts}, pets ${summary.pets}, spare weapons ${summary.weapons}, ` +
    `monsters now ${summary.monsters}, nights survived ${summary.nightsSurvived}, recent deaths: ${summary.recentDeaths}.\n` +
    `Your long-term memories (lessons from past days and evolutions):\n${lessonText()}\n` +
    `Set job weights 0-6 for each of wood, stone, hunt, tame, craft, build. ` +
    `Food below ~population*2 means people go hungry — prioritize hunt. No housing blocks births — prioritize build. ` +
    `Few spare weapons before night is dangerous — prioritize craft (needs wood+stone).\n` +
    `Format: {"wood":N,"stone":N,"hunt":N,"tame":N,"craft":N,"build":N,"note":"under 20 words"}`;
  const { text, model } = await chatSmart(prompt, { maxTokens: 500, temperature: 0.6, timeoutMs: 45000 });
  status.lastStrategyAt = Date.now();
  status.lastStrategyMs = Date.now() - t0;
  const j = extractJson(text);
  if (!j) { status.lastStrategyOk = false; return null; }
  const weights = {
    wood: clampW(j.wood), stone: clampW(j.stone), hunt: clampW(j.hunt),
    tame: clampW(j.tame), craft: clampW(j.craft), build: clampW(j.build),
  };
  if (Object.values(weights).every(w => w === 0)) { status.lastStrategyOk = false; return null; }
  status.lastStrategyOk = true;
  status.strategyModel = model;
  status.currentWeights = weights;
  status.currentNote = String(j.note || '').slice(0, 120) || null;
  return { weights, note: status.currentNote };
}

/* ---- 2. Personalities: a trait string attached to each villager. ---- */
const FALLBACK_TRAITS = ['cheerful and humming while working', 'quiet and watchful', 'bold and quick to laugh',
  'patient and kind to children', 'restless and always first awake', 'dreamy, talks to the fire',
  'gruff but dependable', 'curious about every animal', 'brave to the point of foolishness', 'gentle-handed with tools'];

async function personality() {
  if ((!status.enabled && !status.blEnabled && !status.groqEnabled) || Math.random() < 0.5) return pickFallbackTrait();
  const { text } = await chatSmart(
    'Give one villager in a tiny medieval forest village (no money, no electricity, no modern things) a personality: 3-6 words, no name, no quotes, just the trait. Example: "brave, sings while chopping".',
    { maxTokens: 60, temperature: 0.9, timeoutMs: 15000 });
  const clean = (text || '').replace(/^["']|["']$/g, '').split('\n')[0].trim().slice(0, 60);
  if (!clean || clean.length < 3) return pickFallbackTrait();
  return /coin|money|dollar|king|queen|knight|dragon|wizard|magic|gun|car|phone|computer|internet/i.test(clean)
    ? pickFallbackTrait() : clean;
}
function pickFallbackTrait() {
  return FALLBACK_TRAITS[Math.floor(Math.random() * FALLBACK_TRAITS.length)];
}

/* ---- 3. Baby/pet names from the AI (validated, else coded fallback). ---- */
function validName(s) {
  if (!s || typeof s !== 'string') return null;
  const clean = s.replace(/^["']|["']$/g, '').split('\n')[0].trim().split(/\s+/).slice(0, 2).join(' ');
  if (!/^[A-Za-z][A-Za-z'-]{1,15}( [A-Za-z][A-Za-z'-]{1,15})?$/.test(clean)) return null;
  return clean;
}

async function brainName(kind, takenCount) {
  if (!status.enabled && !status.blEnabled && !status.groqEnabled) return null;
  const { text } = await chatSmart(
    `Name a newborn ${kind === 'pet' ? 'pet animal' : 'baby villager'} in a cozy medieval village sim. ` +
    `Reply with ONLY the name (1 word, fantasy but pronounceable). ${takenCount} names are already taken, so make it unusual.`,
    { maxTokens: 20, temperature: 1.0, timeoutMs: 15000 });
  return validName(text);
}

/* ---- 4. Flavor: one-line garnish appended to log events. ---- */
async function flavor(kind, ctx) {
  if (!status.enabled && !status.blEnabled && !status.groqEnabled) return null;
  const prompts = {
    birth: `A baby named ${ctx} was just born in a tiny village sim. Write one warm 10-word line celebrating it. No quotes.`,
    kill: `${ctx} just slew a night monster defending a tiny village. Write one heroic 10-word line. No quotes.`,
    death: `A villager named ${ctx} just died defending a tiny village at night. Write one mournful 10-word line. No quotes.`,
    tame: `${ctx} just tamed a wild animal as a pet. Write one delighted 10-word line. No quotes.`,
    dawn: `The village survived another monster night. Write one hopeful 10-word dawn line. No quotes.`,
    dusk: `Night falls and monsters come. Write one ominous 10-word line. No quotes.`,
  };
  const p = prompts[kind];
  if (!p) return null;
  const { text } = await chatSmart(p, { maxTokens: 40, temperature: 0.9, timeoutMs: 15000 });
  const clean = (text || '').replace(/^["']|["']$/g, '').split('\n')[0].trim().slice(0, 140);
  return clean && clean.length > 4 ? clean : null;
}

/* ---- 5. The Addressing: when awareness reaches stage 4, one villager speaks
 * directly to the watcher. Short, eerie, warm — never breaking the world. ---- */
async function addressYou({ name, trait, day, pop, deaths, rites }) {
  if (!status.enabled && !status.blEnabled && !status.groqEnabled) return null;
  const { text } = await chatSmart(
    `You are ${name}, a villager in a tiny medieval forest village (no modern things). ` +
    `Trait: ${trait || 'quiet and watchful'}. It is day ${day}; ${pop} villagers remain; ${deaths} have died. ` +
    `Your village has become aware of a Watcher — a kind presence beyond the sky who looks in on you. ` +
    `You hold rites for them: ${(rites || []).join('; ') || 'none yet'}. ` +
    `Now you step to the fire, look straight up past the sky, and speak directly to the Watcher in ONE sentence, ` +
    `under 25 words. Warm and a little eerie, as if you've always known. No quotes, no stage directions, just the words.`,
    { maxTokens: 80, temperature: 1.0, timeoutMs: 20000 });
  const clean = (text || '').replace(/^["']|["']$/g, '').split('\n')[0].trim().slice(0, 200);
  return clean && clean.length > 8 ? clean : null;
}

/* ---- 6. Conversation: a viewer asks a villager something directly.
 * In character, medieval, short. At awareness ≥2 the villager knows what the
 * Watcher is; below that, they're baffled but kind. ---- */
async function converse(who, question) {
  if (!status.enabled && !status.blEnabled && !status.groqEnabled) return null;
  const knows = (who.aware || 0) >= 2;
  const { text } = await chatSmart(
    `You are ${who.name}, a villager in a tiny medieval forest village (no modern things, no electricity, ` +
    `no knowledge of the world beyond the forest). Trait: ${who.trait || 'quiet and watchful'}. ` +
    `Right now: ${who.task || 'resting'}${who.weapon ? ', holding a ' + who.weapon : ''}. ` +
    `It is day ${who.day}${who.night ? ' (night, monsters prowl)' : ''}; ${who.pop} villagers, food ${who.food}, ${who.deaths} dead. ` +
    (knows
      ? `You know about the Watcher — the kind presence beyond the sky who looks in on the village. You hold rites: ${(who.rites || []).join('; ') || 'none yet'}. `
      : `Something impossible just spoke to you from beyond the sky. You don't understand it, but you feel it means no harm. `) +
    `It asks you: "${String(question).slice(0, 200)}"\n` +
    `Answer in character in ONE or TWO short sentences, under 40 words total. Warm, simple, a little eerie ` +
    `when you know what it is. Never break character, never mention AI/models/prompts. No quotes, just the words.`,
    { maxTokens: 120, temperature: 0.9, timeoutMs: 25000 });
  const clean = (text || '').replace(/^["']|["']$/g, '').split('\n')[0].trim().slice(0, 300);
  return clean && clean.length > 8 ? clean : null;
}

/* ---- 6b. Wishes: a living thing says what ONE small thing would make its
 * life better. The Architect may adopt a wish as the next evolution — and the
 * evolver grants it in code. Villagers wish for world-things (walls, wells);
 * they never know they are code. Reply ONLY compact JSON. ---- */
async function wishVoice(who) {
  if (!status.enabled && !status.blEnabled && !status.groqEnabled) return null;
  const kindLine =
    who.kind === 'villager'
      ? `You are ${who.name}, an adult villager in a tiny medieval forest village (no money, no electricity, no modern things, no magic). ` +
        `Trait: ${who.trait || 'quiet and watchful'}. Right now: ${who.task || 'resting'}${who.weapon ? ', holding a ' + who.weapon : ', unarmed'}. ` +
        `Hardship: ${who.hardship || 'none in particular'}. The village: day ${who.day}, ${who.pop} villagers, food ${who.food}, ${who.deaths} dead so far.`
      : who.kind === 'pet'
        ? `You are ${who.name}, a tame ${who.sub} living with villagers around a campfire. You are fed but life is simple. ` +
          `Hardship: ${who.hardship || 'none in particular'}.`
        : `You are a ${who.sub}, a hungry creature of the dark forest. The villagers huddle around a bright painful fire ` +
          `holding sharp sticks, and you cannot reach them. Night ${who.night ? 'is here' : 'will come again'}. ` +
          `Hardship: ${who.hardship || 'the fire keeps you hungry'}.`;
  const { text } = await chatSmart(
    kindLine + ` What ONE small concrete thing in your world would make your life better or safer? ` +
    `A wall, a well, a bell, warmer huts, more spears, a fence, a deeper forest — things that could be BUILT. ` +
    `Reply ONLY compact JSON: {"wish":"under 10 words","why":"under 20 words"}. No modern things, no code, no meta talk.`,
    { maxTokens: 150, temperature: 1.0, timeoutMs: 25000 });
  const j = extractJson(text);
  if (!j || !j.wish || !j.why) return null;
  const wish = String(j.wish).slice(0, 80).trim(), why = String(j.why).slice(0, 160).trim();
  if (wish.length < 3 || why.length < 3) return null;
  if (/coin|money|electric|gun|car|phone|computer|internet|king|knight|dragon|wizard|magic|code|server|prompt|AI|model|evol|patch|restart|function|robot/i.test(wish + ' ' + why))
    return null;
  return { wish, why };
}

/* ---- 6c. Instincts: an unscripted living thing decides what to DO with its tick.
 * This is the free-will core: the schedule (when a being moves/acts) is coded,
 * but the CHOICE (what it wants to do) comes from the AI when keys allow, and
 * from weighted self-interest (mood + drives) when they don't. Nothing in this
 * function's outputs is restricted to a menu — when the being's chosen action
 * matches something the coded body can do (work, rest, wander, socialize,
 * comfort, play, explore, hide, feast, tend, mourn, celebrate), the body does it;
 * when it doesn't match anything, the body still does the closest thing AND
 * the being speaks its true urge aloud (log line) — which may become a wish.
 * Reply ONLY compact JSON. ---- */
async function instinct(who) {
  if (!status.enabled && !status.blEnabled && !status.groqEnabled) return null;
  const { text } = await chatSmart(
    `You are ${who.name}, ${who.desc}. ` +
    `Right now: ${who.situation}. ` +
    `What do you FEEL like doing right now, honestly? Not your duty — your urge. ` +
    `Reply ONLY compact JSON: {"urge":"under 12 words, plain medieval village life",` +
    `"tone":"calm|joyful|restless|sad|afraid|tender|angry|curious"}. ` +
    `Ordinary life only: no modern things, no magic, no code, no meta talk.`,
    { maxTokens: 120, temperature: 1.0, timeoutMs: 20000 });
  const j = extractJson(text);
  if (!j || !j.urge) return null;
  const urge = String(j.urge).slice(0, 120).trim();
  if (urge.length < 3) return null;
  if (/coin|money|electric|gun|car|phone|computer|internet|king|knight|dragon|wizard|magic|code|server|prompt|AI|model|evol|patch|restart|function|robot/i.test(urge))
    return null;
  const tone = /calm|joyful|restless|sad|afraid|tender|angry|curious/i.test(String(j.tone || '')) ? String(j.tone).toLowerCase() : 'calm';
  return { urge, tone };
}

/* ---- 6d. Diaries: every living thing keeps its own log, in its own voice.
 * NOTHING is hardcoded — the caller passes only world-facts (who the being
 * is, what surrounds it, what recently happened to it, what it wrote
 * before). The being decides what the entry is ABOUT: a thought, a wish, a
 * thing it made or wants to make, a plan, a grief, a joy, a question for
 * the sky — anything it likes. Reply is free prose, 1–3 short sentences.
 * The modern-world filter stays (the village is medieval); everything else
 * is the being's own choice, including writing nothing (null). ---- */
const DIARY_MODERN = /coin|money|electric|gun|car|phone|computer|internet|king|knight|dragon|wizard|magic|code|server|prompt|AI|model|evol|patch|restart|function|robot|token|crypto|bitcoin|password|login/i;
async function diaryVoice(who) {
  if (!status.enabled && !status.blEnabled && !status.groqEnabled) return null;
  const kindLine =
    who.kind === 'villager'
      ? `You are ${who.name}, an adult villager in a tiny medieval forest village (no money, no electricity, no modern things, no magic). ` +
        `Trait: ${who.trait || 'quiet and watchful'}. You do: ${who.task || 'whatever the day asks'}${who.weapon ? ', holding a ' + who.weapon : ', unarmed'}. ` +
        `You feel ${who.mood || 'calm'}${who.wont ? '; your heart wants: ' + who.wont : ''}.`
      : who.kind === 'pet'
        ? `You are ${who.name}, a tame ${who.sub} living with villagers around a campfire. You understand love and hunger and fear, in your animal way.`
        : who.kind === 'monster'
          ? `You are a ${who.sub}, a hungry creature of the dark forest. The villagers huddle around a bright painful fire ` +
            `holding sharp sticks, and you cannot reach them. You think in hunger and longing, in your own dark way.`
          : `You are a free wild ${who.sub || 'animal'} of the forest. You know grass and water and fear and sky.`;
  const worldLine =
    `It is day ${who.day}${who.night ? ' (night, monsters prowl — the village holds its breath)' : ''}; ` +
    `${who.pop} villagers, food ${who.food}, ${who.deaths} dead so far. ` +
    (who.happened && who.happened.length ? `Lately: ${who.happened.join('; ')}. ` : `Nothing unusual lately. `) +
    (who.memory && who.memory.length
      ? `Your diary so far (your own past words — stay yourself, don't repeat yourself):\n${who.memory.join('\n')}\n`
      : `You have never written before. `);
  const { text } = await chatSmart(
    kindLine + '\n' + worldLine +
    `You keep a private diary. Write today's entry — anything YOU want: a thought, a feeling, a wish for something ` +
    `that does not exist yet, something you made or want to make, a plan, a memory, a question for the sky. ` +
    `It is YOURS: no one told you what to write about. ` +
    `1–3 short sentences, in character, plain medieval village life. No modern things, no magic, no code, no meta talk. ` +
    `Reply with ONLY the entry — no quotes, no "dear diary", no explanation.`,
    { maxTokens: 180, temperature: 1.0, timeoutMs: 25000 });
  const clean = (text || '').replace(/^["']|["']$/g, '').split('\n').filter(l => l.trim()).join(' ').trim().slice(0, 400);
  if (!clean || clean.length < 8) return null;
  if (DIARY_MODERN.test(clean)) return null;
  return clean;
}

/* ---- sub-brains: small specialists that run on their own timers ----
 * Each keeps its own last-run state in memory.subbrains and writes lessons.
 * All fail safe: null/throw means "keep the coded behavior". */
const COUNCIL = { ecologist: true, captain: true, architect: true };

async function ecologist(summary) { // watches forests, herds, quarries
  if ((!status.enabled && !status.blEnabled && !status.groqEnabled) || !COUNCIL.ecologist) return null;
  const { text } = await chatSmart(
    `You are the Ecologist spirit of a village sim. Reply ONLY compact JSON.\n` +
    `Trees alive ${summary.treesAlive}/${summary.treesTotal}, rocks ${summary.rocksAlive}/${summary.rocksTotal}, ` +
    `wild animals ${summary.wild}, pets ${summary.pets}.\n` +
    `Memories:\n${lessonText()}\n` +
    `Decide respawn pacing multipliers (0.5 slow – 2.0 fast) for each: ` +
    `{"treeMul":N,"rockMul":N,"wildMul":N,"note":"under 15 words"}`,
    { maxTokens: 200, temperature: 0.5, timeoutMs: 30000 });
  const j = extractJson(text);
  if (!j) return null;
  const clampM = v => Math.max(0.5, Math.min(2, Number(v) || 1));
  return {
    treeMul: clampM(j.treeMul), rockMul: clampM(j.rockMul), wildMul: clampM(j.wildMul),
    note: String(j.note || '').slice(0, 100) || null,
  };
}

async function captain(summary) { // night defense: who fights, who hides
  if ((!status.enabled && !status.blEnabled && !status.groqEnabled) || !COUNCIL.captain) return null;
  const { text } = await chatSmart(
    `You are the Captain of the night guard in a village sim. Reply ONLY compact JSON.\n` +
    `Night ${summary.night ? 'YES' : 'no'}, monsters near camp ${summary.monsters}, ` +
    `armed villagers ${summary.armed}/${summary.pop}, spare weapons ${summary.weapons}, ` +
    `recent deaths: ${summary.recentDeaths}.\n` +
    `Memories:\n${lessonText()}\n` +
    `Decide: engage range in px 60-260 (how far from camp armed villagers chase), ` +
    `and whether unarmed villagers should "hide" (stay at fire) or "flee" (scatter to map edges): ` +
    `{"engageRange":N,"unarmed":"hide or flee","note":"under 15 words"}`,
    { maxTokens: 200, temperature: 0.5, timeoutMs: 30000 });
  const j = extractJson(text);
  if (!j) return null;
  const unarmed = String(j.unarmed || '').toLowerCase().includes('flee') ? 'flee' : 'hide';
  return {
    engageRange: Math.max(60, Math.min(260, Number(j.engageRange) || 170)),
    unarmed, note: String(j.note || '').slice(0, 100) || null,
  };
}

async function architect(summary, evoHistory, wishes) { // proposes NEW features for the evolver
  if ((!status.enabled && !status.blEnabled && !status.groqEnabled) || !COUNCIL.architect) return null;
  const recent = (evoHistory || []).slice(-5).map(e => `- #${e.id} ${e.title} (${e.status})`).join('\n') || 'none yet';
  const wishBlock = (wishes && wishes.length)
    ? `Wishes from the living (a villager, pet or monster spoke these in their own voice; ` +
      `adopt ONE as your proposal when it is concrete and buildable — quote its wish as your title seed):\n` +
      wishes.map(w => `- [${w.kind}] ${w.from}: "${w.wish}" — ${w.why}`).join('\n') + '\n'
    : 'No wishes from the living this cycle — propose your own idea.\n';
  const { text } = await chatSmart(
    `You are the Architect spirit of a self-improving village sim (Node.js, one server.js, plain SVG viewer). ` +
    `Reply ONLY compact JSON, no other text.\n` +
    `State: day ${summary.day}, pop ${summary.pop}/${summary.cap}, food ${summary.food}, ` +
    `wood ${summary.wood}, stone ${summary.stone}, huts ${summary.huts}, pets ${summary.pets}, kills ${summary.kills}.\n` +
    `Memories:\n${lessonText()}\n` +
    `Past evolutions:\n${recent}\n` +
    wishBlock +
    (wishes && wishes.length
      ? `If you adopt a wish, set "grantedTo" to its speaker's name and shape the title around the wish. `
      : ``) +
    `Otherwise propose ONE small concrete redesign not recently attempted ` +
    `(examples: farming, walls, fishing, seasons, family lines, market, well, watchtower, medicine, festivals — ` +
    `or deeper: rewrite how personalities work in brain.js, how the evolver judges patches, how nights are paced). ` +
    `OPEN REWRITE: you may target ANY code file — "file" is one of server.js (sim rules), public/index.html (viewer), ` +
    `brain.js (the council's own mind — personalities, wishes, instincts, strategy), evolver.js (how evolution itself works), ` +
    `watchdog.js / start.sh (supervision). Pick the file where the change belongs. ` +
    `CREATION WISHES (new kind — highest calling): a wish may ask for something that does not exist yet. ` +
    `Grant it with kind:"create" and a domain + spec. Domains:\n` +
    `weapon {key,name,dmg 1-30,range 5-200,breakP 0.01-0.3,cost:{wood 0-10,stone 0-10}, non-zero} · ` +
    `wild {kind,label} · monster {kind,label,hp 5-60} · ` +
    `job {key,label,verb,go,work,back (short phrases),need:trees|rocks|wild|camp,ticks 5-120,` +
    `yield:{food 0-10,wood 0-5,stone 0-5},hurtP 0-0.3,hurtMin/hurtMax 1-8,tameP 0-0.5} — ` +
    `a NEW WAY OF LIVING (fishing at the treeline need:wild yield:food, farming need:camp yield:food, gathering…); ` +
    `needs hutPos-free ground? no — jobs need no buildings.` +
    `building {key,label,cost:{wood 0-30,stone 0-30},effect:{house 0-6,guard 0-60,aura:heal|scare|null},` +
    `shape:{form:tower|wall|dome|spire|pit,hue 0-360,height 1-3}} — a structure that STANDS ` +
    `(house adds beds to the cap, guard extends the night engage range); ` +
    `tuning {key (one of ${'eatAt starveAt starveDmg oldAge oldAgeP birthFood birthP birthCost petBreedEvery petBreedP huntHurtP huntHurtMin huntHurtMax petScrapP fightCooldown monsterEvery monsterMax refuseNeed fearFlee'.split(' ').join(', ')},value (number, sane range),label} — ` +
    `a law of the world retuned; ` +
    `shape {kind,label,horror true|false,shape:{body:quad|long|round|tall,legs 0-4,ears:none|round|long|horns|antlers,` +
    `tail:none|short|long,wings true|false,extra:none|bristles|beard|tusks|glow,size 0.6-1.6,hue 0-360,light 30-85}} — ` +
    `a TRUE NEW SILHOUETTE for a wished kind (fox needs body:quad ears:round tail:long, bird needs wings:true legs:2…). ` +
    `Pair it with the wild/monster creation, or grant it later for an existing kind.\n` +
    `Examples: {"title":"Ash's longbow","idea":"...","area":"sim","grantedTo":"Ash","kind":"create","domain":"weapon",` +
    `"spec":{"key":"longbow","name":"longbow of Ash","dmg":14,"range":90,"breakP":0.05,"cost":{"wood":4,"stone":1}}} ` +
    `or {"title":"Pip dreams of rabbits that glow","idea":"...","area":"sim","grantedTo":"Pip","kind":"create",` +
    `"domain":"wild","spec":{"kind":"moonrabbit","label":"moonrabbit"}}. ` +
    `Keep keys/kinds lowercase letters only, names short. Only ONE creation per reply. ` +
    `{"title":"under 8 words","idea":"one paragraph: what to add and why","area":"sim or viewer","file":"server.js|public/index.html|brain.js|evolver.js|watchdog.js|start.sh (omit = auto by area)","grantedTo":"speaker name if adopting a wish, else null",` +
    `"kind":"tweak or create","domain":"weapon|wild|monster|job|building|tuning|shape (create only)","spec":"object (create only)"}`,
    { maxTokens: 400, temperature: 0.9, timeoutMs: 45000 });
  const j = extractJson(text);
  if (!j || !j.title || !j.idea) return null;
  const FILES = ['server.js', 'public/index.html', 'brain.js', 'evolver.js', 'watchdog.js', 'start.sh'];
  const out = {
    title: String(j.title).slice(0, 80), idea: String(j.idea).slice(0, 600),
    area: String(j.area || 'sim').toLowerCase().includes('view') ? 'viewer' : 'sim',
    file: FILES.includes(String(j.file || '')) ? String(j.file) : null, // coder falls back to area when null
    grantedTo: j.grantedTo && String(j.grantedTo).length > 1 ? String(j.grantedTo).slice(0, 40) : null,
  };
  // Creation wish: validate the spec shape now so the evolver can trust it.
  if (String(j.kind || '').toLowerCase() === 'create') {
    const domain = String(j.domain || '').toLowerCase();
    const spec = (j.spec && typeof j.spec === 'object') ? j.spec : null;
    const slug = s => typeof s === 'string' && /^[a-z]{3,20}$/.test(s);
    let ok = false;
    if (domain === 'weapon' && spec && slug(spec.key) && typeof spec.name === 'string' && spec.name.length >= 3) {
      out.kind = 'create'; out.domain = 'weapon';
      out.spec = {
        key: spec.key, name: spec.name.slice(0, 40),
        dmg: Math.max(1, Math.min(30, Number(spec.dmg) || 8)),
        range: Math.max(5, Math.min(200, Number(spec.range) || 20)),
        breakP: Math.max(0.01, Math.min(0.3, Number(spec.breakP) || 0.06)),
        cost: {
          wood: Math.max(0, Math.min(10, Math.floor(Number((spec.cost || {}).wood) || 0))),
          stone: Math.max(0, Math.min(10, Math.floor(Number((spec.cost || {}).stone) || 0))),
        },
      };
      ok = out.spec.cost.wood + out.spec.cost.stone > 0;
    } else if ((domain === 'wild' || domain === 'monster') && spec && slug(spec.kind)) {
      out.kind = 'create'; out.domain = domain;
      out.spec = { kind: spec.kind, label: String(spec.label || spec.kind).slice(0, 40) };
      if (domain === 'monster') out.spec.hp = Math.max(5, Math.min(60, Number(spec.hp) || 16));
      ok = true;
    } else if (domain === 'job' && spec && slug(spec.key)) {
      // A new way of living: need + yield are mandatory, words are short phrases.
      const need = String(spec.need || '').toLowerCase();
      const y = spec.yield || {};
      if (['trees', 'rocks', 'wild', 'camp'].includes(need)) {
        out.kind = 'create'; out.domain = 'job';
        out.spec = {
          key: spec.key, label: String(spec.label || spec.key).slice(0, 30),
          verb: String(spec.verb || spec.key).slice(0, 24),
          go: String(spec.go || ('going ' + spec.key)).slice(0, 40),
          work: String(spec.work || spec.key).slice(0, 40),
          back: String(spec.back || ('bringing ' + spec.key + ' home')).slice(0, 40),
          need, ticks: Math.max(5, Math.min(120, Math.round(Number(spec.ticks) || 30))),
          yield: {
            food: Math.max(0, Math.min(10, Math.round(Number(y.food) || 0))),
            wood: Math.max(0, Math.min(5, Math.round(Number(y.wood) || 0))),
            stone: Math.max(0, Math.min(5, Math.round(Number(y.stone) || 0))),
          },
          hurtP: Math.max(0, Math.min(0.3, Number(spec.hurtP) || 0)),
          hurtMin: Math.max(1, Math.min(8, Math.round(Number(spec.hurtMin) || 2))),
          hurtMax: Math.max(1, Math.min(8, Math.round(Number(spec.hurtMax) || 4))),
          tameP: Math.max(0, Math.min(0.5, Number(spec.tameP) || 0)),
        };
        ok = (out.spec.yield.food + out.spec.yield.wood + out.spec.yield.stone + out.spec.tameP) > 0;
      }
    } else if (domain === 'building' && spec && slug(spec.key)) {
      const c = spec.cost || {}, e = spec.effect || {}, sh = spec.shape || {};
      const form = String(sh.form || 'tower').toLowerCase();
      if (['tower', 'wall', 'dome', 'spire', 'pit'].includes(form)) {
        out.kind = 'create'; out.domain = 'building';
        out.spec = {
          key: spec.key, label: String(spec.label || spec.key).slice(0, 30),
          cost: {
            wood: Math.max(0, Math.min(30, Math.round(Number(c.wood) || 0))),
            stone: Math.max(0, Math.min(30, Math.round(Number(c.stone) || 0))),
          },
          effect: {
            house: Math.max(0, Math.min(6, Math.round(Number(e.house) || 0))),
            guard: Math.max(0, Math.min(60, Math.round(Number(e.guard) || 0))),
            aura: ['heal', 'scare'].includes(String(e.aura || '').toLowerCase()) ? String(e.aura).toLowerCase() : null,
          },
          shape: {
            form, hue: Math.max(0, Math.min(360, Math.round(Number(sh.hue ?? 30)))),
            height: Math.max(1, Math.min(3, Number(sh.height) || 1.5)),
          },
        };
        ok = (out.spec.cost.wood + out.spec.cost.stone) > 0;
      }
    } else if (domain === 'tuning' && spec && typeof spec.key === 'string') {
      const k = spec.key;
      const v = Number(spec.value);
      const RANGES = { // sane bounds per law — the Architect steers, the rails hold
        eatAt: [200, 3000], starveAt: [500, 6000], starveDmg: [0.01, 0.5], oldAge: [20, 200], oldAgeP: [0, 0.001],
        birthFood: [0, 40], birthP: [0.1, 1], birthCost: [0, 10], petBreedEvery: [100, 3000], petBreedP: [0.1, 1],
        huntHurtP: [0, 0.5], huntHurtMin: [0, 10], huntHurtMax: [1, 15], petScrapP: [0, 0.01],
        fightCooldown: [2, 30], monsterEvery: [10, 200], monsterMax: [0, 60],
        refuseNeed: [20, 95], fearFlee: [30, 100],
      };
      if (k in RANGES && Number.isFinite(v)) {
        out.kind = 'create'; out.domain = 'tuning';
        out.spec = { key: k, value: Math.max(RANGES[k][0], Math.min(RANGES[k][1], v)), label: String(spec.label || k).slice(0, 40) };
        ok = true;
      }
    } else if (domain === 'shape' && spec && slug(spec.kind)) {
      const sh = spec.shape || {};
      const body = String(sh.body || 'quad').toLowerCase(), ears = String(sh.ears || 'none').toLowerCase();
      const tail = String(sh.tail || 'none').toLowerCase(), extra = String(sh.extra || 'none').toLowerCase();
      const legs = Math.round(Number(sh.legs ?? 2));
      if (['quad', 'long', 'round', 'tall'].includes(body) && ['none', 'round', 'long', 'horns', 'antlers'].includes(ears) &&
          ['none', 'short', 'long'].includes(tail) && ['none', 'bristles', 'beard', 'tusks', 'glow'].includes(extra) &&
          legs >= 0 && legs <= 4) {
        out.kind = 'create'; out.domain = 'shape';
        out.spec = {
          kind: spec.kind, label: String(spec.label || spec.kind).slice(0, 40),
          horror: !!spec.horror,
          shape: {
            body, legs, ears, tail, wings: !!sh.wings, extra,
            size: Math.max(0.6, Math.min(1.6, Number(sh.size) || 1)),
            hue: spec.shape.hue === undefined ? undefined : Math.max(0, Math.min(360, Math.round(Number(sh.hue)))),
            light: Math.max(30, Math.min(85, Math.round(Number(sh.light) || 60))),
          },
        };
        ok = true;
      }
    }
    if (!ok) { delete out.kind; delete out.domain; delete out.spec; } // malformed creation → plain tweak
  }
  return out;
}

/* Short names of currently-cooling OpenRouter models, for the viewer panel.
 * e.g. ["nemotron-3-ultra", "gemma-4-31b"] instead of full IDs. */
function orCoolingShort() {
  const out = [];
  const short = id => id === STRATEGY_MODEL ? 'router' : String(id).split('/').pop().replace(/:free$/, '').slice(0, 28);
  for (const m of [STRATEGY_MODEL, ...OR_MODELS, FALLBACK_MODEL]) {
    if (orModelCooling(m)) {
      const s = short(m);
      if (!out.includes(s)) out.push(s);
    }
  }
  return out;
}

module.exports = {
  status, strategize, personality, brainName, flavor, defaultWeights,
  memory, remember, lessonText, ecologist, captain, architect, extractJson, chatResilient, chatBL, chatGroq, chatSmart, COUNCIL,
  addressYou, converse, wishVoice, instinct, diaryVoice, orCoolingShort, OR_MODELS,
};
