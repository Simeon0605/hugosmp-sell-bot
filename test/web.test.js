// API-Tests: Login + Rate-Limit, Auth, neue Endpoints, entfernte Endpoints.
const { test } = require('node:test');
const assert = require('node:assert');
const { createWeb } = require('../src/web');

const PASSWORD = 'testpw123';

function makeStubs() {
  return {
    manager: {
      status: { connected: true, username: 'testbot' },
      connected: true,
      sendCommand: (c) => c,
      sendChat: () => {},
      connect: () => {},
      disconnect: () => {},
      reconnectNow: () => {},
      relogin: () => {}
    },
    sellMacro: {
      sell: { enabled: true, command: '/sell' },
      selling: false,
      setEnabled: () => {},
      setConfig: () => {},
      sellOnce: async () => true
    },
    payroll: {
      getRuntime: () => ({ enabled: true, unconfirmed: [], transactions: [] }),
      payout: async () => ({ ok: true }),
      resolveTransaction: (id, resolution) => ({ ok: true, id, resolution }),
      setPayroll: () => {}
    },
    statsTracker: { getHistory: () => ({ range: { from: 1, to: 2, ms: 1 }, points: [] }) },
    monitor: { sample: () => ({ rssMb: 123.4, cpuPct: 7 }) },
    config: { web: { password: PASSWORD } }
  };
}

async function startServer(stubs) {
  const app = createWeb(stubs.manager, stubs.sellMacro, stubs.config,
    stubs.payroll, stubs.statsTracker, stubs.monitor);
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function login(base, pw = PASSWORD) {
  const r = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: pw })
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

test('login: falsches Passwort 401, richtiges 200 + Token', async () => {
  const s = makeStubs();
  const { server, base } = await startServer(s);
  try {
    const bad = await login(base, 'falsch');
    assert.equal(bad.status, 401);
    const good = await login(base);
    assert.equal(good.status, 200);
    assert.ok(good.body.token && good.body.token.length >= 32);
  } finally { server.close(); }
});

test('rate limit: nach 10 Fehlversuchen folgt 429', async () => {
  const s = makeStubs();
  const { server, base } = await startServer(s);
  try {
    for (let i = 0; i < 10; i++) {
      const r = await login(base, 'falsch');
      assert.equal(r.status, 401, `Versuch ${i + 1} muss 401 sein`);
    }
    const elf = await login(base, 'falsch');
    assert.equal(elf.status, 429, 'elfter Versuch muss blockiert sein');
  } finally { server.close(); }
});

test('auth: ohne Token 401, mit Token 200 + monitor-Daten', async () => {
  const s = makeStubs();
  const { server, base } = await startServer(s);
  try {
    const noauth = await fetch(`${base}/api/status`);
    assert.equal(noauth.status, 401);

    const { body } = await login(base);
    const ok = await fetch(`${base}/api/status`, { headers: { 'x-auth': body.token } });
    assert.equal(ok.status, 200);
    const data = await ok.json();
    assert.equal(data.bot.connected, true);
    assert.equal(data.monitor.rssMb, 123.4);
    assert.equal('chat' in data, false, 'Live-Chat-Payload muss entfernt sein');
    assert.ok(Array.isArray(data.logs));
  } finally { server.close(); }
});

test('kaputter Token -> 401', async () => {
  const s = makeStubs();
  const { server, base } = await startServer(s);
  try {
    const r = await fetch(`${base}/api/status`, { headers: { 'x-auth': 'muell' } });
    assert.equal(r.status, 401);
  } finally { server.close(); }
});

test('stats/history: liefert die Daten des Trackers', async () => {
  const s = makeStubs();
  const { server, base } = await startServer(s);
  try {
    const { body } = await login(base);
    const r = await fetch(`${base}/api/stats/history?range=6h`, { headers: { 'x-auth': body.token } });
    assert.equal(r.status, 200);
    const data = await r.json();
    assert.ok(data.points);
  } finally { server.close(); }
});

test('payroll/resolve: validiert id + resolution', async () => {
  const s = makeStubs();
  const { server, base } = await startServer(s);
  try {
    const { body } = await login(base);
    const h = { 'x-auth': body.token, 'Content-Type': 'application/json' };
    const bad = await fetch(`${base}/api/payroll/resolve`, {
      method: 'POST', headers: h, body: JSON.stringify({ id: 'x' })
    });
    assert.equal(bad.status, 400);
    const good = await fetch(`${base}/api/payroll/resolve`, {
      method: 'POST', headers: h, body: JSON.stringify({ id: 'x', resolution: 'paid' })
    });
    assert.equal(good.status, 200);
  } finally { server.close(); }
});

test('keyboard-Endpoints sind entfernt (404)', async () => {
  const s = makeStubs();
  const { server, base } = await startServer(s);
  try {
    const { body } = await login(base);
    const h = { 'x-auth': body.token, 'Content-Type': 'application/json' };
    const r1 = await fetch(`${base}/api/keyboard/control`, { method: 'POST', headers: h, body: '{}' });
    assert.equal(r1.status, 404);
    const r2 = await fetch(`${base}/api/keyboard/key`, { method: 'POST', headers: h, body: '{}' });
    assert.equal(r2.status, 404);
  } finally { server.close(); }
});

test('sell/now: offline -> 400', async () => {
  const s = makeStubs();
  s.manager.connected = false;
  const { server, base } = await startServer(s);
  try {
    const { body } = await login(base);
    const r = await fetch(`${base}/api/sell/now`, {
      method: 'POST', headers: { 'x-auth': body.token }
    });
    assert.equal(r.status, 400);
  } finally { server.close(); }
});

test('command: zu lang -> 400, leer -> 400', async () => {
  const s = makeStubs();
  const { server, base } = await startServer(s);
  try {
    const { body } = await login(base);
    const h = { 'x-auth': body.token, 'Content-Type': 'application/json' };
    const long = 'x'.repeat(257);
    const r1 = await fetch(`${base}/api/command`, { method: 'POST', headers: h, body: JSON.stringify({ command: long }) });
    assert.equal(r1.status, 400);
    const r2 = await fetch(`${base}/api/command`, { method: 'POST', headers: h, body: JSON.stringify({ command: '  ' }) });
    assert.equal(r2.status, 400);
  } finally { server.close(); }
});
