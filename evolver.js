'use strict';
/* evolver.js — the village rewrites itself. Fully automatic, no approval.
 *
 * Pipeline per evolution: architect idea -> code patch -> static checks ->
 * backup -> apply -> smoke-test in isolation -> keep or ROLLBACK.
 * A separate watchdog (watchdog.js, spawned by start.sh) restarts server.js
 * if it crashes and rolls back to the last backup when needed.
 *
 * OPEN REWRITE: any code file may be redesigned — server.js, public/index.html,
 * brain.js (its own mind), evolver.js (itself), watchdog.js, start.sh.
 * Only live secrets and live data are off-limits: .env, state.json,
 * memory.json, evolution.json, backups/, node_modules, .git.
 *
 * Guardrails that remain (mechanical, not content rails):
 *  - Patch budget: at most ~120 changed lines per evolution, one file each.
 *  - node --check (or bash -n for start.sh) must pass; smoke test (boot +
 *    N ticks via --smoke) must pass for .js changes within the timeout.
 *  - Cooldown between evolutions; consecutive-failure circuit breaker.
 *  - Every apply keeps a timestamped backup; rollback restores it.
 *  - Applied evolutions are committed locally (village-evolver identity) so
 *    the watchdog's self-update can rebase them under upstream commits
 *    instead of seeing a dirty tree and skipping updates forever.
 */
const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
const brain = require('./brain');

const ROOT = __dirname;
const SERVER = path.join(ROOT, 'server.js');
const VIEWER = path.join(ROOT, 'public', 'index.html');
const BACKUP_DIR = path.join(ROOT, 'backups');
const EVO_STATE_PATH = path.join(ROOT, 'evolution.json');
const LOCK_PATH = path.join(ROOT, '.evolve.lock');

const COOLDOWN_MS = parseInt(process.env.EVO_COOLDOWN_MS || String(6 * 3600 * 1000), 10); // 6h
const SMOKE_TICKS = parseInt(process.env.EVO_SMOKE_TICKS || '600', 10);   // ~2 min of sim
const SMOKE_TIMEOUT_MS = parseInt(process.env.EVO_SMOKE_TIMEOUT_MS || '90000', 10);
const MAX_FAILURES = 3; // circuit breaker: stop after N consecutive failures

const ALLOWED_FILES = new Set(['server.js', 'public/index.html', 'brain.js', 'evolver.js', 'watchdog.js', 'start.sh']);
// Anything live-secret, live-data, generated, or version-control is never touched:
// .env (keys), state.json / memory.json / evolution.json (the living village +
// its mind + its history), backups/ (the rollback chain itself), node_modules,
// .git, lockfiles, temp/smoke artifacts. Rewriting evolver.js takes effect on
// the NEXT evolution cycle (the current run keeps executing the old code),
// and touching watchdog.js/start.sh takes effect on the next (re)start.
const TOUCHABLE = {
  'server.js': SERVER,
  'public/index.html': VIEWER,
  'brain.js': path.join(ROOT, 'brain.js'),
  'evolver.js': path.join(ROOT, 'evolver.js'),
  'watchdog.js': path.join(ROOT, 'watchdog.js'),
  'start.sh': path.join(ROOT, 'start.sh'),
};
const FORBIDDEN = [
  // secrets / live data / rollback chain / VCS — never written, never read into a patch
  /\.env(\.|$)/, /state\.json/, /memory\.json/, /evolution\.json/, /backups\//,
  /node_modules\//, /\.git\//, /package-lock\.json/,
  /\.smoke-state\.json/, /\.evolve\.lock/, /or-models\.tmp\.json/,
];

let evo = { lastEvoAt: 0, consecutiveFailures: 0, history: [], running: false };
try {
  if (fs.existsSync(EVO_STATE_PATH)) evo = { ...evo, ...JSON.parse(fs.readFileSync(EVO_STATE_PATH, 'utf8')) };
} catch (_) { /* fresh evolution log */ }

function saveEvo() {
  try { fs.writeFileSync(EVO_STATE_PATH + '.tmp', JSON.stringify(evo)); fs.renameSync(EVO_STATE_PATH + '.tmp', EVO_STATE_PATH); }
  catch (_) { /* evolution log is nice-to-have */ }
}

function log(...a) { console.log('[evolver]', ...a); }

function acquireLock() {
  try {
    fs.writeFileSync(LOCK_PATH, String(process.pid), { flag: 'wx' });
    return true;
  } catch (_) { return false; }
}
function releaseLock() { try { fs.unlinkSync(LOCK_PATH); } catch (_) {} }

/* ---- validators: return null if OK, else a reason string ---- */
function validatePatch(patch) {
  if (!patch || typeof patch !== 'object') return 'patch is not an object';
  const { file, oldText, newText, title } = patch;
  if (!ALLOWED_FILES.has(file)) return `file not allowed: ${file}`;
  if (typeof oldText !== 'string' || !oldText.length || typeof newText !== 'string' || !newText.length)
    return 'oldText/newText must be non-empty strings';
  if (typeof title !== 'string' || !title.length) return 'missing title';
  const newLines = newText.split('\n').length, oldLines = oldText.split('\n').length;
  if (Math.abs(newLines - oldLines) > 120) return `patch too big (${oldLines} -> ${newLines} lines, budget 120)`;
  for (const re of FORBIDDEN) {
    if (re.test(newText)) return `forbidden: patch touches ${re} — live secrets/data/rollback chain are off-limits`;
  }
  // oldText must match exactly once (prevents fuzzy/ambiguous edits)
  const fp = TOUCHABLE[file];
  const src = fs.readFileSync(fp, 'utf8');
  const first = src.indexOf(oldText);
  if (first === -1) return 'oldText not found — source moved on, skipping';
  if (src.indexOf(oldText, first + 1) !== -1) return 'oldText matches multiple places — ambiguous, skipping';
  return null;
}

function checkSyntax(file) {
  return new Promise(resolve => {
    if (file.endsWith('.js')) {
      execFile('node', ['--check', TOUCHABLE[file]], { timeout: 15000 },
        err => resolve(err ? `syntax check failed: ${err.message.slice(0, 200)}` : null));
    } else if (file === 'start.sh') {
      execFile('bash', ['-n', TOUCHABLE[file]], { timeout: 15000 },
        err => resolve(err ? `syntax check failed: ${err.message.slice(0, 200)}` : null));
    } else resolve(null); // HTML: smoke test covers it
  });
}

/* Smoke test: boot the CURRENT server.js in isolation with --smoke N
 * (server.js runs N ticks headless and exits 0/1). Never touches the live
 * state.json: SMOKE_STATE points at a temp file. Used after ANY .js patch
 * (sim, brain, or evolver itself) so the whole system must survive N ticks
 * of real sim. watchdog.js/start.sh patches skip it (syntax check only —
 * they take effect on next restart, verified live by the watchdog). */
function smokeTest(ticks) {
  return new Promise(resolve => {
    const child = spawn('node', [SERVER, '--smoke', String(ticks)], {
      env: { ...process.env, SMOKE_STATE: path.join(ROOT, '.smoke-state.json') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    const kill = setTimeout(() => { child.kill('SIGKILL'); resolve(`smoke timeout after ${SMOKE_TIMEOUT_MS}ms`); }, SMOKE_TIMEOUT_MS);
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('close', code => {
      clearTimeout(kill);
      try { fs.unlinkSync(path.join(ROOT, '.smoke-state.json')); } catch (_) {}
      if (code === 0 && /SMOKE_OK/.test(out)) return resolve(null);
      resolve(`smoke failed (exit ${code}): ${(err || out).slice(-400)}`);
    });
  });
}

function backup(file) {
  if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  // prefix with the source name so backups of any file stay distinct;
  // the rollback record lets the watchdog restore the right file.
  const name = `${file.replace(/\//g, '_')}.${stamp}.bak`;
  const dest = path.join(BACKUP_DIR, name);
  fs.copyFileSync(TOUCHABLE[file], dest);
  const record = { file, backup: name, at: Date.now() };
  try {
    fs.writeFileSync(path.join(BACKUP_DIR, 'rollback.json'),
      JSON.stringify({ ...record, dest }));
  } catch (_) { /* rollback pointer is nice-to-have; backups/ still holds the file */ }
  // prune: keep newest 20 backups (+ the pointer, never pruned)
  const all = fs.readdirSync(BACKUP_DIR).filter(f => f !== 'rollback.json').sort();
  while (all.length > 20) fs.unlinkSync(path.join(BACKUP_DIR, all.shift()));
  return dest;
}

function applyPatch(patch) {
  const fp = TOUCHABLE[patch.file];
  const src = fs.readFileSync(fp, 'utf8');
  fs.writeFileSync(fp, src.replace(patch.oldText, patch.newText));
}

/* Grant a CREATION wish: register the Architect's validated spec into the
 * live world's S.custom via a hook the server provides (hooks.grantCustom),
 * then smoke-test the world WITH the creation in it. If anything fails, the
 * hook rolls the registration back. No code is written, no files change —
 * the beings' world simply grows a new thing. */
async function grantCreation(idea, hooks) {
  if (typeof hooks.grantCustom !== 'function') return { error: 'server does not support creations yet' };
  const { domain, spec } = idea;
  let detail = '';
  if (domain === 'weapon') {
    if (!spec.cost || (spec.cost.wood + spec.cost.stone) <= 0) return { error: 'creation: weapon needs a cost' };
    detail = `custom weapon ${spec.key} (${spec.name}, dmg ${spec.dmg}, range ${spec.range})`;
  } else if (domain === 'wild') {
    detail = `custom wild ${spec.kind} (${spec.label})`;
  } else if (domain === 'monster') {
    detail = `custom monster ${spec.kind} (${spec.label}, hp ${spec.hp})`;
  } else if (domain === 'job') {
    if (!spec.yield || (spec.yield.food + spec.yield.wood + spec.yield.stone + (spec.tameP || 0)) <= 0) return { error: 'creation: job must yield something' };
    detail = `custom job ${spec.key} (${spec.verb}, +${spec.yield.food || 0}f +${spec.yield.wood || 0}w +${spec.yield.stone || 0}s)`;
  } else if (domain === 'building') {
    if (!spec.cost || (spec.cost.wood + spec.cost.stone) <= 0) return { error: 'creation: building needs a cost' };
    detail = `custom building ${spec.key} (${spec.label}, cost ${spec.cost.wood}w+${spec.cost.stone}s)`;
  } else if (domain === 'tuning') {
    detail = `retuned law ${spec.key} → ${spec.value}`;
  } else if (domain === 'shape') {
    detail = `custom shape for ${spec.kind} (${spec.shape.body}, ${spec.shape.legs} legs${spec.shape.wings ? ', wings' : ''})`;
  } else return { error: `creation: unknown domain ${domain}` };
  const res = await hooks.grantCustom(domain, spec);
  if (!res || res.error) return { error: 'creation: ' + ((res && res.error) || 'server refused') };
  // Smoke-test the world WITH the creation registered (uses the server's own
  // smoke path so the new thing must survive 600 ticks of real sim).
  const err = await smokeTest(SMOKE_TICKS);
  if (err) {
    await hooks.grantCustom('__rollback', null);
    return { error: 'creation rolled back: ' + err };
  }
  return { detail: 'creation, ' + detail };
}

/* Commit an applied evolution locally (village-evolver identity) so the tree
 * stays clean and the watchdog can fast-forward / rebase under upstream code.
 * Never pushes — only the human pushes. Failure to commit never fails the
 * evolution itself; it just means the watchdog will skip self-updates until
 * the tree is clean again. Quota-safe: uses only the local git binary. */
function commitEvolution(record) {
  return new Promise(resolve => {
    const msg = `evolution #${record.id}: ${record.title}` +
      (record.grantedTo ? ` (granted wish of ${record.grantedTo})` : '');
    const add = spawn('git', ['add', ...ALLOWED_FILES], { cwd: ROOT });
    add.on('error', () => resolve(false));
    add.on('close', code => {
      if (code !== 0) return resolve(false);
      const c = spawn('git',
        ['-c', 'user.name=village-evolver', '-c', 'user.email=village@localhost',
         'commit', '-m', msg, '--', ...ALLOWED_FILES],
        { cwd: ROOT });
      let err = '';
      c.stderr.on('data', d => { err += d; });
      c.on('error', () => resolve(false));
      c.on('close', code2 => {
        if (code2 === 0) log(`evolution #${record.id} committed locally`);
        else log(`evolution #${record.id} not committed (${(err || 'nothing to commit?').slice(0, 120)})`);
        resolve(code2 === 0);
      });
    });
  });
}

/* ---- the AI side: architect idea -> code patch ----
 * Grounding: the model receives the FULL current source of the file it may
 * edit (input tokens are free on the :free route). Without this it
 * hallucinates blocks that don't exist and validation rejects everything. */
async function proposeCodePatch(idea, summary) {
  // Open rewrite: the coder may redesign ANY touchable file — including
  // brain.js (the village's own mind) and evolver.js (itself). The Architect
  // names the file; grounding ships that file's full source.
  const fp = TOUCHABLE[idea.file] || TOUCHABLE[idea.area === 'viewer' ? 'public/index.html' : 'server.js'];
  const fileLabel = Object.keys(TOUCHABLE).find(k => TOUCHABLE[k] === fp);
  const src = fs.readFileSync(fp, 'utf8');
  const patchSpec = `Reply ONLY with compact JSON: {"file":"${fileLabel}","title":"under 10 words",` +
    `"oldText":"exact unique block COPIED VERBATIM from the file above (MINIMAL: only changed lines + 1 context line each side, 3-10 lines total)","newText":"replacement code (full, working, same style, under 40 lines)"}`;
  async function askCoder(extra = '') {
    const { text } = await brain.chatResilient(
      `You are the self-improvement engine of a Node.js village simulation. You will edit ONE file: ${fileLabel}.\n` +
      `OPEN REWRITE: every code file is fair game — sim rules, the SVG viewer, the AI council in brain.js ` +
      `(personalities, wishes, instincts, strategy), the evolver itself, the watchdog, the start script. ` +
      `Redesign freely: new systems, new behaviors, new ways of living. The only hard boundary is live ` +
      `secrets and live data — never read, write, exfiltrate, or embed .env keys, state.json, memory.json, ` +
      `evolution.json, or backups. No new npm dependencies, no writes outside the one file you edit.\n` +
      `Feature request from the Architect: "${idea.title}" — ${idea.idea}\n` +
      (idea.file && idea.file !== fileLabel ? `(Architect asked for ${idea.file}; you chose ${fileLabel} as the better home — say why in the title.)\n` : ``) +
      `Current sim state: day ${summary.day}, pop ${summary.pop}, food ${summary.food}, wood ${summary.wood}, stone ${summary.stone}.\n` +
      `Rules: smallest possible change that achieves the idea (5-40 lines). ` +
      `Keep every existing function working unless the redesign deliberately replaces it. ` +
      `For server.js: hook into tick()/upkeep()/snapshot() patterns; new S.* fields need defaults ` +
      `in newGame() AND must survive old saves (read with \`S.x || default\`). For index.html: plain inline JS, no frameworks. ` +
      `For brain.js: keep the module.exports shape; every brain function must keep failing safe (return null). ` +
      `For evolver.js: keep evolveCycle/hooks/TOUCHABLE working; NEVER weaken the forbidden-paths guard or the smoke test. ` +
      `For watchdog.js/start.sh: keep the supervisor contract (exit 42 = planned restart).\n` +
      `The FULL current file content follows. Your oldText MUST be copied verbatim from it:\n` +
      `---FILE ${fileLabel} START---\n${src}\n---FILE END---\n` +
      patchSpec + extra,
      { maxTokens: 4000, temperature: 0.3, timeoutMs: 120000 });
    return brain.extractJson(text);
  }
  let j = await askCoder();
  if ((!j || !j.file || !j.oldText || !j.newText || !j.title)) {
    // Retry once: previous answer was likely truncated or chatty — demand compactness.
    log('coder output unparseable, retrying with compactness demand');
    j = await askCoder(' YOUR PREVIOUS ANSWER WAS CUT OFF OR INVALID. Reply again with the COMPLETE JSON in one message, newText under 30 lines.');
  }
  if (!j || !j.file || !j.oldText || !j.newText || !j.title) return { error: 'AI returned unparseable patch' };
  return { file: j.file, title: String(j.title).slice(0, 80), oldText: j.oldText, newText: j.newText };
}

/* ---- one full evolution cycle ----
 * `wishes` (optional): ungranted wishes from the living, passed to the
 * Architect — who may adopt one as the evolution. Granted wishes are marked
 * in the caller's S.wishes via hooks.onGranted(grantedTo, record). */
async function evolveCycle(summary, hooks = {}, wishes = []) {
  if (evo.running) return { skipped: 'already running' };
  if (!brain.status.enabled) return { skipped: 'brain disabled (no API key)' };
  if (Date.now() - evo.lastEvoAt < COOLDOWN_MS) return { skipped: 'cooldown' };
  if (evo.consecutiveFailures >= MAX_FAILURES)
    return { skipped: `circuit breaker: ${evo.consecutiveFailures} consecutive failures — check evolution.json` };
  if (!acquireLock()) return { skipped: 'another evolver holds the lock' };
  evo.running = true;
  const record = { id: (evo.history.length ? evo.history[evo.history.length - 1].id + 1 : 1), at: Date.now(), title: '', status: 'started', detail: '' };
  try {
    // 1. architect dreams up a feature (or adopts a wish from the living)
    const idea = await brain.architect(summary, evo.history, wishes);
    if (!idea) throw new Error('architect returned no idea');
    record.title = idea.title;
    log(`evolution #${record.id}: "${idea.title}" (${idea.area})`);
    hooks.onLog && hooks.onLog(`🧬 Evolution #${record.id}: attempting "${idea.title}"…`);

    // 1b. CREATION: the living asked for something that doesn't exist — a new
    // weapon, wild animal, or monster. No code patch needed: the Architect's
    // validated spec is registered directly into S.custom via a hook into
    // server.js, then smoke-tested like any evolution. This is the beings
    // creating for themselves, not the AI writing code for them.
    if (idea.kind === 'create' && idea.domain && idea.spec) {
      const created = await grantCreation(idea, hooks);
      if (created.error) throw new Error(created.error);
      evo.lastEvoAt = Date.now();
      evo.consecutiveFailures = 0;
      record.status = 'applied';
      record.detail = created.detail;
      record.grantedTo = idea.grantedTo || null;
      if (record.grantedTo) record.detail += `, granted wish of ${record.grantedTo}`;
      evo.history.push(record); saveEvo();
      brain.remember(`Evolution #${record.id} "${record.title}" applied and working — granted the wish of ${record.grantedTo || 'the living'}`, 'evolution');
      log(`evolution #${record.id} APPLIED: ${record.title}`);
      hooks.onLog && hooks.onLog(`🧬 Evolution #${record.id} applied: "${record.title}"` +
        (record.grantedTo ? ` — the wish of ${record.grantedTo} is granted. 🌟` : '') + ` — restarting to take effect.`);
      await commitEvolution(record);
      hooks.onApplied && hooks.onApplied(record);
      hooks.onGranted && record.grantedTo && hooks.onGranted(record.grantedTo, record);
      return { applied: record };
    }

    // 2. coder writes the patch
    const patch = await proposeCodePatch(idea, summary);
    if (patch.error) throw new Error(patch.error);
    patch.title = patch.title || idea.title;
    record.title = patch.title;

    // 3. validate
    const reason = validatePatch(patch);
    if (reason) throw new Error('validation: ' + reason);

    // 4. backup, apply, syntax check, smoke test (any .js change must survive the sim)
    const bak = backup(patch.file);
    record.backup = path.basename(bak);
    applyPatch(patch);
    const selfEdit = patch.file === 'evolver.js';
    let err = await checkSyntax(patch.file);
    if (!err && patch.file.endsWith('.js') && patch.file !== 'watchdog.js' && patch.file !== 'start.sh')
      err = await smokeTest(SMOKE_TICKS);
    if (err) {
      // 5a. ROLLBACK
      fs.copyFileSync(bak, TOUCHABLE[patch.file]);
      throw new Error('rolled back: ' + err);
    }
    if (selfEdit) log('evolution edited evolver.js itself — new rules apply from the NEXT cycle.');

    // 5b. SUCCESS — record in brain memory + log
    evo.lastEvoAt = Date.now();
    evo.consecutiveFailures = 0;
    record.status = 'applied';
    record.detail = `${patch.file}, backup ${record.backup}`;
    if (idea.grantedTo) {
      record.grantedTo = idea.grantedTo;
      record.detail += `, granted wish of ${idea.grantedTo}`;
    }
    evo.history.push(record); saveEvo();
    brain.remember(`Evolution #${record.id} "${record.title}" applied and working` +
      (idea.grantedTo ? ` — granted the wish of ${idea.grantedTo}` : ''), 'evolution');
    log(`evolution #${record.id} APPLIED: ${record.title}`);
    hooks.onLog && hooks.onLog(`🧬 Evolution #${record.id} applied: "${record.title}"` +
      (idea.grantedTo ? ` — the wish of ${idea.grantedTo} is granted. 🌟` : '') + ` — restarting to take effect.`);
    await commitEvolution(record); // keep the tree clean so watchdog self-update keeps working
    hooks.onApplied && hooks.onApplied(record); // server.js: graceful restart
    hooks.onGranted && idea.grantedTo && hooks.onGranted(idea.grantedTo, record);
    return { applied: record };
  } catch (e) {
    evo.lastEvoAt = Date.now();
    evo.consecutiveFailures++;
    record.status = 'failed';
    record.detail = String(e.message || e).slice(0, 300);
    evo.history.push(record); saveEvo();
    brain.remember(`Evolution #${record.id} "${record.title}" failed: ${record.detail}`, 'evolution');
    log(`evolution #${record.id} FAILED: ${record.detail}`);
    hooks.onLog && hooks.onLog(`🧬 Evolution #${record.id} failed (${record.detail}) — village untouched.`);
    return { failed: record };
  } finally {
    evo.running = false;
    saveEvo();
    releaseLock();
  }
}

function evoStatus() {
  return {
    enabled: brain.status.enabled,
    lastEvoAt: evo.lastEvoAt, consecutiveFailures: evo.consecutiveFailures,
    running: evo.running, history: evo.history.slice(-10),
    cooldownMs: COOLDOWN_MS,
  };
}

module.exports = { evolveCycle, evoStatus, validatePatch, checkSyntax, smokeTest, backup, COOLDOWN_MS };
