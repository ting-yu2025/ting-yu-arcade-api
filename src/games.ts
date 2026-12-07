import { Hono, type Context } from 'hono';
import { ObjectId } from 'mongodb';
import { randomInt } from 'node:crypto';
import {
  createEmptyBoard, createRandomBoard, FLEET, getSunkShips, isGameComplete, isValidShot, updateBoard,
  type BattleshipBoard, type ShipName, type ShotResult
} from '@ting-yu/arcade-core';
import { getDb } from './db.js';
import { getIdentity } from './auth.js';

export const games = new Hono();

type Shot = { targetRole: number; x: number; y: number; result: ShotResult; at: Date };
type GameRecord = {
  _id: ObjectId;
  player1Id: ObjectId; player1Username: string; player1Icon: string | null;
  player2Id: ObjectId | null; player2Username: string | null; player2Icon: string | null;
  boards: { player1: BattleshipBoard; player2: BattleshipBoard };
  placements: { player1: ShipName[]; player2: ShipName[] };
  placementMode: 'random' | 'manual';
  turn: 1 | 2 | null;
  status: 'waiting' | 'placing' | 'active' | 'finished';
  winnerId: ObjectId | null;
  lastShot: Shot | null;
  recentShots: Shot[];
  aiOpponent: boolean;
  version: number;
  createdAt: Date; updatedAt: Date;
};

function playerRole(game: GameRecord, userId: ObjectId | string | null | undefined): 1 | 2 | null {
  if (!userId) return null;
  if (game.player1Id?.toString() === userId.toString()) return 1;
  if (game.player2Id?.toString() === userId.toString()) return 2;
  return null;
}

function visibleBoard(board: BattleshipBoard, revealAll = false) {
  const sunk = new Set(getSunkShips(board));
  return board.map((row) => row.map((cell) => ({
    shot: cell.shot,
    ship: revealAll || (cell.ship !== null && sunk.has(cell.ship)) ? cell.ship : null
  })));
}

export function projectGame(game: GameRecord, userId: ObjectId | string | null = null) {
  const role = playerRole(game, userId);
  const finished = game.status === 'finished';
  return {
    id: game._id.toString(),
    status: game.status,
    player1: { id: game.player1Id.toString(), username: game.player1Username, icon: game.player1Icon || null },
    player2: game.player2Id ? { id: game.player2Id.toString(), username: game.player2Username, icon: game.player2Icon || null } : null,
    yourRole: role,
    turn: game.turn,
    winnerId: game.winnerId?.toString() || null,
    lastShot: game.lastShot || null,
    recentShots: game.recentShots || (game.lastShot ? [game.lastShot] : []),
    aiOpponent: Boolean(game.aiOpponent),
    placementMode: game.placementMode || 'random',
    placedShips: role ? game.placements?.[`player${role}`] || [] : null,
    opponentReady: role ? (game.placements?.[`player${role === 1 ? 2 : 1}`]?.length === 5) : null,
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

function parseGameId(c: Context): ObjectId | null {
  const id = c.req.param('id') || '';
  return /^[a-f0-9]{24}$/i.test(id) ? new ObjectId(id) : null;
}

function listItem(game: GameRecord) {
  return {
    id: game._id.toString(),
    status: game.status,
    player1: { id: game.player1Id.toString(), username: game.player1Username, icon: game.player1Icon || null },
    player2: game.player2Id ? { id: game.player2Id.toString(), username: game.player2Username, icon: game.player2Icon || null } : null,
    turn: game.turn,
    winnerId: game.winnerId?.toString() || null,
    aiOpponent: Boolean(game.aiOpponent),
    placementMode: game.placementMode || 'random',
    createdAt: game.createdAt
  };
}

function myListItem(game: GameRecord, userId: ObjectId | string) {
  const role = playerRole(game, userId);
  return {
    ...listItem(game),
    opponentUsername: role === 1 ? game.player2Username : game.player1Username
  };
}

games.get('/', async (c) => {
  const identity = await getIdentity(c);
  if (!identity) return c.json({ error: 'Authentication required' }, 401);
  const db = await getDb();
  const userId = identity.user._id;
  const records = await db.collection<GameRecord>('games').find({
    $or: [{ status: 'waiting' }, { player1Id: userId }, { player2Id: userId }]
  }).sort({ createdAt: -1 }).limit(100).toArray();
  return c.json({
    waiting: records.filter((game) => game.status === 'waiting' && !playerRole(game, userId)).map(listItem),
    mine: records.filter((game) => playerRole(game, userId)).map((game) => myListItem(game, userId))
  }, 200);
});

// Finished games are intentionally public so a signed-out visitor can find
// their link and view the revealed boards without an account.
games.get('/finished', async (c) => {
  const records = await (await getDb()).collection<GameRecord>('games')
    .find({ status: 'finished' }).sort({ updatedAt: -1 }).limit(50).toArray();
  return c.json({ finished: records.map(listItem) }, 200);
});

games.post('/', async (c) => {
  const identity = await getIdentity(c);
  if (!identity) return c.json({ error: 'Authentication required' }, 401);
  const body = await c.req.json().catch(() => ({}));
  if (body === null || typeof body !== 'object' || Array.isArray(body)
      || (body.placementMode !== undefined && !['random', 'manual'].includes(body.placementMode))) {
    return c.json({ error: 'placementMode must be random or manual' }, 400);
  }
  const manual = body.placementMode === 'manual';
  const db = await getDb();
  const now = new Date();
  const game: GameRecord = {
    _id: new ObjectId(),
    player1Id: identity.user._id,
    player1Username: identity.user.email.split('@')[0],
    player1Icon: identity.user.icon || null,
    player2Id: null,
    player2Username: null,
    player2Icon: null,
    boards: { player1: manual ? createEmptyBoard() : createRandomBoard(),
      player2: manual ? createEmptyBoard() : createRandomBoard() },
    placements: { player1: manual ? [] : Object.keys(FLEET) as ShipName[],
      player2: manual ? [] : Object.keys(FLEET) as ShipName[] },
    placementMode: manual ? 'manual' : 'random',
    turn: manual ? null : 1,
    status: 'waiting',
    winnerId: null,
    lastShot: null,
    recentShots: [],
    aiOpponent: false,
    version: 0,
    createdAt: now,
    updatedAt: now
  };
  await db.collection<GameRecord>('games').insertOne(game);
  return c.json({ game: projectGame(game, identity.user._id) }, 201);
});

games.get('/:id', async (c) => {
  const id = parseGameId(c);
  if (!id) return c.json({ error: 'Invalid game ID' }, 400);
  const game = await (await getDb()).collection<GameRecord>('games').findOne({ _id: id });
  if (!game) return c.json({ error: 'Game not found' }, 404);
  const identity = await getIdentity(c);
  const role = playerRole(game, identity?.user._id);
  if (game.status !== 'finished' && !identity) return c.json({ error: 'Authentication required' }, 401);
  if (game.status !== 'finished' && !role) return c.json({ error: 'Not a player in this game' }, 403);
  return c.json({ game: projectGame(game, identity?.user._id) }, 200);
});

games.post('/:id/players', async (c) => {
  const identity = await getIdentity(c);
  if (!identity) return c.json({ error: 'Authentication required' }, 401);
  const id = parseGameId(c);
  if (!id) return c.json({ error: 'Invalid game ID' }, 400);
  const db = await getDb();
  const game = await db.collection<GameRecord>('games').findOne({ _id: id });
  if (!game) return c.json({ error: 'Game not found' }, 404);
  if (playerRole(game, identity.user._id)) return c.json({ error: 'Already a player' }, 409);
  if (game.status !== 'waiting') return c.json({ error: 'Game is not waiting for a player' }, 409);
  const now = new Date();
  const update = await db.collection<GameRecord>('games').updateOne(
    { _id: id, version: game.version, status: 'waiting' },
    { $set: {
      player2Id: identity.user._id,
      player2Username: identity.user.email.split('@')[0],
      player2Icon: identity.user.icon || null,
      status: game.placementMode === 'manual' ? 'placing' : 'active', updatedAt: now
    }, $inc: { version: 1 } }
  );
  if (!update.matchedCount) return c.json({ error: 'Another player joined first' }, 409);
  const joined = await db.collection<GameRecord>('games').findOne({ _id: id });
  if (!joined) throw new Error('Joined game disappeared');
  return c.json({ game: projectGame(joined, identity.user._id) }, 201);
});

export function chooseAiShot(board: BattleshipBoard, pick: (max: number) => number = randomInt) {
  const available = [];
  for (let y = 0; y < 10; y++) {
    for (let x = 0; x < 10; x++) {
      if (isValidShot(board, x, y)) available.push({ x, y });
    }
  }
  if (!available.length) return null;
  const neighbors = available.filter(({ x, y }) =>
    [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]].some(([nx, ny]) =>
      nx >= 0 && nx < 10 && ny >= 0 && ny < 10 && board[ny][nx].shot === 'hit'
    )
  );
  const choices = neighbors.length ? neighbors : available;
  return choices[pick(choices.length)];
}

games.post('/:id/ai', async (c) => {
  const identity = await getIdentity(c);
  if (!identity) return c.json({ error: 'Authentication required' }, 401);
  const id = parseGameId(c);
  if (!id) return c.json({ error: 'Invalid game ID' }, 400);
  const db = await getDb();
  const game = await db.collection<GameRecord>('games').findOne({ _id: id });
  if (!game) return c.json({ error: 'Game not found' }, 404);
  if (game.player1Id.toString() !== identity.user._id.toString()) {
    return c.json({ error: 'Only the creator can challenge AI' }, 403);
  }
  if (game.status !== 'waiting') return c.json({ error: 'Game is no longer waiting' }, 409);
  const result = await db.collection<GameRecord>('games').updateOne(
    { _id: id, version: game.version, status: 'waiting' },
    { $set: { player2Id: new ObjectId(), player2Username: 'AI', aiOpponent: true,
      ...(game.placementMode === 'manual' ? { 'boards.player2': createRandomBoard(),
        'placements.player2': Object.keys(FLEET) } : {}),
      status: game.placementMode === 'manual' && game.placements?.player1.length !== 5 ? 'placing' : 'active',
      turn: game.placementMode === 'manual' && game.placements?.player1.length !== 5 ? null : 1,
      updatedAt: new Date() }, $inc: { version: 1 } }
  );
  if (!result.matchedCount) return c.json({ error: 'Game changed; refresh and try again' }, 409);
  const updated = await db.collection<GameRecord>('games').findOne({ _id: id });
  if (!updated) throw new Error('Updated game disappeared');
  return c.json({ game: projectGame(updated, identity.user._id) }, 201);
});

export function placeShip(board: BattleshipBoard, ship: ShipName, x: number, y: number, horizontal: boolean): BattleshipBoard | null {
  if (!Object.hasOwn(FLEET, ship) || !Number.isInteger(x) || !Number.isInteger(y)
      || typeof horizontal !== 'boolean' || x < 0 || y < 0) return null;
  const positions = Array.from({ length: FLEET[ship] }, (_, offset) => ({
    x: x + (horizontal ? offset : 0), y: y + (horizontal ? 0 : offset)
  }));
  if (positions.some(({ x: px, y: py }) => px >= 10 || py >= 10 || board[py]?.[px]?.ship !== null)) return null;
  const result = board.map((row) => row.map((cell) => ({ ...cell })));
  for (const position of positions) result[position.y][position.x].ship = ship;
  return result;
}

games.post('/:id/ships', async (c) => {
  const identity = await getIdentity(c);
  if (!identity) return c.json({ error: 'Authentication required' }, 401);
  const id = parseGameId(c);
  if (!id) return c.json({ error: 'Invalid game ID' }, 400);
  const body = await c.req.json().catch(() => null);
  if (!body || !Object.hasOwn(FLEET, body.ship) || !Number.isInteger(body.x)
      || !Number.isInteger(body.y) || typeof body.horizontal !== 'boolean') {
    return c.json({ error: 'Provide a ship, x, y, and horizontal direction' }, 400);
  }
  const db = await getDb();
  const game = await db.collection<GameRecord>('games').findOne({ _id: id });
  if (!game) return c.json({ error: 'Game not found' }, 404);
  const role = playerRole(game, identity.user._id);
  if (!role) return c.json({ error: 'Not a player in this game' }, 403);
  if (game.placementMode !== 'manual' || !['waiting', 'placing'].includes(game.status)) {
    return c.json({ error: 'Ships cannot be placed now' }, 409);
  }
  const key = role === 1 ? 'player1' : 'player2';
  const otherKey = role === 1 ? 'player2' : 'player1';
  const placed = game.placements[key];
  if (placed.includes(body.ship)) return c.json({ error: 'Ship already placed' }, 409);
  const board = placeShip(game.boards[key], body.ship, body.x, body.y, body.horizontal);
  if (!board) return c.json({ error: 'Ship would overlap or leave the board' }, 400);
  const nextPlaced = [...placed, body.ship];
  const bothReady = nextPlaced.length === 5 && game.placements[otherKey].length === 5;
  const result = await db.collection<GameRecord>('games').updateOne(
    { _id: id, version: game.version, status: game.status },
    { $set: { [`boards.${key}`]: board, [`placements.${key}`]: nextPlaced,
      status: bothReady ? 'active' : game.status, turn: bothReady ? 1 : game.turn,
      updatedAt: new Date() }, $inc: { version: 1 } }
  );
  if (!result.matchedCount) return c.json({ error: 'Game changed; refresh and try again' }, 409);
  const updated = await db.collection<GameRecord>('games').findOne({ _id: id });
  if (!updated) throw new Error('Updated game disappeared');
  return c.json({ game: projectGame(updated, identity.user._id) }, 201);
});

games.post('/:id/shots', async (c) => {
  const identity = await getIdentity(c);
  if (!identity) return c.json({ error: 'Authentication required' }, 401);
  const id = parseGameId(c);
  if (!id) return c.json({ error: 'Invalid game ID' }, 400);
  const body = await c.req.json().catch(() => null);
  if (!body || !Number.isInteger(body.x) || !Number.isInteger(body.y)
      || body.x < 0 || body.x > 9 || body.y < 0 || body.y > 9) {
    return c.json({ error: 'x and y must be integers from 0 to 9' }, 400);
  }

  const db = await getDb();
  const game = await db.collection<GameRecord>('games').findOne({ _id: id });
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
  const humanShot = { targetRole: opponentRole, x: body.x, y: body.y,
    result: after[body.y][body.x].shot, at: now };
  let aiShot = null;
  let aiBoard = null;
  let aiWon = false;
  if (game.aiOpponent && role === 1 && !won) {
    const coordinate = chooseAiShot(game.boards.player1);
    if (coordinate) {
      aiBoard = updateBoard(game.boards.player1, coordinate.x, coordinate.y);
      aiWon = isGameComplete(aiBoard);
      aiShot = { targetRole: 1, ...coordinate,
        result: aiBoard[coordinate.y][coordinate.x].shot, at: now };
    }
  }
  const result = await db.collection<GameRecord>('games').updateOne(
    { _id: id, version: game.version, status: 'active', turn: role },
    { $set: {
      [boardKey]: after,
      ...(aiBoard ? { 'boards.player1': aiBoard } : {}),
      turn: won || aiWon ? null : game.aiOpponent ? 1 : opponentRole,
      status: won || aiWon ? 'finished' : 'active',
      winnerId: won ? identity.user._id : aiWon ? game.player2Id : null,
      lastShot: aiShot || humanShot,
      recentShots: aiShot ? [humanShot, aiShot] : [humanShot],
      updatedAt: now
    }, $inc: { version: 1 } }
  );
  if (!result.matchedCount) return c.json({ error: 'Game changed; refresh and try again' }, 409);
  const updated = await db.collection<GameRecord>('games').findOne({ _id: id });
  if (!updated) throw new Error('Updated game disappeared');
  return c.json({
    game: projectGame(updated, identity.user._id),
    shot: { x: body.x, y: body.y, result: after[body.y][body.x].shot,
      sunkShips: getSunkShips(after), won }
  }, 201);
});
