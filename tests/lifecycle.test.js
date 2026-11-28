import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { createLifecycle } from "../src/lifecycle.js";

function fixture(t, close = async () => {}, pool) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const runtime = new EventEmitter();
  runtime.pid = 123;
  runtime.stdin = new EventEmitter();
  const exits = [];
  runtime.exit = (code) => exits.push(code);
  const logs = [];
  const lifecycle = createLifecycle({
    server: { close }, runtime, pool, log: (line) => logs.push(line)
  });
  t.after(() => lifecycle.dispose());
  return { lifecycle, runtime, exits, logs };
}

for (const [event, reason] of [["end", "stdin-eof"], ["error", "stdin-error"]]) {
  test(`stdin ${event} closes the server and exits once`, async (t) => {
    let closed = 0;
    const f = fixture(t, async () => { closed++; });
    f.runtime.stdin.emit(event, new Error("broken pipe"));
    f.runtime.emit("SIGTERM");
    await Promise.resolve();
    assert.equal(closed, 1);
    assert.deepEqual(f.exits, [0]);
    assert.match(f.logs.at(-1), new RegExp(`pid=123.*reason=${reason}`));
  });
}

for (const signal of ["SIGHUP", "SIGTERM", "SIGPIPE"]) {
  test(`${signal} closes the server and exits successfully`, async (t) => {
    const f = fixture(t);
    f.runtime.emit(signal);
    await Promise.resolve();
    assert.deepEqual(f.exits, [0]);
    assert.match(f.logs.at(-1), new RegExp(`reason=signal.*${signal}`));
  });
}

test("idle exits after fifteen minutes and each message resets the deadline", async (t) => {
  const f = fixture(t);
  t.mock.timers.tick(14 * 60_000);
  f.lifecycle.message();
  t.mock.timers.tick(14 * 60_000);
  assert.deepEqual(f.exits, []);
  t.mock.timers.tick(60_000);
  await Promise.resolve();
  assert.deepEqual(f.exits, [0]);
  assert.match(f.logs.at(-1), /reason=idle.*idle timeout/);
});

test("overlapping tools suspend idle until the last tool finishes, including errors", async (t) => {
  const f = fixture(t);
  let finishFirst;
  let finishSecond;
  const first = f.lifecycle.runTool(() => new Promise((resolve) => { finishFirst = resolve; }));
  const second = f.lifecycle.runTool(() => new Promise((_, reject) => { finishSecond = reject; }));
  await Promise.resolve();
  t.mock.timers.tick(20 * 60_000);
  finishFirst();
  await first;
  t.mock.timers.tick(20 * 60_000);
  assert.deepEqual(f.exits, []);
  finishSecond(new Error("tool failed"));
  await assert.rejects(second, /tool failed/);
  t.mock.timers.tick(15 * 60_000 - 1);
  assert.deepEqual(f.exits, []);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.deepEqual(f.exits, [0]);
});

test("shutdown forces exit even if server.close hangs", (t) => {
  const f = fixture(t, () => new Promise(() => {}));
  f.runtime.stdin.emit("end");
  t.mock.timers.tick(1000);
  assert.deepEqual(f.exits, [0]);
});

test("a failed close still exits zero", async (t) => {
  const f = fixture(t, async () => { throw new Error("transport failed"); });
  await f.lifecycle.shutdown("stdin-error");
  assert.deepEqual(f.exits, [0]);
});

test("idle timeout survives an error updating the shared tool state", async (t) => {
  const f = fixture(t, undefined, {
    async beginTool() {},
    async endTool() { throw new Error("state write failed"); },
    close() {}
  });
  await assert.rejects(f.lifecycle.runTool(async () => "done"), /state write failed/);
  t.mock.timers.tick(15 * 60_000);
  await Promise.resolve();
  assert.deepEqual(f.exits, [0]);
});
