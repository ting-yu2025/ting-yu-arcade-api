import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const base = (process.env.SMOKE_BASE_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
const realtime = (process.env.SMOKE_REALTIME_URL || 'http://127.0.0.1:3001').replace(/\/$/, '');
const file = new URL(process.env.SMOKE_BASE_URL
  ? '../DEMO_ACCOUNTS.live.local.json'
  : '../DEMO_ACCOUNTS.local.json', import.meta.url);

async function request(path, method = 'GET', token, body) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${data.error || ''}`);
  return data;
}

async function accountSessions() {
  let accounts;
  if (existsSync(file)) {
    accounts = JSON.parse(readFileSync(file, 'utf8'));
  } else {
    const suffix = randomBytes(4).toString('hex');
    accounts = Array.from({ length: 3 }, (_, index) => ({
      email: `p4-demo-${suffix}-${index + 1}@example.com`,
      password: randomBytes(12).toString('hex')
    }));
    for (const account of accounts) await request('/api/auth/signup', 'POST', undefined, account);
    writeFileSync(file, JSON.stringify(accounts, null, 2), { mode: 0o600 });
  }
  // The fourth account is reserved for an optional blocked-join demo.
  return Promise.all(accounts.slice(0, 3).map(async (account) => ({
    ...account, token: (await request('/api/auth/login', 'POST', undefined, account)).token
  })));
}

function openSocket(ticket) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`${realtime.replace(/^http/, 'ws')}/ws/dice`);
    socket.addEventListener('open', () => {
      const ready = waitForState(socket, () => true);
      socket.send(JSON.stringify({ type: 'authenticate', payload: { ticket } }));
      ready.then(() => resolve(socket), reject);
    }, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
}

async function waitForState(socket, predicate) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { socket.removeEventListener('message', receive); reject(new Error('Socket update timed out')); }, 5_000);
    function receive(event) {
      const message = JSON.parse(event.data);
      if (message.type !== 'state' || !predicate(message.payload)) return;
      clearTimeout(timeout);
      socket.removeEventListener('message', receive);
      resolve(message.payload);
    }
    socket.addEventListener('message', receive);
  });
}

const accounts = await accountSessions();
const roomId = (await request('/api/dice/rooms', 'POST', accounts[0].token)).roomId;
for (const account of accounts.slice(1)) {
  await request(`/api/dice/rooms/${roomId}/players`, 'POST', account.token);
}

const sockets = [];
try {
  for (const account of accounts) {
    const { ticket } = await request(`/api/dice/rooms/${roomId}/ticket`, 'POST', account.token);
    sockets.push(await openSocket(ticket));
  }
  await request(`/api/dice/rooms/${roomId}/start`, 'POST', accounts[0].token);
  const views = await Promise.all(accounts.map((account) => request(`/api/dice/rooms/${roomId}`, 'GET', account.token)));
  assert.equal(views[0].game.players.length, 3);
  assert.equal(views[0].game.yourDice.length, 5);
  assert.equal('dice' in views[0].game.players[1], false);

  const bidUpdate = waitForState(sockets[1], (view) => view.lastBid?.bid.quantity === 2);
  sockets[0].send(JSON.stringify({ type: 'bid', payload: { quantity: 2, face: 2 } }));
  assert.equal((await bidUpdate).turnPlayerId, views[1].game.yourId);
  const challengeUpdate = waitForState(sockets[2], (view) => view.lastChallenge !== null);
  sockets[1].send(JSON.stringify({ type: 'challenge', payload: {} }));
  const challengedView = await challengeUpdate;
  assert.equal(Object.keys(challengedView.lastChallenge.dice).length, 3);
  assert.deepEqual(challengedView.lastChallenge.bid, { quantity: 2, face: 2 });

  // Finish a game to check the database save, without needing three people to click.
  let game = (await request(`/api/dice/rooms/${roomId}`, 'GET', accounts[0].token)).game;
  for (let round = 0; game.status === 'playing' && round < 30; round++) {
    const bidder = accounts.findIndex((account, index) => views[index].game.yourId === game.turnPlayerId);
    const total = game.players.reduce((sum, player) => sum + player.diceCount, 0);
    const nextBid = waitForState(sockets[0], (view) => view.lastBid?.playerId === game.turnPlayerId);
    sockets[bidder].send(JSON.stringify({ type: 'bid', payload: { quantity: total, face: 6 } }));
    const bidView = await nextBid;
    const challenger = accounts.findIndex((account, index) => views[index].game.yourId === bidView.turnPlayerId);
    const nextRound = waitForState(sockets[0], (view) => view.lastBid === null);
    sockets[challenger].send(JSON.stringify({ type: 'challenge', payload: {} }));
    game = await nextRound;
  }
  assert.equal(game.status, 'finished');
  let saved = false;
  for (let attempt = 0; attempt < 20 && !saved; attempt++) {
    const records = await request('/api/dice/finished');
    saved = records.games.some((record) => record.roomId === roomId);
    if (!saved) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(saved, true);
  console.log(`Smoke test passed: three accounts, room ${roomId}, hidden dice, full game, database save.`);
  console.log(`Account credentials were saved in ${file.pathname.split('/').at(-1)} (ignored by Git).`);
} finally {
  for (const socket of sockets) socket.close();
}
