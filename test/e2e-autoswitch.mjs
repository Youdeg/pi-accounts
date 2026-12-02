// E2E: fake OpenAI-compatible server returns 429 for key 1111; expects auto-switch to key 2222. Run: node test/e2e-autoswitch.mjs
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const hits = [];
const server = http.createServer((req, res) => {
  let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
    const auth = req.headers.authorization || "";
    hits.push(auth.slice(-4));
    if (auth.endsWith("1111")) { res.writeHead(429, { "content-type": "application/json", "retry-after": "1800" }); res.end(JSON.stringify({ error: { message: "You exceeded your usage limit", type: "rate_limit" } })); return; }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (o) => res.write("data: " + JSON.stringify(o) + "\n\n");
    chunk({ id: "1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "hello from key " + auth.slice(-4) }, finish_reason: null }] });
    chunk({ id: "1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    res.end("data: [DONE]\n\n");
  });
});
await new Promise((r) => server.listen(0, r));
const port = server.address().port;

const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pia-auto-"));
const auth = path.join(agentDir, "auth.json");
fs.writeFileSync(auth, JSON.stringify({ fake: { type: "api_key", key: "sk-fake-1111" } }, null, 2));
fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", authHeader: true, models: [{ id: "m", contextWindow: 100000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] } } }));
fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "m" }));
const cli = process.env.PI_CLI ?? path.join(process.env.APPDATA ?? "", "npm/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const ext = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const child = spawn(process.execPath, [cli, "--mode", "rpc", "--no-session", "-e", ext], { env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_ACCOUNTS_DEBUG: "1" }, stdio: ["pipe", "pipe", "pipe"] });
child.stderr.on("data", (d) => process.stdout.write("[stderr] " + d));
const rl = readline.createInterface({ input: child.stdout });
const send = (o) => child.stdin.write(JSON.stringify(o) + "\n");
const answers = [];
rl.on("line", (line) => {
  let ev; try { ev = JSON.parse(line); } catch { return; }
  if (ev.type === "extension_ui_request") {
    if (ev.method === "notify") { console.log("NOTIFY:", ev.message); return; }
    if (ev.method === "setStatus") { if (ev.statusKey === "pi-accounts") console.log("STATUS:", ev.statusText); return; }
    if (["select", "confirm", "input"].includes(ev.method)) {
      console.log("UI", ev.method, ev.title);
      const a = answers.shift();
      send({ type: "extension_ui_response", id: ev.id, ...(ev.method === "confirm" ? { confirmed: a } : { value: a }) });
    }
    return;
  }
  if (ev.type === "message_end" && ev.message?.role === "assistant") console.log("ASSISTANT:", ev.message.stopReason, ev.message.errorMessage ?? JSON.stringify(ev.message.content));
  if (ev.type === "message_end" && ev.message?.role === "custom") console.log("CUSTOM:", ev.message.content);
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await sleep(4000);
send({ type: "prompt", message: "/account add a" });
await sleep(1500);
answers.push("Add as a new account (keep the others)", "b");
fs.writeFileSync(auth, JSON.stringify({ fake: { type: "api_key", key: "sk-fake-2222" } }, null, 2));
await sleep(3500);
send({ type: "prompt", message: "/account use a" });
await sleep(1500);
const cfgPath = path.join(agentDir, "pi-accounts/config.json");
const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
cfg.autoSwitch.enabled = true; cfg.autoSwitch.rules = [{ provider: "fake", from: ["*"], to: ["a", "b"] }];
fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
send({ type: "prompt", message: "say hi" });
await sleep(15000);
console.log("server hits (key tails):", hits.join(","));
console.log("auth now:", JSON.parse(fs.readFileSync(auth, "utf8")).fake.key);
const store = JSON.parse(fs.readFileSync(path.join(agentDir, "pi-accounts/store.json"), "utf8"));
console.log("cooldowns:", store.accounts.map((a) => `${a.label}:${a.cooldownUntil ? Math.round((a.cooldownUntil - Date.now()) / 60000) + "m" : "-"}`).join(" "));
console.log(fs.readFileSync(path.join(agentDir, "pi-accounts/debug.log"), "utf8")); child.kill(); server.close(); process.exit(0);
