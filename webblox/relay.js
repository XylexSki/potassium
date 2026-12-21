/* Potassium: a stand-in for WebTransport that carries Roblox gameplay over a
   WebSocket to this site's /blox-relay route (see bloxrelay.js).
   blox.js serves it in front of WebClient.js, and it runs in the page and in the
   engine's worker threads. It covers what the engine uses: ready/closed/close,
   datagrams, send streams and incoming streams. Two modes, set by blox.js:
   "relay": always relay.
   "auto" (what the Roblox page uses): relay first, and connect straight to Roblox
   only when the relay can't connect. */
(function () {
  "use strict";
  if (globalThis.__potassiumRelay) return;
  globalThis.__potassiumRelay = true;

  var MODE = globalThis.__potassiumRelayMode === "auto" ? "auto" : "relay";
  var Native = typeof globalThis.WebTransport === "function" ? globalThis.WebTransport : null;
  var T = { DATAGRAM: 1, OPEN: 2, DATA: 3, FIN: 4, RESET: 5, INCOMING: 6, STOP: 7 };
  var CHUNK = 65536;
  var PAUSE_AT = 4 * 1024 * 1024;
  // origin works in the page and in workers (including ones started from a blob: URL)
  var ORIGIN = globalThis.origin && globalThis.origin !== "null" ? globalThis.origin : globalThis.location.origin;
  // Settings > Roblox > Relay server names another one (blox.js puts it in front of this file).
  var SERVER = typeof globalThis.__potassiumRelayServer === "string" ? globalThis.__potassiumRelayServer : null;
  var RELAY_URL = SERVER || ORIGIN.replace(/^http/, "ws") + "/blox-relay";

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
        : SERVER ? "Couldn't reach it. Check that it's still running and that its address in Settings is current"
        : "Couldn't reach Potassium's gameplay relay";
      tell(text);
      end(null, relayError(text));
    };
  }

  // Relays first: the join went out from this site's server (over Wisp), and Roblox seems to
  // let only a few addresses use one join's ticket (the engine has EarlyPacketMaxIpsPerToken),
  // so trying this device's own connection first could lock the relay out. That connection is
  // tried only when the relay can't connect. The engine reads datagrams and streams only once
  // ready resolves, by which time they belong to whichever connection won.
  function AutoWebTransport(url, options) {
    var self = this, current = null, closing = false;
    var readyRes, readyRej, closedRes, closedRej;
    this.ready = new Promise(function (a, b) { readyRes = a; readyRej = b; });
    this.closed = new Promise(function (a, b) { closedRes = a; closedRej = b; });
    this.ready.catch(function () {});
    this.closed.catch(function () {});
    function use(t) {
      current = t;
      ["datagrams", "incomingUnidirectionalStreams", "incomingBidirectionalStreams", "reliability", "congestionControl"].forEach(function (k) { self[k] = t[k]; });
    }
    function won(t) {
      t.closed.then(closedRes, closedRej);
      readyRes();
    }
    function lost(error) {
      readyRej(error);
      if (closing) closedRes({ closeCode: 0, reason: "" });
      else closedRej(error);
    }
    var relay = new RelayWebTransport(url, options); // a bad URL throws here, as the engine expects
    use(relay);
    relay.ready.then(function () { won(relay); }, function (error) {
      if (closing) return lost(error);
      tell("couldn't connect, so this device tries Roblox's game server directly.");
      var direct, started = Date.now();
      try { direct = new Native(url, options); } catch (e) { return lost(error); }
      direct.closed.catch(function () {});
      use(direct);
      direct.ready.then(function () { won(direct); }, function (e) {
        tell("this device's direct try didn't connect either (after " + ((Date.now() - started) / 1000).toFixed(1) + " s): " + String((e && e.message) || e || "no reason given").replace(/\.$/, "") + ".");
        lost(e || error);
      });
    });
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
      closing = true;
      return current.close(info);
    };
  }

  globalThis.WebTransport = MODE === "auto" && Native ? AutoWebTransport : RelayWebTransport;
  if (globalThis.document) console.log("[Potassium] Roblox gameplay: " + (SERVER ? "through the relay server " + SERVER.replace(/^wss?:\/\//, "").replace(/\/blox-relay$/, "") : "through Potassium's relay") + (MODE === "auto" ? ", then direct if that doesn't connect" : ""));
})();
