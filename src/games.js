import { Hono } from 'hono';
import { ObjectId } from 'mongodb';
import {
  createRandomBoard, getSunkShips, isGameComplete, isValidShot, updateBoard
} from '@ting-yu/arcade-core';
import { getDb } from './db.js';
import { getIdentity, identityOr401 } from './auth.js';

export const games = new Hono();

function playerRole(game, userId) {
  if (!userId) return null;
  if (game.player1Id?.toString() === userId.toString()) return 1;
  if (game.player2Id?.toString() === userId.toString()) return 2;
  return null;
}

function visibleBoard(board, revealAll = false) {
  const sunk = new Set(getSunkShips(board));
  return board.map((row) => row.map((cell) => ({
    shot: cell.shot,
    ship: revealAll || (cell.ship !== null && sunk.has(cell.ship)) ? cell.ship : null
  })));
}

export function projectGame(game, userId = null) {
  const role = playerRole(game, userId);
  const finished = game.status === 'finished';
  return {
    id: game._id.toString(),
    status: game.status,
    player1: { id: game.player1Id.toString(), username: game.player1Username },
    player2: game.player2Id ? { id: game.player2Id.toString(), username: game.player2Username } : null,
    yourRole: role,
    turn: game.turn,
    winnerId: game.winnerId?.toString() || null,
    lastShot: game.lastShot || null,
    ownBoard: role ? game.boards[`player${role}`] : null,
    ownSunkShips: role ? getSunkShips(game.boards[`player${role}`]) : null,
    opponentBoard: role
      ? visibleBoard(game.boards[`player${role === 1 ? 2 : 1}`], finished)
      : null,
    opponentSunkShips: role ? getSunkShips(game.boards[`player${role === 1 ? 2 : 1}`]) : null,
    boards: !role && finished ? {
      player1: game.boards.player1,
      player2: game.boards.player2
    } : undefined,
    createdAt: game.createdAt,
    updatedAt: game.updatedAt
  };
}

function parseGameId(c) {
  const id = c.req.param('id');
  return /^[a-f0-9]{24}$/i.test(id) ? new ObjectId(id) : null;
}

function listItem(game) {
  return {
    id: game._id.toString(),
    status: game.status,
    player1: { id: game.player1Id.toString(), username: game.player1Username },
    player2: game.player2Id ? { id: game.player2Id.toString(), username: game.player2Username } : null,
    turn: game.turn,
    winnerId: game.winnerId?.toString() || null,
    createdAt: game.createdAt
  };
}

function myListItem(game, userId) {
  const role = playerRole(game, userId);
  return {
    ...listItem(game),
    opponentUsername: role === 1 ? game.player2Username : game.player1Username
  };
}

games.get('/', async (c) => {
  const identity = await getIdentity(c);
  const denied = identityOr401(c, identity);
  if (denied) return denied;
  const db = await getDb();
  const userId = identity.user._id;
  const records = await db.collection('games').find({
    $or: [{ status: 'waiting' }, { player1Id: userId }, { player2Id: userId }]
  }).sort({ createdAt: -1 }).limit(100).toArray();
  return c.json({
    waiting: records.filter((game) => game.status === 'waiting' && !playerRole(game, userId)).map(listItem),
    mine: records.filter((game) => playerRole(game, userId)).map((game) => myListItem(game, userId))
  }, 200);
});

games.post('/', async (c) => {
  const identity = await getIdentity(c);
  const denied = identityOr401(c, identity);
  if (denied) return denied;
  const db = await getDb();
  const now = new Date();
  const game = {
    player1Id: identity.user._id,
    player1Username: identity.user.email.split('@')[0],
    player2Id: null,
    player2Username: null,
    boards: { player1: createRandomBoard(), player2: createRandomBoard() },
    turn: 1,
    status: 'waiting',
    winnerId: null,
    lastShot: null,
    version: 0,
    createdAt: now,
    updatedAt: now
  };
  const result = await db.collection('games').insertOne(game);
  game._id = result.insertedId;
  return c.json({ game: projectGame(game, identity.user._id) }, 201);
});

games.get('/:id', async (c) => {
  const id = parseGameId(c);
  if (!id) return c.json({ error: 'Invalid game ID' }, 400);
  const game = await (await getDb()).collection('games').findOne({ _id: id });
  if (!game) return c.json({ error: 'Game not found' }, 404);
  const identity = await getIdentity(c);
  const role = playerRole(game, identity?.user._id);
  if (game.status !== 'finished' && !identity) return c.json({ error: 'Authentication required' }, 401);
  if (game.status !== 'finished' && !role) return c.json({ error: 'Not a player in this game' }, 403);
  return c.json({ game: projectGame(game, identity?.user._id) }, 200);
});

games.post('/:id/players', async (c) => {
  const identity = await getIdentity(c);
  const denied = identityOr401(c, identity);
  if (denied) return denied;
  const id = parseGameId(c);
  if (!id) return c.json({ error: 'Invalid game ID' }, 400);
  const db = await getDb();
  const game = await db.collection('games').findOne({ _id: id });
  if (!game) return c.json({ error: 'Game not found' }, 404);
  if (playerRole(game, identity.user._id)) return c.json({ error: 'Already a player' }, 409);
  if (game.status !== 'waiting') return c.json({ error: 'Game is not waiting for a player' }, 409);
  const now = new Date();
  const update = await db.collection('games').updateOne(
    { _id: id, version: game.version, status: 'waiting' },
    { $set: {
      player2Id: identity.user._id,
      player2Username: identity.user.email.split('@')[0],
      status: 'active', updatedAt: now
    }, $inc: { version: 1 } }
  );
  if (!update.matchedCount) return c.json({ error: 'Another player joined first' }, 409);
  const joined = await db.collection('games').findOne({ _id: id });
  return c.json({ game: projectGame(joined, identity.user._id) }, 201);
});

games.post('/:id/shots', async (c) => {
  const identity = await getIdentity(c);
  const denied = identityOr401(c, identity);
  if (denied) return denied;
  const id = parseGameId(c);
  if (!id) return c.json({ error: 'Invalid game ID' }, 400);
  const body = await c.req.json().catch(() => null);
  if (!body || !Number.isInteger(body.x) || !Number.isInteger(body.y)
      || body.x < 0 || body.x > 9 || body.y < 0 || body.y > 9) {
    return c.json({ error: 'x and y must be integers from 0 to 9' }, 400);
  }

  const db = await getDb();
  const game = await db.collection('games').findOne({ _id: id });
  if (!game) return c.json({ error: 'Game not found' }, 404);
  const role = playerRole(game, identity.user._id);
  if (!role) return c.json({ error: 'Not a player in this game' }, 403);
  if (game.status !== 'active') return c.json({ error: 'Game is not active' }, 409);
  if (game.turn !== role) return c.json({ error: 'Wait for your turn' }, 409);

  const opponentRole = role === 1 ? 2 : 1;
  const boardKey = `boards.player${opponentRole}`;
  const before = game.boards[`player${opponentRole}`];
  if (!isValidShot(before, body.x, body.y)) return c.json({ error: 'Square already targeted' }, 409);
  const after = updateBoard(before, body.x, body.y);
  const won = isGameComplete(after);
  const now = new Date();
  const result = await db.collection('games').updateOne(
    { _id: id, version: game.version, status: 'active', turn: role },
    { $set: {
      [boardKey]: after,
      turn: won ? null : opponentRole,
      status: won ? 'finished' : 'active',
      winnerId: won ? identity.user._id : null,
      lastShot: { targetRole: opponentRole, x: body.x, y: body.y,
        result: after[body.y][body.x].shot, at: now },
      updatedAt: now
    }, $inc: { version: 1 } }
  );
  if (!result.matchedCount) return c.json({ error: 'Game changed; refresh and try again' }, 409);
  const updated = await db.collection('games').findOne({ _id: id });
  return c.json({
    game: projectGame(updated, identity.user._id),
    shot: { x: body.x, y: body.y, result: after[body.y][body.x].shot,
      sunkShips: getSunkShips(after), won }
  }, 201);
});
