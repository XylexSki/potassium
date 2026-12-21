/* Potassium: a stand-in for WebTransport that carries Roblox gameplay over a
   WebSocket to this site's /blox-relay route (see bloxrelay.js).
   blox.js serves it in front of WebClient.js, and it runs in the page and in the
   engine's worker threads. It covers what the engine uses: ready/closed/close,
   datagrams, send streams and incoming streams. Two modes, set by blox.js:
   "relay" (Settings > Roblox > "Route gameplay through Potassium" on): always relay.
   "auto" (the default): connect straight to Roblox, and relay only when that
   doesn't connect within FALLBACK_MS, as on networks that block Roblox's game servers. */
(function () {
  "use strict";
  if (globalThis.__potassiumRelay) return;
  globalThis.__potassiumRelay = true;

  var MODE = globalThis.__potassiumRelayMode === "auto" ? "auto" : "relay";
  var Native = typeof globalThis.WebTransport === "function" ? globalThis.WebTransport : null;
  var FALLBACK_MS = 4000;
  var T = { DATAGRAM: 1, OPEN: 2, DATA: 3, FIN: 4, RESET: 5, INCOMING: 6, STOP: 7 };
  var CHUNK = 65536;
  var PAUSE_AT = 4 * 1024 * 1024;
  // origin works in the page and in workers (including ones started from a blob: URL)
  var ORIGIN = globalThis.origin && globalThis.origin !== "null" ? globalThis.origin : globalThis.location.origin;
  // Settings > Roblox > Relay server names another one (blox.js puts it in front of this file).
  var OTHER_SERVER = typeof globalThis.__potassiumRelayServer === "string" ? globalThis.__potassiumRelayServer : null;
  var RELAY_URL = OTHER_SERVER || ORIGIN.replace(/^http/, "ws") + "/blox-relay";

  function relayError(message, source, code) {
    var e = new Error(message);
    e.name = "WebTransportError";
    e.source = source || "session";
    e.streamErrorCode = code == null ? null : code;
    return e;
  }
  function bytesOf(chunk) {
    if (chunk instanceof Uint8Array) return chunk;
    if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (chunk instanceof ArrayBuffer || (typeof SharedArrayBuffer !== "undefined" && chunk instanceof SharedArrayBuffer)) return new Uint8Array(chunk);
    throw new TypeError("WebTransport data must be a BufferSource");
  }
  function base64(source) {
    var b = bytesOf(source), s = "";
    for (var i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
    return btoa(s);
  }
  function frame(type, id, payload) {
    var n = payload ? payload.byteLength : 0;
    var out = new Uint8Array(5 + n);
    out[0] = type;
    new DataView(out.buffer).setUint32(1, id >>> 0);
    if (n) out.set(payload, 5);
    return out;
  }
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  // Workers have no page to write on, so host.js shows these on Roblox's error panel.
  function tell(text) {
    console.warn("[Potassium relay]", text);
    try { var bc = new BroadcastChannel("potassium-relay"); bc.postMessage(String(text)); bc.close(); } catch (e) {}
  }

  function RelayWebTransport(url, options) {
    var self = this;
    var parsed;
    try { parsed = new URL(url); } catch (e) { throw new DOMException("Invalid URL", "SyntaxError"); }
    if (parsed.protocol !== "https:") throw new DOMException("WebTransport URLs must use https", "SyntaxError");
    options = options || {};

    var ws = new WebSocket(RELAY_URL);
    ws.binaryType = "arraybuffer";
    var state = "connecting";
    var nextSend = 2; // browser-opened streams: even ids
    var incoming = new Map(); // id -> ReadableStream controller
    var readyRes, readyRej, closedRes, closedRej;
    this.ready = new Promise(function (a, b) { readyRes = a; readyRej = b; });
    this.closed = new Promise(function (a, b) { closedRes = a; closedRej = b; });
    this.ready.catch(function () {});
    this.closed.catch(function () {});
    this.reliability = "supports-unreliable";
    this.congestionControl = "default";

    function send(data) {
      if (ws.readyState === 1) ws.send(data);
    }
    async function room() {
      while (ws.readyState === 1 && ws.bufferedAmount > PAUSE_AT) await wait(10);
    }
    function failAll(err) {
      incoming.forEach(function (c) { try { c.error(err); } catch (e) {} });
      incoming.clear();
      try { dgController.error(err); } catch (e) {}
      try { streamsController.error(err); } catch (e) {}
    }
    function end(info, err) {
      if (state === "closed") return;
      var wasConnecting = state === "connecting";
      state = "closed";
      if (err) {
        if (wasConnecting) readyRej(err);
        closedRej(err);
        failAll(err);
      } else {
        if (wasConnecting) readyRej(relayError("The connection closed before it was ready"));
        closedRes(info || { closeCode: 0, reason: "" });
        incoming.forEach(function (c) { try { c.close(); } catch (e) {} });
        incoming.clear();
        try { dgController.close(); } catch (e) {}
        try { streamsController.close(); } catch (e) {}
      }
      try { ws.close(); } catch (e) {}
    }

    /* datagrams */
    var dgController;
    var dgReadable = new ReadableStream({
      start: function (c) { dgController = c; }
    }, { highWaterMark: 256 });
    function datagramWritable() {
      return new WritableStream({
        write: function (chunk) {
          if (state !== "open") throw relayError("The connection isn't open");
          var b = bytesOf(chunk);
          // a datagram that can't be sent right away is dropped, like on a real connection
          if (ws.bufferedAmount < 512 * 1024) send(frame(T.DATAGRAM, 0, b));
        }
      });
    }
    var dgWritable = datagramWritable();
    this.datagrams = {
      readable: dgReadable,
      writable: dgWritable,
      createWritable: function () { return datagramWritable(); },
      maxDatagramSize: 1200,
      incomingMaxAge: null,
      outgoingMaxAge: null,
      incomingHighWaterMark: 256,
      outgoingHighWaterMark: 256
    };

    /* incoming streams (server to browser) */
    var streamsController;
    this.incomingUnidirectionalStreams = new ReadableStream({
      start: function (c) { streamsController = c; }
    });
    this.incomingBidirectionalStreams = new ReadableStream({ start: function () {} });

    function onIncoming(id) {
      var stream = new ReadableStream({
        start: function (c) { incoming.set(id, c); },
        cancel: function () { incoming.delete(id); send(frame(T.STOP, id)); }
      }, { highWaterMark: 64 });
      try { streamsController.enqueue(stream); } catch (e) {}
    }

    /* send streams (browser to server) */
    this.createUnidirectionalStream = function () {
      if (state === "closed") return Promise.reject(relayError("The connection is closed"));
      return self.ready.then(function () {
        if (state !== "open") throw relayError("The connection is closed");
        var id = nextSend;
        nextSend += 2;
        send(frame(T.OPEN, id));
        return new WritableStream({
          write: async function (chunk) {
            if (state !== "open") throw relayError("The connection is closed", "stream");
            var b = bytesOf(chunk);
            for (var at = 0; at < b.byteLength; at += CHUNK) {
              await room();
              send(frame(T.DATA, id, b.subarray(at, at + CHUNK)));
            }
          },
          close: function () { send(frame(T.FIN, id)); },
          abort: function () { send(frame(T.RESET, id, new Uint8Array(4))); }
        });
      });
    };
    this.createBidirectionalStream = function () {
      return Promise.reject(relayError("Two-way streams aren't relayed"));
    };

    this.close = function (info) {
      info = info || {};
      if (state === "closed") return;
      var code = Number(info.closeCode) >>> 0, reason = String(info.reason || "");
      try { send(JSON.stringify({ t: "close", code: code, reason: reason })); } catch (e) {}
      end({ closeCode: code, reason: reason });
    };

    ws.onopen = function () {
      tell("connecting to Roblox's game server…");
      var hashes = [];
      (options.serverCertificateHashes || []).forEach(function (h) {
        if (h && h.value) { try { hashes.push(base64(h.value)); } catch (e) {} }
      });
      send(JSON.stringify({ t: "open", url: parsed.href, hashes: hashes }));
    };
    ws.onmessage = function (ev) {
      if (typeof ev.data === "string") {
        var m;
        try { m = JSON.parse(ev.data); } catch (e) { return; }
        if (m.t === "ready" && state === "connecting") {
          tell("connected to Roblox's game server.");
          state = "open";
          if (typeof m.maxDatagramSize === "number" && m.maxDatagramSize > 0) self.datagrams.maxDatagramSize = m.maxDatagramSize;
          readyRes();
        } else if (m.t === "closed") {
          tell("Roblox's game server closed the connection (code " + (m.code >>> 0) + (m.reason ? ", " + m.reason : "") + ").");
          end({ closeCode: m.code >>> 0, reason: String(m.reason || "") });
        } else if (m.t === "error") {
          tell(m.message);
          end(null, relayError(String(m.message || "relay error")));
        }
        return;
      }
      var buf = new Uint8Array(ev.data);
      if (buf.length < 5) return;
      var type = buf[0];
      var id = new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(1);
      var payload = buf.subarray(5);
      if (type === T.DATAGRAM) {
        if (dgController && dgController.desiredSize > 0) { try { dgController.enqueue(payload.slice()); } catch (e) {} }
      } else if (type === T.INCOMING) {
        onIncoming(id);
      } else if (type === T.DATA) {
        var c = incoming.get(id);
        if (c) { try { c.enqueue(payload.slice()); } catch (e) {} }
      } else if (type === T.FIN) {
        var cf = incoming.get(id);
        if (cf) { incoming.delete(id); try { cf.close(); } catch (e) {} }
      } else if (type === T.RESET) {
        var cr = incoming.get(id);
        var code = payload.length >= 4 ? new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0) : 0;
        if (cr) { incoming.delete(id); try { cr.error(relayError("The stream was reset", "stream", code)); } catch (e) {} }
      }
    };
    ws.onerror = function () {};
    ws.onclose = function () {
      if (state === "closed") return;
      var text = state !== "connecting" ? "The gameplay relay disconnected"
        : OTHER_SERVER ? "Couldn't reach the relay server " + OTHER_SERVER + ", or it doesn't let this site in (BLOX_RELAY_ORIGINS)"
        : "Couldn't reach Potassium's gameplay relay";
      tell(text);
      end(null, relayError(text));
    };
  }

  // Tries the browser's own WebTransport first and switches to the relay when it fails or
  // stays silent. The engine reads datagrams and streams only once ready resolves, by
  // which time they belong to whichever connection won.
  function AutoWebTransport(url, options) {
    var self = this, current = null, settled = false, timer;
    var readyRes, readyRej, closedRes, closedRej;
    this.ready = new Promise(function (a, b) { readyRes = a; readyRej = b; });
    this.closed = new Promise(function (a, b) { closedRes = a; closedRej = b; });
    this.ready.catch(function () {});
    this.closed.catch(function () {});
    var direct = new Native(url, options); // a bad URL throws here, as the engine expects
    direct.closed.catch(function () {});
    function use(t) {
      current = t;
      ["datagrams", "incomingUnidirectionalStreams", "incomingBidirectionalStreams", "reliability", "congestionControl"].forEach(function (k) { self[k] = t[k]; });
      t.closed.then(closedRes, closedRej);
    }
    var started = Date.now();
    // Silence points at a network that drops game traffic; a quick refusal means the traffic got
    // through and the game server (or something on the way) turned it down.
    function fallBack(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { direct.close(); } catch (e) {}
      var after = " (after " + ((Date.now() - started) / 1000).toFixed(1) + " s)";
      tell(error
        ? "This device's direct connection to Roblox's game server was turned down" + after + ": " + String((error && error.message) || error).replace(/\.$/, "") + ". Gameplay goes through Potassium's relay instead."
        : "Roblox's game server didn't answer this device" + after + ", so gameplay goes through Potassium's relay.");
      var relay = new RelayWebTransport(url, options);
      use(relay);
      relay.ready.then(readyRes, readyRej);
    }
    timer = setTimeout(function () { fallBack(null); }, FALLBACK_MS);
    direct.ready.then(function () {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      use(direct);
      readyRes();
    }, function (error) { fallBack(error || "no reason given"); });
    this.createUnidirectionalStream = function () {
      return self.ready.then(function () { return current.createUnidirectionalStream(); });
    };
    this.createBidirectionalStream = function () {
      return self.ready.then(function () { return current.createBidirectionalStream(); });
    };
    this.getStats = function () {
      return current && current.getStats ? current.getStats() : Promise.resolve({});
    };
    this.close = function (info) {
      if (current) return current.close(info);
      settled = true;
      clearTimeout(timer);
      try { direct.close(info); } catch (e) {}
      readyRej(relayError("The connection closed before it was ready"));
      closedRes({ closeCode: (info && Number(info.closeCode) >>> 0) || 0, reason: String((info && info.reason) || "") });
    };
  }

  globalThis.WebTransport = MODE === "auto" && Native ? AutoWebTransport : RelayWebTransport;
  if (globalThis.document) console.log("[Potassium] Roblox gameplay: " + (MODE === "auto" ? "direct, with Potassium's relay as a fallback" : "through Potassium's relay"));
})();
