import test from 'node:test';
import assert from 'node:assert/strict';
import { startServer, stopServer } from '../server/index.js';

test('HTTP server serves health, network info, and PWA shell assets cleanly', async () => {
  const { port } = await startServer(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;

  try {
    const healthRes = await fetch(`${base}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(typeof health.serverTime, 'number');

    const netRes = await fetch(`${base}/api/network`);
    assert.equal(netRes.status, 200);
    const net = await netRes.json();
    assert.equal(net.port, port);

    const missingRoom = await fetch(`${base}/api/room/NOPE99`);
    assert.equal(missingRoom.status, 404);

    for (const asset of ['/', '/styles.css', '/manifest.json', '/sw.js', '/js/app.js', '/js/sync-player.js']) {
      const res = await fetch(`${base}${asset}`);
      assert.equal(res.status, 200, `Expected 200 for ${asset}`);
    }
  } finally {
    await stopServer();
  }
});
