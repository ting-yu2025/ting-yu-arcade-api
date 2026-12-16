import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { Hono } from 'hono';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import type { DiceClientMessage, DiceServerMessage } from '@ting-yu/arcade-core';
import { getIdentity } from './auth.js';
import { getDb } from './db.js';
import { DiceRooms, type DiceRoom } from './dice-rooms.js';
import { issueSocketTicket, verifySocketTicket } from './socket-ticket.js';

export const diceRoutes = new Hono();
const rooms = new DiceRooms();
export { rooms as diceRooms };
const sockets = new Map<string, WebSocket>();
const spectators = new Map<string, Set<WebSocket>>();
const usedTickets = new Set<string>();
const idleTimers = new Map<string, ReturnType<typeof setTimeout>>();

function socketKey(roomId: string, userId: string): string { return `${roomId}:${userId}`; }

function send(socket: WebSocket, message: DiceServerMessage): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function broadcastRoom(room: DiceRoom): void {
  for (const player of room.players) {
    const socket = sockets.get(socketKey(room.id, player.id));
    if (socket) send(socket, { type: 'state', payload: rooms.view(room.id, player.id) });
  }
  for (const socket of spectators.get(room.id) ?? []) {
    send(socket, { type: 'state', payload: rooms.spectatorView(room.id) });
  }
  scheduleIdleTurn(room);
}

function scheduleIdleTurn(room: DiceRoom): void {
  const old = idleTimers.get(room.id);
  if (old) clearTimeout(old);
  if (room.status !== 'playing') return;
  const current = room.players[room.turnIndex];
  if (current.connected) return;
  // A disconnected player gets 15 seconds to reconnect before an automatic move.
  const timer = setTimeout(() => {
    if (current.connected || room.status !== 'playing' || room.players[room.turnIndex].id !== current.id) return;
    if (room.lastBid) rooms.challenge(room.id, current.id);
    else rooms.bid(room.id, current.id, { quantity: 1, face: 1 });
    if (rooms.get(room.id)?.status === 'finished') void saveFinished(room);
    broadcastRoom(room);
  }, 15_000);
  timer.unref();
  idleTimers.set(room.id, timer);
}

async function saveFinished(room: DiceRoom): Promise<void> {
  try {
    await (await getDb()).collection('diceGames').updateOne(
      { roomId: room.id },
      { $set: { roomId: room.id, winnerId: room.winnerId,
        players: room.players.map((p) => ({ id: p.id, name: p.name })), finishedAt: new Date() } },
      { upsert: true }
    );
  } catch (error) {
    console.error('Could not save completed dice game; retrying', error);
    setTimeout(() => void saveFinished(room), 5_000);
  }
}

diceRoutes.post('/rooms', async (c) => {
  const identity = await getIdentity(c);
  if (!identity) return c.json({ error: 'Authentication required' }, 401);
  const room = rooms.create({ id: identity.user._id.toString(), name: identity.user.email.split('@')[0] });
  return c.json({ roomId: room.id }, 201);
});

diceRoutes.post('/rooms/:id/players', async (c) => {
  const identity = await getIdentity(c);
  if (!identity) return c.json({ error: 'Authentication required' }, 401);
  const id = c.req.param('id');
  if (!rooms.get(id)) return c.json({ error: 'Room not found' }, 404);
  try {
    rooms.join(id, { id: identity.user._id.toString(), name: identity.user.email.split('@')[0] });
    broadcastRoom(rooms.get(id)!);
    return c.json({ roomId: id }, 201);
  } catch (error) {
    return c.json({ error: (error as Error).message }, 409);
  }
});

diceRoutes.get('/rooms/:id', async (c) => {
  const identity = await getIdentity(c);
  if (!identity) return c.json({ error: 'Authentication required' }, 401);
  const id = c.req.param('id');
  if (!rooms.get(id)) return c.json({ error: 'Room not found' }, 404);
  try {
    return c.json({ game: rooms.view(id, identity.user._id.toString()) });
  } catch {
    return c.json({ error: 'Not a player in this room' }, 403);
  }
});

diceRoutes.get('/rooms/:id/watch', (c) => {
  const id = c.req.param('id');
  if (!rooms.get(id)) return c.json({ error: 'Room not found' }, 404);
  return c.json({ game: rooms.spectatorView(id) });
});

diceRoutes.post('/rooms/:id/watch-ticket', (c) => {
  const id = c.req.param('id');
  if (!rooms.get(id)) return c.json({ error: 'Room not found' }, 404);
  const secret = process.env.SOCKET_TICKET_SECRET;
  if (!secret) return c.json({ error: 'Socket ticket secret is missing' }, 503);
  return c.json({ ticket: issueSocketTicket(secret, {
    roomId: id, userId: randomUUID(), name: 'Spectator', role: 'spectator'
  }) });
});

diceRoutes.post('/rooms/:id/start', async (c) => {
  const identity = await getIdentity(c);
  if (!identity) return c.json({ error: 'Authentication required' }, 401);
  const id = c.req.param('id');
  if (!rooms.get(id)) return c.json({ error: 'Room not found' }, 404);
  try {
    const room = rooms.start(id, identity.user._id.toString());
    broadcastRoom(room);
    return c.json({ game: rooms.view(id, identity.user._id.toString()) });
  } catch (error) {
    return c.json({ error: (error as Error).message }, 409);
  }
});

diceRoutes.post('/rooms/:id/ticket', async (c) => {
  const identity = await getIdentity(c);
  if (!identity) return c.json({ error: 'Authentication required' }, 401);
  const id = c.req.param('id');
  const room = rooms.get(id);
  if (!room) return c.json({ error: 'Room not found' }, 404);
  const userId = identity.user._id.toString();
  if (!room.players.some((p) => p.id === userId)) return c.json({ error: 'Not a player' }, 403);
  const secret = process.env.SOCKET_TICKET_SECRET;
  if (!secret) return c.json({ error: 'Socket ticket secret is missing' }, 503);
  return c.json({ ticket: issueSocketTicket(secret, {
    roomId: id, userId, name: identity.user.email.split('@')[0], role: 'player'
  }) });
});

diceRoutes.get('/finished', async (c) => {
  const games = await (await getDb()).collection('diceGames').find({})
    .sort({ finishedAt: -1 }).limit(50).toArray();
  return c.json({ games });
});

diceRoutes.get('/high-score', async (c) => {
  const scores = await (await getDb()).collection('diceGames').aggregate<{
    userId: string; name: string; wins: number;
  }>([
    { $unwind: '$players' },
    { $match: { $expr: { $eq: ['$players.id', '$winnerId'] } } },
    { $group: { _id: '$winnerId', name: { $first: '$players.name' }, wins: { $sum: 1 } } },
    { $sort: { wins: -1, name: 1 } },
    { $limit: 20 },
    { $project: { _id: 0, userId: '$_id', name: 1, wins: 1 } }
  ]).toArray();
  return c.json({ scores });
});

function parseMessage(raw: RawData): DiceClientMessage | null {
  try {
    const value: unknown = JSON.parse(raw.toString());
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
    const message = value as Record<string, unknown>;
    if (typeof message.type !== 'string' || typeof message.payload !== 'object' ||
        message.payload === null || Array.isArray(message.payload)) return null;
    return message as DiceClientMessage;
  } catch { return null; }
}

export function attachDiceSockets(server: Server): void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  server.on('upgrade', (request, socket, head) => {
    if (request.url !== '/ws/dice') { socket.destroy(); return; }
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws));
  });

  wss.on('connection', (socket: WebSocket) => {
    let roomId: string | null = null;
    let userId: string | null = null;
    let role: 'player' | 'spectator' | null = null;
    let alive = true;
    const authTimeout = setTimeout(() => socket.close(1008, 'Authenticate first'), 5_000);
    socket.on('pong', () => { alive = true; });
    const heartbeat = setInterval(() => {
      if (!alive) socket.terminate();
      else { alive = false; socket.ping(); }
    }, 15_000);

    socket.on('message', (raw) => {
      const message = parseMessage(raw);
      if (!message) { send(socket, { type: 'error', payload: { message: 'Invalid message' } }); return; }
      if (!roomId || !userId) {
        if (message.type !== 'authenticate' || typeof message.payload.ticket !== 'string') {
          socket.close(1008, 'Authenticate first'); return;
        }
        const secret = process.env.SOCKET_TICKET_SECRET || '';
        const claims = verifySocketTicket(secret, message.payload.ticket);
        const room = claims ? rooms.get(claims.roomId) : undefined;
        if (!claims || usedTickets.has(claims.nonce) || !room ||
            (claims.role === 'player' && !room.players.some((p) => p.id === claims.userId))) {
          socket.close(1008, 'Invalid ticket'); return;
        }
        usedTickets.add(claims.nonce);
        setTimeout(() => usedTickets.delete(claims.nonce), 21_000).unref();
        roomId = claims.roomId; userId = claims.userId; role = claims.role;
        clearTimeout(authTimeout);
        if (role === 'spectator') {
          const viewers = spectators.get(roomId) ?? new Set<WebSocket>();
          viewers.add(socket);
          spectators.set(roomId, viewers);
          send(socket, { type: 'state', payload: rooms.spectatorView(roomId) });
          return;
        }
        const key = socketKey(roomId, userId);
        sockets.get(key)?.close(1000, 'Replaced by new connection');
        sockets.set(key, socket);
        broadcastRoom(rooms.setConnected(roomId, userId, true));
        return;
      }
      if (role === 'spectator') {
        send(socket, { type: 'error', payload: { message: 'Spectators cannot make moves' } });
        return;
      }
      try {
        let room: DiceRoom;
        if (message.type === 'bid' && typeof message.payload.quantity === 'number' &&
            typeof message.payload.face === 'number') {
          room = rooms.bid(roomId, userId, message.payload);
        } else if (message.type === 'challenge') {
          room = rooms.challenge(roomId, userId);
        } else {
          throw new Error('Unknown game message');
        }
        if (room.status === 'finished') void saveFinished(room);
        broadcastRoom(room);
      } catch (error) {
        send(socket, { type: 'error', payload: { message: (error as Error).message } });
      }
    });

    socket.on('close', () => {
      clearTimeout(authTimeout);
      clearInterval(heartbeat);
      if (roomId && role === 'spectator') {
        const viewers = spectators.get(roomId);
        viewers?.delete(socket);
        if (viewers?.size === 0) spectators.delete(roomId);
        return;
      }
      if (roomId && userId && sockets.get(socketKey(roomId, userId)) === socket) {
        sockets.delete(socketKey(roomId, userId));
        broadcastRoom(rooms.setConnected(roomId, userId, false));
      }
    });
  });
}
