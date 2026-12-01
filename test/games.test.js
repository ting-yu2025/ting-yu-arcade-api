import test from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'mongodb';
import { createRandomBoard, updateBoard } from '@ting-yu/arcade-core';
import { app } from '../src/server.js';
import { projectGame } from '../src/games.js';

test('game projection never sends unhit opponent ships to a player', () => {
  const player1Id = new ObjectId();
  const player2Id = new ObjectId();
  const game = {
    _id: new ObjectId(), status: 'active', turn: 1,
    player1Id, player2Id, player1Username: 'first', player2Username: 'second',
    boards: { player1: createRandomBoard(() => 0), player2: createRandomBoard(() => 0) },
    createdAt: new Date(), updatedAt: new Date()
  };
  const view = projectGame(game, player1Id);
  assert.equal(view.ownBoard.flat().filter((cell) => cell.ship !== null).length, 17);
  assert.ok(view.opponentBoard.flat().every((cell) => cell.ship === null));
  assert.equal(view.boards, undefined);

  const shipCell = game.boards.player2.flatMap((row, y) =>
    row.map((cell, x) => ({ cell, x, y }))).find(({ cell }) => cell.ship !== null);
  game.boards.player2 = updateBoard(game.boards.player2, shipCell.x, shipCell.y);
  const afterShot = projectGame(game, player1Id);
  assert.equal(afterShot.opponentBoard[shipCell.y][shipCell.x].shot, 'hit');
  assert.equal(afterShot.opponentBoard[shipCell.y][shipCell.x].ship, null);

  const shipName = shipCell.cell.ship;
  for (const { cell, x, y } of game.boards.player2.flatMap((row, y) =>
    row.map((cell, x) => ({ cell, x, y })))) {
    if (cell.ship === shipName && cell.shot === null) {
      game.boards.player2 = updateBoard(game.boards.player2, x, y);
    }
  }
  const afterSunk = projectGame(game, player1Id);
  assert.ok(afterSunk.opponentBoard.flat().filter((cell) => cell.ship === shipName).length > 0);
  assert.ok(afterSunk.opponentBoard.flat().every((cell) => cell.ship === null || cell.ship === shipName));
});

test('unauthenticated list and malformed game ID return explicit errors', async () => {
  assert.equal((await app.request('/api/games')).status, 401);
  assert.equal((await app.request('/api/games/bad-id')).status, 400);
  assert.equal((await app.request('/api/auth/me')).status, 401);
});
