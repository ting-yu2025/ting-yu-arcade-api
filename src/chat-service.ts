import { Hono } from 'hono';
import type { ChatEntry } from '@ting-yu/arcade-core';
import { getIdentity } from './auth.js';
import { getDb } from './db.js';
import { realtimeJson, relayResponse } from './realtime-client.js';
import { hasServiceSecret } from './service-secret.js';

type StoredMessage = { userId: string; name: string; text: string; sentAt: Date };
export const chatRoutes = new Hono();

chatRoutes.post('/ticket', async (c) => {
  const identity = await getIdentity(c);
  if (!identity) return c.json({ error: 'Authentication required' }, 401);
  try {
    const result = await realtimeJson('/internal/chat/ticket', { method: 'POST',
      body: JSON.stringify({ userId: identity.user._id.toString(),
        name: identity.user.email.split('@')[0] }) });
    return relayResponse(result);
  } catch { return c.json({ error: 'Realtime service is unavailable' }, 503); }
});

chatRoutes.get('/internal/history', async (c) => {
  if (!hasServiceSecret(c)) return c.json({ error: 'Service access required' }, 403);
  const stored = await (await getDb()).collection<StoredMessage>('chatMessages')
    .find({}).sort({ sentAt: -1 }).limit(50).toArray();
  const messages: ChatEntry[] = stored.reverse().map((entry) => ({
    id: entry._id.toString(), userId: entry.userId, name: entry.name,
    text: entry.text, sentAt: entry.sentAt.toISOString()
  }));
  return c.json({ messages });
});

chatRoutes.post('/internal/messages', async (c) => {
  if (!hasServiceSecret(c)) return c.json({ error: 'Service access required' }, 403);
  const value: unknown = await c.req.json().catch(() => null);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return c.json({ error: 'Invalid message' }, 400);
  }
  const body = value as Record<string, unknown>;
  if (typeof body.userId !== 'string' || !body.userId ||
      typeof body.name !== 'string' || !body.name ||
      typeof body.text !== 'string' || !body.text.trim() || body.text.trim().length > 500) {
    return c.json({ error: 'Enter 1 to 500 characters' }, 400);
  }
  const entry = { userId: body.userId, name: body.name, text: body.text.trim(), sentAt: new Date() };
  const result = await (await getDb()).collection<StoredMessage>('chatMessages').insertOne(entry);
  const message: ChatEntry = { ...entry, id: result.insertedId.toString(),
    sentAt: entry.sentAt.toISOString() };
  return c.json({ message }, 201);
});
