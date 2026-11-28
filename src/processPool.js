import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { findConfigPath } from "./config.js";
import { logLifecycle } from "./lifecycle.js";

// Linux start ticks distinguish a live peer from a reused PID (including at SIGKILL).
function identity(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (fields[0] === "Z") return undefined;
    return fields[19];
  } catch (error) {
    if (["ENOENT", "ESRCH", "EACCES"].includes(error.code)) return undefined;
    throw error;
  }
}

export function createProcessPool({ configPath, maxProcesses }) {
  // /proc and POSIX signals are required for the SSH host's process limit.
  if (process.platform !== "linux") return undefined;
  configPath = fs.realpathSync(configPath);
  const scriptPath = fs.realpathSync(process.argv[1]);
  const key = createHash("sha256").update(`${scriptPath}\0${configPath}`).digest("hex");
  // SSH clients may set different TMPDIR values; peers must share this root.
  const directory = path.join("/tmp", `vm-mcp-${process.getuid()}-${key}`);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const directoryStat = fs.lstatSync(directory);
  if (!directoryStat.isDirectory() || directoryStat.uid !== process.getuid() || (directoryStat.mode & 0o077)) {
    throw new Error(`Unsafe process state directory: ${directory}`);
  }
  // Abstract Unix sockets disappear in the kernel on exit, even after SIGKILL.
  const lockPath = `\0vm-mcp-${process.getuid()}-${key}`;
  const ownStart = identity(process.pid);
  let closed = false;
  let retryTimer;

  function statePath(pid, start) {
    return path.join(directory, `${pid}-${start}.json`);
  }

  function readState(pid, start) {
    try {
      return JSON.parse(fs.readFileSync(statePath(pid, start), "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return undefined;
      throw error;
    }
  }

  function writeState(pid, start, state) {
    const target = statePath(pid, start);
    fs.writeFileSync(`${target}.tmp`, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(`${target}.tmp`, target);
  }

  async function locked(action) {
    let lock;
    while (!closed) {
      lock = createServer();
      try {
        await new Promise((resolve, reject) => {
          lock.once("error", reject);
          lock.listen(lockPath, resolve);
        });
        break;
      } catch (error) {
        if (error.code !== "EADDRINUSE") throw error;
        await delay(20);
      }
    }
    if (closed) throw new Error("Process pool is closed");
    try {
      return await action();
    } finally {
      await new Promise((resolve) => lock.close(resolve));
    }
  }

  function peers() {
    const result = [];
    for (const entry of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      try {
        if (fs.statSync(`/proc/${pid}`).uid !== process.getuid()) continue;
        const args = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
        const cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
        // Node flags may precede the script; compare canonical paths, not a grep substring.
        const scriptIndex = args.findIndex((arg, index) => {
          if (index === 0 || arg.startsWith("-")) return false;
          try {
            return fs.realpathSync(path.resolve(cwd, arg)) === scriptPath;
          } catch (error) {
            if (["ENOENT", "ENOTDIR", "EACCES"].includes(error.code)) return false;
            throw error;
          }
        });
        if (scriptIndex === -1) continue;
        const peerConfig = findConfigPath([args[0], ...args.slice(scriptIndex)], cwd);
        if (fs.realpathSync(peerConfig) !== configPath) continue;
        const start = identity(pid);
        if (start) result.push({ pid, start, state: readState(pid, start) });
      } catch (error) {
        if (!["ENOENT", "ESRCH", "EACCES"].includes(error.code)) throw error;
      }
    }
    return result.sort((a, b) => Number(a.start) - Number(b.start) || a.pid - b.pid);
  }

  async function enforceLimit() {
    await locked(async () => {
      const sessions = peers();
      let excess = sessions.length - maxProcesses;
      for (const peer of sessions) {
        if (excess <= 0) break;
        // Old versions expose no busy state: never guess that a tool is idle.
        if (peer.pid === process.pid || !peer.state || peer.state.activeTools !== 0) continue;
        if (identity(peer.pid) !== peer.start) { excess--; continue; }
        writeState(peer.pid, peer.start, { ...peer.state, evicted: true });
        try {
          logLifecycle(`vm-mcp pid=${process.pid} event=evict reason=evicted target=${peer.pid} signal=SIGTERM`);
          process.kill(peer.pid, "SIGTERM");
          const deadline = Date.now() + 2000;
          while (identity(peer.pid) === peer.start && Date.now() < deadline) await delay(20);
          if (identity(peer.pid) === peer.start) {
            logLifecycle(`vm-mcp pid=${process.pid} event=evict reason=evicted target=${peer.pid} signal=SIGKILL`);
            process.kill(peer.pid, "SIGKILL");
          }
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
        fs.rmSync(statePath(peer.pid, peer.start), { force: true });
        excess--;
      }
      return excess;
    }).then((excess) => {
      // Accept new sessions even if all older peers are busy; try again afterwards.
      if (excess > 0 && !closed) {
        retryTimer = setTimeout(() => {
          enforceLimit().catch(fatal);
        }, 1000);
        retryTimer.unref();
      }
    });
  }

  function fatal(error) {
    logLifecycle(`vm-mcp pid=${process.pid} event=error reason=process-limit ${error.message}`);
  }

  async function changeActiveTools(delta) {
    await locked(() => {
      const state = readState(process.pid, ownStart);
      if (!state || state.evicted) throw new Error("Session has been evicted");
      writeState(process.pid, ownStart, { ...state, activeTools: state.activeTools + delta });
    });
  }

  return {
    async start() {
      await locked(() => writeState(process.pid, ownStart, { activeTools: 0, evicted: false }));
      await enforceLimit();
    },
    beginTool: () => changeActiveTools(1),
    endTool: () => changeActiveTools(-1),
    isEvicted: () => Boolean(readState(process.pid, ownStart)?.evicted),
    close() {
      closed = true;
      clearTimeout(retryTimer);
      fs.rmSync(statePath(process.pid, ownStart), { force: true });
    }
  };
}
