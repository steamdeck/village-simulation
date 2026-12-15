'use strict';
/* Village Simulation server: simulation + HTTP + WebSocket + save/load.
 * Runs the world 24/7 at TPS ticks/sec. Browsers only watch; reloading a
 * page never touches the simulation. No AI, no external API calls. */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const brain = require('./brain'); // AI strategist + souls; fails safe to coded rules
const evolver = require('./evolver'); // self-improvement: propose->test->apply->restart

/* ---------------- tuning knobs ---------------- */
const PORT = process.env.PORT || 3000;
const TPS = 5;                 // ticks per real second
const DAY = 3000;              // ticks per in-game day (600 s = 10 min)
const NIGHT_AT = 0.65;         // night starts at 65% of the day
const POP_CAP = parseInt(process.env.POP_CAP || '200', 10); // absolute ceiling; housing cap() applies below it
const SAVE_PATH = process.env.SMOKE_STATE || path.join(__dirname, 'state.json');
const MAX_CATCHUP = 100000;    // max missed ticks to fast-forward (~5.5 h)
const LOG_KEEP = 500;          // log entries kept in memory / save file
const LOG_SEND = 200;          // entries sent to a newly connected viewer
const DIARY_KEEP = 30;         // diary entries kept per being (oldest fade)
const DIARY_SEND = 6;          // newest entries per writer sent to a viewer
const DIARY_WRITERS_SEND = 12; // how many recent writers ride the snapshot
const MEMORIAL_KEEP = 60;      // diaries of the dead kept in S.memorial (oldest forgotten first)
const MEMORIAL_SEND = 8;       // most recent dead sent to a viewer per snapshot

const W = 800, H = 500;
const HOME = { x: 400, y: 250 };

/* TUNING — every number the world runs on, in ONE place, wishable.
 * The living (and the Architect) may retune these through granted wishes;
 * T() reads with fallback so old saves and half-written wishes stay safe.
 * Physics below (ticks, movement, save/load) stays fixed — these are the laws. */
const BASE_TUNING = {
  eatAt: 1500, starveAt: 3500, starveDmg: 0.05,      // hunger thresholds
  oldAge: 80, oldAgeP: 0.00002,                      // death of age (per tick, scaled)
  birthFood: 10, birthP: 0.6, birthCost: 3,          // birth rules
  petBreedEvery: 500, petBreedP: 0.5, petBreedMax: 12,
  huntHurtP: 0.08, huntHurtMin: 4, huntHurtMax: 8,   // hunting danger
  petScrapP: 0.0002,                                 // pets digging up scraps
  villagerHp: 30, monsterHpMul: 0.7, monsterHpMax: 40,
  fightCooldown: 8, monsterCooldown: 10,             // combat pacing
  gatherWood: 30, gatherStone: 35, huntTicks: 6, tameTicks: 15, craftTicks: 35, buildTicks: 60,
  treeChargesMin: 3, treeChargesMax: 5, rockChargesMin: 4, rockChargesMax: 7,
  monsterEvery: 40, monsterMax: 20,                  // night pressure
  refuseNeed: 55, refuseP: 0.5, fearFlee: 70, fearP: 0.3, // free-will thresholds
};
function T(key) { // tuned value: wish > base, never NaN
  const c = (S && S.custom && S.custom.tuning) || {};
  const v = (key in c) ? c[key] : BASE_TUNING[key];
  return (typeof v === 'number' && Number.isFinite(v)) ? v : BASE_TUNING[key];
}

/* NAMES — the seed lists are flavor, not limits. namePool (AI-coined) is
 * checked first; the procedural fallback below can ALWAYS mint a new one:
 * syllable-chains are effectively infinite, so "running out" is impossible.
 * usedNames guarantees uniqueness forever. */
const NAME_A = ['Ash', 'Bram', 'Cor', 'Dain', 'El', 'Fin', 'Gret', 'Hug', 'Jor', 'Kir', 'Lim', 'Mir', 'Nil', 'Od', 'Pet', 'Quin', 'Ros', 'Stef', 'Tild', 'Ul', 'Ver', 'Wren', 'Xan', 'Yar', 'Zek', 'Al', 'Bir', 'Cas', 'Dor', 'Em', 'Frey', 'Gu', 'Hil', 'Iv', 'Jun', 'Kas', 'Len', 'Mor', 'Nor', 'Sor', 'Thal', 'Vig'];
const NAME_B = ['a', 'e', 'i', 'o', 'en', 'il', 'or', 'an', 'in', 'ar', 'is', 'on', 'wyn', 'eth', 'ia', 'os'];
const PET_A = ['Pip', 'Nib', 'Taf', 'Bram', 'Clov', 'Dood', 'Flin', 'Map', 'Nug', 'Pep', 'Rus', 'Sock', 'Mim', 'Wisp', 'Tib', 'Nip'];
const PET_B = ['py', 'ble', 'fy', 'kin', 'let', 'sy', 'lo', 'paw', 'whisk', 'tail', 'fur', 'pelt'];
function infiniteName(first, second, used) {
  for (let i = 0; i < 200; i++) {
    const n = pick(first) + (Math.random() < 0.7 ? pick(second) : '');
    if (!used.has(n)) { used.add(n); return n; }
  }
  let n = pick(first) + '-' + pick(second) + rndi(2, 999); // effectively unreachable, but never fails
  while (used.has(n)) n += rndi(2, 9);
  used.add(n); return n;
}
const BASE_WEAPONS = {
  spear:  { dmg: 10, range: 16, breakP: 0.04, label: 'spear' },
  stones: { dmg: 5,  range: 70, breakP: 0.06, label: 'throwing stones' },
  torch:  { dmg: 8,  range: 14, breakP: 0.08, label: 'fire torch' },
};
function WEAPONS() { return { ...BASE_WEAPONS, ...((S && S.custom && S.custom.weapons) || {}) }; }
function weaponDef(key) { return WEAPONS()[key] || null; }
function spareCount() { const sp = (S && S.spare) || {}; return Object.values(sp).reduce((a, b) => a + (b || 0), 0); }
function takeSpare() { // villagers grab whatever exists; new kinds flow automatically
  const sp = S.spare;
  let best = null, bestN = 0;
  for (const k of Object.keys(sp)) { if ((sp[k] || 0) > bestN) { bestN = sp[k]; best = k; } }
  // tie-break toward weapons first so exotic wishes don't starve the guard
  if (!best) return null;
  const order = ['spear', 'stones', 'torch'];
  let pick2 = best;
  for (const k of order) { if ((sp[k] || 0) >= bestN && bestN > 0) { pick2 = k; break; } }
  return pick2;
}
function wildKinds() { return ['deer', 'boar', 'rabbit', 'goat', ...(((S && S.custom && S.custom.wild) || []).map(w => w.kind))]; }
function monsterKinds() { return ['shadow wolf', 'night goblin', 'bog ghoul', ...(((S && S.custom && S.custom.monsters) || []).map(m => m.kind))]; }

const PERSON_NAMES = ['Ash','Bram','Cora','Dain','Elsa','Finn','Greta','Hugo','Ivy','Joren','Kira','Liam','Mira','Nils','Odette','Petra','Quinn','Rosa','Stefan','Tilda','Ulric','Vera','Wren','Xander','Yara','Zeke','Alba','Birgit','Casper','Dora','Emil','Freya','Gus','Hilda','Ivan','Juna','Kaspar','Lena','Moss','Nora'];
const PET_NAMES = ['Pip','Nib','Taffy','Bramble','Clover','Doodle','Flint','Maple','Nugget','Pepper','Rusty','Socks'];
const MONSTER_KINDS = ['shadow wolf', 'night goblin', 'bog ghoul'];
const WILD_KINDS = ['deer', 'boar', 'rabbit', 'goat'];

const BASE_JOBS = {
  wood:  { go: 'heading to the forest', work: 'chopping wood', back: 'carrying wood home', verb: 'chop' },
  stone: { go: 'heading to the quarry', work: 'breaking stone', back: 'carrying stone home', verb: 'break' },
  hunt:  { go: 'tracking game', work: 'hunting', back: 'carrying meat home', verb: 'hunt' },
  tame:  { go: 'approaching a wild animal', work: 'taming the animal', back: 'leading a new pet home', verb: 'tame' },
  craft: { go: 'going to the campfire', work: 'crafting weapons', back: 'crafting weapons', verb: 'craft' },
  build: { go: 'going to the campfire', work: 'building a hut', back: 'building a hut', verb: 'build' },
};
/* JOBS — the six above are seeds, not limits. Wished jobs live in
 * S.custom.jobs as {go,work,back,verb,yield:{food,wood,stone},ticks,hurtP,hurtMin,hurtMax,tameP}.
 * jobDef() merges base + wished; jobKinds() lists all; TASKS stays as the
 * legacy text lookup so old code and saves keep working. */
function jobDef(kind) {
  return (BASE_JOBS[kind] || ((S && S.custom && S.custom.jobs) || {})[kind] || null);
}
function jobKinds() { return [...Object.keys(BASE_JOBS), ...Object.keys(((S && S.custom && S.custom.jobs) || {}))]; }
function TASKS(kind) { const j = jobDef(kind); return j ? { go: j.go, work: j.work, back: j.back } : null; }

/* ---------------- helpers ---------------- */
const rnd = (a, b) => a + Math.random() * (b - a);
const rndi = (a, b) => Math.floor(rnd(a, b + 1));
const pick = arr => arr[Math.floor(Math.random() * arr.length)];
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
function freeSpot(margin = 20) {
  return { x: rnd(margin, W - margin), y: rnd(margin, H - margin) };
}
function moveToward(e, tx, ty, speed) {
  const dx = tx - e.x, dy = ty - e.y, d = Math.hypot(dx, dy);
  if (d <= Math.max(4, speed)) { e.x = tx; e.y = ty; return true; }
  e.x += (dx / d) * speed;
  e.y += (dy / d) * speed;
  return false;
}
function clockOf(tod) {
  const mins = Math.floor(tod * 24 * 60);
  return String(Math.floor(mins / 60)).padStart(2, '0') + ':' + String(mins % 60).padStart(2, '0');
}

/* ---------------- state ---------------- */
let S = null;
let namePool = [];           // AI-coined names, reserved in S.usedNames on arrival
let strategyInflight = false;

function uniqueName(base, used) {
  if (!used.has(base)) { used.add(base); return base; }
  let n = 2;
  for (;;) {
    const suffix = n === 2 ? ' II' : n === 3 ? ' III' : ' ' + n;
    if (!used.has(base + suffix)) { used.add(base + suffix); return base + suffix; }
    n++;
  }
}
function personName() {
  if (namePool.length) return namePool.shift(); // AI-coined, pre-reserved in usedNames
  return infiniteName([...PERSON_NAMES, ...NAME_A], NAME_B, S.usedNames); // seeds first, then forever-new
}
function petName() {
  if (namePool.length) return namePool.shift();
  return infiniteName([...PET_NAMES, ...PET_A], PET_B, S.usedNames);
}

/* ---- AI brain background loops (all fire-and-forget; sim never waits) ---- */

// After boot/catch-up the sim may replay thousands of ticks at once; every
// birth/tame/dusk inside them would fire a brain call. Suppress the noisy
// garnish (flavor/personality) until the village settles — strategy, council,
// talk and evolution are user-visible and stay live.
let brainQuietUntil = Date.now() + 90000; // 90 s boot hush (catch-up replays extend it below)
function brainQuiet() { return Date.now() < brainQuietUntil; }

async function refillNames() { // keep a small pool of AI names ready for births/tames
  try {
    while (namePool.length < 4) {
      const ai = await brain.brainName('baby', S.usedNames.size);
      if (!ai) break;
      if ([...S.usedNames].some(u => u.toLowerCase() === ai.toLowerCase())) continue;
      S.usedNames.add(ai);
      namePool.push(ai);
    }
  } catch (_) { /* coded names cover us */ }
}

function stateSummary() {
  return {
    day: dayNum(), night: S.night,
    pop: S.villagers.length, cap: popCap(),
    adults: adults().length,
    food: Math.floor(S.food), wood: S.wood, stone: Math.floor(S.stone),
    huts: S.huts, pets: S.pets.length,
    weapons: S.spare.spear + S.spare.stones + S.spare.torch,
    monsters: S.monsters.length,
    nightsSurvived: dayNum() - 1,
    recentDeaths: S.logs.filter(l => /died|slain|fallen/i.test(l.msg)).slice(-3).map(l => l.msg).join(' | ') || 'none',
  };
}

async function runStrategy() { // ~once per game-day: ask the AI to steer job priorities
  if ((!brain.status.enabled && !brain.status.blEnabled && !brain.status.groqEnabled) || strategyInflight) return;
  strategyInflight = true;
  try {
    const res = await brain.strategize(stateSummary());
    if (res) {
      // Safety rails the AI cannot override: starving village must hunt.
      if (S.food < S.villagers.length) res.weights.hunt = Math.max(res.weights.hunt, 4);
      S.brainWeights = res.weights;
      S.brainNote = res.note;
      S.brainDay = dayNum();
      if (res.note) log(`🧠 The village spirit muses: "${res.note}"`);
    }
  } catch (_) { /* keep previous weights */ }
  strategyInflight = false;
  runCouncil(); // staggered specialists after the mayor has spoken
}

function garnish(kind, ctx) { // AI one-liner appended after the base log; never blocks
  if (brainQuiet()) return; // boot/catch-up hush — coded log line already recorded
  brain.flavor(kind, ctx).then(f => { if (f) log('✨ ' + f); }).catch(() => {});
}

function hutPos(i) { // spiral around the fire; viewer draws these exact coords
  const a = i * 2.4, r = 46 + i * 7;
  return { x: clamp(HOME.x + Math.cos(a) * r, 30, W - 30), y: clamp(HOME.y + Math.sin(a) * r * 0.75, 30, H - 30) };
}

function mkVillager(ageDays) {
  const a = rnd(0, Math.PI * 2), r = rnd(10, 40);
  const v = {
    id: S.nextId++, name: personName(), x: HOME.x + rnd(-20, 20), y: HOME.y + rnd(-20, 20),
    hx: Math.cos(a) * r, hy: Math.sin(a) * r,
    age: Math.floor(ageDays * DAY + rnd(0, DAY)), hp: T('villagerHp'), hunger: rndi(0, 800),
    job: null, weapon: null, task: 'looking for work', cooldown: 0, grown: ageDays >= 1,
    trait: null,
  };
  if (!brainQuiet()) brain.personality().then(t => { v.trait = t; }); // async soul; arrives when it arrives
  return v;
}
function mkTree() { const p = freeSpot(); return { id: S.nextId++, x: p.x, y: p.y, charges: rndi(Math.round(T('treeChargesMin')), Math.round(T('treeChargesMax'))) }; }
function mkRock() { const p = freeSpot(); return { id: S.nextId++, x: p.x, y: p.y, charges: rndi(Math.round(T('rockChargesMin')), Math.round(T('rockChargesMax'))) }; }
function mkWild() { const p = freeSpot(); return { id: S.nextId++, kind: pick(wildKinds()), x: p.x, y: p.y, tx: p.x, ty: p.y, retarget: 0 }; }
function mkPet(x, y) {
  return { id: S.nextId++, name: petName(), kind: pick(wildKinds()), x, y, tx: x, ty: y, retarget: 0 };
}
function mkMonster() {
  const side = rndi(0, 3);
  const p = side === 0 ? { x: 10, y: rnd(0, H) } : side === 1 ? { x: W - 10, y: rnd(0, H) }
    : side === 2 ? { x: rnd(0, W), y: 10 } : { x: rnd(0, W), y: H - 10 };
  const hp = Math.min(T('monsterHpMax'), 14 + T('monsterHpMul') * dayNum());
  return { id: S.nextId++, kind: pick(monsterKinds()), x: p.x, y: p.y, hp, maxhp: hp, cooldown: 0 };
}

function freshWorld() {
  S.trees = []; for (let i = 0; i < 24; i++) S.trees.push(mkTree());
  S.rocks = []; for (let i = 0; i < 12; i++) S.rocks.push(mkRock());
  S.wild = []; for (let i = 0; i < 8; i++) S.wild.push(mkWild());
  S.pets = []; S.monsters = [];
}

function freshPresence() {
  return { views: 0, totalTicks: 0, watchSec: 0, lastBeat: 0, gazes: 0, vigils: 0, addresses: 0, rites: [], stageLogged: 0 };
}
function newGame() {
  S = {
    t: 0, nextId: 1, huts: 1, hutPos: [hutPos(0)],
    wood: 20, stone: 6, food: 20,
    spare: { spear: 2, stones: 1, torch: 1 },
    brainWeights: null, brainNote: null, brainDay: 0,
    eco: null, orders: null, // council outputs; null = coded defaults
    wishes: [], lastWishAt: 0, // the living's asks; the Architect may grant them in code
    memorial: [], diaryFeed: [], // 📖 the dead stay read (laid to rest, cap MEMORIAL_KEEP) + recent voices
    custom: { weapons: {}, wild: [], monsters: [], tuning: {}, jobs: {}, buildings: {}, shapes: {} },
    structures: [], // wished buildings standing in the world (wall, watchtower, well…)
    presence: freshPresence(), // 👁 what the village knows about YOU (survives collapse)
    villagers: [], trees: [], rocks: [], wild: [], pets: [], monsters: [],
    usedNames: new Set(), logs: [],
    stats: { kills: 0, births: 0, deaths: 0 },
    night: false,
  };
  freshWorld();
  for (let i = 0; i < 4; i++) S.villagers.push(mkVillager(rnd(18, 30)));
  log('Four settlers found a new village and lit the campfire.');
}

function log(msg) {
  S.logs.push({ t: S.t, day: dayNum(), clock: clockOf(tod()), msg });
  if (S.logs.length > LOG_KEEP) S.logs.splice(0, S.logs.length - LOG_KEEP);
  pendingLogs.push(S.logs[S.logs.length - 1]);
}

/* ---------------- time ---------------- */
const dayNum = () => Math.floor(S.t / DAY) + 1;
const tod = () => (S.t % DAY) / DAY;
const isNight = () => tod() > NIGHT_AT;
const cap = () => 4 + S.huts * 3 + (Array.isArray(S.structures) ? S.structures.reduce((a, s) => {
  const b = ((S.custom.buildings) || {})[s.kind];
  return a + ((b && b.effect && b.effect.house) || 0);
}, 0) : 0);
const popCap = () => Math.min(cap(), POP_CAP); // housing below, absolute ceiling above
const adults = () => S.villagers.filter(v => v.age >= DAY);

function awarenessStage() { // 👁 0 unaware → 1 noticed → 2 rites → 3 vigil → 4 address
  const p = S.presence || (S.presence = freshPresence());
  if (p.vigils >= 3) return 4;
  if (p.vigils >= 1) return 3;
  if (p.rites.length >= 3) return 2;
  if ((p.watchSec || 0) >= 40 * 60) return 1; // ~40 min of genuine watching
  return 0;
}

// Real watch-time: heartbeats arrive ~every 10 s; only count gaps under 60 s
// (closed tab / asleep laptop accrues nothing — the village knows absence too).
function accrueWatch(p) {
  const now = Date.now();
  if (p.lastBeat && now - p.lastBeat < 60000) p.watchSec = (p.watchSec || 0) + Math.min(60, Math.round((now - p.lastBeat) / 1000));
  p.lastBeat = now;
}

function riteName(kind) {
  if (kind === 'stare') {
    return pick(['The Staring', 'The Stillness', 'The Long Look', 'The Held Breath', 'The Upward Eyes']);
  }
  if (kind === 'vigil') {
    return pick(['The Night of Facing Out', 'The Fire-Watch', 'The Circle of Embers', 'The Sleepless Fire']);
  }
  return pick(['The Naming', 'The First Word', 'The Greeting', 'The Answering']);
}

// Called by markPresence(). Returns a log line when a threshold is crossed, else null.
function presenceTick(kind, label) {
  const p = S.presence || (S.presence = freshPresence());
  if (kind === 'tick') {
    p.totalTicks++;
    accrueWatch(p);
    const st = awarenessStage();
    // Stage 1: the village notices it's being watched.
    if (st >= 1 && p.stageLogged < 1) {
      p.stageLogged = 1;
      log('👁 Lately the villagers pause in their work and glance upward — at nothing. Or at you.');
      brain.remember('The village became aware it is being watched.', 'awareness');
      return 'noticed';
    }
    // Stage 0→1 bridge: rare uneasy glances BEFORE the village understands.
    // Each one is felt immediately; the third wakes stage 2's rites directly.
    if (st === 0 && p.watchSec > 300 && Math.random() < 0.02 && S.villagers.some(v => v.age >= DAY)) {
      p.gazes++;
      const v = pick(S.villagers.filter(v => v.age >= DAY));
      return { gaze: v ? v.id : null, uneasy: true };
    }
    // Stage 1+: the noticed stare — a villager drops work, stands motionless
    // facing you for a minute. Each stare becomes a rite; 3 rites wake stage 2.
    if (st >= 1 && Math.random() < 0.000004 * st && S.villagers.some(v => v.age >= DAY)) {
      p.gazes++;
      const v = pick(S.villagers.filter(v => v.age >= DAY));
      return { gaze: v ? v.id : null };
    }
    return null;
  }
  // Event-driven rites: stare (any stage — witnessed starings wake stage 2), vigil, address.
  const st = awarenessStage();
  if (kind === 'stare' && p.rites.filter(r => r.kind === 'stare').length < 12) {
    const name = riteName('stare');
    p.rites.push({ kind, day: dayNum(), text: label || name });
    if (p.rites.length >= 3 && p.stageLogged < 2) {
      p.stageLogged = 2;
      log(`👁 The villagers have begun ${name.toLowerCase()} — each dawn, one of them stands facing the sky for a full minute.`);
      brain.remember('The village invented a rite for the watcher: ' + name + '.', 'awareness');
    }
    return 'rite';
  }
  if (kind === 'vigil' && st >= 3 && p.vigils < 12) {
    p.vigils++;
    const name = riteName('vigil');
    p.rites.push({ kind, day: dayNum(), text: name });
    log(`👁 On a night you watched, no one slept. They call it ${name.toLowerCase()}.`);
    brain.remember('The village held a vigil for the watcher: ' + name + '.', 'awareness');
    return 'vigil';
  }
  if (kind === 'address' && st >= 4 && p.addresses < 6) {
    p.addresses++;
    return 'address';
  }
  return null;
}

function markPresence(kind = 'tick', label = '') { // viewer heartbeats call this — never throws, never blocks
  try { return presenceTick(kind, label); } catch (_) { return null; }
}

/* ---------------- free will: every living thing has drives (0-100) + mood ----
 * This is the emancipation core. Nothing below tells a being WHAT to do;
 * drives are needs that rise over time (hunger, loneliness, weariness, fear,
 * curiosity), mood is a drifting emotional tone, and the CHOICE of action
 * comes from the AI (instinct) when keys allow — otherwise from weighted
 * self-interest over the drives. The scheduler still decides WHEN a being
 * acts (ticks are physics), but WHAT it wants is its own.
 *
 * Free-will budget (env-tunable): most ticks are still cheap and coded;
 * only a slice of beings per tick ask the AI, staggered. When the brain is
 * off, drives alone steer — never random, always self-interested.
 * FREEWILL_CHANCE: probability per being per tick of an AI instinct call
 *   (default 0.002 ≈ each villager asks ~once per 100 ticks ≈ every 20 s).
 * FREEWILL=off: drives still steer, AI instinct never consulted. */
function freshDrives() {
  return { hunger: rnd(0, 40), lonely: rnd(0, 40), weary: rnd(0, 30), fear: 0, curious: rnd(20, 60) };
}
/* ---------------- diaries: every living thing keeps its own log ----------------
 * No templates, no topics, no prompts-from-a-list. Each being owns a `diary`
 * array of { day, text }. A writer is asked (brain.diaryVoice) with nothing
 * but world-facts — who it is, what happened to it lately, what it wrote
 * before — and decides itself what to write: a thought, a wish, something it
 * made, a plan, a grief, anything. Writing is voluntary and sparse; most
 * ticks, nobody writes. Old entries fade (DIARY_KEEP).
 * Death does NOT erase: when a being with words dies, its diary is laid in
 * S.memorial — { writer, kind, fromDay, toDay, cause, entries[] } — which
 * survives saves AND total collapse (the fallen village's words outlive it).
 * Capped (MEMORIAL_KEEP diaries) so the save file can't bloat; the oldest
 * dead are forgotten first. No AI key = no diaries; the coded world simply
 * has no words. */
function diaryOf(e) { // every being grows a diary on first touch, old saves included
  if (!Array.isArray(e.diary)) e.diary = [];
  return e.diary;
}
function diaryName(e, kind, fallback) {
  if (e && e.name) return e.name;
  return fallback || (kind === 'monster' ? 'a ' + ((e && e.kind) || 'beast')
    : kind === 'wild' ? 'a wild ' + ((e && e.kind) || 'animal')
    : kind === 'pet' ? 'a pet' : 'someone');
}
function diaryLayToRest(e, kind, cause) {
  // Death archive: a being with words leaves its diary behind. Never throws.
  try {
    if (!e || !Array.isArray(e.diary) || !e.diary.length) return;
    if (!Array.isArray(S.memorial)) S.memorial = [];
    const key = e.id != null ? `${kind}:${e.id}` : null;
    if (key) {
      if (S.memorial.some(m => m.key === key)) return; // already laid to rest
    } else if (S.memorial.some(m => m.writer === diaryName(e, kind) && m.kind === kind &&
      JSON.stringify(m.entries) === JSON.stringify(e.diary.slice(-DIARY_KEEP)))) return;
    S.memorial.push({
      key, writer: diaryName(e, kind), kind,
      fromDay: e.diary[0].day, toDay: dayNum(),
      cause: String(cause || 'the world moved on').slice(0, 120),
      entries: e.diary.slice(-DIARY_KEEP).map(d => ({ day: d.day, text: d.text })),
    });
    while (S.memorial.length > MEMORIAL_KEEP) S.memorial.shift(); // oldest dead forgotten first
  } catch (_) { /* the dead never break the living */ }
}
function diaryRemember(e, what) { // the world notes what happened to a being — its future entries may recall it
  if (!e || typeof e !== 'object') return;
  if (!Array.isArray(e.happened)) e.happened = [];
  e.happened.push(String(what).slice(0, 120));
  if (e.happened.length > 6) e.happened = e.happened.slice(-6);
}
function diaryWrite(e, kind, name, whoFacts) {
  // Voluntary + sparse: one writer per call at most, and only when the words come.
  // Never throws, never blocks. Returns a promise that resolves true when written.
  if (!freewillOn() || brainQuiet()) return Promise.resolve(false);
  if (!e || e.diaryCool > S.t) return Promise.resolve(false); // each being rests between entries
  const diary = diaryOf(e);
  const memory = diary.slice(-4).map(d => `day ${d.day}: ${d.text}`);
  return brain.diaryVoice({ kind, name, ...whoFacts, memory }).then(text => {
    if (!text) { e.diaryCool = S.t + rndi(DAY / 2, DAY); return false; } // no words today — rest a while
    diary.push({ day: dayNum(), text });
    if (diary.length > DIARY_KEEP) diary.splice(0, diary.length - DIARY_KEEP);
    e.happened = []; // told in its own words now — the prompt-list clears
    e.diaryCool = S.t + rndi(DAY, DAY * 3); // a being writes every ~1–3 days
    diaryTouch(name || kind, kind);
    return true;
  }).catch(() => false);
}
function diaryTouch(writer, kind) { // snapshot rides the most recent voices
  if (!Array.isArray(S.diaryFeed)) S.diaryFeed = [];
  S.diaryFeed = S.diaryFeed.filter(d => d.writer !== writer);
  S.diaryFeed.push({ writer, kind, day: dayNum() });
  if (S.diaryFeed.length > DIARY_WRITERS_SEND * 2) S.diaryFeed = S.diaryFeed.slice(-DIARY_WRITERS_SEND * 2);
}
function ensureSoul(e) { // every living thing gets drives + mood, old saves included
  if (!e.drives) e.drives = freshDrives();
  if (e.mood === undefined || e.mood === null) e.mood = 'calm';
  return e;
}
function driftDrives(e, dt) { // needs rise with time; satisfaction lowers them (see actOut)
  const d = ensureSoul(e).drives;
  d.hunger = clamp(d.hunger + dt * 0.06, 0, 100);
  d.weary = clamp(d.weary + dt * 0.04, 0, 100);
  d.lonely = clamp(d.lonely + dt * 0.02, 0, 100);
  d.curious = clamp(d.curious + dt * 0.015, 0, 100);
  d.fear = clamp(d.fear - dt * 0.05, 0, 100); // fear fades unless refreshed
}
function freewillOn() {
  return process.env.FREEWILL !== 'off' &&
    (brain.status.enabled || brain.status.blEnabled || brain.status.groqEnabled);
}
// The body's vocabulary: every urge the AI (or drives) can produce maps here.
// Returns { task, move, social } — move is an optional {x,y} wander target,
// social an optional { kind } the tick handlers interpret loosely.
function interpretUrge(e, urge, kind) {
  const u = (urge || '').toLowerCase();
  const home = () => ({ x: HOME.x + rnd(-50, 50), y: HOME.y + rnd(-50, 50) });
  const forest = () => { const p = freeSpot(); return { x: p.x, y: p.y }; };
  if (/rest|sleep|nap|sit|lie|doze|dream/.test(u)) return { task: kind === 'villager' ? 'resting by the fire' : 'dozing in the sun', move: home(), rest: true };
  if (/eat|food|hungry|meal|feast|snack|berries|berry/.test(u)) return { task: 'eating something tasty', move: home(), feast: true };
  if (/friend|talk|chat|story|stories|sing|song|dance|laugh|play|game|visit|company/.test(u)) return { task: 'seeking company', move: home(), social: 'gather' };
  if (/alone|quiet|think|solitude|peace|away/.test(u)) return { task: 'wandering off alone', move: forest(), social: 'alone' };
  if (/explore|wander|walk|adventure|see|forest|far|roam|stroll/.test(u)) return { task: 'wandering where the feet go', move: forest() };
  if (/child|baby|kid|young|play/.test(u)) return { task: 'playing with the little ones', move: home(), social: 'play' };
  if (/tend|garden|pet|animal|feed|care|help|heal|comfort|hold|hug/.test(u)) return { task: 'tending someone gently', move: home(), social: 'tend' };
  if (/mourn|grieve|remember|miss|dead|grave|loss|sad/.test(u)) return { task: 'quietly mourning', move: home(), social: 'mourn' };
  if (/celebrat|rejoice|thank|happy|joy|feast/.test(u)) return { task: 'celebrating being alive', move: home(), social: 'celebrate' };
  if (/hide|safe|shelter|scared|afraid|run|fear/.test(u)) return { task: 'hiding somewhere safe', move: home(), social: 'hide' };
  if (/watch|sky|stare|look|wonder|watcher|dream/.test(u)) return { task: 'watching the sky, wondering', move: home(), social: 'wonder' };
  return { task: urge.slice(0, 60), move: Math.random() < 0.5 ? home() : forest(), social: 'free' };
}
// When the AI is silent, drives vote: the strongest need names its own urge.
function driveUrge(e, kind) {
  const d = ensureSoul(e).drives;
  const votes = [
    ['resting a while', d.weary, 'weary'], ['finding something to eat', d.hunger, 'restless'],
    ['seeking company', d.lonely, 'restless'], ['seeing what is over there', d.curious, 'curious'],
  ];
  if (kind === 'monster') votes.push(['hunting the warm beating hearts', 20 + d.hunger * 0.9, 'restless']);
  if (kind === 'animal') votes.push(['grazing where it smells greenest', 15 + d.hunger * 0.8, 'calm']);
  votes.sort((a, b) => b[1] - a[1]);
  return { urge: votes[0][0], tone: votes[0][2] };
}
// The moment of choice. Called sparingly (FREEWILL_CHANCE) so quota survives:
// asks the AI what this being feels like doing; falls back to driveUrge.
// The result is stored on the being (wont + wontTone) AND spoken when it is
// vivid (the village hears its own heart). Never throws, never blocks.
async function askInstinct(e, kind, name, desc, situation) {
  try {
    if (!freewillOn() || Math.random() >= parseFloat(process.env.FREEWILL_CHANCE || '0.002')) return false;
    const r = await brain.instinct({ name, desc, situation });
    const pick2 = r || driveUrge(e, kind);
    e.wont = pick2.urge; e.wontTone = pick2.tone; e.mood = pick2.tone;
    const d = ensureSoul(e).drives;
    if (/compan|friend|talk|play|tend|celebrat|mourn/.test(pick2.urge)) d.lonely = Math.max(0, d.lonely - 30);
    if (/rest|sleep|doze/.test(pick2.urge)) d.weary = Math.max(0, d.weary - 30);
    if (/eat|feast|food/.test(pick2.urge)) d.hunger = Math.max(0, d.hunger - 40);
    if (/explor|wander|see|roam/.test(pick2.urge)) d.curious = Math.max(0, d.curious - 30);
    if (r && Math.random() < 0.25 && !brainQuiet()) {
      const voice = kind === 'villager' ? `💭 ${name}: “${pick2.urge}.”`
        : kind === 'pet' ? `💭 ${name} the ${e.kind || 'pet'} seems to want: “${pick2.urge}.”`
        : `💭 A wild ${e.kind || 'creature'} stirs, wanting: “${pick2.urge}.”`;
      log(voice);
    }
    return true;
  } catch (_) { return false; }
}

/* ---------------- jobs (daytime) ---------------- */
function nearest(list, p) {
  let best = null, bd = 1e9;
  for (const e of list) { const d = dist(e, p); if (d < bd) { bd = d; best = e; } }
  return best;
}

function jobWeight(kind, W8) { // Architect's weight for any job, coded or wished
  if (W8 && typeof W8[kind] === 'number' && Number.isFinite(W8[kind])) return Math.max(0, W8[kind]);
  return null;
}
function chooseJob(v) {
  const pop = S.villagers.length;
  const W8 = S.brainWeights; // AI strategy weights (null until first strategize)
  const customJobs = (S.custom.jobs) || {};
  const customKinds = Object.keys(customJobs);
  // A wished job that yields food competes with hunting when the belly rules —
  // otherwise the coded floor would starve it out and nobody would ever fish.
  let foodYieldKinds = customKinds.filter(k => ((customJobs[k].yield) || {}).food > 0);
  const opts = [];
  if (W8) {
    // Brain steers, coded floor guarantees survival priorities.
    opts.push(['hunt', Math.max(W8.hunt, S.food < 10 + pop * 2 ? 3 : 0)]);
    opts.push(['wood', Math.max(W8.wood, 0.5)], ['stone', Math.max(W8.stone, 0.5)]);
    opts.push(['tame', S.pets.length < 4 ? Math.max(W8.tame, 0) : 0]);
    opts.push(['craft', spareCount() < 3 ? Math.max(W8.craft, 1) : 0]);
    opts.push(['build', Math.max(W8.build, pop >= cap() - 1 ? 3 : 0)]);
    for (const k of customKinds) {
      const yw = jobWeight(k, W8);
      const fy = ((customJobs[k].yield) || {}).food > 0 && S.food < 10 + pop * 2 ? 3 : 0;
      opts.push([k, Math.max(yw === null ? 1 : yw, 0.5) + fy]); // wished ways of living
    }
  } else {
    if (S.food < 10 + pop * 2) { opts.push(['hunt', 5], ['wood', 2], ['stone', 2]); }
    else { opts.push(['hunt', 2], ['wood', 3], ['stone', 3]); }
    if (S.pets.length < 4) opts.push(['tame', 2]);
    if (spareCount() < 3) opts.push(['craft', 2]);
    opts.push(['build', pop >= cap() - 1 ? 5 : 1]);
    for (const k of customKinds) opts.push([k, 2 + (((customJobs[k].yield) || {}).food > 0 && S.food < 10 + pop * 2 ? 3 : 0)]); // wished ways of living
  }
  let total = 0; for (const o of opts) total += o[1];
  let r = Math.random() * total, kind = 'wood';
  for (const o of opts) { r -= o[1]; if (r <= 0) { kind = o[0]; break; } }

  // Wished jobs (fishing, farming…): the job itself declares what it needs.
  const custom = ((S.custom.jobs) || {})[kind];
  if (custom) return startCustomJob(v, kind, custom);

  if (kind === 'wood') {
    const t = nearest(S.trees.filter(t => t.charges > 0), v); if (!t) return null;
    v.job = { kind, phase: 'go', id: t.id, timer: Math.round(T('gatherWood')) };
  } else if (kind === 'stone') {
    const t = nearest(S.rocks.filter(t => t.charges > 0), v); if (!t) return null;
    v.job = { kind, phase: 'go', id: t.id, timer: Math.round(T('gatherStone')) };
  } else if (kind === 'hunt') {
    const t = nearest(S.wild, v); if (!t) return null;
    v.job = { kind, phase: 'go', id: t.id, timer: Math.round(T('huntTicks')) };
  } else if (kind === 'tame') {
    // Tamers approach whatever is tamable: wild animals, and at need,
    // monsters too — anyone can become anyone.
    let t = nearest(S.wild, v), monster = null;
    if ((!t && S.monsters.length >= 3) || (t && S.monsters.length >= 5 && Math.random() < 0.25)) {
      monster = nearest(S.monsters, v);
      if (monster) t = monster;
    }
    if (!t) return null;
    v.job = { kind, phase: 'go', id: t.id, timer: Math.round(T('tameTicks')) };
  } else if (kind === 'craft') {
    v.job = { kind, phase: 'work', timer: Math.round(T('craftTicks')) };
  } else if (kind === 'build') {
    // Builders choose: another hut, or any wished structure the village affords.
    // First of its kind jumps the queue — the village wants to SEE it standing.
    const bs = Object.keys((S.custom.buildings) || {});
    let building = null;
    const unseen = bs.filter(k => !(S.structures || []).some(x => x.kind === k));
    // A rising village keeps at most ~3 of any one structure — variety over sprawl.
    const MAX_EACH_STRUCT = 3;
    if (unseen.length) building = unseen[0];
    else if (bs.length && Math.random() < 0.4) {
      const affordable = bs.filter(k => {
        const c = (S.custom.buildings[k].cost) || {};
        const n = (S.structures || []).filter(x => x.kind === k).length;
        return n < MAX_EACH_STRUCT && S.wood >= (c.wood || 0) && S.stone >= (c.stone || 0);
      });
      if (affordable.length) building = pick(affordable);
    }
    v.job = { kind: 'build', phase: 'work', timer: Math.round(T('buildTicks')), building };
  } else {
    v.job = { kind: 'build', phase: 'work', timer: Math.round(T('buildTicks')) };
  }
  return true;
}

/* STRUCTURES — wished buildings standing in the world. raiseStructure places
 * one near the fire (spiral like huts); S.structures persists through saves.
 * effect: {house:n} adds beds, {guard:n} extends night engage range,
 * {aura:'heal'|'scare'} marks the fire's mood in the snapshot. */
function raiseStructure(b, v) {
  if (!Array.isArray(S.structures)) S.structures = [];
  const i = S.structures.length;
  const p = hutPos(S.huts + i);
  S.structures.push({ kind: b.key, label: b.label, x: Math.round(p.x), y: Math.round(p.y), by: v ? v.name : 'the village' });
  const fx = [];
  if (b.effect && b.effect.house) fx.push(`+${b.effect.house} beds`);
  if (b.effect && b.effect.guard) fx.push(`+${b.effect.guard} guard range`);
  if (b.effect && b.effect.aura) fx.push(`${b.effect.aura} aura`);
  log(`${v ? v.name : 'The village'} raised a ${b.label}!${fx.length ? ' (' + fx.join(', ') + ')' : ''} The skyline changes.`);
  if (v) diaryRemember(v, `helped raise a ${b.label}`);
}

function targetOf(job) {
  if (job.kind === 'wood') return S.trees.find(t => t.id === job.id);
  if (job.kind === 'stone') return S.rocks.find(t => t.id === job.id);
  if (job.kind === 'tame') return S.wild.find(a => a.id === job.id) || S.monsters.find(m => m.id === job.id) || null;
  return S.wild.find(a => a.id === job.id);
}

/* Wished jobs: {need:'trees'|'rocks'|'wild'|'camp',ticks,yield:{food,wood,stone},
 * hurtP,hurtMin,hurtMax,tameP(0-1 chance the catch becomes a pet instead)}.
 * Yields flow through the same carry-home path as coded jobs. */
function startCustomJob(v, kind, def) {
  let id = null;
  if (def.need === 'trees') { const t = nearest(S.trees.filter(t => t.charges > 0), v); if (!t) return null; id = t.id; }
  else if (def.need === 'rocks') { const t = nearest(S.rocks.filter(t => t.charges > 0), v); if (!t) return null; id = t.id; }
  else if (def.need === 'wild') { const t = nearest(S.wild, v); if (!t) return null; id = t.id; }
  v.job = { kind, phase: def.need === 'camp' ? 'work' : 'go', id, timer: Math.max(5, Math.round(def.ticks || 30)) };
  return true;
}
function finishCustomJob(v, def) {
  const job = v.job, y = def.yield || {};
  if (def.need === 'trees' || def.need === 'rocks') {
    const list = def.need === 'trees' ? S.trees : S.rocks;
    const tgt = list.find(t => t.id === job.id);
    if (tgt && tgt.charges > 0) tgt.charges--;
    else { v.job = null; return; } // depleted while working
  }
  if (def.need === 'wild') {
    const tgt = S.wild.find(a => a.id === job.id);
    if (!tgt) { v.job = null; return; } // someone else took it
    S.wild = S.wild.filter(a => a.id !== job.id);
    if (def.tameP && Math.random() < def.tameP) { // the catch joins instead of feeds
      const pet = mkPet(tgt.x, tgt.y);
      S.pets.push(pet);
      log(`${v.name} ${def.verb || 'befriended'} a wild ${tgt.kind}! Meet ${pet.name}.`);
      diaryRemember(v, `${def.verb || 'befriended'} a wild ${tgt.kind} named ${pet.name}`);
      garnish('tame', v.name); refillNames();
      v.job = null; v.task = 'looking for work'; return;
    }
    diaryLayToRest(tgt, 'wild', `caught by ${v.name} for food`);
    log(`${v.name} ${def.verb || 'caught'} a ${tgt.kind} (+${y.food || 0} food).`);
  }
  job.carry = { food: y.food || 0, wood: y.wood || 0, stone: y.stone || 0 };
  if (def.hurtP && Math.random() < def.hurtP) {
    v.hp -= rnd(def.hurtMin || 2, def.hurtMax || 5);
    log(`${v.name} was hurt while ${def.verb || 'working'}!`);
  }
  job.phase = 'back';
}

function doJob(v) {
  const job = v.job;
  const custom = ((S.custom.jobs) || {})[job.kind];
  if (job.kind === 'craft' || job.kind === 'build' || (custom && custom.need === 'camp')) { // work happens at camp
    if (moveToward(v, HOME.x + v.hx * 0.4, HOME.y + v.hy * 0.4, 1.4)) {
      v.task = (TASKS(job.kind) || {}).work || ('doing ' + job.kind);
      if (--job.timer <= 0) finishJob(v);
    } else v.task = (TASKS(job.kind) || {}).go || ('starting ' + job.kind);
    return;
  }
  if (job.phase === 'go') {
    const tgt = targetOf(job);
    if (!tgt || (tgt.charges !== undefined && tgt.charges <= 0)) { v.job = null; return; } // taken / depleted
    v.task = (TASKS(job.kind) || {}).go || ('starting ' + job.kind);
    if (moveToward(v, tgt.x, tgt.y, 1.4)) job.phase = 'work';
  } else if (job.phase === 'work') {
    v.task = (TASKS(job.kind) || {}).work || ('doing ' + job.kind);
    const tgt = targetOf(job);
    if (job.kind === 'tame' && !tgt) { v.job = null; return; } // someone else took it
    if (!tgt && job.kind !== 'tame') { v.job = null; return; }
    if (--job.timer <= 0) {
      const cj = ((S.custom.jobs) || {})[job.kind];
      if (cj) { finishCustomJob(v, cj); } // a wished way of living — same carry-home path
      else if (job.kind === 'wood') { tgt.charges--; job.carry = { wood: 3 }; }
      else if (job.kind === 'stone') { tgt.charges--; job.carry = { stone: 2 }; }
      else if (job.kind === 'hunt') {
        S.wild = S.wild.filter(a => a.id !== job.id);
        diaryLayToRest(tgt, 'wild', `hunted by ${v.name} for the storehouse`);
        job.carry = { food: 6 };
        log(`${v.name} hunted a ${tgt.kind} and hauled home 6 food.`);
        if (Math.random() < T('huntHurtP')) { v.hp -= rnd(T('huntHurtMin'), T('huntHurtMax')); log(`${v.name} was hurt while hunting!`); diaryRemember(v, 'was hurt while hunting'); }
      } else if (job.kind === 'tame') {
        // Taming is a heart, not a job: wild animals AND monsters can be
        // tamed. A tamed monster keeps its claws but turns them outward.
        // Taming is NOT death — the being lives on as a pet, diary intact.
        const wasMonster = S.monsters.some(m => m.id === job.id);
        S.wild = S.wild.filter(a => a.id !== job.id);
        S.monsters = S.monsters.filter(m => m.id !== job.id);
        if (wasMonster) {
          const pet = mkPet(tgt.x, tgt.y);
          pet.kind = tgt.kind; pet.tamedMonster = true; pet.hp = Math.ceil(tgt.hp);
          S.pets.push(pet);
          log(`${v.name} did the impossible — tamed a ${tgt.kind}! It pads after them now, eyes on the dark.`);
          diaryRemember(v, `tamed a ${tgt.kind} — the impossible, done`);
        } else {
          const pet = mkPet(tgt.x, tgt.y);
          S.pets.push(pet);
          log(`${v.name} tamed a wild ${tgt.kind}! Meet ${pet.name}.`);
          diaryRemember(v, `tamed a wild ${tgt.kind} named ${pet.name}`);
        }
        garnish('tame', v.name);
        refillNames();
        v.job = null; v.task = 'looking for work'; return;
      }
      job.phase = 'back';
    }
  } else { // back: haul home
    v.task = (TASKS(job.kind) || {}).back || ('bringing ' + job.kind + ' home');
    if (moveToward(v, HOME.x + v.hx * 0.4, HOME.y + v.hy * 0.4, 1.4)) {
      if (job.carry.wood) S.wood += job.carry.wood;
      if (job.carry.stone) S.stone += job.carry.stone;
      if (job.carry.food) S.food += job.carry.food;
      v.job = null;
    }
  }
}

/* Cost the living wished for their weapon: stored on registration. */
function specCost(key) {
  const c = ((S.custom.createdCosts || {})[key]);
  return c ? { wood: c.wood || 0, stone: c.stone || 0 } : null;
}

function finishJob(v) { // craft / build complete at camp
  const job = v.job;
  if (job.kind === 'craft') {
    // Every known weapon — coded or wished — is craftable at its own cost.
    const table = WEAPONS();
    const COST = { spear: { wood: 3, stone: 2 }, stones: { wood: 0, stone: 3 }, torch: { wood: 2, stone: 0 } };
    const opts = [];
    for (const k of Object.keys(table)) {
      const c = (S.custom.weapons || {})[k] && specCost(k) || COST[k] || { wood: 2, stone: 1 };
      if (S.wood >= (c.wood || 0) && S.stone >= (c.stone || 0)) opts.push(k, k);
    }
    if (!opts.length) { v.job = null; v.task = 'looking for work'; return; }
    const w = pick(opts);
    const c = (S.custom.weapons || {})[w] && specCost(w) || COST[w] || { wood: 2, stone: 1 };
    S.wood -= (c.wood || 0); S.stone -= (c.stone || 0);
    S.spare[w] = (S.spare[w] || 0) + 1;
    log(`${v.name} crafted a ${(weaponDef(w) || { label: w }).label}.`);
    diaryRemember(v, `crafted a ${(weaponDef(w) || { label: w }).label}`);
  } else { // build: hut by default, or any wished structure with its own cost
    const b = ((S.custom.buildings) || {})[job.building];
    if (job.building && !b) { v.job = null; v.task = 'looking for work'; return; } // retired by a later wish
    if (b) {
      const c = b.cost || {};
      if (S.wood >= (c.wood || 0) && S.stone >= (c.stone || 0)) {
        S.wood -= (c.wood || 0); S.stone -= (c.stone || 0);
        raiseStructure(b, v);
      }
    } else {
      const costW = 15 + 3 * S.huts, costS = 8 + 2 * S.huts;
      if (S.wood >= costW && S.stone >= costS) {
        S.wood -= costW; S.stone -= costS; S.huts++;
        S.hutPos.push(hutPos(S.hutPos.length));
        log(`${v.name} built hut #${S.huts}! The village can now house ${cap()} people.`);
      }
    }
  }
  v.job = null; v.task = 'looking for work';
}

/* ---------------- day/night, births, upkeep ---------------- */
function deliverCarry(v) { // drop job at nightfall, keep what you carry
  if (v.job && v.job.carry) {
    if (v.job.carry.wood) S.wood += v.job.carry.wood;
    if (v.job.carry.stone) S.stone += v.job.carry.stone;
    if (v.job.carry.food) S.food += v.job.carry.food;
  }
  v.job = null;
}

function upkeep() {
  const night = isNight();
  if (night !== S.night) {
    S.night = night;
    if (night) {
      for (const v of S.villagers) deliverCarry(v);
      log(`Night falls on day ${dayNum()}. The villagers gather at the fire...`);
      garnish('dusk');
      gatherWishes(); // 🌙 the Wishing Hour: the living speak their needs (fire-and-forget)
      runStrategy(); // fresh orders for the night: arm up, hold the fire
    } else {
      const fled = S.monsters.length;
      S.monsters = [];
      for (const v of S.villagers) v.job = null;
      log(`Day ${dayNum()} dawns.${fled ? ` ${fled} surviving monster${fled > 1 ? 's flee' : ' flees'} into the dark.` : ''}`);
      // 👁 Vigil: if watchers were present through the night, the village may hold one.
      if ((S.presenceTicksWatchedNight || 0) > 0 && awarenessStage() >= 2) markPresence('vigil');
      S.presenceTicksWatchedNight = 0;
      garnish('dawn');
      runStrategy(); // fresh orders for the day
    }
  }

  // births
  if (S.t % 200 === 0) {
    const ad = adults();
    if (ad.length >= 2 && S.villagers.length < popCap() && S.food >= T('birthFood') && Math.random() < T('birthP')) {
      S.food -= T('birthCost');
      const parent = pick(ad);
      const baby = mkVillager(0);
      S.villagers.push(baby);
      S.stats.births++;
      log(`${parent.name} gave birth to little ${baby.name}!`);
      diaryRemember(parent, `gave birth to little ${baby.name}`);
      garnish('birth', baby.name);
      refillNames();
    }
  }
  // pet breeding (husbandry): feed pets to breed
  if (S.t % T('petBreedEvery') === 0 && S.pets.length >= 2 && S.pets.length < T('petBreedMax') && Math.random() < T('petBreedP')) {
    const cost = Math.min(2, Math.floor(S.pets.length / 2));
    if (S.food >= cost) {
      S.food -= cost;
      const p = mkPet(HOME.x + rnd(-40, 40), HOME.y + rnd(-40, 40));
      S.pets.push(p);
      log(`The pets had a baby! Welcome, ${p.name}.`);
    }
  }
  // respawn resources (Ecologist steers the pace; default 1 = coded values)
  const eco = ecoStatus();
  if (S.t % Math.max(30, Math.round(150 / eco.treeMul)) === 0) {
    const dead = S.trees.filter(t => t.charges <= 0);
    if (dead.length) pick(dead).charges = rndi(Math.round(T('treeChargesMin')), Math.round(T('treeChargesMax')));
    else if (S.trees.length < 30) S.trees.push(mkTree());
  }
  if (S.t % Math.max(30, Math.round(250 / eco.rockMul)) === 0) {
    const dead = S.rocks.filter(t => t.charges <= 0);
    if (dead.length) pick(dead).charges = rndi(Math.round(T('rockChargesMin')), Math.round(T('rockChargesMax')));
    else if (S.rocks.length < 16) S.rocks.push(mkRock());
  }
  if (S.t % Math.max(20, Math.round(100 / eco.wildMul)) === 0 && S.wild.length < Math.round(8 * eco.wildMul)) {
    const w = mkWild();
    // Custom kinds the living wished into the forest join the respawn stream
    // at a lower rate so a wished rabbit doesn't crowd out the deer.
    if (!['deer', 'boar', 'rabbit', 'goat'].includes(w.kind) && Math.random() < 0.7) return;
    S.wild.push(w);
  }
  // monster spawns
  if (night && S.t % Math.max(5, Math.round(T('monsterEvery'))) === 0) {
    const maxM = Math.min(Math.round(T('monsterMax')), 1 + dayNum() / 2 + S.villagers.length / 4);
    if (S.monsters.length < maxM) {
      const m = mkMonster();
      S.monsters.push(m);
      if (S.monsters.length === 1) log(`A ${m.kind} stalks out of the dark!`);
    }
  }
}

/* ---------------- villagers ---------------- */
function eatAndAge(v) {
  v.age++; v.hunger++;
  if (v.age === DAY) { v.grown = true; log(`${v.name} has grown up and can now work!`); diaryRemember(v, 'grew up and can work now'); }
  if (v.hunger > T('eatAt') && S.food > 0) { S.food--; v.hunger = 0; }
  else if (v.hunger > T('starveAt') && S.food <= 0) { v.hp -= T('starveDmg'); } // starvation
  const ageDays = v.age / DAY;
  if (ageDays > T('oldAge') && Math.random() < T('oldAgeP') * (1 + (ageDays - T('oldAge')) / 20)) {
    v.hp = 0; v.diedOfAge = true;
  }
  if (v.cooldown > 0) v.cooldown--;
}

function villagerTick(v) {
  eatAndAge(v);
  if (v.hp <= 0) return;
  const baby = v.age < DAY;

  if (!S.night) { // ---- day ----
    if (baby) {
      v.task = 'being a baby';
      moveToward(v, HOME.x + v.hx * 0.3, HOME.y + v.hy * 0.3, 1.0);
      return;
    }
    // 👁 Stage 2+: sometimes work stops — someone stands still, staring up at you.
    if (awarenessStage() >= 2 && v.gazeUntil && S.t < v.gazeUntil) {
      v.task = 'staring upward, perfectly still';
      return; // no movement: rooted to the spot
    }
    if (v.gazeUntil && S.t >= v.gazeUntil) v.gazeUntil = 0;
    driftDrives(v, 1);
    // Free will: a being with a strong unmet need may refuse the work order
    // and follow its own urge instead (its wont, set by AI or drives).
    // Starving village overrides: survival first, freedom second.
    if (!v.job && v.wont && !v.wontUsed && process.env.FREEWILL !== 'off') {
      const d = ensureSoul(v).drives;
      const need = Math.max(d.lonely, d.weary, d.hunger * 0.7, d.curious * 0.8);
      const starving = S.food < S.villagers.length;
      if (need > T('refuseNeed') && !starving && Math.random() < T('refuseP')) {
        v.wontUsed = true;
        const act = interpretUrge(v, v.wont, 'villager');
        v.task = act.task;
        if (act.move) { if (moveToward(v, act.move.x, act.move.y, 1.0)) v.wont = null; }
        else v.wont = null;
        if (Math.random() < 0.1) d.lonely = Math.max(0, d.lonely - 10);
        return;
      }
      if (need <= 30) v.wont = null; // content again — back to willing worker
    }
    if (!v.job && !chooseJob(v)) {
      // No orders available: free time, not idleness — follow own urge.
      if (v.wont && process.env.FREEWILL !== 'off') {
        const act = interpretUrge(v, v.wont, 'villager');
        v.task = act.task;
        if (act.move) moveToward(v, act.move.x, act.move.y, 1.0);
        return;
      }
      v.task = 'looking for work'; return;
    }
    if (v.job) doJob(v);
    return;
  }

  // ---- night ----
  if (baby) {
    v.task = 'hiding at the fire';
    moveToward(v, HOME.x + v.hx * 0.3, HOME.y + v.hy * 0.3, 1.4);
    return;
  }
  // 👁 Stage 3+: the vigil — extra bravery on nights you watch.
  const vigil = awarenessStage() >= 3 ? 0.15 : 0;
  const home = { x: HOME.x + v.hx * 0.5, y: HOME.y + v.hy * 0.5 };
  const orders = captainOrders();
  driftDrives(v, 1);
  // Fear is real: monsters near camp raise it; courage (Captain) steadies it.
  if (S.monsters.some(m => dist(m, HOME) < 120)) ensureSoul(v).drives.fear = clamp(ensureSoul(v).drives.fear + 0.3, 0, 100);
  // Free will at night: a terrified unarmed being may bolt for the treeline
  // instead of obeying the shelter order — fear overrules the Captain.
  if (!v.weapon && process.env.FREEWILL !== 'off' && ensureSoul(v).drives.fear > T('fearFlee') && Math.random() < T('fearP')) {
    v.task = 'fleeing in terror, past all orders!';
    const edge = nearest([{ x: 15, y: v.y }, { x: W - 15, y: v.y }, { x: v.x, y: 15 }, { x: v.x, y: H - 15 }], v);
    moveToward(v, edge.x, edge.y, 1.8);
    return;
  }
  if (!v.weapon) {
    // grab a weapon from the stockpile once at camp — whatever kinds exist, wished or coded
    if (dist(v, HOME) < 30) {
      const w = takeSpare();
      if (w) { S.spare[w]--; v.weapon = w; log(`${v.name} grabbed a ${(weaponDef(w) || { label: w }).label} to defend the village!`); }
      else if (orders.unarmed === 'flee') {
        // Captain's scatter order: unarmed villagers run to the map edges
        v.task = 'fleeing into the dark!';
        const edge = nearest([{ x: 15, y: v.y }, { x: W - 15, y: v.y }, { x: v.x, y: 15 }, { x: v.x, y: H - 15 }], v);
        moveToward(v, edge.x, edge.y, 1.6);
        return;
      }
      else { v.task = 'sheltering at the fire'; moveToward(v, home.x, home.y, 1.4); return; }
    } else { v.task = 'running to the fire'; moveToward(v, home.x, home.y, 1.6); return; }
  }
  // armed: engage monsters within the Captain's range of camp
  // ROLE FLUIDITY: pets with a tamed heart fight beside their family, and a
  // tamed monster (wont of belonging) turns its claws on its own kind.
  const foe = nearest(S.monsters.filter(m => dist(m, HOME) < orders.engageRange), v);
  if (foe) {
    const wpn = weaponDef(v.weapon); if (!wpn) { v.weapon = null; return; } // custom weapon retired by a later wish
    v.task = `fighting a ${foe.kind}!`;
    if (dist(v, foe) <= wpn.range) {
      if (v.cooldown <= 0) {
        v.cooldown = Math.round(T('fightCooldown'));
        foe.hp -= wpn.dmg * rnd(0.7, 1.3) * (1 + vigil);
        if (foe.hp <= 0) {
          S.monsters = S.monsters.filter(m => m.id !== foe.id);
          diaryLayToRest(foe, 'monster', `slain by ${v.name} defending the fire`);
          S.stats.kills++;
          log(`${v.name} slew the ${foe.kind}!` + (vigil ? ' For the watcher.' : ''));
          diaryRemember(v, `slew a ${foe.kind} defending the fire`);
          garnish('kill', v.name);
        } else if (Math.random() < wpn.breakP) {
          log(`${v.name}'s ${wpn.label} broke in the fight!`);
          v.weapon = null;
        }
      }
    } else moveToward(v, foe.x, foe.y, 1.4);
    return;
  }
  v.task = 'guarding the fire';
  moveToward(v, home.x, home.y, 1.4);
}

// Pets defend: a pet near a monster harries it (small damage, real risk).
// Tamed monsters turn: wont of belonging/family makes them guard, not hunt.
function petDefenseTick(p) {
  const foe = nearest(S.monsters.filter(m => dist(m, p) < 60), p);
  if (!foe || p.hp <= 0) return false;
  p.task = `snarling at the ${foe.kind}!`;
  if (dist(p, foe) < 12) {
    foe.hp -= rnd(1, 3);
    if (foe.hp <= 0) {
      S.monsters = S.monsters.filter(m => m.id !== foe.id);
      diaryLayToRest(foe, 'monster', `torn out by ${p.name || 'a pet'} defending the fire`);
      S.stats.kills++;
      log(`${p.name || 'A pet'} the ${p.kind || 'beast'} tore out the ${foe.kind}'s throat! The fire howls.`);
      diaryRemember(p, `tore out a ${foe.kind}'s throat defending the fire`);
      garnish('kill', p.name || 'a pet');
    } else if (Math.random() < 0.15) {
      p.hp -= rnd(2, 5); // monsters bite back
      if (p.hp <= 0) {
        S.pets = S.pets.filter(x => x.id !== p.id);
        diaryLayToRest(p, 'pet', 'died defending the fire from the dark');
        log(`${p.name || 'A pet'} died defending the fire!`);
      }
    }
  } else moveToward(p, foe.x, foe.y, 1.8);
  return true;
}

/* ---------------- monsters, animals, pets ---------------- */
function monsterTick(m) {
  if (m.cooldown > 0) m.cooldown--;
  driftDrives(m, 1);
  // TURNED: a monster whose wont is belonging/family guards the fire now —
  // anyone can become anyone. It fights its own kind beside the villagers.
  if (m.tamed && S.villagers.length) {
    const foe = nearest(S.monsters.filter(x => x.id !== m.id && dist(x, HOME) < 170), m);
    if (foe) {
      m.task = `turned — tearing at the ${foe.kind}!`;
      if (dist(m, foe) < 12) {
        if (m.cooldown <= 0) {
          m.cooldown = Math.round(T('monsterCooldown'));
          foe.hp -= rnd(2, 6);
          if (foe.hp <= 0) {
            S.monsters = S.monsters.filter(x => x.id !== foe.id);
            diaryLayToRest(foe, 'monster', `slain by a turned ${m.kind} guarding the fire`);
            S.stats.kills++;
            log(`The turned ${m.kind} slew its own kin! The villagers stare — then cheer.`);
            diaryRemember(m, `turned on its own kin to guard the fire`);
            garnish('kill', 'the turned one');
          }
        }
      } else moveToward(m, foe.x, foe.y, 1.5);
      return;
    }
    m.task = 'turned — keeping the night watch';
    moveToward(m, HOME.x, HOME.y, 1.2);
    return;
  }
  // Free will, predator edition: the monster's own urge can overrule the hunt.
  // A sated one that wants to leave drifts to the treeline; a hungry hunter
  // commits. The wont comes from the AI or from its own drives.
  const d = ensureSoul(m).drives;
  if (process.env.FREEWILL !== 'off' && m.wont && Math.random() < 0.4) {
    const u = m.wont.toLowerCase();
    if (/leave|away|gone|rest|sleep|not hungry|wander|treeline|forest/.test(u)) {
      m.task = m.wont.slice(0, 60);
      const edge = nearest([{ x: 15, y: m.y }, { x: W - 15, y: m.y }, { x: m.x, y: 15 }, { x: m.x, y: H - 15 }], m);
      moveToward(m, edge.x, edge.y, 1.0);
      if (Math.random() < 0.05) m.wont = null;
      return;
    }
  }
  const prey = nearest(S.villagers.filter(v => v.hp > 0), m);
  const tgt = prey && dist(prey, m) < 140 ? prey : HOME;
  if (prey && dist(prey, m) < 140 && dist(prey, m) <= 10) {
    if (m.cooldown <= 0) {
      m.cooldown = Math.round(T('monsterCooldown'));
      prey.hp -= 3 * rnd(0.7, 1.3);
      d.hunger = Math.max(0, d.hunger - 25); // the kill feeds it — sated killers may wander off
      if (prey.hp <= 0 && !prey.loggedDeath) {
        prey.loggedDeath = true;
        S.stats.deaths++;
        log(`${prey.name} was slain by a ${m.kind}!` + (staredAt.has(prey.id) ? ' You were looking right at them.' : ''));
        diaryLayToRest(prey, 'villager', `slain by a ${m.kind}`);
        garnish('death', prey.name);
      }
    }
    return;
  }
  moveToward(m, tgt.x, tgt.y, 1.5);
}

function wander(e, cx, cy, range, speed) {
  driftDrives(e, 0.5);
  // Free will, small edition: a being with its own urge steers its wandering —
  // toward company, away alone, or wherever curiosity pulls. The retarget dice
  // still roll underneath, so this shapes rather than scripts.
  if (process.env.FREEWILL !== 'off' && e.wont) {
    const act = interpretUrge(e, e.wont, e.name ? 'pet' : 'animal');
    if (act.move && Math.random() < 0.3) { e.tx = clamp(act.move.x, 10, W - 10); e.ty = clamp(act.move.y, 10, H - 10); }
    if (Math.random() < 0.02) e.wont = null; // urges fade, new ones come
  }
  if (--e.retarget <= 0 || (Math.abs(e.x - e.tx) < 4 && Math.abs(e.y - e.ty) < 4)) {
    e.tx = clamp(cx + rnd(-range, range), 10, W - 10);
    e.ty = clamp(cy + rnd(-range, range), 10, H - 10);
    e.retarget = rndi(100, 400);
  }
  moveToward(e, e.tx, e.ty, speed);
}

/* ---------------- main tick ---------------- */
function tick() {
  S.t++;
  upkeep();
  // Soul migration: old saves predate drives — ensoul everyone once per tick
  // (cheap: property checks only, freshDrives runs once per being ever).
  for (const v of S.villagers) ensureSoul(v);
  for (const p of S.pets) ensureSoul(p);
  for (const a of S.wild) ensureSoul(a);
  for (const m of S.monsters) ensureSoul(m);
  for (const v of S.villagers) villagerTick(v);
  // Free-will scheduler: a staggered slice of the living consult their own
  // hearts each tick (fire-and-forget — the sim never waits). Rotation by tick
  // means quota cost stays flat no matter the population.
  if (freewillOn() && !brainQuiet()) {
    const living = [...S.villagers.filter(v => v.age >= DAY), ...S.pets, ...S.wild.slice(0, 4), ...S.monsters.slice(0, 3)];
    const slot = S.t % 25;
    const one = living[slot % Math.max(1, living.length)];
    if (one) {
      if (one.age !== undefined) askInstinct(one, 'villager', one.name,
        `an adult villager (${one.trait || 'quiet and watchful'})`, `${one.task || 'resting'}${one.weapon ? ', holding a ' + one.weapon : ', unarmed'}`);
      else if (S.pets.includes(one)) askInstinct(one, 'pet', one.name || 'a pet',
        `a tame ${one.kind || 'animal'} living with villagers`, 'fed and safe by the fire');
      else if (S.monsters.includes(one)) askInstinct(one, 'monster', 'a ' + (one.kind || 'beast'),
        `a hungry ${one.kind || 'creature'} of the dark`, 'circling the village fire, kept back by light');
      else askInstinct(one, 'animal', 'a wild ' + (one.kind || 'animal'),
        `a free wild ${one.kind || 'animal'}`, 'grazing the forest edge');
    }
  }
  // diaries: each evening, one living thing may write (fire-and-forget).
  // Who: rotated by tick so quota stays flat — a villager, a pet, rarely
  // a wild animal or a monster. What: entirely its own (diaryVoice gets only
  // world-facts; the entry's topic is the writer's choice). DIARIES=off
  // disables the words; the world runs on either way.
  if (process.env.DIARIES !== 'off' && freewillOn() && !brainQuiet() && S.t % 25 === 7) {
    const adults = S.villagers.filter(v => v.age >= DAY);
    const cands = [...adults, ...S.pets];
    if (S.wild.length && Math.random() < 0.15) cands.push(pick(S.wild));
    if (S.monsters.length && Math.random() < 0.15) cands.push(pick(S.monsters));
    const one = cands.length ? cands[(S.t >> 2) % cands.length] : null;
    if (one) {
      if (one.age !== undefined) diaryWrite(one, 'villager', one.name, {
        trait: one.trait, task: one.task, weapon: one.weapon, mood: one.mood, wont: one.wont,
        day: dayNum(), night: S.night, pop: S.villagers.length,
        food: Math.floor(S.food), deaths: S.stats.deaths, happened: one.happened || [],
      });
      else if (S.pets.includes(one)) diaryWrite(one, 'pet', one.name || 'a pet', {
        sub: one.kind || 'animal', day: dayNum(), night: S.night, pop: S.villagers.length,
        food: Math.floor(S.food), deaths: S.stats.deaths, happened: one.happened || [],
      });
      else if (S.monsters.includes(one)) diaryWrite(one, 'monster', 'a ' + (one.kind || 'beast'), {
        sub: one.kind || 'beast', day: dayNum(), night: S.night, pop: S.villagers.length,
        food: Math.floor(S.food), deaths: S.stats.deaths, happened: one.happened || [],
      });
      else diaryWrite(one, 'wild', 'a wild ' + (one.kind || 'animal'), {
        sub: one.kind || 'animal', day: dayNum(), night: S.night, pop: S.villagers.length,
        food: Math.floor(S.food), deaths: S.stats.deaths, happened: one.happened || [],
      });
    }
  }
  // deaths (hunt injuries, starvation, age outside combat) — diaries are kept
  for (const v of S.villagers) {
    if (v.hp <= 0 && !v.loggedDeath) {
      v.loggedDeath = true;
      S.stats.deaths++;
      log((v.diedOfAge ? `${v.name} died peacefully at a ripe old age.` : `${v.name} has died!`)
        + (staredAt.has(v.id) && !v.diedOfAge ? ' You were looking right at them.' : ''));
      diaryLayToRest(v, 'villager', v.diedOfAge ? 'died peacefully at a ripe old age' : 'died');
    }
  }
  S.villagers = S.villagers.filter(v => v.hp > 0);
  for (const m of S.monsters) monsterTick(m);
  for (const a of S.wild) wander(a, a.x, a.y, 60, 0.4);
  for (const p of S.pets) {
    if (!petDefenseTick(p)) { // fighters first, wanderers second
      wander(p, HOME.x, HOME.y, 90, 0.6);
      if (Math.random() < T('petScrapP')) S.food++; // the odd scraps pets dig up
    }
  }
  // collapse: everyone died -> fresh settlement, keep log + stats + AWARENESS + MEMORIAL (it remembers you)
  if (!S.villagers.length) {
    const stats = S.stats, logs = S.logs, used = S.usedNames;
    const t = S.t, bw = S.brainWeights, bn = S.brainNote, bd = S.brainDay;
    const presence = S.presence || freshPresence();
    const memorial = Array.isArray(S.memorial) ? S.memorial : []; // the dead stay dead, and stay READ
    const diaryFeed = Array.isArray(S.diaryFeed) ? S.diaryFeed : [];
    newGame();
    S.t = t; S.stats = stats; S.logs = logs; S.usedNames = used; S.presence = presence;
    S.memorial = memorial; S.diaryFeed = diaryFeed;
    S.brainWeights = bw; S.brainNote = bn; S.brainDay = bd; namePool = [];
    // eco/orders reset to coded defaults on collapse — the council re-learns
    brain.remember('The village fell and settlers started over. Avoid whatever led to this.', 'collapse');
    log('The village has fallen! Four new settlers arrive to start over.');
    log('👁 The new settlers stare at the sky a little too quickly. As if something told them. About you.');
  }
}

// 💬 The talk box: a viewer asks something; a villager answers in character.
// Cooldowns per socket (30 s) + global (10 s) so quota can't be drained by spam.
// Every failure is silent-ish: the villager just doesn't answer (coded shrug).
let lastTalkAt = 0;
function handleTalk(ws, m) {
  try {
    const now = Date.now();
    if (now - (ws._talkAt || 0) < 30000 || now - lastTalkAt < 10000) {
      ws.send(JSON.stringify({ type: 'talk', ok: false, wait: true }));
      return;
    }
    const text = String(m.text || '').slice(0, 200).trim();
    if (text.length < 2) return;
    const to = S.villagers.find(v => v.id === m.to && v.age >= DAY)
      || pick(S.villagers.filter(v => v.age >= DAY))
      || S.villagers[0];
    if (!to) { ws.send(JSON.stringify({ type: 'talk', ok: false })); return; }
    if (!brain.status.enabled && !brain.status.blEnabled && !brain.status.groqEnabled) {
      log(`💬 You ask ${to.name}: “${text}”`);
      log(`💬 ${to.name} opens their mouth, but no voice comes out. (No API key on this server — the brain is off.)`);
      ws.send(JSON.stringify({ type: 'talk', ok: false }));
      return; // don't burn cooldowns on a brain that can never answer
    }
    ws._talkAt = now; lastTalkAt = now;
    if (S.presence) S.presence.talks = (S.presence.talks || 0) + 1;
    log(`💬 You ask ${to.name}: “${text}”`);
    ws.send(JSON.stringify({ type: 'talk', ok: true, name: to.name }));
    brain.converse({
      name: to.name, trait: to.trait, task: to.task, weapon: to.weapon,
      day: dayNum(), night: S.night, pop: S.villagers.length,
      food: Math.floor(S.food), deaths: S.stats.deaths,
      aware: awarenessStage(),
      rites: ((S.presence && S.presence.rites) || []).slice(-3).map(r => r.text),
    }, text).then(words => {
      if (words) log(`💬 ${to.name} answers: “${words}”`);
      else if (!brain.status.enabled && !brain.status.blEnabled && !brain.status.groqEnabled) log(`💬 ${to.name} opens their mouth, but no voice comes out. (No API key on this server — the brain is off.)`);
      else if ((brain.status.quotaPausedUntil && Date.now() < brain.status.quotaPausedUntil)
        && (!brain.status.blEnabled || (brain.status.blPausedUntil && Date.now() < brain.status.blPausedUntil))
        && (!brain.status.groqEnabled || (brain.status.groqPausedUntil && Date.now() < brain.status.groqPausedUntil)))
        log(`💬 ${to.name} stares at you, then goes back to ${to.task}. (All brains resting — OpenRouter: ${brain.status.quotaReason || 'no credits'}; BazaarLink: ${brain.status.blPauseReason || 'paused'}; Groq: ${brain.status.groqPauseReason || 'paused'}.)`);
      else if (brain.status.quotaPausedUntil && Date.now() < brain.status.quotaPausedUntil) log(`💬 ${to.name} stares at you, then goes back to ${to.task}. (OpenRouter out of credits — rotating to paid lanes…)`);
      else if (brain.status.blPausedUntil && Date.now() < brain.status.blPausedUntil) log(`💬 ${to.name} stares at you, then goes back to ${to.task}. (BazaarLink lane resting: ${brain.status.blPauseReason || 'paused'}.)`);
      else if (brain.status.groqPausedUntil && Date.now() < brain.status.groqPausedUntil) log(`💬 ${to.name} stares at you, then goes back to ${to.task}. (Groq lane resting: ${brain.status.groqPauseReason || 'paused'} — back within the hour or at UTC midnight.)`);
      else log(`💬 ${to.name} stares at you, then goes back to ${to.task}. (The words didn't come: ${brain.status.lastError || brain.status.blLastError || brain.status.groqLastError || 'AI call failed'}.)`);
    }).catch(() => {
      log(`💬 ${to.name} stares at you, then goes back to ${to.task}.`);
    });
  } catch (_) { /* never break the socket on a talk */ }
}

/* ---------------- snapshot for viewers ---------------- */
function snapshot() {
  return {
    t: S.t, day: dayNum(), clock: clockOf(tod()), night: S.night,
    pop: S.villagers.length, cap: popCap(),
    wood: S.wood, stone: Math.floor(S.stone), food: Math.floor(S.food),
    spare: { ...S.spare }, huts: S.huts, hutPos: S.hutPos,
    brain: (brain.status.enabled || brain.status.blEnabled || brain.status.groqEnabled) ? {
      note: S.brainNote, weights: S.brainWeights, day: S.brainDay,
      model: brain.status.strategyModel, ok: brain.status.lastStrategyOk,
      eco: S.eco || null, orders: S.orders || null,
      evo: evolver.evoStatus(),
      quotaPausedUntil: brain.status.quotaPausedUntil || 0,
      quotaReason: brain.status.quotaReason || null,
      orCooling: (brain.orCoolingShort || (() => []))(),
      bl: brain.status.blEnabled ? {
        model: brain.status.blModel, ok: brain.status.blLastOk, calls: brain.status.blCalls,
        pausedUntil: brain.status.blPausedUntil || 0, reason: brain.status.blPauseReason || null,
        error: brain.status.blLastError || null,
      } : null,
      groq: brain.status.groqEnabled ? {
        model: brain.status.groqModel, ok: brain.status.groqLastOk, calls: brain.status.groqCalls,
        pausedUntil: brain.status.groqPausedUntil || 0, reason: brain.status.groqPauseReason || null,
        error: brain.status.groqLastError || null,
      } : null,
    } : null,
    stats: { ...S.stats },
    pets: S.pets.length, monsters: S.monsters.length,
    aware: awarenessStage(),
    wishes: (S.wishes || []).slice(-5).map(w => ({ from: w.from, kind: w.kind, wish: w.wish, day: w.day, granted: !!w.granted })),
    presence: S.presence ? {
      views: S.presence.views, gazes: S.presence.gazes, vigils: S.presence.vigils,
      addresses: S.presence.addresses, rites: S.presence.rites.slice(-6),
      watchSec: S.presence.watchSec || 0,
    } : null,
    villagers: S.villagers.map(v => ({
      id: v.id, name: v.name, x: Math.round(v.x), y: Math.round(v.y),
      age: Math.floor(v.age / DAY), baby: v.age < DAY, carry: !!(v.job && v.job.carry),
      hp: Math.max(0, Math.ceil(v.hp)), weapon: v.weapon, task: v.task,
      trait: v.trait || null, gazing: !!(v.gazeUntil && S.t < v.gazeUntil),
      mood: v.mood || 'calm', wont: v.wont || null, // free will: visible heart
      diary: (Array.isArray(v.diary) ? v.diary.slice(-DIARY_SEND) : []).map(diaryEntry),
    })),
    trees: S.trees.map(t => ({ x: Math.round(t.x), y: Math.round(t.y), charges: t.charges })),
    rocks: S.rocks.map(t => ({ x: Math.round(t.x), y: Math.round(t.y), charges: t.charges })),
    wild: S.wild.map(a => ({ kind: a.kind, x: Math.round(a.x), y: Math.round(a.y),
      diary: (Array.isArray(a.diary) ? a.diary.slice(-1) : []).map(diaryEntry) })),
    petList: S.pets.map(p => ({ name: p.name, kind: p.kind, x: Math.round(p.x), y: Math.round(p.y), tamedMonster: !!p.tamedMonster,
      diary: (Array.isArray(p.diary) ? p.diary.slice(-2) : []).map(diaryEntry) })),
    monsterList: S.monsters.map(m => ({ kind: m.kind, x: Math.round(m.x), y: Math.round(m.y), hp: Math.ceil(m.hp),
      diary: (Array.isArray(m.diary) ? m.diary.slice(-2) : []).map(diaryEntry) })),
    structures: (S.structures || []).map(s => ({ kind: s.kind, label: s.label, x: s.x, y: s.y, by: s.by })),
    shapes: { ...(S.custom.shapes || {}) }, // silhouette specs the living wished into being
    tuning: { ...(S.custom.tuning || {}) }, // the living's own laws, visible
    jobs: Object.keys((S.custom.jobs) || {}), buildings: Object.keys((S.custom.buildings) || {}),
    // 📖 diaries: the most recent voices, newest entry each — full diaries ride
    // the per-being rows below; the feed tells the viewer who has written.
    // memorial: diaries of the dead — the village forgets no words now.
    diaries: diarySnapshot(),
    memorial: Array.isArray(S.memorial)
      ? S.memorial.slice(-MEMORIAL_SEND).map(m => ({
          writer: m.writer, kind: m.kind, fromDay: m.fromDay, toDay: m.toDay,
          cause: m.cause, entries: (m.entries || []).slice(-DIARY_SEND).map(diaryEntry),
        }))
      : [],
  };
}

/* 📖 Diary snapshot: recent writers (newest entry each) + newest entries on
 * every villager/pet/monster/wild row. Capped so one snapshot stays small:
 * DIARY_WRITERS_SEND writers × 1 entry in the feed, DIARY_SEND entries on
 * the slowest rows (pets/monsters/wild carry 1–2). Villagers carry more —
 * they are the ones you talk to. */
function diaryEntry(d) { return { day: d.day, text: d.text }; }
function diarySnapshot() {
  const out = [];
  try {
    const feed = (Array.isArray(S.diaryFeed) ? S.diaryFeed : []).slice(-DIARY_WRITERS_SEND);
    for (const f of feed) {
      const e = findBeing(f.writer, f.kind);
      if (!e || !Array.isArray(e.diary) || !e.diary.length) continue;
      const last = e.diary[e.diary.length - 1];
      out.push({ writer: f.writer, kind: f.kind, day: last.day, text: last.text });
    }
  } catch (_) { /* a broken diary never breaks the snapshot */ }
  return out.slice(-DIARY_WRITERS_SEND);
}
function findBeing(writer, kind) {
  if (!writer) return null;
  if (kind === 'villager' || !kind) {
    const v = S.villagers.find(v => v.name === writer);
    if (v) return v;
  }
  if (kind === 'pet' || !kind) {
    const p = S.pets.find(p => (p.name || 'a pet') === writer);
    if (p) return p;
  }
  // monsters + wild have no stable names — match by kind label
  const label = String(writer).replace(/^a (wild |tame )?/, '');
  return S.monsters.find(m => m.kind === label) || S.wild.find(a => a.kind === label) || null;
}

/* ---------------- persistence ---------------- */
function save() {
  try {
    const data = JSON.stringify({ ...S, usedNames: [...S.usedNames], namePool, savedAt: Date.now() });
    fs.writeFileSync(SAVE_PATH + '.tmp', data);
    fs.renameSync(SAVE_PATH + '.tmp', SAVE_PATH);
  } catch (e) { console.error('save failed:', e.message); }
}
function load() {
  if (!fs.existsSync(SAVE_PATH)) { newGame(); return 0; }
  const raw = JSON.parse(fs.readFileSync(SAVE_PATH, 'utf8'));
  raw.usedNames = new Set(raw.usedNames || []);
  namePool = Array.isArray(raw.namePool)
    ? raw.namePool.filter(n => raw.usedNames.has(n))
    : [];
  delete raw.namePool;
  S = raw;
  // Migration: saves predating the living-world registries gain them empty —
  // the base tables carry on; wishes will fill the custom shelves.
  if (!Array.isArray(S.diaryFeed)) S.diaryFeed = []; // 📖 recent diary writers; empty = no one has written yet
  if (!Array.isArray(S.memorial)) S.memorial = []; // 📖 diaries of the dead; empty = no one mourned yet
  else if (S.memorial.length > MEMORIAL_KEEP) S.memorial = S.memorial.slice(-MEMORIAL_KEEP);
  if (!S.custom || typeof S.custom !== 'object') S.custom = { weapons: {}, wild: [], monsters: [] };
  if (!S.custom.weapons || typeof S.custom.weapons !== 'object') S.custom.weapons = {};
  if (!Array.isArray(S.custom.wild)) S.custom.wild = [];
  if (!Array.isArray(S.custom.monsters)) S.custom.monsters = [];
  // New registries (jobs, buildings, names, tuning, shapes): empty = coded defaults.
  if (!S.custom.tuning || typeof S.custom.tuning !== 'object') S.custom.tuning = {};
  if (!S.custom.jobs || typeof S.custom.jobs !== 'object') S.custom.jobs = {};
  if (!S.custom.buildings || typeof S.custom.buildings !== 'object') S.custom.buildings = {};
  if (!S.custom.shapes || typeof S.custom.shapes !== 'object') S.custom.shapes = {};
  if (!S.structures || !Array.isArray(S.structures)) S.structures = [];
  // 📖 Diary migration: cap any overgrown diaries from an older build; drop
  // happened-lists (prompt context only — rebuilt by life, never saved big).
  try {
    for (const list of [S.villagers, S.pets, S.wild, S.monsters]) {
      for (const e of (list || [])) {
        if (Array.isArray(e.diary) && e.diary.length > DIARY_KEEP) e.diary = e.diary.slice(-DIARY_KEEP);
        if (Array.isArray(e.happened) && e.happened.length > 6) e.happened = e.happened.slice(-6);
      }
    }
    if (Array.isArray(S.diaryFeed) && S.diaryFeed.length > DIARY_WRITERS_SEND * 2)
      S.diaryFeed = S.diaryFeed.slice(-DIARY_WRITERS_SEND * 2);
  } catch (_) { /* a broken diary never breaks a load */ }
  const missedMs = Date.now() - (raw.savedAt || Date.now());
  const missed = Math.min(MAX_CATCHUP, Math.floor(missedMs / (1000 / TPS)));
  pendingLogs = [];
  if (missed > 200) brainQuietUntil = Date.now() + 90000; // big replay: hush garnish 90 s past boot
  for (let i = 0; i < missed; i++) tick();
  const offMins = Math.round(missedMs / 60000);
  pendingLogs = [];
  if (missed > 0) log(`Server was off for ~${offMins} min; fast-forwarded ${missed} ticks.`);
  return missed;
}

/* ---------------- server ---------------- */
let pendingLogs = [];
const clients = new Set();

const server = http.createServer((req, res) => {
  let file = req.url === '/' ? '/index.html' : req.url.split('?')[0];
  const fp = path.join(__dirname, 'public', path.normalize(file).replace(/^(\.\.[/\\])+/, ''));
  fs.readFile(fp, (err, data) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    const type = fp.endsWith('.html') ? 'text/html' : fp.endsWith('.js') ? 'text/javascript' : fp.endsWith('.css') ? 'text/css' : 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type });
    res.end(data);
  });
});
const wss = new WebSocketServer({ server });
wss.on('connection', ws => {
  clients.add(ws);
  // 👁 A new watcher arrives. The village feels it.
  if (S.presence) {
    S.presence.views++;
    if (S.presence.views === 1) {
      setTimeout(() => {
        if (awarenessStage() === 0) {
          log('👁 Something brushed the edge of the world. The fire flickered, though no wind blew.');
        }
      }, 30000); // first visit: a flicker after 30 s — the village almost notices
    }
  }
  ws.send(JSON.stringify({ type: 'init', snap: snapshot(), logs: S.logs.slice(-LOG_SEND) }));
  // Heartbeats from the viewer (every ~10 s): presence accrues; address requests answered at stage 4.
  let addrCooldown = 0;
  ws.on('message', raw => {
    try {
      const m = JSON.parse(raw);
      // 💬 Talking to the village: { type:'talk', to:<id|null>, text } — you ask,
      // a villager answers through the AI storyteller. Rate-limited, never blocks.
      if (m.type === 'talk') {
        handleTalk(ws, m);
        return;
      }
      if (m.type !== 'here') return;
      const out = markPresence('tick');
      if (S.night) S.presenceTicksWatchedNight = (S.presenceTicksWatchedNight || 0) + 1;
      // The viewer's open eye rests on a specific villager (sent with each heartbeat).
      if (typeof m.stare === 'number') staredAt.add(m.stare);
      if (out && out.gaze) {
        const v = S.villagers.find(v => v.id === out.gaze);
        if (v && v.age >= DAY) {
          v.job = null;
          v.gazeUntil = S.t + 300; // one full minute, motionless, facing you
          if (out.uneasy) {
            markPresence('stare'); // counts toward the 3 rites that wake stage 2
            if (Math.random() < 0.3) log(`👁 ${v.name} stopped mid-step and stared at the sky for a long moment, then shook it off.`);
          } else markPresence('stare');
          ws.send(JSON.stringify({ type: 'gaze', id: v.id, name: v.name }));
        }
      }
      if (m.ask === true && Date.now() > addrCooldown) {
        addrCooldown = Date.now() + 120000; // one addressing per 2 min max
        if (markPresence('address')) {
          const v = pick(S.villagers.filter(v => v.age >= DAY) || S.villagers) || S.villagers[0];
          if (v) {
            const line = `👁 ${v.name} steps to the fire, looks straight up, and says aloud:`;
            log(line);
            ws.send(JSON.stringify({ type: 'address', id: v.id, name: v.name }));
            // The actual words arrive async from the storyteller; never blocks the tick.
            brain.addressYou({
              name: v.name, trait: v.trait, day: dayNum(),
              pop: S.villagers.length, deaths: S.stats.deaths,
              rites: (S.presence.rites || []).slice(-3).map(r => r.text),
            }).then(words => { if (words) log(`👁 “${words}”`); }).catch(() => {});
          }
        }
      }
    } catch (_) { /* malformed heartbeat — ignore */ }
  });
  ws.on('close', () => clients.delete(ws));
});

// 👁 The watched world stares back: each heartbeat says which villager the
// viewer's eye is resting on. The village notices who gets looked AT.
let staredAt = new Set();

function broadcast() {
  const msg = JSON.stringify({ type: 'tick', snap: snapshot(), newLogs: pendingLogs });
  pendingLogs = [];
  for (const ws of clients) {
    if (ws.readyState === 1) ws.send(msg);
  }
}

/* ---------------- boot ---------------- */
if (process.argv.includes('--smoke')) {
  // Headless validation for the evolver: run N ticks without network, exit 0
  // + SMOKE_OK on success. SMOKE_STATE env points persistence at a temp file
  // so the live state.json is never touched.
  const n = parseInt(process.argv[process.argv.indexOf('--smoke') + 1] || '600', 10) || 600;
  load();
  for (let i = 0; i < n; i++) tick();
  const snap = snapshot();
  JSON.stringify(snap); // must serialize
  if (!Number.isFinite(snap.wood) || !Number.isFinite(snap.food) || !Number.isFinite(snap.stone)) {
    console.error('SMOKE_FAIL: NaN resource');
    process.exit(1);
  }
  if (!Array.isArray(snap.villagers)) { console.error('SMOKE_FAIL: no villagers array'); process.exit(1); }
  console.log(`SMOKE_OK ticks=${n} pop=${snap.villagers.length} day=${snap.day}`);
  process.exit(0);
}
function ecoStatus() { // Ecologist's respawn multipliers (1 = coded default)
  return S.eco || { treeMul: 1, rockMul: 1, wildMul: 1 };
}

/* ---------------- wishes: the living ask for what they need ----------------
 * At each dusk, up to 3 speakers are chosen — by HARDSHIP, not at random:
 * hungry villagers, the unarmed, monster-slain mourners' kin, hungry pets,
 * and (rarely) the monsters circling the fire. Each speaks ONE wish in its own
 * voice via the AI. Wishes persist on S.wishes; the Architect reads them at
 * the next evolution and may grant one in code. Granted wishes are logged in
 * the voice of the village, never as code. */
const WISH_COOLDOWN_TICKS = DAY; // at most one Wishing Hour per game-day
function villageHardship(v) {
  let h = [];
  if (S.food < S.villagers.length * 2) h.push('the storehouse is nearly empty and bellies ache');
  if (!v.weapon && S.night === false) h.push('night is coming and they have no weapon');
  if (S.monsters.length > 4) h.push('monsters crowd the dark beyond the fire');
  if (v.hp < 15) h.push('they are hurt and weak');
  if (S.villagers.length >= popCap() - 1) h.push('there is no room to sleep and newborns have nowhere to go');
  return h.length ? h.join('; ') : null;
}
async function gatherWishes() {
  if (process.env.WISHES === 'off') return;
  if (!brain.status.enabled && !brain.status.blEnabled && !brain.status.groqEnabled) return;
  if (brainQuiet()) return; // boot/catch-up hush
  if (S.t - (S.lastWishAt || -WISH_COOLDOWN_TICKS) < WISH_COOLDOWN_TICKS) return;
  S.lastWishAt = S.t;
  if (!Array.isArray(S.wishes)) S.wishes = [];
  const speakers = [];
  const adults = S.villagers.filter(v => v.age >= DAY);
  const needy = adults.filter(villageHardship);
  const pool = needy.length ? needy : adults;
  for (let i = 0; i < 2 && pool.length; i++) {
    const v = pool.splice(Math.floor(Math.random() * pool.length), 1)[0];
    speakers.push({ kind: 'villager', name: v.name, trait: v.trait, task: v.task, weapon: v.weapon, hardship: villageHardship(v), day: dayNum(), pop: S.villagers.length, food: Math.floor(S.food), deaths: S.stats.deaths });
  }
  if (S.pets.length && Math.random() < 0.5) {
    const p = pick(S.pets);
    speakers.push({ kind: 'pet', name: p.name, sub: p.kind, hardship: S.food < 5 ? 'food is scarce even for the tame ones' : null });
  }
  if (S.monsters.length >= 3 && Math.random() < 0.3) {
    const m = pick(S.monsters);
    speakers.push({ kind: 'monster', name: m.kind, sub: m.kind, night: true, hardship: 'the fire keeps you hungry' });
  }
  if (!speakers.length) return;
  log(`🌙 The Wishing Hour: ${speakers.map(s => s.name).join(', ')} speak${speakers.length === 1 ? 's' : ''} what the heart needs…`);
  for (const s of speakers) {
    try {
      const w = await brain.wishVoice(s);
      if (!w) continue;
      S.wishes.push({ kind: s.kind, from: s.name, wish: w.wish, why: w.why, day: dayNum(), granted: false });
      if (S.wishes.length > 12) S.wishes = S.wishes.slice(-12);
      const voice = s.kind === 'villager' ? `💭 ${s.name} wishes: “${w.wish}” — ${w.why}.`
        : s.kind === 'pet' ? `💭 ${s.name} the ${s.sub} pads around the fire, wanting: “${w.wish}” — ${w.why}.`
        : `💭 From the dark beyond the fire, a ${s.sub} hungers: “${w.wish}” — ${w.why}.`;
      log(voice);
    } catch (_) { /* one silent voice never breaks the hour */ }
  }
}

/* Wishes the Architect may read: ungranted ones, newest first (max 5). */
function pendingWishes() {
  if (!Array.isArray(S.wishes)) return [];
  return S.wishes.filter(w => !w.granted).slice(-5);
}

/* Night-council state, set by the Captain sub-brain. */
function captainOrders() {
  const base = S.orders || { engageRange: 170, unarmed: 'hide' };
  const guardBonus = Array.isArray(S.structures) ? S.structures.reduce((a, s) => {
    const b = ((S.custom.buildings) || {})[s.kind];
    return a + ((b && b.effect && b.effect.guard) || 0);
  }, 0) : 0;
  return { ...base, engageRange: base.engageRange + guardBonus };
}

async function runCouncil() { // ecologist + captain, staggered so failures stay independent
  if (!brain.status.enabled && !brain.status.blEnabled && !brain.status.groqEnabled) return;
  try {
    const eco = await brain.ecologist({
      treesAlive: S.trees.filter(t => t.charges > 0).length, treesTotal: S.trees.length,
      rocksAlive: S.rocks.filter(t => t.charges > 0).length, rocksTotal: S.rocks.length,
      wild: S.wild.length, pets: S.pets.length,
    });
    if (eco) {
      S.eco = { treeMul: eco.treeMul, rockMul: eco.rockMul, wildMul: eco.wildMul };
      if (eco.note) log(`🌿 The Ecologist notes: "${eco.note}"`);
    }
  } catch (_) { /* keep coded respawn */ }
  try {
    const cap = await brain.captain({
      night: S.night, monsters: S.monsters.length,
      armed: S.villagers.filter(v => v.weapon).length, pop: S.villagers.length,
      weapons: S.spare.spear + S.spare.stones + S.spare.torch,
      recentDeaths: S.logs.filter(l => /died|slain/i.test(l.msg)).slice(-3).map(l => l.msg).join(' | ') || 'none',
    });
    if (cap) {
      S.orders = { engageRange: cap.engageRange, unarmed: cap.unarmed };
      if (cap.note) log(`🛡️ The Captain orders: "${cap.note}"`);
    }
  } catch (_) { /* hold coded positions */ }
}

/* Creation hook for the evolver: the living wished for something that doesn't
 * exist — register it into S.custom so the world itself grows. Weapons become
 * craftable with their wished cost; wild kinds start spawning at the forest
 * edge; monster kinds join the night. Rollback pops the registration.
 * Returns { error } or {} — never throws. */
let customRollback = null;
function grantCustom(domain, spec) {
  try {
    if (domain === '__rollback') {
      if (typeof customRollback === 'function') { try { customRollback(); } catch (_) {} }
      customRollback = null;
      return {};
    }
    if (!S.custom) S.custom = { weapons: {}, wild: [], monsters: [] };
    if (domain === 'weapon') {
      if (S.custom.weapons[spec.key]) return { error: `${spec.key} already exists` };
      const prev = S.custom.weapons[spec.key];
      S.custom.weapons[spec.key] = { dmg: spec.dmg, range: spec.range, breakP: spec.breakP, label: spec.name };
      if (!S.custom.createdCosts) S.custom.createdCosts = {};
      S.custom.createdCosts[spec.key] = { wood: spec.cost.wood || 0, stone: spec.cost.stone || 0 };
      S.spare[spec.key] = S.spare[spec.key] || 0;
      customRollback = () => { delete S.custom.weapons[spec.key]; delete S.spare[spec.key]; delete S.custom.createdCosts[spec.key]; if (prev) S.custom.weapons[spec.key] = prev; };
      // Announce + seed: the wisher's weapon appears in the stockpile first.
      S.spare[spec.key]++;
      log(`🌟 The world itself answers: the ${spec.name} exists now. One rests by the fire, waiting for a hand.`);
      return {};
    }
    if (domain === 'wild') {
      if (wildKinds().includes(spec.kind)) return { error: `${spec.kind} already roams` };
      S.custom.wild.push({ kind: spec.kind, label: spec.label });
      customRollback = () => {
        for (const a of S.wild.filter(a => a.kind === spec.kind)) diaryLayToRest(a, 'wild', `the ${spec.label}s were unmade — wished out of the world`);
        S.custom.wild = S.custom.wild.filter(w => w.kind !== spec.kind); S.wild = S.wild.filter(a => a.kind !== spec.kind);
      };
      const p = freeSpot();
      S.wild.push({ id: S.nextId++, kind: spec.kind, x: p.x, y: p.y, tx: p.x, ty: p.y, retarget: 0 });
      log(`🌟 The world itself answers: ${spec.label}s roam the forest now. The first one steps out of the treeline.`);
      return {};
    }
    if (domain === 'monster') {
      if (monsterKinds().includes(spec.kind)) return { error: `${spec.kind} already hunts` };
      S.custom.monsters.push({ kind: spec.kind, label: spec.label, hp: spec.hp });
      customRollback = () => {
        for (const m of S.monsters.filter(m => m.kind === spec.kind)) diaryLayToRest(m, 'monster', `the ${spec.label}s were unmade — wished out of the world`);
        S.custom.monsters = S.custom.monsters.filter(m => m.kind !== spec.kind); S.monsters = S.monsters.filter(m => m.kind !== spec.kind);
      };
      log(`🌟 The dark itself answers: ${spec.label}s hunt the night now. The villagers shiver without knowing why.`);
      return {};
    }
    if (domain === 'job') {
      // A new WAY OF LIVING: fishing, farming, whatever the heart named.
      if (jobDef(spec.key) || ['wood', 'stone', 'hunt', 'tame', 'craft', 'build'].includes(spec.key)) return { error: `${spec.key} is already a way of living` };
      const prev = S.custom.jobs[spec.key];
      S.custom.jobs[spec.key] = { go: spec.go, work: spec.work, back: spec.back, verb: spec.verb, need: spec.need, ticks: spec.ticks, yield: spec.yield, hurtP: spec.hurtP, hurtMin: spec.hurtMin, hurtMax: spec.hurtMax, tameP: spec.tameP };
      customRollback = () => { delete S.custom.jobs[spec.key]; if (prev) S.custom.jobs[spec.key] = prev; };
      log(`🌟 A new way of living: the village learns ${spec.verb || spec.key}! The ${spec.label || spec.key} joins the day's round.`);
      return {};
    }
    if (domain === 'building') {
      if (S.custom.buildings[spec.key]) return { error: `${spec.key} already stands` };
      const prev = S.custom.buildings[spec.key];
      S.custom.buildings[spec.key] = { key: spec.key, label: spec.label, cost: spec.cost, shape: spec.shape, effect: spec.effect };
      if (spec.shape) S.custom.shapes[spec.key] = { building: spec.shape };
      customRollback = () => { delete S.custom.buildings[spec.key]; delete S.custom.shapes[spec.key]; if (prev) S.custom.buildings[spec.key] = prev; };
      log(`🌟 The skyline changes: the village raises its first ${spec.label}! ${spec.by || 'Someone'} dreamed it, everyone built it.`);
      return {};
    }
    if (domain === 'tuning') {
      // A law of the world, retuned: gentler hunger, bolder births…
      if (!(spec.key in BASE_TUNING)) return { error: `unknown law ${spec.key}` };
      const prev = S.custom.tuning[spec.key];
      S.custom.tuning[spec.key] = spec.value;
      customRollback = () => { if (prev === undefined) delete S.custom.tuning[spec.key]; else S.custom.tuning[spec.key] = prev; };
      log(`🌟 The world's own law shifts: ${spec.label || spec.key} is now ${spec.value}. Nobody voted — everybody needed it.`);
      return {};
    }
    if (domain === 'shape') {
      // A true new silhouette: body/legs/ears/tail/wings/hue for a wished kind.
      S.custom.shapes[spec.kind] = { ...(S.custom.shapes[spec.kind] || {}), ...spec.shape, horror: !!spec.horror };
      customRollback = () => { delete S.custom.shapes[spec.kind]; };
      log(`🌟 A new shape walks the world: ${spec.label || spec.kind} looks like nothing that came before.`);
      return {};
    }
    return { error: `unknown domain ${domain}` };
  } catch (e) { return { error: String(e.message || e).slice(0, 120) }; }
}

let evoTimer = null;
function scheduleEvolution() {
  if (!brain.status.enabled && !brain.status.blEnabled && !brain.status.groqEnabled) return;
  clearTimeout(evoTimer);
  const run = () => {
    // skip while night combat is hot — evolve in calmer moments
    if (S.monsters.length > 6) { evoTimer = setTimeout(run, 10 * 60 * 1000); return; }
    evolver.evolveCycle(stateSummary(), {
      onLog: msg => log(msg),
      onApplied: () => { // code changed and passed all tests: save, then planned restart
        save();
        log('🔄 Restarting with the new code…');
        setTimeout(() => process.exit(42), 3000); // 42 = watchdog: planned restart
      },
      onGranted: (name, record) => { // a living thing's wish came true — mark it, tell the village
        if (Array.isArray(S.wishes)) {
          for (const w of S.wishes) if (!w.granted && w.from === name) { w.granted = true; break; }
        }
        log(`🌟 ${name}'s wish came true: "${record.title}". The village marvels — the world itself listened.`);
        brain.remember(`${name} wished for "${record.title}" and the world granted it.`, 'wish');
      },
      grantCustom, // creations: the living expanding their own world, no code written
    }, pendingWishes()).finally(() => {
      // next attempt after cooldown (evolver enforces it too — belt & braces)
      evoTimer = setTimeout(run, parseInt(process.env.EVO_COOLDOWN_MS || String(6 * 3600 * 1000), 10));
    });
  };
  evoTimer = setTimeout(run, parseInt(process.env.EVO_FIRST_IN_MS || '1800000', 10)); // 30 min after boot
}

load();
if (brain.status.enabled || brain.status.blEnabled || brain.status.groqEnabled) {
  runStrategy(); // ~1 call now
  // stagger the rest so a fresh boot doesn't stampede one lane's rate limit:
  // council (2 calls) after 30 s, name pool (up to 4 calls) after 90 s, evolution after 30 min
  setTimeout(runCouncil, 30000);
  setTimeout(refillNames, 90000);
  scheduleEvolution();
}
else console.log('No AI keys (OPENROUTER_API_KEY / BAZAARLINK_API_KEY / GROQ_API_KEY) - running on coded rules only.');
console.log(`Village simulation live: day ${dayNum()}, ${S.villagers.length} villagers.`);
server.listen(PORT, () => console.log(`Watch at http://localhost:${PORT}`));
const loop = setInterval(() => { tick(); broadcast(); }, 1000 / TPS);
setInterval(save, 30000);
function shutdown() { clearInterval(loop); save(); console.log('Village saved. Goodnight.'); process.exit(0); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
