#!/bin/bash
# start.sh — run the village under the watchdog (auto-restart + rollback).
# Usage: ./start.sh   (or: PORT=3000 ./start.sh)
cd "$(dirname "$0")"
exec node watchdog.js
