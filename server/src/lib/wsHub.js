// Shared WebSocket client registry so routes/compile.js can broadcast
// compile lifecycle events to every connected /ws client without index.js
// having to thread a reference through every route module.

const clients = new Set();

export function registerClient(socket) {
  clients.add(socket);
  socket.on('close', () => clients.delete(socket));
}

/** Broadcasts a JSON-serializable event to every open /ws connection. */
export function broadcast(event) {
  const payload = JSON.stringify(event);
  for (const socket of clients) {
    // ws readyState 1 === OPEN
    if (socket.readyState === 1) {
      try {
        socket.send(payload);
      } catch {
        // Ignore send failures on a socket that's mid-teardown.
      }
    }
  }
}

export function clientCount() {
  return clients.size;
}
