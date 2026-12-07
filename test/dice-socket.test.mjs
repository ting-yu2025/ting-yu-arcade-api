import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import WebSocket from 'ws';
import { attachDiceSockets, diceRooms } from '../dist/dice-service.js';
import { issueSocketTicket } from '../dist/socket-ticket.js';

test('three sockets receive separate private views after a bid', async () => {
  const secret = 'a-secret-of-at-least-thirty-two-characters';
  process.env.SOCKET_TICKET_SECRET = secret;
  const room = diceRooms.create({ id: 'a', name: 'Alice' });
  diceRooms.join(room.id, { id: 'b', name: 'Bob' });
  diceRooms.join(room.id, { id: 'c', name: 'Carol' });
  const server = createServer();
  attachDiceSockets(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  const clients = [];
  try {
    for (const [id, name] of [['a', 'Alice'], ['b', 'Bob'], ['c', 'Carol']]) {
      const socket = new WebSocket(`ws://127.0.0.1:${address.port}/ws/dice`);
      clients.push(socket);
      await once(socket, 'open');
      const state = once(socket, 'message');
      socket.send(JSON.stringify({ type: 'authenticate', payload: {
        ticket: issueSocketTicket(secret, { roomId: room.id, userId: id, name })
      } }));
      await state;
    }
    diceRooms.start(room.id, 'a', () => 0);
    const updates = clients.map((socket) => once(socket, 'message'));
    clients[0].send(JSON.stringify({ type: 'bid', payload: { quantity: 2, face: 2 } }));
    const views = (await Promise.all(updates)).map(([raw]) => JSON.parse(raw.toString()).payload);
    assert.equal(views[0].yourId, 'a');
    assert.equal(views[1].yourId, 'b');
    assert.equal(views[2].yourId, 'c');
    assert.deepEqual(views[0].yourDice, [1, 1, 1, 1, 1]);
    assert.equal('dice' in views[0].players[1], false);
    assert.equal(views[1].turnPlayerId, 'b');
  } finally {
    const closed = clients.map((socket) => socket.readyState === WebSocket.CLOSED
      ? Promise.resolve() : once(socket, 'close'));
    for (const socket of clients) socket.close();
    await Promise.all(closed);
    await new Promise((resolve) => server.close(resolve));
  }
});
