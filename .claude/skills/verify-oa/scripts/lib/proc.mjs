// Process / port utilities for the verify-oa skill. Cross-platform (Windows, macOS, Linux), no dependencies.
// Ownership rule: we only ever signal PIDs we spawned (or their descendants), and only after the
// recorded start fingerprint still matches — never by process name.
import { spawnSync } from "node:child_process";
import net from "node:net";

const isWin = process.platform === "win32";

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024, ...opts });
  return { code: r.status ?? -1, out: r.stdout ?? "", err: (r.stderr ?? "") + (r.error ? String(r.error) : "") };
}

/** All processes: [{ pid, ppid, start, cmd }]. `start` is a stable fingerprint of the process start time. */
export function listProcesses() {
  if (isWin) {
    const ps = run("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Get-CimInstance Win32_Process | ForEach-Object { '{0}\t{1}\t{2}\t{3}' -f $_.ProcessId, $_.ParentProcessId, ($(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '' })), ($_.CommandLine -replace '[\\r\\n\\t]', ' ') }",
    ]);
    if (ps.code !== 0) throw new Error(`process listing failed: ${ps.err}`);
    return ps.out
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [pid, ppid, start, ...cmd] = line.split("\t");
        return { pid: Number(pid), ppid: Number(ppid), start, cmd: cmd.join("\t") };
      });
  }
  const ps = run("ps", ["-A", "-o", "pid=,ppid=,lstart=,command="], { env: { ...process.env, LC_ALL: "C" } });
  if (ps.code !== 0) throw new Error(`ps failed: ${ps.err}`);
  return ps.out
    .split("\n")
    .filter((l) => l.trim())
    .map((line) => {
      const t = line.trim().split(/\s+/);
      // lstart is always 5 tokens: "Sun Dec 13 10:00:00 2026"
      return { pid: Number(t[0]), ppid: Number(t[1]), start: t.slice(2, 7).join(" "), cmd: t.slice(7).join(" ") };
    });
}

export function findProcess(pid, procs = listProcesses()) {
  return procs.find((p) => p.pid === pid) ?? null;
}

/** pid plus every descendant */
export function processTree(rootPid, procs = listProcesses()) {
  const out = new Set([rootPid]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const p of procs) {
      if (!out.has(p.pid) && out.has(p.ppid) && p.pid !== p.ppid) {
        out.add(p.pid);
        grew = true;
      }
    }
  }
  return out;
}

/** PIDs listening on a TCP port (any local address). Empty array = nobody listens. */
export function listenerPids(port) {
  if (isWin) {
    const r = run("netstat.exe", ["-ano", "-p", "TCP"]);
    const r6 = run("netstat.exe", ["-ano", "-p", "TCPv6"]);
    const pids = new Set();
    for (const line of (r.out + "\n" + r6.out).split(/\r?\n/)) {
      const t = line.trim().split(/\s+/);
      if (t.length >= 5 && /^TCP/i.test(t[0]) && /LISTEN/i.test(t[3])) {
        const local = t[1];
        const p = Number(local.slice(local.lastIndexOf(":") + 1));
        if (p === port) pids.add(Number(t[4]));
      }
    }
    return [...pids];
  }
  let r = run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]);
  if (r.code === 0 || r.out.trim()) return [...new Set(r.out.split(/\s+/).filter(Boolean).map(Number))];
  r = run("ss", ["-ltnpH", `sport = :${port}`]);
  const pids = new Set();
  for (const m of r.out.matchAll(/pid=(\d+)/g)) pids.add(Number(m[1]));
  return [...pids];
}

/** true when we can bind the port on 127.0.0.1 and nobody is listening on it. */
export async function portFree(port) {
  if (listenerPids(port).length) return false;
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}

const startMs = (s) => {
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : NaN;
};

/**
 * The PIDs we own for a recorded process: the root only when both the recorded and the live start fingerprint exist and
 * are equal, plus every descendant that started no earlier than its parent. A descendant whose parent PID now belongs to
 * a different (reused) process is not ours. `known` carries PIDs verified in an earlier round, so children orphaned by a
 * kill stay attributable.
 */
export function ownedPids(rec, procs = listProcesses(), known = new Map()) {
  const live = findProcess(rec.pid, procs);
  if (!rec.start) return { status: "no-recorded-fingerprint", pids: [] };
  if (live && !live.start) return { status: "no-live-fingerprint", pids: [] };
  if (live && live.start !== rec.start) return { status: "pid-reused", pids: [], liveStart: live.start };
  const owned = new Map(known);
  if (live) owned.set(live.pid, live.start);
  let grew = true;
  while (grew) {
    grew = false;
    for (const p of procs) {
      if (owned.has(p.pid) || !owned.has(p.ppid) || p.pid === p.ppid || !p.start) continue;
      const parentStart = owned.get(p.ppid);
      const parentLive = procs.find((q) => q.pid === p.ppid);
      if (parentLive && parentLive.start !== parentStart) continue; // parent PID reused by someone else
      if (!(startMs(p.start) >= startMs(parentStart))) continue; // older than its parent: not spawned by it
      owned.set(p.pid, p.start);
      grew = true;
    }
  }
  return { status: live ? "owned" : "gone", pids: [...owned.keys()].filter((pid) => procs.some((q) => q.pid === pid)), owned };
}

/** true when every listener on port is a process we own through rec (and there is at least one). */
export function listenersOwned(port, rec, procs = listProcesses()) {
  const listeners = listenerPids(port);
  if (!rec) return { ok: false, listeners, why: "no recorded process" };
  const { status, pids } = ownedPids(rec, procs);
  const ok = status === "owned" && listeners.length > 0 && listeners.every((p) => pids.includes(p));
  return { ok, listeners, status, why: ok ? "" : status !== "owned" ? status : listeners.length ? "listener outside our process tree" : "nobody listens" };
}

function killPid(pid, force) {
  if (isWin) return run("taskkill.exe", ["/PID", String(pid), "/F"]).code === 0;
  try {
    process.kill(pid, force ? "SIGKILL" : "SIGTERM");
    return true;
  } catch {
    return false;
  }
}

/**
 * Kill a recorded process and its verified descendants, leaves first, one PID at a time (never taskkill /T, which would
 * also take unverified children). Refuses when either start fingerprint is missing; those PIDs are left for a human.
 */
export function killOwnedTree(rec, procs = listProcesses(), { force = false } = {}) {
  const first = ownedPids(rec, procs);
  if (first.status === "no-recorded-fingerprint" || first.status === "no-live-fingerprint")
    return { pid: rec.pid, action: "refused-no-fingerprint", detail: `${first.status}: not killed; check pid ${rec.pid} by hand` };
  if (first.status === "pid-reused") return { pid: rec.pid, action: "skipped-pid-reused", liveStart: first.liveStart, recordedStart: rec.start };
  if (first.status === "gone" && first.pids.length === 0) return { pid: rec.pid, action: "already-gone" };
  const signalled = [];
  const targets = new Set(first.pids);
  let known = first.owned;
  let current = first;
  for (let round = 0; round < 3 && current.pids.length; round++) {
    const depth = (pid, seen = 0) => {
      const p = procs.find((q) => q.pid === pid);
      return p && known.has(p.ppid) && seen < 64 ? 1 + depth(p.ppid, seen + 1) : 0;
    };
    for (const pid of [...current.pids].sort((a, b) => depth(b) - depth(a))) {
      targets.add(pid);
      if (killPid(pid, force)) signalled.push(pid);
    }
    procs = listProcesses();
    current = ownedPids({ ...rec }, procs, known);
    known = current.owned ?? known;
    current.pids = (current.pids ?? []).filter((pid) => procs.some((q) => q.pid === pid && q.start === known.get(pid)));
  }
  // stopped: every verified PID that is gone now (a parent often exits on its own once its child is killed)
  const stopped = [...targets].filter((pid) => !procs.some((q) => q.pid === pid && q.start === known.get(pid)));
  return { pid: rec.pid, action: current.pids?.length ? "partly-killed" : "killed-tree", stopped, signalled: [...new Set(signalled)], survivors: current.pids ?? [] };
}

/** Second pass with SIGKILL for survivors (POSIX; on Windows taskkill /F is already forceful). */
export function forceKillTree(rec, procs = listProcesses()) {
  if (isWin) return null;
  return killOwnedTree(rec, procs, { force: true });
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export { run };
