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

const W = 800, H = 500;
const HOME = { x: 400, y: 250 };

const WEAPONS = {
  spear:  { dmg: 10, range: 16, breakP: 0.04, label: 'spear' },
  stones: { dmg: 5,  range: 70, breakP: 0.06, label: 'throwing stones' },
  torch:  { dmg: 8,  range: 14, breakP: 0.08, label: 'fire torch' },
};

const PERSON_NAMES = ['Ash','Bram','Cora','Dain','Elsa','Finn','Greta','Hugo','Ivy','Joren','Kira','Liam','Mira','Nils','Odette','Petra','Quinn','Rosa','Stefan','Tilda','Ulric','Vera','Wren','Xander','Yara','Zeke','Alba','Birgit','Casper','Dora','Emil','Freya','Gus','Hilda','Ivan','Juna','Kaspar','Lena','Moss','Nora'];
const PET_NAMES = ['Pip','Nib','Taffy','Bramble','Clover','Doodle','Flint','Maple','Nugget','Pepper','Rusty','Socks'];
const MONSTER_KINDS = ['shadow wolf', 'night goblin', 'bog ghoul'];
const WILD_KINDS = ['deer', 'boar', 'rabbit', 'goat'];

const TASKS = {
  wood:  { go: 'heading to the forest', work: 'chopping wood', back: 'carrying wood home' },
  stone: { go: 'heading to the quarry', work: 'breaking stone', back: 'carrying stone home' },
  hunt:  { go: 'tracking game', work: 'hunting', back: 'carrying meat home' },
  tame:  { go: 'approaching a wild animal', work: 'taming the animal', back: 'leading a new pet home' },
  craft: { go: 'going to the campfire', work: 'crafting weapons', back: 'crafting weapons' },
  build: { go: 'going to the campfire', work: 'building a hut', back: 'building a hut' },
};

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
  return uniqueName(pick(PERSON_NAMES), S.usedNames);
}
function petName() {
  if (namePool.length) return namePool.shift();
  return uniqueName(pick(PET_NAMES), S.usedNames);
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
    age: Math.floor(ageDays * DAY + rnd(0, DAY)), hp: 30, hunger: rndi(0, 800),
    job: null, weapon: null, task: 'looking for work', cooldown: 0, grown: ageDays >= 1,
    trait: null,
  };
  if (!brainQuiet()) brain.personality().then(t => { v.trait = t; }); // async soul; arrives when it arrives
  return v;
}
function mkTree() { const p = freeSpot(); return { id: S.nextId++, x: p.x, y: p.y, charges: rndi(3, 5) }; }
function mkRock() { const p = freeSpot(); return { id: S.nextId++, x: p.x, y: p.y, charges: rndi(4, 7) }; }
function mkWild() { const p = freeSpot(); return { id: S.nextId++, kind: pick(WILD_KINDS), x: p.x, y: p.y, tx: p.x, ty: p.y, retarget: 0 }; }
function mkPet(x, y) {
  return { id: S.nextId++, name: petName(), kind: pick(WILD_KINDS), x, y, tx: x, ty: y, retarget: 0 };
}
function mkMonster() {
  const side = rndi(0, 3);
  const p = side === 0 ? { x: 10, y: rnd(0, H) } : side === 1 ? { x: W - 10, y: rnd(0, H) }
    : side === 2 ? { x: rnd(0, W), y: 10 } : { x: rnd(0, W), y: H - 10 };
  const hp = Math.min(40, 14 + 0.7 * dayNum());
  return { id: S.nextId++, kind: pick(MONSTER_KINDS), x: p.x, y: p.y, hp, maxhp: hp, cooldown: 0 };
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
const cap = () => 4 + S.huts * 3;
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

/* ---------------- jobs (daytime) ---------------- */
function nearest(list, p) {
  let best = null, bd = 1e9;
  for (const e of list) { const d = dist(e, p); if (d < bd) { bd = d; best = e; } }
  return best;
}

function chooseJob(v) {
  const pop = S.villagers.length;
  const W8 = S.brainWeights; // AI strategy weights (null until first strategize)
  const opts = [];
  if (W8) {
    // Brain steers, coded floor guarantees survival priorities.
    opts.push(['hunt', Math.max(W8.hunt, S.food < 10 + pop * 2 ? 3 : 0)]);
    opts.push(['wood', Math.max(W8.wood, 0.5)], ['stone', Math.max(W8.stone, 0.5)]);
    opts.push(['tame', S.pets.length < 4 ? Math.max(W8.tame, 0) : 0]);
    const spareN = S.spare.spear + S.spare.stones + S.spare.torch;
    opts.push(['craft', spareN < 3 ? Math.max(W8.craft, 1) : 0]);
    opts.push(['build', Math.max(W8.build, pop >= cap() - 1 ? 3 : 0)]);
  } else {
    if (S.food < 10 + pop * 2) { opts.push(['hunt', 5], ['wood', 2], ['stone', 2]); }
    else { opts.push(['hunt', 2], ['wood', 3], ['stone', 3]); }
    if (S.pets.length < 4) opts.push(['tame', 2]);
    const spareN = S.spare.spear + S.spare.stones + S.spare.torch;
    if (spareN < 3) opts.push(['craft', 2]);
    opts.push(['build', pop >= cap() - 1 ? 5 : 1]);
  }
  let total = 0; for (const o of opts) total += o[1];
  let r = Math.random() * total, kind = 'wood';
  for (const o of opts) { r -= o[1]; if (r <= 0) { kind = o[0]; break; } }

  if (kind === 'wood') {
    const t = nearest(S.trees.filter(t => t.charges > 0), v); if (!t) return null;
    v.job = { kind, phase: 'go', id: t.id, timer: 30 };
  } else if (kind === 'stone') {
    const t = nearest(S.rocks.filter(t => t.charges > 0), v); if (!t) return null;
    v.job = { kind, phase: 'go', id: t.id, timer: 35 };
  } else if (kind === 'hunt') {
    const t = nearest(S.wild, v); if (!t) return null;
    v.job = { kind, phase: 'go', id: t.id, timer: 6 };
  } else if (kind === 'tame') {
    const t = nearest(S.wild, v); if (!t) return null;
    v.job = { kind, phase: 'go', id: t.id, timer: 15 };
  } else if (kind === 'craft') {
    v.job = { kind, phase: 'work', timer: 35 };
  } else {
    v.job = { kind: 'build', phase: 'work', timer: 60 };
  }
  return true;
}

function targetOf(job) {
  if (job.kind === 'wood') return S.trees.find(t => t.id === job.id);
  if (job.kind === 'stone') return S.rocks.find(t => t.id === job.id);
  return S.wild.find(a => a.id === job.id);
}

function doJob(v) {
  const job = v.job;
  if (job.kind === 'craft' || job.kind === 'build') { // work happens at camp
    if (moveToward(v, HOME.x + v.hx * 0.4, HOME.y + v.hy * 0.4, 1.4)) {
      v.task = TASKS[job.kind].work;
      if (--job.timer <= 0) finishJob(v);
    } else v.task = TASKS[job.kind].go;
    return;
  }
  if (job.phase === 'go') {
    const tgt = targetOf(job);
    if (!tgt || (tgt.charges !== undefined && tgt.charges <= 0)) { v.job = null; return; } // taken / depleted
    v.task = TASKS[job.kind].go;
    if (moveToward(v, tgt.x, tgt.y, 1.4)) job.phase = 'work';
  } else if (job.phase === 'work') {
    v.task = TASKS[job.kind].work;
    const tgt = targetOf(job);
    if (job.kind === 'tame' && !tgt) { v.job = null; return; } // someone else took it
    if (!tgt && job.kind !== 'tame') { v.job = null; return; }
    if (--job.timer <= 0) {
      if (job.kind === 'wood') { tgt.charges--; job.carry = { wood: 3 }; }
      else if (job.kind === 'stone') { tgt.charges--; job.carry = { stone: 2 }; }
      else if (job.kind === 'hunt') {
        S.wild = S.wild.filter(a => a.id !== job.id);
        job.carry = { food: 6 };
        log(`${v.name} hunted a ${tgt.kind} and hauled home 6 food.`);
        if (Math.random() < 0.08) { v.hp -= rnd(4, 8); log(`${v.name} was hurt while hunting!`); }
      } else if (job.kind === 'tame') {
        S.wild = S.wild.filter(a => a.id !== job.id);
        const pet = mkPet(tgt.x, tgt.y);
        S.pets.push(pet);
        log(`${v.name} tamed a wild ${tgt.kind}! Meet ${pet.name}.`);
        garnish('tame', v.name);
        refillNames();
        v.job = null; v.task = 'looking for work'; return;
      }
      job.phase = 'back';
    }
  } else { // back: haul home
    v.task = TASKS[job.kind].back;
    if (moveToward(v, HOME.x + v.hx * 0.4, HOME.y + v.hy * 0.4, 1.4)) {
      if (job.carry.wood) S.wood += job.carry.wood;
      if (job.carry.stone) S.stone += job.carry.stone;
      if (job.carry.food) S.food += job.carry.food;
      v.job = null;
    }
  }
}

function finishJob(v) { // craft / build complete at camp
  const job = v.job;
  if (job.kind === 'craft') {
    const canSpear = S.wood >= 3 && S.stone >= 2, canStones = S.stone >= 3, canTorch = S.wood >= 2;
    const opts = [];
    if (canSpear) opts.push('spear', 'spear');
    if (canStones) opts.push('stones');
    if (canTorch) opts.push('torch');
    if (!opts.length) { v.job = null; v.task = 'looking for work'; return; }
    const w = pick(opts);
    if (w === 'spear') { S.wood -= 3; S.stone -= 2; }
    else if (w === 'stones') S.stone -= 3;
    else S.wood -= 2;
    S.spare[w]++;
    log(`${v.name} crafted a ${WEAPONS[w].label}.`);
  } else {
    const costW = 15 + 3 * S.huts, costS = 8 + 2 * S.huts;
    if (S.wood >= costW && S.stone >= costS) {
      S.wood -= costW; S.stone -= costS; S.huts++;
      S.hutPos.push(hutPos(S.hutPos.length));
      log(`${v.name} built hut #${S.huts}! The village can now house ${cap()} people.`);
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
    if (ad.length >= 2 && S.villagers.length < popCap() && S.food >= 10 && Math.random() < 0.6) {
      S.food -= 3;
      const parent = pick(ad);
      const baby = mkVillager(0);
      S.villagers.push(baby);
      S.stats.births++;
      log(`${parent.name} gave birth to little ${baby.name}!`);
      garnish('birth', baby.name);
      refillNames();
    }
  }
  // pet breeding (husbandry): feed pets to breed
  if (S.t % 500 === 0 && S.pets.length >= 2 && S.pets.length < 12 && Math.random() < 0.5) {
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
    if (dead.length) pick(dead).charges = rndi(3, 5);
    else if (S.trees.length < 30) S.trees.push(mkTree());
  }
  if (S.t % Math.max(30, Math.round(250 / eco.rockMul)) === 0) {
    const dead = S.rocks.filter(t => t.charges <= 0);
    if (dead.length) pick(dead).charges = rndi(4, 7);
    else if (S.rocks.length < 16) S.rocks.push(mkRock());
  }
  if (S.t % Math.max(20, Math.round(100 / eco.wildMul)) === 0 && S.wild.length < Math.round(8 * eco.wildMul)) S.wild.push(mkWild());
  // monster spawns
  if (night && S.t % 40 === 0) {
    const maxM = Math.min(20, 1 + dayNum() / 2 + S.villagers.length / 4);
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
  if (v.age === DAY) { v.grown = true; log(`${v.name} has grown up and can now work!`); }
  if (v.hunger > 1500 && S.food > 0) { S.food--; v.hunger = 0; }
  else if (v.hunger > 3500 && S.food <= 0) { v.hp -= 0.05; } // starvation
  const ageDays = v.age / DAY;
  if (ageDays > 80 && Math.random() < 0.00002 * (1 + (ageDays - 80) / 20)) {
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
    if (!v.job && !chooseJob(v)) { v.task = 'looking for work'; return; }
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
  if (!v.weapon) {
    // grab a weapon from the stockpile once at camp
    if (dist(v, HOME) < 30) {
      const w = S.spare.spear > 0 ? 'spear' : S.spare.stones > 0 ? 'stones' : S.spare.torch > 0 ? 'torch' : null;
      if (w) { S.spare[w]--; v.weapon = w; log(`${v.name} grabbed a ${WEAPONS[w].label} to defend the village!`); }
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
  const foe = nearest(S.monsters.filter(m => dist(m, HOME) < orders.engageRange), v);
  if (foe) {
    const wpn = WEAPONS[v.weapon];
    v.task = `fighting a ${foe.kind}!`;
    if (dist(v, foe) <= wpn.range) {
      if (v.cooldown <= 0) {
        v.cooldown = 8;
        foe.hp -= wpn.dmg * rnd(0.7, 1.3) * (1 + vigil);
        if (foe.hp <= 0) {
          S.monsters = S.monsters.filter(m => m.id !== foe.id);
          S.stats.kills++;
          log(`${v.name} slew the ${foe.kind}!` + (vigil ? ' For the watcher.' : ''));
          garnish('kill', v.name);
        } else if (Math.random() < wpn.breakP) {
          log(`${v.name}'s ${wpn.label} broke in the fight!`);
          v.weapon = null;
        }
      }
    } else moveToward(v, foe.x, foe.y, 1.4);
  } else {
    v.task = 'guarding the fire';
    moveToward(v, home.x, home.y, 1.4);
  }
}

/* ---------------- monsters, animals, pets ---------------- */
function monsterTick(m) {
  if (m.cooldown > 0) m.cooldown--;
  const prey = nearest(S.villagers.filter(v => v.hp > 0), m);
  const tgt = prey && dist(prey, m) < 140 ? prey : HOME;
  if (prey && dist(prey, m) < 140 && dist(prey, m) <= 10) {
    if (m.cooldown <= 0) {
      m.cooldown = 10;
      prey.hp -= 3 * rnd(0.7, 1.3);
      if (prey.hp <= 0 && !prey.loggedDeath) {
        prey.loggedDeath = true;
        S.stats.deaths++;
        log(`${prey.name} was slain by a ${m.kind}!` + (staredAt.has(prey.id) ? ' You were looking right at them.' : ''));
        garnish('death', prey.name);
      }
    }
    return;
  }
  moveToward(m, tgt.x, tgt.y, 1.5);
}

function wander(e, cx, cy, range, speed) {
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
  for (const v of S.villagers) villagerTick(v);
  // deaths (hunt injuries, starvation, age outside combat)
  for (const v of S.villagers) {
    if (v.hp <= 0 && !v.loggedDeath) {
      v.loggedDeath = true;
      S.stats.deaths++;
      log((v.diedOfAge ? `${v.name} died peacefully at a ripe old age.` : `${v.name} has died!`)
        + (staredAt.has(v.id) && !v.diedOfAge ? ' You were looking right at them.' : ''));
    }
  }
  S.villagers = S.villagers.filter(v => v.hp > 0);
  for (const m of S.monsters) monsterTick(m);
  for (const a of S.wild) wander(a, a.x, a.y, 60, 0.4);
  for (const p of S.pets) {
    wander(p, HOME.x, HOME.y, 90, 0.6);
    if (Math.random() < 0.0002) S.food++; // the odd scraps pets dig up
  }
  // collapse: everyone died -> fresh settlement, keep log + stats + AWARENESS (it remembers you)
  if (!S.villagers.length) {
    const stats = S.stats, logs = S.logs, used = S.usedNames;
    const t = S.t, bw = S.brainWeights, bn = S.brainNote, bd = S.brainDay;
    const presence = S.presence || freshPresence();
    newGame();
    S.t = t; S.stats = stats; S.logs = logs; S.usedNames = used; S.presence = presence;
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
    })),
    trees: S.trees.map(t => ({ x: Math.round(t.x), y: Math.round(t.y), charges: t.charges })),
    rocks: S.rocks.map(t => ({ x: Math.round(t.x), y: Math.round(t.y), charges: t.charges })),
    wild: S.wild.map(a => ({ kind: a.kind, x: Math.round(a.x), y: Math.round(a.y) })),
    petList: S.pets.map(p => ({ name: p.name, kind: p.kind, x: Math.round(p.x), y: Math.round(p.y) })),
    monsterList: S.monsters.map(m => ({ kind: m.kind, x: Math.round(m.x), y: Math.round(m.y), hp: Math.ceil(m.hp) })),
  };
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
  return S.orders || { engageRange: 170, unarmed: 'hide' };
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
