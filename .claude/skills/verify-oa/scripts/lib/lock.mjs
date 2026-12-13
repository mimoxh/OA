// File locks for the verify-oa skill: one holder at a time, held by a live process. A lock whose holder process is gone
// (or whose PID now belongs to another process) is stale and taken over. Synchronous on purpose, so callers stay simple.
import fs from "node:fs";
import path from "node:path";
import { findProcess, listProcesses } from "./proc.mjs";

const held = new Map(); // file → { count, token }

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function readHolder(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** Acquire file as a lock (re-entrant within this process). Returns a release function. Throws after timeoutMs. */
export function acquireLock(file, { timeoutMs = 600_000, what = path.basename(file) } = {}) {
  const mine = held.get(file);
  if (mine) {
    mine.count++;
    return () => releaseLock(file);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const me = { pid: process.pid, start: findProcess(process.pid)?.start ?? null, at: new Date().toISOString(), token: Math.random().toString(36).slice(2) };
  const deadline = Date.now() + timeoutMs;
  let waitedFor = null;
  for (;;) {
    try {
      fs.writeFileSync(file, JSON.stringify(me), { flag: "wx" });
      held.set(file, { count: 1, token: me.token });
      return () => releaseLock(file);
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    const holder = readHolder(file);
    const live = holder && findProcess(holder.pid, listProcesses());
    const stale = !holder || !live || !holder.start || live.start !== holder.start;
    if (stale) {
      // take over only the exact stale file we read; a fresh holder that raced us keeps it
      if (JSON.stringify(readHolder(file)) === JSON.stringify(holder)) fs.rmSync(file, { force: true });
      continue;
    }
    if (Date.now() > deadline) throw new Error(`${what} is locked by pid ${holder.pid} since ${holder.at}; waited ${Math.round(timeoutMs / 1000)}s`);
    if (waitedFor !== holder.pid) {
      console.error(`[verify-oa] waiting for ${what} (held by pid ${holder.pid} since ${holder.at})…`);
      waitedFor = holder.pid;
    }
    sleepSync(500);
  }
}

export function releaseLock(file) {
  const mine = held.get(file);
  if (!mine) return;
  if (--mine.count > 0) return;
  held.delete(file);
  if (readHolder(file)?.token === mine.token) fs.rmSync(file, { force: true });
}

export function holdsLock(file) {
  return held.has(file);
}
