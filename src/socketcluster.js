export class SocketClusterClient {
  constructor({ url, logger = console }) {
    this.url = url;
    this.logger = logger;
    this.socket = null;
    this.nextCid = 1;
    this.pending = new Map();
    this.channelHandlers = new Map();
    this.opened = false;
  }

  async connect() {
    if (this.socket) return;

    this.socket = new WebSocket(this.url);
    this.socket.addEventListener("message", (event) => this.#handleMessage(event));
    this.socket.addEventListener("close", () => this.#rejectAll(new Error("websocket closed")));
    this.socket.addEventListener("error", () => this.#rejectAll(new Error("websocket error")));

    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("websocket open timeout")), 15000);
      this.socket.addEventListener(
        "open",
        () => {
          clearTimeout(timeout);
          this.opened = true;
          resolve();
        },
        { once: true },
      );
      this.socket.addEventListener(
        "error",
        () => {
          clearTimeout(timeout);
          reject(new Error("websocket open failed"));
        },
        { once: true },
      );
    });
  }

  async handshake(authToken = undefined) {
    const data = authToken ? { authToken } : {};
    const response = await this.sendEvent("#handshake", data);
    return response?.data ?? response;
  }

  async authenticate(authToken) {
    const response = await this.sendEvent("#authenticate", authToken);
    return response?.data ?? response;
  }

  async subscribe(channel, handler) {
    if (handler) this.onChannel(channel, handler);
    return this.sendEvent("#subscribe", { channel });
  }

  onChannel(channel, handler) {
    const handlers = this.channelHandlers.get(channel) ?? new Set();
    handlers.add(handler);
    this.channelHandlers.set(channel, handlers);
    return () => handlers.delete(handler);
  }

  sendEvent(event, data) {
    const cid = this.nextCid++;
    const packet = { event, data, cid };

    this.socket.send(JSON.stringify(packet));

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(cid);
        reject(new Error(`socketcluster ${event} timeout`));
      }, 20000);

      this.pending.set(cid, {
        resolve: (message) => {
          clearTimeout(timeout);
          resolve(message);
        },
        reject: (error) => {
          clearTimeout(timeout);
          reject(error);
        },
      });
    });
  }

  close() {
    if (!this.socket) return;
    try {
      this.socket.close();
    } catch {
      // Ignore close races.
    }
    this.socket = null;
  }

  #handleMessage(event) {
    const text = typeof event.data === "string" ? event.data : String(event.data);

    if (!text) {
      return;
    }

    if (text === "#1" || text === "2") {
      this.socket?.send(text === "#1" ? "#2" : "3");
      return;
    }

    let message;
    try {
      message = JSON.parse(text);
    } catch {
      this.logger.debug?.("Ignoring non-JSON websocket message", text);
      return;
    }

    if (message.event === "#ping") {
      this.socket?.send(JSON.stringify({ event: "#pong" }));
      return;
    }

    if (message.rid != null) {
      const pending = this.pending.get(message.rid);
      if (pending) {
        this.pending.delete(message.rid);
        pending.resolve(message);
      }
      return;
    }

    const published = extractPublishedMessage(message);
    if (!published?.channel) {
      return;
    }

    const handlers = this.channelHandlers.get(published.channel);
    if (!handlers) return;

    for (const handler of handlers) {
      try {
        handler(published.data, message);
      } catch (error) {
        this.logger.error?.("SocketCluster handler failed", error);
      }
    }
  }

  #rejectAll(error) {
    if (!this.opened) return;
    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    this.pending.clear();
  }
}

function extractPublishedMessage(message) {
  if (message.event === "#publish" && message.data?.channel) {
    return {
      channel: message.data.channel,
      data: message.data.data,
    };
  }

  if (message.channel) {
    return {
      channel: message.channel,
      data: message.data,
    };
  }

  if (message.event && message.data?.eventType) {
    return {
      channel: message.event,
      data: message.data,
    };
  }

  return null;
}
