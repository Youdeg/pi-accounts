// E2E: drives `pi --mode rpc` with an isolated PI_CODING_AGENT_DIR. Run: node test/e2e-rpc.mjs (set PI_CLI to pi's cli.js if needed)
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pia-e2e-"));
const auth = path.join(agentDir, "auth.json");
fs.writeFileSync(auth, JSON.stringify({ openai: { type: "api_key", key: "sk-test-key-1111" } }, null, 2));
fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "openai", defaultModel: "gpt-4.1" }));
const cli = process.env.PI_CLI ?? path.join(process.env.APPDATA ?? "", "npm/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const ext = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const child = spawn(process.execPath, [cli, "--mode", "rpc", "--no-session", "-e", ext], { env: { ...process.env, PI_CODING_AGENT_DIR: agentDir }, stdio: ["pipe", "pipe", "pipe"] });
child.stderr.on("data", (d) => process.stdout.write("[stderr] " + d));
const rl = readline.createInterface({ input: child.stdout });
const send = (o) => child.stdin.write(JSON.stringify(o) + "\n");
const answers = [];
const log = [];
rl.on("line", (line) => {
  let ev; try { ev = JSON.parse(line); } catch { return; }
  if (ev.type === "extension_ui_request") {
    if (ev.method === "notify") { console.log("NOTIFY:", ev.message); log.push(ev.message); return; }
    if (ev.method === "setStatus") { if (ev.statusKey === "pi-accounts") console.log("STATUS:", ev.statusText); return; }
    if (["select", "confirm", "input"].includes(ev.method)) {
      console.log("UI", ev.method, ev.title, ev.options ?? ev.message ?? "");
      const a = answers.shift();
      const resp = ev.method === "confirm" ? { confirmed: a } : { value: a };
      send({ type: "extension_ui_response", id: ev.id, ...resp });
    }
    return;
  }
  if (ev.type === "response" && !ev.success) console.log("RESP FAIL", line);
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readAuth = () => JSON.parse(fs.readFileSync(auth, "utf8"));
await sleep(4000);
send({ type: "prompt", message: "/account add work1" });
await sleep(1500);
// simulate /login into another key
answers.push("Add as a new account (keep the others)", "work2");
fs.writeFileSync(auth, JSON.stringify({ openai: { type: "api_key", key: "sk-test-key-2222" } }, null, 2));
await sleep(4000);
send({ type: "prompt", message: "/account list" });
await sleep(1000);
send({ type: "prompt", message: "/account use work1" });
await sleep(1500);
console.log("auth key after use work1:", readAuth().openai.key);
send({ type: "prompt", message: "/account work2" });
await sleep(1500);
console.log("auth key after use work2:", readAuth().openai.key);
// third login, choose replace
answers.push('Replace saved account "work2"');
fs.writeFileSync(auth, JSON.stringify({ openai: { type: "api_key", key: "sk-test-key-3333" } }, null, 2));
await sleep(4000);
send({ type: "prompt", message: "/account list" });
await sleep(1000);
const store = JSON.parse(fs.readFileSync(path.join(agentDir, "pi-accounts/store.json"), "utf8"));
console.log("store:", store.accounts.map((a) => `${a.label}=${a.credential.key}`).join(", "), "active:", store.active);
child.kill();
process.exit(0);
