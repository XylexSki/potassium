// Potassium: stands in for WebTransport so Roblox gameplay can go through a server, as in
// ytsodacan/webblox's player/wt-shim.js. blox.js puts it in front of WebClient.js, so it runs in
// the page and in every engine thread. Connections to Roblox's game servers go through the relay
// first (/blox-relay on this site, or the relay server in Settings), since networks that block
// Roblox block its game servers too, and straight to Roblox when the relay can't connect.
// Anything else keeps the browser's own WebTransport. bloxrelay.js describes the messages.
(() => {
  "use strict";
  if (globalThis.__potassiumRelay) return;
  globalThis.__potassiumRelay = true;

  const Native = globalThis.WebTransport;
  const GAME_SERVER = /\.qdmux\.roblox\.com$/;
  const T = { DATAGRAM: 1, OPEN: 2, DATA: 3, FIN: 4, RESET: 5, INCOMING: 6, STOP: 7 };
  const CHUNK = 65536;
  const DATAGRAM_DROP_AT = 512 * 1024;
  const PAUSE_AT = 4 * 1024 * 1024;
  // Another relay server's address, which blox.js puts in front of this file.
  const SERVER = globalThis.__potassiumRelayServer || null;
  // origin works in the page and in workers (including ones started from a blob: URL).
  const ORIGIN = globalThis.origin && globalThis.origin !== "null" ? globalThis.origin : location.origin;
  const RELAY_URL = SERVER || `${ORIGIN.replace(/^http/, "ws")}/blox-relay`;

  function transportError(message, source = "session", streamErrorCode = null) {
    return Object.assign(new Error(message), { name: "WebTransportError", source, streamErrorCode });
  }
  const bytesOf = (data) => (ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data));
  function frame(type, id, payload = new Uint8Array(0)) {
    const out = new Uint8Array(5 + payload.byteLength);
    out[0] = type;
    new DataView(out.buffer).setUint32(1, id);
    out.set(payload, 5);
    return out;
  }
  // Threads have no page to write on, so the page shows these under Roblox's own error.
  function tell(text) {
    console.warn("[Potassium relay]", text);
    try {
      const channel = new BroadcastChannel("potassium-relay");
      channel.postMessage(String(text));
      channel.close();
    } catch {}
  }

  // A promise with its resolve and reject, whose rejection nobody has to handle.
  function deferred() {
    const out = {};
    out.promise = new Promise((resolve, reject) => Object.assign(out, { resolve, reject }));
    out.promise.catch(() => {});
    return out;
  }

  // One connection through the relay, with the parts of WebTransport the engine uses.
  class RelayedConnection {
    #ws = new WebSocket(RELAY_URL);
    #state = "connecting"; // then open, then closed
    #ready = deferred();
    #closed = deferred();
    #incoming = new Map(); // Roblox's stream id -> the controller of its ReadableStream
    #streams = null;
    #received = null; // the datagrams' controller
    #nextId = 2; // this side's streams have even ids

    ready = this.#ready.promise;
    closed = this.#closed.promise;
    reliability = "supports-unreliable";
    congestionControl = "default";
    incomingUnidirectionalStreams = new ReadableStream({ start: (c) => void (this.#streams = c) });
    incomingBidirectionalStreams = new ReadableStream();
    datagrams = {
      readable: new ReadableStream({ start: (c) => void (this.#received = c) }, { highWaterMark: 256 }),
      writable: this.#datagramSink(),
      createWritable: () => this.#datagramSink(),
      maxDatagramSize: 1200,
      incomingMaxAge: null,
      outgoingMaxAge: null,
      incomingHighWaterMark: 256,
      outgoingHighWaterMark: 256,
    };

    constructor(url, options) {
      const ws = this.#ws;
      ws.binaryType = "arraybuffer";
      ws.onopen = () => {
        tell("connecting to Roblox's game server…");
        const hashes = (options.serverCertificateHashes ?? []).map((hash) => btoa(String.fromCharCode(...bytesOf(hash.value))));
        this.#send(JSON.stringify({ t: "open", url: url.href, hashes }));
      };
      ws.onmessage = ({ data }) => {
        if (typeof data === "string") return this.#onText(JSON.parse(data));
        try {
          this.#onFrame(new Uint8Array(data));
        } catch {} // for a stream the engine stopped reading
      };
      ws.onclose = () => {
        if (this.#state === "closed") return;
        const text =
          this.#state === "open" ? "The gameplay relay disconnected"
          : SERVER ? "Couldn't reach it. Check that it's still running and that its address in Settings is current"
          : "Couldn't reach Potassium's gameplay relay";
        tell(text);
        this.#end(null, transportError(text));
      };
    }

    #send(data) {
      if (this.#ws.readyState === WebSocket.OPEN) this.#ws.send(data);
    }

    #onText(message) {
      if (message.t === "ready" && this.#state === "connecting") {
        tell("connected to Roblox's game server.");
        this.#state = "open";
        if (message.maxDatagramSize > 0) this.datagrams.maxDatagramSize = message.maxDatagramSize;
        this.#ready.resolve();
      } else if (message.t === "closed") {
        tell(`Roblox's game server closed the connection (code ${message.code >>> 0}${message.reason ? `, ${message.reason}` : ""}).`);
        this.#end({ closeCode: message.code >>> 0, reason: String(message.reason || "") });
      } else if (message.t === "error") {
        tell(message.message);
        this.#end(null, transportError(String(message.message || "relay error")));
      }
    }

    #onFrame(data) {
      if (data.length < 5 || this.#state === "closed") return;
      const type = data[0];
      const id = new DataView(data.buffer).getUint32(1);
      const payload = data.slice(5);
      if (type === T.DATAGRAM) {
        if (this.#received.desiredSize > 0) this.#received.enqueue(payload);
        return;
      }
      if (type === T.INCOMING) {
        const stream = new ReadableStream(
          {
            start: (controller) => void this.#incoming.set(id, controller),
            cancel: () => {
              this.#incoming.delete(id);
              this.#send(frame(T.STOP, id));
            },
          },
          { highWaterMark: 64 },
        );
        this.#streams.enqueue(stream);
        return;
      }
      const controller = this.#incoming.get(id);
      if (!controller) return;
      if (type === T.DATA) return controller.enqueue(payload);
      this.#incoming.delete(id);
      if (type === T.FIN) controller.close();
      if (type === T.RESET) controller.error(transportError("The stream was reset", "stream", payload.length >= 4 ? new DataView(payload.buffer).getUint32(0) : 0));
    }

    // Ends the connection once: with Roblox's close info, or with an error.
    #end(info, error) {
      if (this.#state === "closed") return;
      this.#ready.reject(error ?? transportError("The connection closed before it was ready")); // does nothing once ready
      this.#state = "closed";
      if (error) this.#closed.reject(error);
      else this.#closed.resolve(info);
      for (const controller of [...this.#incoming.values(), this.#received, this.#streams]) {
        try {
          if (error) controller.error(error);
          else controller.close();
        } catch {} // the engine cancelled it
      }
      this.#incoming.clear();
      this.#ws.close();
    }

    #datagramSink() {
      return new WritableStream({
        write: (data) => {
          if (this.#state !== "open") throw transportError("The connection isn't open");
          // One that can't be sent right away is dropped, as on a real connection.
          if (this.#ws.bufferedAmount < DATAGRAM_DROP_AT) this.#send(frame(T.DATAGRAM, 0, bytesOf(data)));
        },
      });
    }

    async createUnidirectionalStream() {
      await this.ready;
      if (this.#state !== "open") throw transportError("The connection is closed");
      const id = this.#nextId;
      this.#nextId += 2;
      this.#send(frame(T.OPEN, id));
      return new WritableStream({
        write: async (data) => {
          const bytes = bytesOf(data);
          for (let at = 0; at < bytes.byteLength; at += CHUNK) {
            while (this.#ws.bufferedAmount > PAUSE_AT && this.#state === "open") await new Promise((resolve) => setTimeout(resolve, 10));
            if (this.#state !== "open") throw transportError("The connection is closed", "stream");
            this.#send(frame(T.DATA, id, bytes.subarray(at, at + CHUNK)));
          }
        },
        close: () => this.#send(frame(T.FIN, id)),
        abort: () => this.#send(frame(T.RESET, id, new Uint8Array(4))),
      });
    }

    // No numbers to give; the engine reads what's missing as unknown.
    async getStats() {
      return { datagrams: {} };
    }

    close({ closeCode = 0, reason = "" } = {}) {
      this.#send(JSON.stringify({ t: "close", code: closeCode >>> 0, reason: String(reason) }));
      this.#end({ closeCode: closeCode >>> 0, reason: String(reason) });
    }
  }

  // What the engine gets as WebTransport. It reads datagrams and streams only once ready resolves,
  // by which time they belong to whichever connection won.
  class GameTransport {
    #connection = null;
    #ready = deferred();
    #closed = deferred();
    #closing = false;
    ready = this.#ready.promise;
    closed = this.#closed.promise;

    constructor(url, options = {}) {
      const target = URL.canParse(url) ? new URL(url) : null;
      if (!target || !GAME_SERVER.test(target.hostname)) {
        if (!Native) throw new TypeError("WebTransport isn't available in this browser");
        return new Native(url, options);
      }
      if (target.protocol !== "https:") throw new DOMException("WebTransport URLs must use https", "SyntaxError");
      this.#use(new RelayedConnection(target, options), (error) => {
        if (this.#closing || !Native) return this.#lost(error);
        tell("couldn't connect, so this device tries Roblox's game server directly.");
        const started = Date.now();
        let direct;
        try {
          direct = new Native(url, options);
        } catch {
          return this.#lost(error);
        }
        this.#use(direct, (directError) => {
          const why = String(directError?.message || "no reason given").replace(/\.$/, "");
          tell(`this device's direct try didn't connect either (after ${((Date.now() - started) / 1000).toFixed(1)} s): ${why}.`);
          this.#lost(directError);
        });
      });
    }

    #use(connection, failed) {
      this.#connection = connection;
      connection.closed.catch(() => {});
      connection.ready.then(() => {
        connection.closed.then(this.#closed.resolve, this.#closed.reject);
        this.#ready.resolve();
      }, failed);
    }
    #lost(error) {
      this.#ready.reject(error);
      if (this.#closing) this.#closed.resolve({ closeCode: 0, reason: "" });
      else this.#closed.reject(error);
    }

    get datagrams() {
      return this.#connection.datagrams;
    }
    get incomingUnidirectionalStreams() {
      return this.#connection.incomingUnidirectionalStreams;
    }
    get incomingBidirectionalStreams() {
      return this.#connection.incomingBidirectionalStreams;
    }
    get reliability() {
      return this.#connection.reliability;
    }
    get congestionControl() {
      return this.#connection.congestionControl;
    }
    async createUnidirectionalStream() {
      await this.ready;
      return this.#connection.createUnidirectionalStream();
    }
    async getStats() {
      return this.#connection.getStats();
    }
    close(info) {
      this.#closing = true;
      this.#connection.close(info);
    }
  }

  globalThis.WebTransport = GameTransport;
  if (globalThis.document) {
    const through = SERVER ? `the relay server ${SERVER.replace(/^wss?:\/\/|\/blox-relay$/g, "")}` : "Potassium's relay";
    console.log(`[Potassium] Roblox gameplay: through ${through}${Native ? ", then direct if that doesn't connect" : ""}`);
  }
})();
