import test from 'node:test';
import assert from 'node:assert/strict';
import { app } from '../dist/server.js';

test('internal save and chat routes reject requests without the service secret', async () => {
  const save = await app.request('/api/dice/internal/finished', { method: 'POST' });
  const history = await app.request('/api/chat/internal/history');
  const chat = await app.request('/api/chat/internal/messages', { method: 'POST' });
  assert.equal(save.status, 403);
  assert.equal(history.status, 403);
  assert.equal(chat.status, 403);
});
