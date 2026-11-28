import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";

async function until(predicate, description, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (!await predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${description}`);
    await delay(20);
  }
}

async function fixture(t, maxProcesses = 2) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vm-mcp-lifecycle-"));
  const configPath = path.join(root, "config.json");
  await fs.writeFile(configPath, JSON.stringify({
    composeProjectDir: root, maxProcesses, allowedScripts: ["hold"]
  }));
  const children = [];
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      }
    }
    await fs.rm(root, { recursive: true, force: true });
  });

  function spawnServer(config = configPath, env = {}) {
    const child = spawn(process.execPath, ["src/server.js", "--config", config], {
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
      env: { ...process.env, ...env }
    });
    children.push(child);
    child.output = "";
    child.logs = "";
    child.stdout.on("data", (chunk) => { child.output += chunk; });
    child.stderr.on("data", (chunk) => { child.logs += chunk; });
    child.stdin.on("error", () => {});
    return child;
  }

  function send(child, message) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  async function response(child, id) {
    let result;
    await until(() => {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`Server exited: ${child.logs}`);
      }
      for (const line of child.output.split("\n").filter(Boolean)) {
        try {
          const message = JSON.parse(line);
          if (message.id === id) result = message;
        } catch { /* Wait for the rest of the line. */ }
      }
      return result;
    }, `response ${id}`);
    return result;
  }

  async function start(config, env) {
    const child = spawnServer(config, env);
    send(child, { id: 1, method: "initialize", params: {
      protocolVersion: "2024-11-05", capabilities: {},
      clientInfo: { name: "lifecycle-test", version: "1" }
    } });
    assert.equal((await response(child, 1)).error, undefined);
    send(child, { method: "notifications/initialized" });
    return child;
  }
  return { root, configPath, spawnServer, send, response, start };
}

test("real stdio server exits zero on EOF with pid and reason on stderr", async (t) => {
  const f = await fixture(t);
  const child = await f.start();
  const exited = once(child, "exit");
  child.stdin.end();
  assert.deepEqual(await exited, [0, null]);
  assert.match(child.logs, new RegExp(`pid=${child.pid} event=start reason=start`));
  assert.match(child.logs, /event=stop reason=stdin-eof/);
});

test("closed stderr cannot keep the real server alive on EOF", async (t) => {
  const f = await fixture(t);
  const child = await f.start();
  child.stderr.destroy();
  await delay(20);
  const exited = once(child, "exit");
  child.stdin.end();
  assert.deepEqual(await exited, [0, null]);
});

for (const signal of ["SIGHUP", "SIGTERM", "SIGPIPE"]) {
  test(`real server exits zero on ${signal}`, { skip: process.platform !== "linux" }, async (t) => {
    const f = await fixture(t);
    const child = await f.start();
    const exited = once(child, "exit");
    child.kill(signal);
    assert.deepEqual(await exited, [0, null]);
    assert.match(child.logs, new RegExp(`reason=signal signal=${signal}`));
  });
}

test("limit evicts oldest idle peer, preserves busy peer and other config", {
  skip: process.platform !== "linux"
}, async (t) => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.root, "hold"),
    '#!/bin/sh\ntouch started\nwhile [ ! -f release ]; do sleep 0.02; done\necho done\n', { mode: 0o700 });
  const otherConfig = path.join(f.root, "other.json");
  await fs.copyFile(f.configPath, otherConfig);
  const other = await f.start(otherConfig);
  const busy = await f.start();
  f.send(busy, { id: 2, method: "tools/call", params: { name: "run_script", arguments: { name: "hold" } } });
  await until(() => fs.access(path.join(f.root, "started")).then(() => true, () => false), "tool started");
  const idle = await f.start();
  const evicted = once(idle, "exit");
  const fresh = await f.start();
  assert.deepEqual(await evicted, [0, null]);
  assert.match(idle.logs, /reason=evicted/);
  assert.equal(busy.exitCode, null);
  assert.equal(other.exitCode, null);
  assert.equal(fresh.exitCode, null);
  await fs.writeFile(path.join(f.root, "release"), "");
  assert.equal((await f.response(busy, 2)).error, undefined);
});

test("all-busy limit accepts new session and evicts after tool finishes", {
  skip: process.platform !== "linux"
}, async (t) => {
  const f = await fixture(t, 1);
  await fs.writeFile(path.join(f.root, "hold"),
    '#!/bin/sh\ntouch started\nwhile [ ! -f release ]; do sleep 0.02; done\necho done\n', { mode: 0o700 });
  const busy = await f.start();
  f.send(busy, { id: 2, method: "tools/call", params: { name: "run_script", arguments: { name: "hold" } } });
  await until(() => fs.access(path.join(f.root, "started")).then(() => true, () => false), "tool started");
  const fresh = await f.start();
  assert.equal(busy.exitCode, null);
  const evicted = once(busy, "exit");
  await fs.writeFile(path.join(f.root, "release"), "");
  assert.equal((await f.response(busy, 2)).error, undefined);
  assert.deepEqual(await evicted, [0, null]);
  assert.equal(fresh.exitCode, null);
});

test("SIGKILL follows SIGTERM after two seconds if idle peer is stopped", {
  skip: process.platform !== "linux"
}, async (t) => {
  const f = await fixture(t, 1);
  const old = await f.start();
  old.kill("SIGSTOP");
  const exited = once(old, "exit");
  const start = Date.now();
  const fresh = await f.start();
  assert.deepEqual(await exited, [null, "SIGKILL"]);
  assert.ok(Date.now() - start >= 2000);
  assert.equal(fresh.exitCode, null);
});

test("simultaneous sessions converge to the configured limit", {
  skip: process.platform !== "linux"
}, async (t) => {
  const f = await fixture(t);
  const children = Array.from({ length: 6 }, () => f.spawnServer());
  await until(() => children.every((child) => child.logs.includes("event=start")), "all sessions started", 20000);
  const alive = () => children.filter((child) => child.exitCode === null && child.signalCode === null);
  await until(() => alive().length === 2, "process count converges", 15000);
  for (const child of alive()) {
    f.send(child, { id: 3, method: "ping" });
    assert.deepEqual((await f.response(child, 3)).result, {});
  }
  for (const child of children.filter((child) => !alive().includes(child))) {
    assert.equal(child.exitCode, 0);
    assert.match(child.logs, /reason=evicted/);
  }
});

test("a killed lock holder cannot block subsequent sessions", {
  skip: process.platform !== "linux"
}, async (t) => {
  const f = await fixture(t, 1);
  const stopped = await f.start();
  stopped.kill("SIGSTOP");
  const holder = f.spawnServer();
  await until(() => holder.logs.includes(`target=${stopped.pid} signal=SIGTERM`), "evictor holds lock");
  const holderExited = once(holder, "exit");
  holder.kill("SIGKILL");
  await holderExited;
  const stoppedExited = once(stopped, "exit");
  const fresh = await f.start();
  assert.deepEqual(await stoppedExited, [null, "SIGKILL"]);
  assert.equal(fresh.exitCode, null);
});

test("different TMPDIR environments still share the same process limit", {
  skip: process.platform !== "linux"
}, async (t) => {
  const f = await fixture(t, 1);
  const firstTmp = path.join(f.root, "first-tmp");
  const secondTmp = path.join(f.root, "second-tmp");
  await fs.mkdir(firstTmp);
  await fs.mkdir(secondTmp);
  const old = await f.start(undefined, { TMPDIR: firstTmp });
  const fresh = await f.start(undefined, { TMPDIR: secondTmp });
  await until(() => old.exitCode !== null, "same-config peer evicted despite different TMPDIR", 2500);
  assert.equal(old.exitCode, 0);
  assert.match(old.logs, /reason=evicted/);
  assert.equal(fresh.exitCode, null);
});
