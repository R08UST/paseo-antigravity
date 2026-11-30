import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { createTransport } from "../server/transport.ts";

const win = process.platform !== "win32" ? { skip: "Windows only" } : {};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const make = (code: string, extra: string[] = []) =>
  createTransport(
    { command: process.execPath, args: ["-e", code, ...extra], env: process.env as Record<string, string> },
    { cwd: process.cwd(), env: {} },
    () => {},
  );
const first = async (t: ReturnType<typeof make>) =>
  (await t.stream.readable.getReader().read()).value as { result: Record<string, unknown> };

test("Windows job: args survive quoting, stdio is the CLI's own, launch env does not leak", { ...win, timeout: 20000 }, async () => {
  const tricky = ["a b", 'say "hi"', "trailing\\", "C:\\path with space\\", ""];
  const t = make(
    `console.log(JSON.stringify({jsonrpc:'2.0',id:1,result:{argv:process.argv.slice(1),leaked:Object.keys(process.env).filter(k=>k.startsWith('PASEO_JOB_'))}}))`,
    tricky,
  );
  try {
    const { result } = await first(t);
    assert.deepEqual(result.argv, tricky);
    assert.deepEqual(result.leaked, []);
  } finally {
    await t.close();
  }
});

// detached keeps the grandchild out of the launcher's own libuv job, like a non-Node CLI.
const spawnGrandchild = (exitAfterMs?: number) =>
  `const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});` +
  `console.log(JSON.stringify({jsonrpc:'2.0',id:1,result:{pid:c.pid}}));` +
  (exitAfterMs === undefined ? "setInterval(()=>{},1000);" : `setTimeout(()=>process.exit(0),${exitAfterMs});`);

for (const launcherExits of [true, false]) {
  test(`Windows job: grandchild dies (launcher ${launcherExits ? "exits first" : "closed by Stop"})`, { ...win, timeout: 20000 }, async () => {
    const t = make(spawnGrandchild(launcherExits ? 100 : undefined));
    const pid = (await first(t)).result.pid as number;
    try {
      if (launcherExits) await sleep(800); // orphaned; the helper exits and closes the job
      else {
        assert.equal(alive(pid), true);
        await t.close();
        await sleep(200);
      }
      assert.equal(alive(pid), false);
    } finally {
      if (alive(pid)) process.kill(pid);
      await t.close();
    }
  });
}
