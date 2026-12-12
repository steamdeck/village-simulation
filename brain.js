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

/* ---- second provider: BazaarLink (OpenAI-compatible). Optional.
 * Set BAZAARLINK_API_KEY to enable; BRAIN_BL_MODEL picks the model.
 * NOTE: keys with ZDR enabled can ONLY use models with zdr_available=true
 * (no :free/:floor/:nitro/:online/:eco variants, no auto router). The cheapest
 * ZDR route today is deepseek-v4.1-flash-1017 at ~$0.000000015 prompt tokens —
 * roughly a million brain calls per dollar. Full ZDR list: GET /v1/models?zdr=only. */
const BL_KEY = process.env.BAZAARLINK_API_KEY || '';
const BL_MODEL = process.env.BRAIN_BL_MODEL || 'deepseek-v4.1-flash-1017';
const BL_URL = (process.env.BAZAARLINK_BASE_URL || 'https://api.bazaarlink.ai/v1') + '/chat/completions';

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
};

function quotaPaused() {
  if (!status.quotaPausedUntil) return false;
  if (Date.now() >= status.quotaPausedUntil) {
    status.quotaPausedUntil = 0; status.quotaReason = null; // reset hit: try again
    return false;
  }
  return true;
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
    if (res.status === 429) { // quota exhausted: parse the reset, go quiet until then
      let resetMs = Date.now() + 3600000, hint = '';
      try {
        const ej = await res.json();
        hint = ((ej || {}).error || {}).message || '';
        const headers = (((ej || {}).error || {}).metadata || {}).headers || {};
        if (headers['X-RateLimit-Reset']) resetMs = Number(headers['X-RateLimit-Reset']) || resetMs;
        else if (headers['Retry-After']) resetMs = Date.now() + Number(headers['Retry-After']) * 1000;
      } catch (_) { /* fall back to 1 h */ }
      status.quotaPausedUntil = Math.min(resetMs, Date.now() + 24 * 3600000); // sanity cap
      status.quotaReason = String(hint).slice(0, 120) || 'daily free-model limit reached';
      status.failures++;
      status.lastError = '429 quota — quiet until reset';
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

/* Router first, pinned fallback second. Returns raw text or null. Also used
 * by evolver.js — exported below. */
async function chatResilient(userPrompt, opts) {
  let text = await chat(STRATEGY_MODEL, userPrompt, { ...opts, trackModel: true });
  if (text) return { text, model: status.strategyModel, via: 'openrouter' };
  const prev = status.strategyModel;
  text = await chat(FALLBACK_MODEL, userPrompt, opts);
  if (text) { status.strategyModel = FALLBACK_MODEL; return { text, model: FALLBACK_MODEL, via: 'openrouter' }; }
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

/* Smart entry: OpenRouter free lane first, BazaarLink paid-pennies lane second.
 * Every brain function should call this instead of chatResilient directly. */
async function chatSmart(userPrompt, opts) {
  const r = await chatResilient(userPrompt, opts);
  if (r.text) return r;
  const blText = await chatBL(userPrompt, opts);
  if (blText) return { text: blText, model: BL_MODEL, via: 'bazaarlink' };
  return { text: null, model: null, via: null };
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
  if (!status.enabled && !status.blEnabled) return null;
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
  if ((!status.enabled && !status.blEnabled) || Math.random() < 0.5) return pickFallbackTrait();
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
  if (!status.enabled && !status.blEnabled) return null;
  const { text } = await chatSmart(
    `Name a newborn ${kind === 'pet' ? 'pet animal' : 'baby villager'} in a cozy medieval village sim. ` +
    `Reply with ONLY the name (1 word, fantasy but pronounceable). ${takenCount} names are already taken, so make it unusual.`,
    { maxTokens: 20, temperature: 1.0, timeoutMs: 15000 });
  return validName(text);
}

/* ---- 4. Flavor: one-line garnish appended to log events. ---- */
async function flavor(kind, ctx) {
  if (!status.enabled && !status.blEnabled) return null;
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
  if (!status.enabled && !status.blEnabled) return null;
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
  if (!status.enabled && !status.blEnabled) return null;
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

/* ---- sub-brains: small specialists that run on their own timers ----
 * Each keeps its own last-run state in memory.subbrains and writes lessons.
 * All fail safe: null/throw means "keep the coded behavior". */
const COUNCIL = { ecologist: true, captain: true, architect: true };

async function ecologist(summary) { // watches forests, herds, quarries
  if ((!status.enabled && !status.blEnabled) || !COUNCIL.ecologist) return null;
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
  if ((!status.enabled && !status.blEnabled) || !COUNCIL.captain) return null;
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

async function architect(summary, evoHistory) { // proposes NEW features for the evolver
  if ((!status.enabled && !status.blEnabled) || !COUNCIL.architect) return null;
  const recent = (evoHistory || []).slice(-5).map(e => `- #${e.id} ${e.title} (${e.status})`).join('\n') || 'none yet';
  const { text } = await chatSmart(
    `You are the Architect spirit of a self-improving village sim (Node.js, one server.js, plain SVG viewer). ` +
    `Reply ONLY compact JSON, no other text.\n` +
    `State: day ${summary.day}, pop ${summary.pop}/${summary.cap}, food ${summary.food}, ` +
    `wood ${summary.wood}, stone ${summary.stone}, huts ${summary.huts}, pets ${summary.pets}, kills ${summary.kills}.\n` +
    `Memories:\n${lessonText()}\n` +
    `Past evolutions:\n${recent}\n` +
    `Propose ONE small concrete feature or balance tweak not recently attempted ` +
    `(examples: farming, walls, fishing, seasons, family lines, market, well, watchtower, medicine, festivals). ` +
    `{"title":"under 8 words","idea":"one paragraph: what to add and why","area":"sim or viewer"}`,
    { maxTokens: 400, temperature: 0.9, timeoutMs: 45000 });
  const j = extractJson(text);
  if (!j || !j.title || !j.idea) return null;
  return {
    title: String(j.title).slice(0, 80), idea: String(j.idea).slice(0, 600),
    area: String(j.area || 'sim').toLowerCase().includes('view') ? 'viewer' : 'sim',
  };
}

module.exports = {
  status, strategize, personality, brainName, flavor, defaultWeights,
  memory, remember, lessonText, ecologist, captain, architect, extractJson, chatResilient, chatBL, chatSmart, COUNCIL,
  addressYou, converse,
};
