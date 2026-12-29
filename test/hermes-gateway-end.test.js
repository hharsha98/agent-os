// "No gateway" needs positive proof: Hermes itself said "gateway absent" and the command ended by itself.
// A slow Hermes, a crash, an unknown text or any other state must never open the safety lock.
import assert from "node:assert/strict";
import { chmod, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "./helpers/posix-test.js";
import { interruptHermesSession, saysGatewayAbsent } from "../server/runtime/agents/hermes-gateway.js";
import { newTempDir, removeDir } from "./helpers/fake-gateway.js";

const SECRET = "secret-output-must-not-leak-42";

// A fake `hermes` whose attach prints `stderr` and `stdout`, then exits with `code` (or hangs when `hang`).
async function fakeAttach(dir, { stdout = "", stderr = "", code = 1, hang = false, signal = "" }) {
  const file = path.join(dir, "hermes");
  const source = `#!${process.execPath}
${stdout ? `process.stdout.write(${JSON.stringify(stdout)});` : ""}
${stderr ? `process.stderr.write(${JSON.stringify(stderr)});` : ""}
${signal ? `process.kill(process.pid, ${JSON.stringify(signal)});` : ""}
${hang ? "setInterval(() => {}, 1000);" : `process.exitCode = ${code};`}
`;
  await writeFile(file, source);
  await chmod(file, 0o755);
  return file;
}

async function stopWith(spec, { missing = false, timeoutMs = 4000 } = {}) {
  const dir = await newTempDir();
  try {
    const hermesPath = missing ? path.join(dir, "nope") : await fakeAttach(dir, spec);
    return await interruptHermesSession({ hermesPath, env: process.env, sessionId: "s", timeoutMs });
  } finally {
    await removeDir(dir);
  }
}

const json = (state, reason) => JSON.stringify({ state, reason_code: reason, message: `gateway ${state}: ${reason}` }) + "\n";

test("saysGatewayAbsent: only a line that starts with 'gateway absent'", () => {
  assert.equal(saysGatewayAbsent("", "gateway absent: no_owner\n"), true);
  assert.equal(saysGatewayAbsent(json("absent", "no_owner"), ""), true, "the message inside the JSON");
  assert.equal(saysGatewayAbsent("note\ngateway absent: x", ""), true);
  for (const text of ["gateway starting: x", "gateway draining: x", "gateway inaccessible: x", "gateway incompatible: x", "gateway conflict: x", "gateway absentee: x", "the gateway absent", "nonsense", ""]) {
    assert.equal(saysGatewayAbsent(text, text), false, text);
  }
  assert.equal(saysGatewayAbsent(json("starting", "booting"), "gateway starting: booting\n"), false);
});

test("a gateway that Hermes says is absent: noGateway (verdict on stderr, with --json also in the JSON)", async () => {
  const a = await stopWith({ stderr: "gateway absent: no_owner\n", stdout: json("absent", "no_owner"), code: 5 });
  assert.equal(a.noGateway, true);
  assert.equal(a.ended, false);
  const b = await stopWith({ stdout: json("absent", "no_owner"), code: 5 });
  assert.equal(b.noGateway, true, "JSON alone");
  const c = await stopWith({ stderr: "gateway absent: no_owner\n", code: 1 });
  assert.equal(c.noGateway, true);
});

test("every other verdict, an unknown text or a plain failure is not proof", async () => {
  for (const [state, code] of [["starting", 5], ["draining", 6], ["inaccessible", 7], ["incompatible", 3], ["conflict", 7]]) {
    const r = await stopWith({ stderr: `gateway ${state}: why\n`, stdout: json(state, "why"), code });
    assert.equal(r.noGateway, undefined, state);
    assert.equal(r.ended, false);
  }
  assert.equal((await stopWith({ stderr: "boom\n", code: 1 })).noGateway, undefined, "exit 1, unknown text");
  assert.equal((await stopWith({ code: 5 })).noGateway, undefined, "exit 5 with no words");
  assert.equal((await stopWith({}, { missing: true })).noGateway, undefined, "program not found");
});

test("a slow Hermes, and one that says absent and then hangs, are not proof", async () => {
  const slow = await stopWith({ hang: true }, { timeoutMs: 1200 });
  assert.equal(slow.noGateway, undefined);
  const hung = await stopWith({ stderr: "gateway absent: no_owner\n", stdout: json("absent", "no_owner"), hang: true }, { timeoutMs: 1200 });
  assert.equal(hung.noGateway, undefined, "killed by the timeout");
  assert.equal(hung.ended, false);
  const signalled = await stopWith({ stderr: "gateway absent: no_owner\n", signal: "SIGKILL" });
  assert.equal(signalled.noGateway, undefined, "ended by a signal");
});

test("the error text holds none of the output", async () => {
  const r = await stopWith({ stderr: `gateway absent: ${SECRET}\n`, code: 5 });
  assert.equal(r.noGateway, true);
  assert.ok(!r.error.includes(SECRET));
});
