#!/usr/bin/env node
'use strict';
/* watchdog.js — spawned by start.sh. Supervises server.js:
 *  - restarts it if it crashes (with backoff, max 5 quick restarts)
 *  - if the fresh code crashes on boot twice in a row, restores the newest
 *    backup of server.js and restarts that instead (automatic rollback)
 * Usage: node watchdog.js (expects server.js in the same dir)
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = __dirname;
const SERVER = path.join(ROOT, 'server.js');
const BACKUP_DIR = path.join(ROOT, 'backups');

// Self-update: every AUTO_UPDATE_MS, fetch upstream and integrate it.
// Set AUTO_UPDATE_MS=0 (or leave /usr/bin/git missing) to disable —
// the village then only changes via evolutions and manual pulls.
// Safety, in order:
//  1. The working tree must be clean (besides gitignored state). Evolutions
//     commit themselves locally, so a dirty tree means an evolution is
//     mid-flight or something is wrong — either way, never clobber.
//  2. Local evolution commits are REBASED under the upstream branch, not
//     overwritten: the village keeps its own granted wishes AND your code.
//     If the rebase conflicts, the update is aborted and the tree is restored
//     exactly (abort first, --hard reset to the pre-update commit as backup).
// pm2 keeps the watchdog alive so the restart is supervised.
const AUTO_UPDATE_MS = parseInt(process.env.AUTO_UPDATE_MS || String(10 * 60 * 1000), 10);
const UPDATE_REMOTE = process.env.AUTO_UPDATE_REMOTE || 'origin';
const UPDATE_BRANCH = process.env.AUTO_UPDATE_BRANCH || 'main';

let crashes = 0, lastStart = 0;
let rolledBack = false;
let updating = false;
let updatingDone = false; // set after a successful pull so the SIGTERM exit restarts fresh
let child = null;

function gitStatusClean(cb) {
  const g = spawn('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: ROOT });
  let out = '';
  g.stdout.on('data', d => { out += d; });
  g.on('error', () => cb(false)); // no git → not clean → no updates
  g.on('close', code => cb(code === 0 && !out.trim()));
}

function checkForUpdates() {
  if (updating) return;
  gitStatusClean(clean => {
    if (!clean) return; // local edits (evolver mid-flight?) — never clobber
    runGit(['fetch', UPDATE_REMOTE, UPDATE_BRANCH], (code) => {
      if (code !== 0) return; // offline → try again next interval
      runGitOut(['rev-list', `HEAD..${UPDATE_REMOTE}/${UPDATE_BRANCH}`, '--count'], (code2, out) => {
        if (code2 !== 0) return;
        const behind = parseInt((out || '').trim() || '0', 10);
        if (behind <= 0) return;
        // Are our local evolution commits in the way? Rebase them under upstream.
        runGitOut(['rev-list', `${UPDATE_REMOTE}/${UPDATE_BRANCH}..HEAD`, '--count'], (code3, out3) => {
          if (code3 !== 0) return;
          integrateUpdate(parseInt((out3 || '').trim() || '0', 10));
        });
      });
    });
  });
}

// Run a git command, resolve with exit code.
function runGit(args, cb) {
  const g = spawn('git', args, { cwd: ROOT });
  g.on('error', () => cb(1));
  g.on('close', code => cb(code));
}

// Run a git command, resolve with (exit code, stdout).
function runGitOut(args, cb) {
  const g = spawn('git', args, { cwd: ROOT });
  let out = '';
  g.stdout.on('data', d => { out += d; });
  g.on('error', () => cb(1, ''));
  g.on('close', code => cb(code, out));
}

function integrateUpdate(localAhead) {
  updating = true;
  const preUpdate = { sha: null };
  runGitOut(['rev-parse', 'HEAD'], (rc, sha) => {
    preUpdate.sha = (sha || '').trim() || null;
    const finish = ok => {
      updating = false;
      if (ok) {
        console.log('[watchdog] updated. Asking server for a graceful handover…');
        updatingDone = true;
        if (child && !child.killed) child.kill('SIGTERM'); // save() then exit 0 → loop restarts fresh
        else loop();
      }
    };
    if (localAhead > 0) {
      // Village has its own evolution commits: rebase them onto upstream.
      console.log(`[watchdog] ${localAhead} local evolution commit(s) — rebasing onto upstream…`);
      runGit(['rebase', `${UPDATE_REMOTE}/${UPDATE_BRANCH}`], code => {
        if (code === 0) {
          console.log('[watchdog] rebase clean — village keeps its evolutions AND your code.');
          return finish(true);
        }
        console.log('[watchdog] rebase conflicted — aborting update, restoring pre-update state.');
        runGit(['rebase', '--abort'], () => {
          if (preUpdate.sha) runGit(['reset', '--hard', preUpdate.sha], () => finish(false));
          else finish(false);
          console.log('[watchdog] tree restored. Staying on current code; will retry next interval.');
        });
      });
    } else {
      runGit(['merge', '--ff-only', `${UPDATE_REMOTE}/${UPDATE_BRANCH}`], code => {
        if (code === 0) return finish(true);
        console.log('[watchdog] fast-forward failed — staying on current code, will retry.');
        finish(false);
      });
    }
  });
}

function newestBackup() {
  // Prefer the evolver's rollback pointer (knows WHICH file the last
  // evolution touched); fall back to the newest server.js backup.
  try {
    const ptr = JSON.parse(fs.readFileSync(path.join(BACKUP_DIR, 'rollback.json'), 'utf8'));
    if (ptr && ptr.backup) {
      const p = path.join(BACKUP_DIR, path.basename(ptr.backup));
      if (fs.existsSync(p)) return { path: p, file: ptr.file || 'server.js' };
    }
  } catch (_) { /* no pointer — legacy fallback below */ }
  try {
    const all = fs.readdirSync(BACKUP_DIR).filter(f => f.startsWith('server.js.')).sort();
    if (all.length) return { path: path.join(BACKUP_DIR, all[all.length - 1]), file: 'server.js' };
    return null;
  } catch (_) { return null; }
}

function loop() {
  const now = Date.now();
  if (now - lastStart > 60000) { crashes = 0; rolledBack = false; } // healthy for a minute: reset
  lastStart = now;
  console.log(`[watchdog] starting server.js (crash count: ${crashes})`);
  child = spawn('node', [SERVER], { stdio: 'inherit' });
  child.on('exit', (code, sig) => {
    console.log(`[watchdog] server exited (code ${code}, signal ${sig})`);
    if (code === 42) { console.log('[watchdog] planned evolution restart'); crashes = 0; return setTimeout(loop, 2000); }
    if (code === 0 && updatingDone) { updatingDone = false; crashes = 0; return setTimeout(loop, 2000); } // self-update handover
    crashes++;
    if (crashes >= 2 && !rolledBack) {
      const bak = newestBackup();
      if (bak) {
        // The target depends on what the last evolution touched:
        // server.js/brain.js/evolver.js break the boot directly; a broken
        // watchdog.js only surfaces when the watchdog itself restarts, so the
        // running watchdog restores the file and re-execs itself via the
        // updated start.sh path on the next loop.
        console.log(`[watchdog] boot crash loop — rolling back ${bak.file} from ${path.basename(bak.path)}`);
        try {
          fs.copyFileSync(bak.path, path.join(ROOT, bak.file));
          rolledBack = true; crashes = 0;
        }
        catch (e) { console.log('[watchdog] rollback failed:', e.message); }
      }
    }
    if (crashes > 5) { console.log('[watchdog] too many crashes, giving up. Check the logs.'); process.exit(1); }
    const wait = Math.min(30000, 2000 * crashes);
    console.log(`[watchdog] restarting in ${wait}ms…`);
    setTimeout(loop, wait);
  });
}
if (AUTO_UPDATE_MS > 0) {
  console.log(`[watchdog] self-update enabled: checking ${UPDATE_REMOTE}/${UPDATE_BRANCH} every ${AUTO_UPDATE_MS >= 60000 ? Math.round(AUTO_UPDATE_MS / 60000) + ' min' : Math.round(AUTO_UPDATE_MS / 1000) + 's'}`);
  setInterval(checkForUpdates, AUTO_UPDATE_MS);
  setTimeout(checkForUpdates, 30000); // first check 30 s after boot
} else console.log('[watchdog] self-update disabled (AUTO_UPDATE_MS=0)');
loop();
