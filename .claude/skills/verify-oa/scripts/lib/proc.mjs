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

/** Kill the process tree rooted at pid — only if its start fingerprint still matches what we recorded. */
export function killOwnedTree(rec, procs = listProcesses()) {
  const live = findProcess(rec.pid, procs);
  if (!live) return { pid: rec.pid, action: "already-gone" };
  if (rec.start && live.start !== rec.start) return { pid: rec.pid, action: "skipped-pid-reused", liveStart: live.start, recordedStart: rec.start };
  if (isWin) {
    const r = run("taskkill.exe", ["/PID", String(rec.pid), "/T", "/F"]);
    return { pid: rec.pid, action: r.code === 0 ? "killed-tree" : "kill-failed", detail: (r.out + r.err).trim().slice(0, 500) };
  }
  const tree = [...processTree(rec.pid, procs)].reverse();
  for (const pid of tree) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
  return { pid: rec.pid, action: "sigterm-tree", tree };
}

/** SIGKILL survivors (POSIX only; taskkill /F is already forceful). */
export function forceKillTree(rec, procs = listProcesses()) {
  if (isWin) return;
  const live = findProcess(rec.pid, procs);
  if (!live || (rec.start && live.start !== rec.start)) return;
  for (const pid of [...processTree(rec.pid, procs)].reverse()) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export { run };
