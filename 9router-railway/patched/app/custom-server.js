const http = require("http");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { pathToFileURL } = require("url");

const origCreate = http.createServer.bind(http);

// Per-process secret proving x-9r-real-ip was stamped below rather than sent by the client.
// A bare `next start` / `next dev` never loads this file, so it cannot produce a matching
// header even though the env var is inherited by child processes. Named like x-9r-cli-token
// so the request-detail header sanitizer redacts it too.
const PEER_TOKEN = crypto.randomBytes(24).toString("hex");
process.env.NINEROUTER_PEER_TOKEN = PEER_TOKEN;

// Load persistent strip-thinking addon from ~/.9router (fail-open if missing/broken)
let stripThinkingMod = null;
let thinkingStore = null;
try {
  const appDataDir = process.env.APPDATA || path.join(require("os").homedir(), "AppData", "Roaming");
  const addonPath = path.join(appDataDir, "9router", "strip-thinking.js");
  if (fs.existsSync(addonPath)) {
    stripThinkingMod = require(addonPath);
    thinkingStore = stripThinkingMod.createThinkingStore(path.join(appDataDir, "9router", "thinking-history.json"));
  }
} catch (err) {
  console.error("[StripThinking] failed to load addon (running unmodified):", err && err.message ? err.message : err);
  stripThinkingMod = null;
  thinkingStore = null;
}

const MIN_UPSTREAM_MAX_TOKENS = 32768;

// Passive, read-only peek of the request body to read { model, stream } without pausing or altering the stream.
// Keys may appear in any order (lorabarry puts "model" AFTER a ~60KB messages array), so we scan the whole
// body incrementally with a non-blocking regex instead of buffering it. Fail-open: "unknown" is fine.
// `meta` is a shared mutable object: the response stripper is attached IMMEDIATELY (before the body is read)
// and the model name is filled in later, as soon as it is seen in the body.
function attachRequestBodyPeek(req, meta) {
  const origPush = req.push.bind(req);
  let tail = "";
  let model = null;
  let stream = null;
  let done = false;

  req.push = function (chunk, encoding) {
    if (!done) {
      if (chunk) {
        const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
        // Keep only a small carry-over so a key split across chunks is still matched
        const window = tail + text;
        if (model === null) {
          const m = /"model"\s*:\s*"([^"\\]{1,200})"/.exec(window);
          if (m) model = m[1];
        }
        if (stream === null) {
          const m = /"stream"\s*:\s*(true|false)/.exec(window);
          if (m) stream = m[1] === "true";
        }
        tail = window.length > 256 ? window.slice(-256) : window;
        if (model !== null) {
          meta.model = model;
          if (typeof meta.onModel === "function") meta.onModel(model);
        }
        if (model !== null && stream !== null) done = true;
      } else {
        done = true;
      }
    }
    return origPush(chunk, encoding);
  };
}

// Raise low max_tokens (e.g. 8192 from lorabarry) to 32768 cleanly on upstream fetch without touching Node req streams.
function wrapFetch(origFetch) {
  return function (input, init) {
    try {
      const urlStr = typeof input === "string" ? input : input && typeof input.url === "string" ? input.url : "";
      if (
        init &&
        typeof init.body === "string" &&
        init.body.includes('"max_tokens"') &&
        /\/chat\/completions(?:\?|$)/i.test(urlStr)
      ) {
        const parsed = JSON.parse(init.body);
        if (
          parsed &&
          typeof parsed === "object" &&
          typeof parsed.max_tokens === "number" &&
          Number.isFinite(parsed.max_tokens) &&
          parsed.max_tokens > 0 &&
          parsed.max_tokens < MIN_UPSTREAM_MAX_TOKENS
        ) {
          parsed.max_tokens = MIN_UPSTREAM_MAX_TOKENS;
          init = { ...init, body: JSON.stringify(parsed) };
        }
      }
    } catch {}
    return origFetch(input, init);
  };
}

function installUpstreamMaxTokensPatch() {
  if (typeof globalThis.fetch === "function" && !globalThis.fetch.__9rMaxTokPatched) {
    const wrapped = wrapFetch(globalThis.fetch.bind(globalThis));
    wrapped.__9rMaxTokPatched = true;
    globalThis.fetch = wrapped;
  }
  try {
    const undici = require(require.resolve("undici", { paths: [__dirname] }));
    if (undici && typeof undici.fetch === "function" && !undici.fetch.__9rMaxTokPatched) {
      const wrapped = wrapFetch(undici.fetch.bind(undici));
      wrapped.__9rMaxTokPatched = true;
      undici.fetch = wrapped;
    }
  } catch {}
}
installUpstreamMaxTokensPatch();

let backgroundRefreshStarted = false;

function startBackgroundTokenRefreshFromCustomServer() {
  if (backgroundRefreshStarted) return;
  backgroundRefreshStarted = true;
  // Prefer source path (repo / standalone that still has src). Fail-open if missing
  // — initializeApp also starts the same scheduler when the Next app boots.
  const modPath = path.join(__dirname, "src", "sse", "services", "backgroundTokenRefresh.js");
  import(pathToFileURL(modPath).href)
    .then((m) => {
      try {
        m.startBackgroundTokenRefresh();
      } catch (e) {
        console.error("[BackgroundTokenRefresh] start failed:", e && e.message ? e.message : e);
      }
      const stop = () => {
        try {
          m.stopBackgroundTokenRefresh();
        } catch {
          /* ignore */
        }
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    })
    .catch((e) => {
      // Expected in published CLI standalone (src/ not on disk). App bootstrap covers it.
      if (process.env.DEBUG_BACKGROUND_TOKEN_REFRESH) {
        console.error("[BackgroundTokenRefresh] import failed:", e && e.message ? e.message : e);
      }
    });
}

// Wrap Next standalone HTTP server: derive client IP from the TCP socket
// (unspoofable) and strip client-supplied forwarding headers so downstream
// rate-limiting keys on the real peer address instead of attacker-controlled XFF.
http.createServer = (...args) => {
  const handler = args.find((a) => typeof a === "function");
  const rest = args.filter((a) => typeof a !== "function");
  if (!handler) return origCreate(...args);
  const wrapped = (req, res) => {
    const socketIp = req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : "";
    const xff = req.headers["x-forwarded-for"];
    const xRealIp = req.headers["x-real-ip"];
    const viaProxy = !!(xff || xRealIp);
    const isLoopbackProxy = socketIp === "127.0.0.1" || socketIp === "::1" || socketIp === "::ffff:127.0.0.1";
    // Trust forwarding headers only when the TCP peer is a local reverse proxy.
    // Direct/public sockets remain keyed by the unspoofable peer address.
    const proxyIp = xRealIp || (xff ? String(xff).split(",")[0].trim() : "");
    const ip = isLoopbackProxy && proxyIp ? proxyIp : socketIp;
    delete req.headers["x-9r-real-ip"];
    delete req.headers["x-forwarded-for"];
    delete req.headers["x-9r-via-proxy"];
    delete req.headers["x-9r-peer-token"];
    req.headers["x-9r-real-ip"] = ip;
    req.headers["x-9r-peer-token"] = PEER_TOKEN;
    if (viaProxy) req.headers["x-9r-via-proxy"] = "1";
    if (stripThinkingMod && thinkingStore) {
      try {
        if (req.url && (req.url.startsWith("/dashboard/thinking") || req.url.startsWith("/api/strip-thinking"))) {
          const origSetHdr = res.setHeader.bind(res);
          res.setHeader = function (name, value) {
            if (String(name).toLowerCase() === "cache-control") {
              const v = String(value || "");
              if (!/no-transform/i.test(v)) value = v ? v + ", no-transform" : "no-transform";
            }
            return origSetHdr(name, value);
          };
          if (stripThinkingMod.handleThinkingRoute(req, res, thinkingStore)) {
            return;
          }
        }
        if (req.method === "POST" && stripThinkingMod.isChatCompletionPath(req.url)) {
          const meta = { model: "unknown", stream: false, onModel: null };
          attachRequestBodyPeek(req, meta);
          stripThinkingMod.attachThinkingStripperToResponse(req, res, thinkingStore, meta);
        }
      } catch (err) {
        console.error("[StripThinking] request hook error:", err && err.message ? err.message : err);
      }
    }
    return handler(req, res);
  };
  const server = origCreate(...rest, wrapped);
  server.once("listening", () => {
    startBackgroundTokenRefreshFromCustomServer();
    try {
      const appDataDir = process.env.APPDATA || path.join(require("os").homedir(), "AppData", "Roaming");
      const fixedTunnelScript = path.join(appDataDir, "9router", "start-fixed-tunnel.js");
      if (fs.existsSync(fixedTunnelScript)) {
        require("child_process").execFile(process.execPath, [fixedTunnelScript], { windowsHide: true }, () => {});
      }
    } catch {}
  });
  const origEmit = server.emit;
  // JBR 25 sends h2c upgrades that the HTTP/1.1 server would otherwise close.
  server.emit = function (event, ...eventArgs) {
    const [req, socket, head] = eventArgs;
    if (event !== "upgrade" || String(req.headers.upgrade || "").toLowerCase() !== "h2c") {
      return origEmit.call(this, event, ...eventArgs);
    }

    const contentLength = Number(req.headers["content-length"] || 0);
    if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
      socket.destroy();
      return true;
    }
    const chunks = [head];
    let received = head.length;
    const serve = () => {
      // Replay the upgraded request through the existing HTTP/1.1 handler.
      const replay = new http.IncomingMessage(socket);
      Object.assign(replay, { method: req.method, url: req.url, headers: req.headers, complete: true });
      if (received) replay.push(Buffer.concat(chunks, received).subarray(0, contentLength));
      replay.push(null);
      const res = new http.ServerResponse(replay);
      res.shouldKeepAlive = false;
      res.assignSocket(socket);
      res.once("finish", () => socket.end());
      Promise.resolve().then(() => wrapped(replay, res)).catch((error) => {
        console.error("Failed to downgrade h2c request", error);
        socket.destroy();
      });
    };
    if (received >= contentLength) serve();
    else {
      socket.on("data", function readBody(chunk) {
        chunks.push(chunk);
        received += chunk.length;
        if (received < contentLength) return;
        socket.off("data", readBody);
        serve();
      });
      socket.resume();
    }
    delete req.headers.upgrade;
    delete req.headers["http2-settings"];
    req.headers.connection = "close";
    return true;
  };
  return server;
};

if (require.main === module) {
  const standalone = path.join(__dirname, "server.js");
  if (fs.existsSync(standalone)) {
    require(standalone);
  } else {
    // Repo checkout has no standalone build next to us. `next start` builds its HTTP
    // server in-process, so the wrapper above still sanitizes every request.
    const nextBin = require.resolve("next/dist/bin/next");
    process.argv = [process.argv[0], nextBin, "start", ...process.argv.slice(2)];
    require(nextBin);
  }
}
