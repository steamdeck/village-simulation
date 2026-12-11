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

let crashes = 0, lastStart = 0;
let rolledBack = false;

function newestBackup() {
  try {
    const all = fs.readdirSync(BACKUP_DIR).filter(f => f.startsWith('server.js.')).sort();
    return all.length ? path.join(BACKUP_DIR, all[all.length - 1]) : null;
  } catch (_) { return null; }
}

function loop() {
  const now = Date.now();
  if (now - lastStart > 60000) { crashes = 0; rolledBack = false; } // healthy for a minute: reset
  lastStart = now;
  console.log(`[watchdog] starting server.js (crash count: ${crashes})`);
  const child = spawn('node', [SERVER], { stdio: 'inherit' });
  child.on('exit', (code, sig) => {
    console.log(`[watchdog] server exited (code ${code}, signal ${sig})`);
    if (code === 42) { console.log('[watchdog] planned evolution restart'); crashes = 0; return setTimeout(loop, 2000); }
    crashes++;
    if (crashes >= 2 && !rolledBack) {
      const bak = newestBackup();
      if (bak) {
        console.log(`[watchdog] boot crash loop — rolling back to ${path.basename(bak)}`);
        try { fs.copyFileSync(bak, SERVER); rolledBack = true; crashes = 0; }
        catch (e) { console.log('[watchdog] rollback failed:', e.message); }
      }
    }
    if (crashes > 5) { console.log('[watchdog] too many crashes, giving up. Check the logs.'); process.exit(1); }
    const wait = Math.min(30000, 2000 * crashes);
    console.log(`[watchdog] restarting in ${wait}ms…`);
    setTimeout(loop, wait);
  });
}
loop();
