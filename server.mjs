// Node host version of the gateway: same behaviour as the Worker, plain sockets.
import http from "http";
import fs from "fs";
import { TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions/index.js";

const PORT = Number(process.env.PORT || 7860);
const TOKEN = process.env.GATEWAY_TOKEN || "";
const API_ID = Number(process.env.TG_API_ID || 0);
const API_HASH = process.env.TG_API_HASH || "";
const BOT = process.env.TG_BOT || "@instinct_telegram_bot";
const SESSION_FILE = "/data/session.txt";
const MAX_TG_CHARS = 4000;
const MAX_WAIT_MS = 90000;
const POLL_MS = 900;
const IDLE_MS = 1500;

let client = null;
let chain = Promise.resolve();

function sessionString() {
  if (process.env.TG_SESSION && process.env.TG_SESSION.trim()) return process.env.TG_SESSION.trim();
  try { return fs.readFileSync(SESSION_FILE, "utf8").trim(); } catch (_) { return ""; }
}

function saveSession(s) {
  try { fs.mkdirSync("/data", { recursive: true }); fs.writeFileSync(SESSION_FILE, s, { mode: 0o600 }); } catch (_) {}
}

async function getClient() {
  if (client) return client;
  const session = sessionString();
  if (!session) throw new Error("no Telegram session configured yet");
  const c = new TelegramClient(new StringSession(session), API_ID, API_HASH, {
    connectionRetries: 3,
    useWSS: false,
    autoReconnect: true,
    requestRetries: 2,
    timeout: 30,
    deviceModel: "noqta-gateway",
    systemVersion: "1.0",
    appVersion: "1.0",
  });
  await c.connect();
  saveSession(c.session.save());
  client = c;
  return c;
}

function lastUserText(body) {
  const messages = Array.isArray(body && body.messages) ? body.messages : [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || m.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) return m.content.map((p) => (typeof p === "string" ? p : p && p.type === "text" ? p.text : "")).filter(Boolean).join("\n");
  }
  return "";
}

function systemText(body) {
  const messages = Array.isArray(body && body.messages) ? body.messages : [];
  return messages.filter((m) => m && (m.role === "system" || m.role === "developer"))
    .map((m) => (typeof m.content === "string" ? m.content : "")).filter(Boolean).join("\n\n");
}

function composePrompt(body) {
  const question = lastUserText(body).trim();
  const ctx = [systemText(body), typeof (body && body.context) === "string" ? body.context : ""].filter(Boolean).join("\n\n").trim();
  if (!ctx) return question;
  const room = MAX_TG_CHARS - question.length - 8;
  const head = room > 0 ? ctx.slice(0, room) : "";
  return head ? head + "\n\n---\n\n" + question : question;
}

async function ask(prompt) {
  const run = chain.then(() => ask_(prompt));
  chain = run.then(() => undefined, () => undefined);
  return run;
}

async function ask_(prompt) {
  const c = await getClient();
  const sent = await c.sendMessage(BOT, { message: prompt });
  const start = Date.now();
  let lastChange = 0;
  let text = "";
  let previous = "";
  while (Date.now() - start < MAX_WAIT_MS) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    let msgs = [];
    try { msgs = await c.getMessages(BOT, { minId: sent.id, limit: 20 }); } catch (_) { continue; }
    const incoming = msgs.filter((m) => m && m.out === false && typeof m.message === "string");
    const joined = incoming.map((m) => m.message).join("\n").trim();
    if (joined && joined !== previous) { previous = joined; text = joined; lastChange = Date.now(); }
    else if (text && Date.now() - lastChange > IDLE_MS) break;
  }
  return text;
}

function json(res, code, body) {
  const s = JSON.stringify(body);
  res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
  res.end(s);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (TOKEN) {
    const h = req.headers.authorization || "";
    if (h !== "Bearer " + TOKEN) return json(res, 401, { error: { message: "invalid api key" } });
  }
  if (url.pathname === "/health") {
    let session = "";
    try { session = sessionString(); } catch (_) {}
    return json(res, 200, { ok: true, session: session ? "configured" : "missing", connected: Boolean(client), bot: BOT });
  }
  if (url.pathname === "/v1/models") return json(res, 200, { object: "list", data: [{ id: "instinct-telegram", object: "model", created: 0, owned_by: "telegram" }] });
  if (url.pathname === "/admin/session" && req.method === "POST") {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || "{}");
    const s = String(body.session || "").trim();
    if (!s) return json(res, 400, { error: "session required" });
    saveSession(s);
    try { if (client) { await client.disconnect(); client = null; } } catch (_) {}
    return json(res, 200, { ok: true, stored: true });
  }
  if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    let body = {};
    try { body = JSON.parse(raw || "{}"); } catch (_) {}
    const prompt = composePrompt(body);
    if (!prompt) return json(res, 400, { error: { message: "no user message" } });
    try {
      const text = await ask(prompt);
      if (!text) return json(res, 504, { error: { message: "telegram bot did not answer in time" } });
      return json(res, 200, {
        id: "chatcmpl-" + Date.now(),
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: "instinct-telegram",
        choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      });
    } catch (err) {
      return json(res, 502, { error: { message: String(err && err.message ? err.message : err) } });
    }
  }
  return json(res, 404, { error: "not found" });
});

server.listen(PORT, () => console.log("gateway listening on " + PORT));
