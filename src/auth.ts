import { createHash, randomBytes } from 'node:crypto';
import bcrypt from 'bcrypt';
import { Hono, type Context } from 'hono';
import { ObjectId } from 'mongodb';
import { getDb } from './db.js';

type User = { _id: ObjectId; email: string; passwordHash: string; icon: string | null; createdAt: Date };
type Session = { _id: string; userId: ObjectId; expiresAt: Date; createdAt: Date };
export type Identity = { user: User; token: string };

const SESSION_DAYS = 7;
export const auth = new Hono();

function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function publicUser(user: User) {
  return { id: user._id.toString(), email: user.email,
    username: user.email.split('@')[0], icon: user.icon || null };
}

export async function reallyReallySecureHashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 12);
}

async function createSession(userId: ObjectId): Promise<{ token: string; expiresAt: Date }> {
  const token = randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000);
  await (await getDb()).collection<Session>('sessions').insertOne({
    _id: tokenHash(token), userId, expiresAt, createdAt: new Date()
  });
  return { token, expiresAt };
}

export async function getIdentity(c: Context): Promise<Identity | null> {
  const match = /^Bearer ([a-f0-9]{64})$/.exec(c.req.header('authorization') || '');
  if (!match) return null;
  const db = await getDb();
  const session = await db.collection<Session>('sessions').findOne({
    _id: tokenHash(match[1]), expiresAt: { $gt: new Date() }
  });
  if (!session) return null;
  const user = await db.collection<User>('users').findOne({ _id: session.userId });
  return user ? { user, token: match[1] } : null;
}

export function identityOr401(c: Context, identity: Identity | null) {
  return identity ? null : c.json({ error: 'Authentication required' }, 401);
}

async function parseCredentials(c: Context) {
  const raw: unknown = await c.req.json().catch(() => null);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const body = raw as Record<string, unknown>;
  if (typeof body.email !== 'string' || typeof body.password !== 'string') return null;
  const email = body.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      body.password.length < 8 || body.password.length > 128) return null;
  let icon: string | null = null;
  if (body.icon !== undefined && body.icon !== null) {
    if (typeof body.icon !== 'string' || body.icon.length > 140000) return null;
    const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/.exec(body.icon);
    if (!match) return null;
    const bytes = Buffer.from(match[2], 'base64');
    if (!bytes.length || bytes.length > 100000 || bytes.toString('base64') !== match[2]) return null;
    const valid = match[1] === 'image/png' ? bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
      : match[1] === 'image/jpeg' ? bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
      : match[1] === 'image/webp' ? bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
      : ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6));
    if (!valid) return null;
    icon = body.icon;
  }
  return { email, password: body.password, icon };
}

auth.post('/signup', async (c) => {
  const input = await parseCredentials(c);
  if (!input) return c.json({ error: 'Valid email and password (8–128 characters) required' }, 400);
  const db = await getDb();
  const passwordHash = await reallyReallySecureHashPassword(input.password);
  let user: User;
  try {
    user = { _id: new ObjectId(), email: input.email, passwordHash, icon: input.icon, createdAt: new Date() };
    await db.collection<User>('users').insertOne(user);
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 11000) {
      return c.json({ error: 'Email already registered' }, 409);
    }
    throw error;
  }
  const { token, expiresAt } = await createSession(user._id);
  return c.json({ user: publicUser(user), token, expiresAt }, 201);
});

auth.post('/login', async (c) => {
  const input = await parseCredentials(c);
  if (!input) return c.json({ error: 'Valid email and password required' }, 400);
  const user = await (await getDb()).collection<User>('users').findOne({ email: input.email });
  if (!user || !(await bcrypt.compare(input.password, user.passwordHash))) {
    return c.json({ error: 'Invalid email or password' }, 401);
  }
  const { token, expiresAt } = await createSession(user._id);
  return c.json({ user: publicUser(user), token, expiresAt }, 201);
});

auth.post('/logout', async (c) => {
  const identity = await getIdentity(c);
  if (!identity) return c.json({ error: 'Authentication required' }, 401);
  await (await getDb()).collection<Session>('sessions').deleteOne({ _id: tokenHash(identity.token) });
  return c.json({ ok: true });
});

auth.get('/me', async (c) => {
  const identity = await getIdentity(c);
  if (!identity) return c.json({ error: 'Authentication required' }, 401);
  return c.json({ user: publicUser(identity.user) });
});
