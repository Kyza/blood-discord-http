// Node harness for examples/counter_workers: loads the built wasm, provides the host imports
// through the real Worker glue, mocks KV with an async Map and records fetch() calls, and drives
// the real wasm through the whole Discord interaction protocol.
//
// Build the wasm first:
//   BLOOD_WASM_LD=.../wasm-ld blood build counter_workers.main \
//     --target wasm32-unknown-unknown --emit cdylib -o counter_workers.wasm

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createWorker } from "./glue.js";

const here = dirname(fileURLToPath(import.meta.url));
const wasmPath = join(here, "..", "counter_workers.wasm");
const wasmModule = new WebAssembly.Module(readFileSync(wasmPath));
const worker = createWorker(wasmModule);

// ── Ed25519 signing (Node Web Crypto) for the demo public key in main.blood ───────────────

const SEED = Buffer.alloc(32, 5);
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const signingKey = await crypto.subtle.importKey(
  "pkcs8",
  Buffer.concat([PKCS8_PREFIX, SEED]),
  { name: "Ed25519" },
  false,
  ["sign"],
);

async function sign(timestamp, body) {
  const message = Buffer.concat([Buffer.from(timestamp), Buffer.from(body)]);
  const signature = await crypto.subtle.sign("Ed25519", signingKey, message);
  return Buffer.from(signature).toString("hex");
}

// ── Mocks: async KV Map, fetch recorder, waitUntil ────────────────────────────────────────

const kv = {
  map: new Map(),
  ops: [],
  holdKey: null,
  async get(key) {
    const value = this.map.has(key) ? this.map.get(key) : null;
    this.ops.push({ op: "get", key, hit: value !== null });
    return value;
  },
  async put(key, value, options = {}) {
    this.ops.push({ op: "put", key, ttl: options.expirationTtl ?? null, bytes: value.length });
    if (this.holdKey === key) {
      this.holdKey = null;
      backgroundPutStarted();
      await backgroundGate;
    }
    this.map.set(key, value);
  },
  async delete(key) {
    this.ops.push({ op: "delete", key });
    this.map.delete(key);
  },
};

let releaseBackgroundPut;
const backgroundGate = new Promise((resolve) => {
  releaseBackgroundPut = resolve;
});
let backgroundPutStarted;
const backgroundPutStartedPromise = new Promise((resolve) => {
  backgroundPutStarted = resolve;
});

const fetches = [];
globalThis.fetch = async (url, init = {}) => {
  fetches.push({
    method: init.method ?? "GET",
    url: String(url),
    headers: init.headers ?? {},
    contentType: init.headers ? init.headers["content-type"] ?? null : null,
    body: init.body ?? null,
  });
  return new Response('{"id":"1"}', {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};

const pending = [];
const ctx = {
  waitUntil(promise) {
    pending.push(promise);
  },
};

async function drain() {
  while (pending.length > 0) {
    await pending.shift();
  }
}

const env = { STORE: kv };

// ── Discord interaction payload builders (same shapes as discord_http.testkit) ─────────────────

function slashBody(id, name, options) {
  return JSON.stringify({
    id,
    application_id: "222",
    type: 2,
    token: "tok",
    channel_id: "444",
    user: { id: "u1", username: "tester" },
    data: { id: "900", name, type: 1, options },
  });
}

function componentBody(interactionId, customId, componentType = 2, values = []) {
  return JSON.stringify({
    id: interactionId,
    application_id: "222",
    type: 3,
    token: "tok",
    channel_id: "444",
    data: { custom_id: customId, component_type: componentType, values },
    message: { id: "555", channel_id: "444", flags: 32768, components: [] },
  });
}

function modalSubmitBody(interactionId, customId, fields) {
  return JSON.stringify({
    id: interactionId,
    application_id: "222",
    type: 5,
    token: "tok",
    channel_id: "444",
    data: { custom_id: customId, components: fields },
    message: { id: "555", channel_id: "444", flags: 32768, components: [] },
  });
}

async function post(body, options = {}) {
  const timestamp = options.timestamp ?? "1234567890";
  const signature = options.signature ?? (await sign(timestamp, body));
  const request = new Request("https://bot.example/", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-signature-ed25519": signature,
      "x-signature-timestamp": timestamp,
    },
    body,
  });
  const activeWorker = options.worker ?? worker;
  const response = await activeWorker.fetch(request, env, ctx);
  const text = await response.text();
  return {
    status: response.status,
    contentType: response.headers.get("content-type"),
    text,
  };
}

function log(name, res, extra = []) {
  console.log(`[${name}] HTTP ${res.status} ${res.contentType}`);
  console.log(`  body: ${res.text}`);
  for (const line of extra) {
    console.log(`  ${line}`);
  }
}

function stateOf(recordJson) {
  return JSON.parse(JSON.parse(recordJson).state_json);
}

// ── 1. Signed PING ─────────────────────────────────────────────────────────────────────────

{
  kv.ops.length = 0;
  const res = await post('{"type":1}');
  assert.equal(res.status, 200);
  assert.equal(res.contentType, "application/json");
  assert.equal(res.text, '{"type":1}');
  assert.equal(kv.ops.length, 0);
  log("1 ping", res, [`kv ops: ${JSON.stringify(kv.ops)}`]);
}

// ── 2. Signed /counter start=5 -> type 4 + KV put ─────────────────────────────────────────

{
  kv.ops.length = 0;
  const res = await post(
    slashBody("1001", "counter", [{ type: 4, name: "start", value: 5 }]),
  );
  assert.equal(res.status, 200);
  assert.equal(res.contentType, "application/json");
  const json = JSON.parse(res.text);
  assert.equal(json.type, 4);
  assert.equal(json.data.flags, 32768);
  assert.ok(res.text.includes("Count: 5"));
  assert.ok(res.text.includes('"custom_id":"1001:Increment"'));
  assert.ok(res.text.includes('"custom_id":"1001:Rename"'));
  assert.equal(kv.map.has("1001"), true);
  assert.equal(stateOf(kv.map.get("1001")).Counter.count, 5);
  assert.equal(JSON.parse(kv.map.get("1001")).ui, "counter_workers.CounterState");
  assert.equal(kv.ops[kv.ops.length - 1].op, "put");
  log("2 /counter start=5", res, [
    `kv ops: ${JSON.stringify(kv.ops)}`,
    `kv[1001] state: ${JSON.stringify(stateOf(kv.map.get("1001")))}`,
  ]);
}

// ── 3. Button click (custom_id 1001:Increment, new interaction id 2002) -> type 7 + KV ───

{
  kv.ops.length = 0;
  const res = await post(componentBody("2002", "1001:Increment"));
  assert.equal(res.status, 200);
  const json = JSON.parse(res.text);
  assert.equal(json.type, 7);
  assert.equal(json.data.flags, 32768);
  assert.ok(res.text.includes("Count: 6"));
  assert.equal(stateOf(kv.map.get("1001")).Counter.count, 6);
  assert.deepEqual(kv.ops.map((op) => [op.op, op.key]), [
    ["get", "1001"],
    ["put", "1001"],
  ]);
  log("3 button Increment", res, [
    `kv ops: ${JSON.stringify(kv.ops)}`,
    `kv[1001] state: ${JSON.stringify(stateOf(kv.map.get("1001")))}`,
  ]);
}

// ── 4. No-op click -> type 6 ──────────────────────────────────────────────────────────────

{
  kv.ops.length = 0;
  const res = await post(componentBody("2003", "1001:Noop"));
  assert.equal(res.status, 200);
  assert.equal(res.text, '{"type":6}');
  assert.equal(stateOf(kv.map.get("1001")).Counter.count, 6);
  log("4 no-op click", res, [
    `kv ops: ${JSON.stringify(kv.ops)}`,
    `kv[1001] state: ${JSON.stringify(stateOf(kv.map.get("1001")))}`,
  ]);
}

// ── 5. Modal open + modal submit ──────────────────────────────────────────────────────────

{
  kv.ops.length = 0;
  const open = await post(componentBody("2004", "1001:Rename"));
  assert.equal(open.status, 200);
  const openJson = JSON.parse(open.text);
  assert.equal(openJson.type, 9);
  assert.ok(open.text.includes('"custom_id":"1001:RenameSubmit"'));
  assert.ok(open.text.includes('"title":"Rename counter"'));
  assert.ok(open.text.includes('"custom_id":"1001:title"'));
  log("5a modal open", open, [`kv ops: ${JSON.stringify(kv.ops)}`]);

  kv.ops.length = 0;
  const fields = [
    { type: 18, component: { type: 4, custom_id: "1001:title", value: "Hits" } },
  ];
  const submit = await post(modalSubmitBody("3003", "1001:RenameSubmit", fields));
  assert.equal(submit.status, 200);
  const submitJson = JSON.parse(submit.text);
  assert.equal(submitJson.type, 7);
  assert.ok(submit.text.includes("**Hits**"));
  assert.ok(submit.text.includes("Count: 6"));
  assert.equal(stateOf(kv.map.get("1001")).Counter.title, "Hits");
  log("5b modal submit", submit, [
    `kv ops: ${JSON.stringify(kv.ops)}`,
    `kv[1001] state: ${JSON.stringify(stateOf(kv.map.get("1001")))}`,
  ]);
}

// ── 6. Invalid signature -> 401 ───────────────────────────────────────────────────────────

{
  kv.ops.length = 0;
  const res = await post('{"type":1}', { signature: "00".repeat(64) });
  assert.equal(res.status, 401);
  assert.ok(res.contentType.startsWith("text/plain"));
  assert.equal(res.text, "invalid request signature");
  assert.equal(kv.ops.length, 0);
  log("6 invalid signature", res);
}

// ── 7. Expired state -> ephemeral expired text ─────────────────────────────────────────────

{
  kv.ops.length = 0;
  const res = await post(componentBody("4004", "4004:Increment"));
  assert.equal(res.status, 200);
  const json = JSON.parse(res.text);
  assert.equal(json.type, 4);
  assert.equal(json.data.content, "This interaction expired.");
  assert.equal(json.data.flags, 64);
  log("7a missing state", res, [`kv ops: ${JSON.stringify(kv.ops)}`]);

  kv.map.set(
    "4005",
    JSON.stringify({
      view_key: "4005",
      ui: "counter_workers.CounterState",
      state_json: JSON.stringify({ Counter: { title: "Old", count: 1 } }),
      rendered_json: "[]",
      memo_json: "",
      created_ns: 1,
      updated_ns: 1,
      expires_at_ns: 1,
      message_id: "",
      channel_id: "444",
      closed: false,
    }),
  );
  kv.ops.length = 0;
  const expired = await post(componentBody("4006", "4005:Increment"));
  assert.equal(expired.status, 200);
  const expiredJson = JSON.parse(expired.text);
  assert.equal(expiredJson.type, 4);
  assert.equal(expiredJson.data.content, "This interaction expired.");
  assert.equal(expiredJson.data.flags, 64);
  assert.deepEqual(kv.ops.map((op) => [op.op, op.key, op.hit]), [["get", "4005", true]]);
  log("7b preloaded expired state", expired, [`kv ops: ${JSON.stringify(kv.ops)}`]);
}

// ── 8. Background /slow -> type 5, then handle_background -> PATCH @original ───────────────

{
  kv.ops.length = 0;
  fetches.length = 0;
  kv.holdKey = "5005";
  const res = await post(
    slashBody("5005", "slow", [{ type: 3, name: "url", value: "https://example.com" }]),
  );
  assert.equal(res.status, 200);
  assert.equal(res.text, '{"type":5}');
  // The background task started (blocked in its KV put) but the deferred response already
  // returned; no outbound fetch is performed before waitUntil work finishes.
  await backgroundPutStartedPromise;
  assert.equal(fetches.length, 0);
  log("8a /slow initial", res, [
    `pending waitUntil tasks: ${pending.length}`,
    `fetches before waitUntil drains: ${fetches.length}`,
  ]);

  releaseBackgroundPut();
  await drain();

  assert.equal(kv.map.has("5005"), true);
  assert.equal(stateOf(kv.map.get("5005")).Slow.url, "https://example.com");
  assert.equal(fetches.length, 1);
  assert.equal(fetches[0].method, "PATCH");
  assert.equal(
    fetches[0].url,
    "https://discord.com/api/v10/webhooks/222/tok/messages/@original",
  );
  assert.equal(fetches[0].contentType, "application/json");
  const payload = JSON.parse(fetches[0].body);
  assert.equal(payload.flags, 32768);
  assert.ok(fetches[0].body.includes("URL: https://example.com"));
  log("8b background handle_background", res, [
    `kv ops: ${JSON.stringify(kv.ops)}`,
    `kv[5005] state: ${JSON.stringify(stateOf(kv.map.get("5005")))}`,
    `fetches: ${JSON.stringify(fetches)}`,
  ]);
}

// ── 9. Two-call out-buffer protocol: a tiny out buffer retries with one effect set ────────

{
  kv.ops.length = 0;
  const tinyWorker = createWorker(wasmModule, 16);
  const res = await post(
    slashBody("6006", "counter", [{ type: 4, name: "start", value: 7 }]),
    { worker: tinyWorker },
  );
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.text).type, 4);
  assert.ok(res.text.includes("Count: 7"));
  assert.deepEqual(kv.ops.map((op) => [op.op, op.key]), [
    ["get", "6006"],
    ["put", "6006"],
  ]);
  log("9 two-call retry", res, [
    `kv ops: ${JSON.stringify(kv.ops)}`,
    `kv[6006] state: ${JSON.stringify(stateOf(kv.map.get("6006")))}`,
  ]);
}

// ── 10. File upload followup /upload -> FormData with payload_json + files[0] Blob ────────

{
  kv.ops.length = 0;
  fetches.length = 0;
  const res = await post(slashBody("7007", "upload", []));
  assert.equal(res.status, 200);
  assert.equal(res.text, '{"type":5}');
  assert.equal(fetches.length, 1);
  assert.equal(fetches[0].method, "POST");
  assert.equal(fetches[0].url, "https://discord.com/api/v10/webhooks/222/tok");
  assert.equal(fetches[0].headers["content-type"], undefined);
  assert.ok(fetches[0].body instanceof FormData);
  const payload = JSON.parse(fetches[0].body.get("payload_json"));
  assert.equal(payload.content, "Uploaded");
  assert.deepEqual(payload.attachments, [
    { id: 0, filename: "pod_0.webp", description: "Wolfram pod image" },
  ]);
  const file = fetches[0].body.get("files[0]");
  assert.equal(file.name, "pod_0.webp");
  assert.equal(file.type, "image/webp");
  assert.equal(await file.text(), "fake-webp-bytes");
  log("10 upload file followup", res, [
    `fetch: ${fetches[0].method} ${fetches[0].url}`,
    `payload_json: ${fetches[0].body.get("payload_json")}`,
    `files[0]: ${file.name} ${file.type} ${await file.text()}`,
  ]);
}

console.log("ok: all counter_workers harness checks passed");
