// WebSocket client for /ws — compile lifecycle events (compile:start /
// compile:done / compile:error) broadcast by the server (see M2's
// server/src/lib/wsHub.js). Auto-reconnects with a simple capped backoff so
// the UI keeps working across a server restart during development.
//
// Single shared instance (`wsClient`) — components subscribe via
// `wsClient.subscribe(listener)`, which lazily opens the connection on the
// first subscriber and returns an unsubscribe function.

export interface HelloEvent {
  type: 'hello';
  ok: boolean;
}

export interface CompileStartEvent {
  type: 'compile:start';
  project: string;
  target: string;
  job: string;
}

export interface CompileDoneEvent {
  type: 'compile:done';
  project: string;
  target: string;
  job: string;
  ok: true;
  pdfUrl: string | null;
}

export interface CompileErrorEvent {
  type: 'compile:error';
  project: string;
  target: string;
  job: string;
  ok: false;
  error: string;
}

export interface EchoEvent {
  type: 'echo';
  data: string;
}

export type WsEvent = HelloEvent | CompileStartEvent | CompileDoneEvent | CompileErrorEvent | EchoEvent;

export type WsListener = (event: WsEvent) => void;

/** Connection status, surfaced mostly for debugging/future UI (not required
 * for M3's acceptance, but cheap and useful for M4+). */
export type WsStatus = 'connecting' | 'open' | 'closed';

const INITIAL_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 8000;

function wsUrl(): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws`;
}

class WsClient {
  private socket: WebSocket | null = null;
  private listeners = new Set<WsListener>();
  private statusListeners = new Set<(status: WsStatus) => void>();
  private backoffMs = INITIAL_BACKOFF_MS;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private status: WsStatus = 'closed';
  private closedByUser = false;

  private setStatus(status: WsStatus) {
    this.status = status;
    for (const l of this.statusListeners) l(status);
  }

  private connect() {
    if (this.socket) return;
    this.closedByUser = false;
    this.setStatus('connecting');
    let socket: WebSocket;
    try {
      socket = new WebSocket(wsUrl());
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;

    socket.onopen = () => {
      this.backoffMs = INITIAL_BACKOFF_MS;
      this.setStatus('open');
    };

    socket.onmessage = (ev) => {
      let data: WsEvent;
      try {
        data = JSON.parse(ev.data);
      } catch {
        return;
      }
      for (const l of this.listeners) l(data);
    };

    socket.onclose = () => {
      this.socket = null;
      this.setStatus('closed');
      if (!this.closedByUser) this.scheduleReconnect();
    };

    socket.onerror = () => {
      // onclose always follows onerror for browser WebSocket; nothing extra
      // to do here beyond letting onclose drive the reconnect.
    };
  }

  private scheduleReconnect() {
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.listeners.size > 0 || this.statusListeners.size > 0) this.connect();
    }, this.backoffMs);
    this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
  }

  /** Subscribes to compile lifecycle events; opens the connection lazily on
   * first subscriber. Returns an unsubscribe function. */
  subscribe(listener: WsListener): () => void {
    this.listeners.add(listener);
    this.connect();
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribeStatus(listener: (status: WsStatus) => void): () => void {
    this.statusListeners.add(listener);
    listener(this.status);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  getStatus(): WsStatus {
    return this.status;
  }
}

export const wsClient = new WsClient();
