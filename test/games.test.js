import test from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'mongodb';
import { createRandomBoard, updateBoard } from '@ting-yu/arcade-core';
import { app } from '../dist/server.js';
import { chooseAiShot, placeShip, projectGame } from '../dist/games.js';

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

test('AI never repeats a shot and follows an unsunk hit when possible', () => {
  let board = createRandomBoard(() => 0);
  board = updateBoard(board, 0, 0);
  const next = chooseAiShot(board, () => 0);
  assert.notDeepEqual(next, { x: 0, y: 0 });
  assert.equal(Math.abs(next.x) + Math.abs(next.y), 1);
  for (let y = 0; y < 10; y++) {
    for (let x = 0; x < 10; x++) {
      if ((x !== next.x || y !== next.y) && (x !== 0 || y !== 0)) board = updateBoard(board, x, y);
    }
  }
  assert.deepEqual(chooseAiShot(board), next);
  board = updateBoard(board, next.x, next.y);
  assert.equal(chooseAiShot(board), null);
});

test('manual placement accepts legal ships without changing the prior board', () => {
  const empty = createRandomBoard(() => 0).map((row) => row.map(() => ({ ship: null, shot: null })));
  const carrier = placeShip(empty, 'carrier', 5, 2, true);
  assert.equal(carrier[2].slice(5).filter((cell) => cell.ship === 'carrier').length, 5);
  assert.equal(empty.flat().filter((cell) => cell.ship).length, 0);
  assert.equal(placeShip(carrier, 'destroyer', 6, 2, false), null);
  assert.equal(placeShip(carrier, 'battleship', 8, 0, true), null);
  assert.equal(placeShip(carrier, 'submarine', 0, 8, false), null);
  assert.equal(placeShip(carrier, 'submarine', 0, 0, false)[2][0].ship, 'submarine');
});
