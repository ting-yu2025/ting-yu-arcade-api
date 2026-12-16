import type { Server } from 'node:http';
import { Hono } from 'hono';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import type { ChatEntry, ChatServerMessage } from '@ting-yu/arcade-core';
import { getIdentity } from './auth.js';
import { getDb } from './db.js';
import { issueSocketTicket, verifySocketTicket } from './socket-ticket.js';

type StoredMessage = { userId: string; name: string; text: string; sentAt: Date };
export type ChatStore = {
  history(): Promise<ChatEntry[]>;
  save(userId: string, name: string, text: string): Promise<ChatEntry>;
};

export const chatRoutes = new Hono();
const clients = new Set<WebSocket>();
const usedTickets = new Set<string>();

const mongoStore: ChatStore = {
  async history() {
    const stored = await (await getDb()).collection<StoredMessage>('chatMessages')
      .find({}).sort({ sentAt: -1 }).limit(50).toArray();
    return stored.reverse().map((entry) => ({
      id: entry._id.toString(), userId: entry.userId, name: entry.name,
      text: entry.text, sentAt: entry.sentAt.toISOString()
    }));
  },
  async save(userId, name, text) {
    const entry = { userId, name, text, sentAt: new Date() };
    const result = await (await getDb()).collection<StoredMessage>('chatMessages').insertOne(entry);
    return { ...entry, id: result.insertedId.toString(), sentAt: entry.sentAt.toISOString() };
  }
};

function send(socket: WebSocket, message: ChatServerMessage): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

chatRoutes.post('/ticket', async (c) => {
  const identity = await getIdentity(c);
  if (!identity) return c.json({ error: 'Authentication required' }, 401);
  const secret = process.env.SOCKET_TICKET_SECRET;
  if (!secret) return c.json({ error: 'Socket ticket secret is missing' }, 503);
  return c.json({ ticket: issueSocketTicket(secret, {
    roomId: 'chat', userId: identity.user._id.toString(),
    name: identity.user.email.split('@')[0], role: 'player'
  }) });
});

export function attachChatSockets(server: Server, store: ChatStore = mongoStore): void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2048 });
  server.on('upgrade', (request, socket, head) => {
    if (request.url !== '/ws/chat') return;
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws));
  });

  wss.on('connection', (socket: WebSocket) => {
    let userId: string | null = null;
    let name = '';
    let alive = true;
    const authTimeout = setTimeout(() => socket.close(1008, 'Authenticate first'), 5_000);
    const heartbeat = setInterval(() => {
      if (!alive) socket.terminate();
      else { alive = false; socket.ping(); }
    }, 15_000);
    socket.on('pong', () => { alive = true; });

    socket.on('message', (raw: RawData) => {
      void (async () => {
        let message: unknown;
        try { message = JSON.parse(raw.toString()); }
        catch { send(socket, { type: 'error', payload: { message: 'Invalid message' } }); return; }
        if (typeof message !== 'object' || message === null || Array.isArray(message)) return;
        const input = message as Record<string, unknown>;
        const payload = input.payload;
        if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return;
        const data = payload as Record<string, unknown>;

        if (!userId) {
          if (input.type !== 'authenticate' || typeof data.ticket !== 'string') {
            socket.close(1008, 'Authenticate first'); return;
          }
          const claims = verifySocketTicket(process.env.SOCKET_TICKET_SECRET || '', data.ticket);
          if (!claims || claims.roomId !== 'chat' || claims.role !== 'player' ||
              usedTickets.has(claims.nonce)) {
            socket.close(1008, 'Invalid ticket'); return;
          }
          usedTickets.add(claims.nonce);
          setTimeout(() => usedTickets.delete(claims.nonce), 21_000).unref();
          userId = claims.userId; name = claims.name;
          clearTimeout(authTimeout);
          try {
            const messages = await store.history();
            clients.add(socket);
            send(socket, { type: 'history', payload: { messages } });
          } catch { socket.close(1011, 'Chat unavailable'); }
          return;
        }

        if (input.type !== 'chat' || typeof data.text !== 'string' ||
            !data.text.trim() || data.text.trim().length > 500) {
          send(socket, { type: 'error', payload: { message: 'Enter 1 to 500 characters' } });
          return;
        }
        try {
          const message = await store.save(userId, name, data.text.trim());
          for (const client of clients) send(client, { type: 'chat', payload: message });
        } catch {
          send(socket, { type: 'error', payload: { message: 'Could not save message' } });
        }
      })();
    });

    socket.on('close', () => {
      clearTimeout(authTimeout);
      clearInterval(heartbeat);
      clients.delete(socket);
    });
  });
}
