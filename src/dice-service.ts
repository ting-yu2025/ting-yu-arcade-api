import { Hono } from 'hono';
import { getIdentity, type Identity } from './auth.js';
import { getDb } from './db.js';
import { realtimeJson, relayResponse } from './realtime-client.js';
import { hasServiceSecret } from './service-secret.js';

export const diceRoutes = new Hono();

function player(identity: Identity) {
  return { id: identity.user._id.toString(), name: identity.user.email.split('@')[0] };
}

async function forward(path: string, options: RequestInit = {}): Promise<Response> {
  try { return relayResponse(await realtimeJson(path, options)); }
  catch {
    return new Response(JSON.stringify({ error: 'Realtime service is unavailable' }),
      { status: 503, headers: { 'content-type': 'application/json' } });
  }
}

diceRoutes.post('/rooms', async (c) => {
  const identity = await getIdentity(c);
  if (!identity) return c.json({ error: 'Authentication required' }, 401);
  return forward('/internal/dice/rooms', { method: 'POST', body: JSON.stringify(player(identity)) });
});

diceRoutes.post('/rooms/:id/players', async (c) => {
  const identity = await getIdentity(c);
  if (!identity) return c.json({ error: 'Authentication required' }, 401);
  return forward(`/internal/dice/rooms/${c.req.param('id')}/players`,
    { method: 'POST', body: JSON.stringify(player(identity)) });
});

diceRoutes.get('/rooms/:id', async (c) => {
  const identity = await getIdentity(c);
  if (!identity) return c.json({ error: 'Authentication required' }, 401);
  const id = c.req.param('id');
  return forward(`/internal/dice/rooms/${id}?userId=${encodeURIComponent(identity.user._id.toString())}`);
});

diceRoutes.get('/rooms/:id/watch', (c) =>
  forward(`/internal/dice/rooms/${c.req.param('id')}/watch`));

diceRoutes.post('/rooms/:id/start', async (c) => {
  const identity = await getIdentity(c);
  if (!identity) return c.json({ error: 'Authentication required' }, 401);
  return forward(`/internal/dice/rooms/${c.req.param('id')}/start`,
    { method: 'POST', body: JSON.stringify({ userId: identity.user._id.toString() }) });
});

diceRoutes.post('/rooms/:id/ticket', async (c) => {
  const identity = await getIdentity(c);
  if (!identity) return c.json({ error: 'Authentication required' }, 401);
  return forward(`/internal/dice/rooms/${c.req.param('id')}/ticket`,
    { method: 'POST', body: JSON.stringify(player(identity)) });
});

diceRoutes.post('/rooms/:id/watch-ticket', (c) =>
  forward(`/internal/dice/rooms/${c.req.param('id')}/watch-ticket`, { method: 'POST' }));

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

type FinishedGame = {
  roomId: string;
  winnerId: string;
  players: { id: string; name: string }[];
  finishedAt: string;
};

function isFinishedGame(value: unknown): value is FinishedGame {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const game = value as Record<string, unknown>;
  return typeof game.roomId === 'string' && typeof game.winnerId === 'string' &&
    typeof game.finishedAt === 'string' && !Number.isNaN(Date.parse(game.finishedAt)) &&
    Array.isArray(game.players) && game.players.every((item: unknown) =>
      typeof item === 'object' && item !== null && 'id' in item && 'name' in item &&
      typeof item.id === 'string' && typeof item.name === 'string');
}

diceRoutes.post('/internal/finished', async (c) => {
  if (!hasServiceSecret(c)) return c.json({ error: 'Service access required' }, 403);
  const body: unknown = await c.req.json().catch(() => null);
  if (!isFinishedGame(body)) return c.json({ error: 'Invalid game result' }, 400);
  await (await getDb()).collection('diceGames').updateOne(
    { roomId: body.roomId },
    { $set: { ...body, finishedAt: new Date(body.finishedAt) } },
    { upsert: true }
  );
  return c.json({ saved: true });
});
