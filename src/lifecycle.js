import { writeSync } from "node:fs";

export function logLifecycle(line) {
  try {
    writeSync(2, `${line}\n`);
  } catch {
    // SSH may have closed stderr already; logging must not prevent shutdown.
  }
}

export function createLifecycle({
  server,
  pool,
  runtime = process,
  log = logLifecycle
}) {
  let activeTools = 0;
  let stopping = false;
  let exited = false;
  let idleTimer;
  let exitTimer;
  const listeners = [];

  function listen(target, event, handler) {
    target.on(event, handler);
    listeners.push(() => target.off(event, handler));
  }

  function dispose() {
    clearTimeout(idleTimer);
    clearTimeout(exitTimer);
    for (const remove of listeners) remove();
    pool?.close();
  }

  async function shutdown(reason, code = 0, detail = "") {
    if (stopping) return;
    stopping = true;
    clearTimeout(idleTimer);
    log(`vm-mcp pid=${runtime.pid} event=stop reason=${reason}${detail ? ` ${detail}` : ""}`);
    const exit = () => {
      if (exited) return;
      exited = true;
      try {
        dispose();
      } finally {
        runtime.exit(code);
      }
    };
    // Closing the transport alone does not release every Node/SSH handle.
    exitTimer = setTimeout(exit, 1000);
    try {
      await server.close();
    } catch {
      // Shutdown must still exit successfully if closing the broken transport fails.
    } finally {
      exit();
    }
  }

  function message() {
    clearTimeout(idleTimer);
    if (!stopping && activeTools === 0) {
      idleTimer = setTimeout(() => { void shutdown("idle", 0, "idle timeout"); }, 15 * 60_000);
    }
  }

  async function runTool(handler) {
    if (stopping) throw new Error("Server is shutting down");
    activeTools++;
    clearTimeout(idleTimer);
    let started = false;
    try {
      await pool?.beginTool();
      started = true;
      if (stopping) throw new Error("Server is shutting down");
      return await handler();
    } finally {
      try {
        if (started) await pool?.endTool();
      } finally {
        activeTools--;
        message();
      }
    }
  }

  listen(runtime.stdin, "end", () => { void shutdown("stdin-eof"); });
  listen(runtime.stdin, "error", () => { void shutdown("stdin-error"); });
  for (const signal of ["SIGHUP", "SIGTERM", "SIGPIPE"]) {
    listen(runtime, signal, () => {
      void shutdown(pool?.isEvicted() ? "evicted" : "signal", 0, `signal=${signal}`);
    });
  }
  log(`vm-mcp pid=${runtime.pid} event=start reason=start`);
  message();
  return { message, runTool, shutdown, dispose };
}
