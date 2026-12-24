// Cloudflare Workers glue for the `counter_workers` Blood wasm module.
//
// The wasm exports (host-owned out buffer, `u32` returns bytes written or the size needed):
//   handle(headers, body, preloaded, mut out) -> u32
//   handle_background(interaction_json, mut out) -> u32
// Slices cross as (ptr, len). The out buffer envelope is:
//   bytes 0..2: HTTP status as a little-endian u16
//   bytes 2..4: reserved, zero
//   bytes 4..: response body bytes
//
// Host imports (module "env"):
//   host_now_ns() -> u64 (BigInt)
//   host_store_put(key, value, ttl_ns)
//   host_store_delete(key)
//   host_rest_request(method, url, body)
//   host_rest_request_auth(method, url, authorization, body)
//   host_rest_request_files(method, url, authorization, payload_json, filename, content_type, data)
//   host_background_submit(interaction_json)
// Every host call only records an effect: the async KV / fetch work runs after wasm returns.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const ENDPOINT_PATH = "/";
const INITIAL_OUT = 64 * 1024;

export function createWorker(wasmModule, initialOut = INITIAL_OUT) {
  let instance = null;
  let outPtr = 0;
  let outSize = 0;
  let call = null;

  const memory = () => instance.exports.memory.buffer;

  const readText = (ptr, len) =>
    decoder.decode(new Uint8Array(memory(), ptr >>> 0, len >>> 0));

  const readBytes = (ptr, len) =>
    new Uint8Array(memory(), ptr >>> 0, len >>> 0).slice();

  const alloc = (size, align) => instance.exports.blood_alloc(size, align) >>> 0;

  const free = (ptr, size) => {
    if (ptr !== 0) {
      instance.exports.blood_free(ptr, size);
    }
  };

  const imports = {
    env: {
      host_now_ns() {
        return BigInt(Date.now()) * 1_000_000n;
      },
      host_store_put(keyPtr, keyLen, valuePtr, valueLen, ttlNs) {
        call.puts.push({
          key: readText(keyPtr, keyLen),
          value: readText(valuePtr, valueLen),
          ttlNs: Number(ttlNs),
        });
      },
      host_store_delete(keyPtr, keyLen) {
        call.deletes.push(readText(keyPtr, keyLen));
      },
      host_rest_request(methodPtr, methodLen, urlPtr, urlLen, bodyPtr, bodyLen) {
        call.requests.push({
          method: readText(methodPtr, methodLen),
          url: readText(urlPtr, urlLen),
          authorization: "",
          body: readText(bodyPtr, bodyLen),
        });
      },
      host_rest_request_auth(methodPtr, methodLen, urlPtr, urlLen, authPtr, authLen, bodyPtr, bodyLen) {
        call.requests.push({
          method: readText(methodPtr, methodLen),
          url: readText(urlPtr, urlLen),
          authorization: readText(authPtr, authLen),
          body: readText(bodyPtr, bodyLen),
        });
      },
      host_rest_request_files(
        methodPtr,
        methodLen,
        urlPtr,
        urlLen,
        authPtr,
        authLen,
        payloadPtr,
        payloadLen,
        filenamePtr,
        filenameLen,
        contentTypePtr,
        contentTypeLen,
        dataPtr,
        dataLen,
      ) {
        call.requests.push({
          method: readText(methodPtr, methodLen),
          url: readText(urlPtr, urlLen),
          authorization: readText(authPtr, authLen),
          payloadJson: readText(payloadPtr, payloadLen),
          filename: readText(filenamePtr, filenameLen),
          contentType: readText(contentTypePtr, contentTypeLen),
          data: readBytes(dataPtr, dataLen),
        });
      },
      host_background_submit(jsonPtr, jsonLen) {
        call.background.push(readText(jsonPtr, jsonLen));
      },
    },
  };

  instance = new WebAssembly.Instance(wasmModule, imports);
  if (typeof instance.exports.__wasm_call_ctors === "function") {
    instance.exports.__wasm_call_ctors();
  }
  ensureOut(initialOut);

  function ensureOut(needed) {
    if (needed <= outSize) return;
    const size = Math.max(needed, INITIAL_OUT);
    const ptr = alloc(size, 16);
    if (ptr === 0) {
      throw new Error("counter_workers: blood_alloc failed for the out buffer");
    }
    if (outPtr !== 0) {
      free(outPtr, outSize);
    }
    outPtr = ptr;
    outSize = size;
  }

  function writeBytes(bytes) {
    if (bytes.length === 0) {
      return { ptr: 0, len: 0 };
    }
    const ptr = alloc(bytes.length, 1);
    if (ptr === 0) {
      throw new Error("counter_workers: blood_alloc failed for an input buffer");
    }
    new Uint8Array(memory(), ptr, bytes.length).set(bytes);
    return { ptr, len: bytes.length };
  }

  function invoke(name, buildArgs) {
    for (;;) {
      const effects = { puts: [], deletes: [], requests: [], background: [] };
      const inputs = [];
      call = effects;
      try {
        const args = buildArgs(inputs);
        const written = instance.exports[name](...args, outPtr, outSize) >>> 0;
        if (written > outSize) {
          ensureOut(written);
          continue; // retry with a larger out buffer; this attempt's recorded effects are discarded
        }
        const raw = new Uint8Array(memory(), outPtr, written).slice();
        return { effects, raw };
      } finally {
        for (const input of inputs) {
          free(input.ptr, input.len);
        }
        call = null;
      }
    }
  }

  function callHandle(headersText, bodyBytes, preloadedText) {
    const headerBytes = encoder.encode(headersText);
    const preloadedBytes = encoder.encode(preloadedText);
    return invoke("handle", (inputs) => {
      const h = writeBytes(headerBytes);
      inputs.push(h);
      const b = writeBytes(bodyBytes);
      inputs.push(b);
      const p = writeBytes(preloadedBytes);
      inputs.push(p);
      return [h.ptr, h.len, b.ptr, b.len, p.ptr, p.len];
    });
  }

  function callBackground(interactionJson) {
    const jsonBytes = encoder.encode(interactionJson);
    return invoke("handle_background", (inputs) => {
      const j = writeBytes(jsonBytes);
      inputs.push(j);
      return [j.ptr, j.len];
    });
  }

  async function applyEffects(effects, env) {
    for (const put of effects.puts) {
      const options = {};
      if (put.ttlNs > 0) {
        // Workers KV expirationTtl is seconds and must be at least 60.
        options.expirationTtl = Math.max(60, Math.ceil(put.ttlNs / 1_000_000_000));
      }
      await env.STORE.put(put.key, put.value, options);
    }
    for (const key of effects.deletes) {
      await env.STORE.delete(key);
    }
    for (const request of effects.requests) {
      const init = { method: request.method };
      const headers = {};
      if (request.authorization.length > 0) {
        headers["authorization"] = request.authorization;
      }
      if (request.data !== undefined) {
        const form = new FormData();
        form.append("payload_json", request.payloadJson);
        const type =
          request.contentType.length > 0 ? request.contentType : "application/octet-stream";
        form.append("files[0]", new Blob([request.data], { type }), request.filename);
        init.body = form;
      } else if (request.body.length > 0) {
        headers["content-type"] = "application/json";
        init.body = request.body;
      }
      if (Object.keys(headers).length > 0) {
        init.headers = headers;
      }
      const response = await fetch(request.url, init);
      if (!response.ok) {
        console.error(
          `counter_workers: ${request.method} ${request.url} -> ${response.status}`,
        );
      }
    }
  }

  function viewKeyOf(interaction) {
    if (interaction === null || typeof interaction !== "object") return null;
    if (interaction.type === 2) {
      return typeof interaction.id === "string" ? interaction.id : null;
    }
    if (interaction.type === 3 || interaction.type === 5) {
      const customId = interaction.data && interaction.data.custom_id;
      if (typeof customId !== "string" || customId.length === 0) return null;
      const at = customId.indexOf(":");
      return at === -1 ? customId : customId.slice(0, at);
    }
    return null;
  }

  function headersText(headers) {
    let text = "";
    for (const [name, value] of headers) {
      text += `${name}: ${value}\r\n`;
    }
    return text;
  }

  function parseEnvelope(raw) {
    if (raw.length < 4) {
      throw new Error(`counter_workers: short envelope (${raw.length} bytes)`);
    }
    return { status: raw[0] | (raw[1] << 8), body: raw.subarray(4) };
  }

  function toResponse(envelope) {
    const payload = envelope.body.length === 0 ? null : envelope.body;
    return new Response(payload, {
      status: envelope.status,
      headers: {
        "content-type":
          envelope.status === 200
            ? "application/json"
            : "text/plain; charset=utf-8",
      },
    });
  }

  return {
    async fetch(request, env, ctx) {
      if (request.method !== "POST") {
        return new Response("method not allowed", {
          status: 405,
          headers: {
            allow: "POST",
            "content-type": "text/plain; charset=utf-8",
          },
        });
      }
      const url = new URL(request.url);
      if (url.pathname !== ENDPOINT_PATH) {
        return new Response("not found", {
          status: 404,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }

      const bodyBytes = new Uint8Array(await request.arrayBuffer());
      let interaction = null;
      try {
        interaction = JSON.parse(decoder.decode(bodyBytes));
      } catch {
        interaction = null;
      }

      const viewKey = viewKeyOf(interaction);
      let preloaded = "";
      if (viewKey !== null) {
        const stored = await env.STORE.get(viewKey);
        if (typeof stored === "string") preloaded = stored;
      }

      const { effects, raw } = callHandle(
        headersText(request.headers),
        bodyBytes,
        preloaded,
      );
      await applyEffects(effects, env);

      if (effects.background.length > 0) {
        const jobs = effects.background.slice();
        const task = (async () => {
          for (const job of jobs) {
            const bg = callBackground(job);
            await applyEffects(bg.effects, env);
          }
        })();
        if (ctx && typeof ctx.waitUntil === "function") {
          ctx.waitUntil(task);
        } else {
          await task;
        }
      }

      return toResponse(parseEnvelope(raw));
    },
  };
}
