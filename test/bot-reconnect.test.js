// Tests für Reconnect-/Cleanup-Logik und die Entfernung der
// unnötigen Features - mit gefakedem mineflayer (keine echte Verbindung).
const { test } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');

// mineflayer durch einen Fake ersetzen, BEVOR bot.js es lädt
class FakeBot extends EventEmitter {
  constructor(opts) {
    super();
    this.username = opts.username;
    this.quitCalls = 0;
    // Minimale mineflayer-Oberfläche, die der status-Getter braucht
    this.inventory = { items: () => [] };
    this.scoreboards = {};
    this.currentWindow = null;
    this.entity = null;
    this.players = {};
    this.health = 20;
    this.food = 20;
  }
  quit() {
    this.quitCalls++;
    this.emit('end', 'quit');
  }
  respawn() {}
}
const fakeBots = [];
const mfPath = require.resolve('mineflayer');
require.cache[mfPath] = {
  id: mfPath,
  filename: mfPath,
  loaded: true,
  exports: {
    createBot: (opts) => {
      const b = new FakeBot(opts);
      fakeBots.push(b);
      return b;
    }
  }
};

const BotManager = require('../src/bot');

function makeManager() {
  return new BotManager({
    server: { host: 'example.org', port: 25565, version: '1.21.11' },
    account: { username: 'Testbot', auth: 'microsoft' }
  });
}

function cleanup(m) {
  if (m.reconnectTimer) { clearTimeout(m.reconnectTimer); m.reconnectTimer = null; }
}

test('connect() erzeugt genau einen Bot und setzt connecting', () => {
  const m = makeManager();
  m.connect();
  assert.equal(m.connecting, true);
  assert.equal(m.connected, false);
  assert.equal(fakeBots.length, 1);
  cleanup(m);
});

test('connect() legt KEINE zweite Instanz an, solange eine läuft', () => {
  const before = fakeBots.length;
  const m = makeManager();
  m.connect();
  m.connect();
  m.connecting = true;
  m.connect();
  assert.equal(fakeBots.length, before + 1);
  cleanup(m);
});

test('spawn -> connected; end -> Bot sofort entsorgt (Leak-Fix)', () => {
  const m = makeManager();
  m.connect();
  const bot = m.bot;
  bot.emit('spawn');
  assert.equal(m.connected, true);
  assert.equal(m.connecting, false);
  assert.equal(bot.listenerCount('end'), 1);

  bot.emit('end', 'test-kick');
  assert.equal(m.connected, false);
  assert.equal(m.bot, null, 'Referenz muss sofort freigegeben werden');
  assert.equal(bot.listenerCount('end'), 0, 'alle Listener müssen entfernt sein');
  assert.ok(bot.quitCalls >= 1);
  cleanup(m); // der end-Handler hat einen Reconnect-Timer geplant
});

test('Disconnect ohne Verbindung (Fehler) plant Reconnect und löst connecting', () => {
  const m = makeManager();
  m.connect();
  const bot = m.bot;
  bot.emit('error', new Error('ECONNREFUSED'));
  assert.equal(m.connecting, false);
  assert.ok(m.reconnectTimer, 'Reconnect muss geplant sein');
  cleanup(m);
});

test('manualStop: disconnect() verhindert Auto-Reconnect', () => {
  const m = makeManager();
  m.connect();
  m.bot.emit('spawn');
  m.disconnect();
  assert.equal(m.manualStop, true);
  assert.equal(m.reconnectTimer, null);
  assert.equal(m.bot, null);
  assert.equal(m.connected, false);
  cleanup(m);
});

test('scheduleReconnect: Backoff wächst, Cap bei 60s, kein Doppelt-Planen', () => {
  const m = makeManager();
  m.scheduleReconnect();
  const d1 = m.nextReconnectAt - Date.now();
  assert.ok(d1 > 4000 && d1 <= 5200, `erster Versuch ~5s (war ${d1}ms)`);
  const t1 = m.reconnectTimer;
  m.scheduleReconnect(); // darf nichts machen, solange ein Timer läuft
  assert.equal(m.reconnectTimer, t1);
  clearTimeout(t1);
  m.reconnectTimer = null;
  m.reconnectAttempts = 20;
  m.scheduleReconnect();
  const d2 = m.nextReconnectAt - Date.now();
  assert.ok(d2 > 59000 && d2 <= 61000, `Cap bei 60s (war ${d2}ms)`);
  cleanup(m);
});

test('kickBackoffLong: "bereits auf dem Server" -> 60s Backoff beim end', () => {
  const m = makeManager();
  m.connect();
  const bot = m.bot;
  bot.emit('spawn');
  bot.emit('kicked', 'Du bist bereits auf dem Server eingeloggt');
  assert.equal(m.kickBackoffLong, true);
  bot.emit('end', 'kicked');
  const d = m.nextReconnectAt - Date.now();
  assert.ok(d > 59000, `langer Backoff erwartet (war ${d}ms)`);
  cleanup(m);
});

test('entfernte Features sind wirklich weg (Keyboard, Live-Chat, Debug-Felder)', () => {
  const m = makeManager();
  assert.equal(typeof m.setControl, 'undefined');
  assert.equal(typeof m.pressKey, 'undefined');
  assert.equal(typeof m.getChat, 'undefined');
  assert.equal(m.chatLog, undefined);
  const st = m.status;
  assert.equal('lastBossBar' in st, false);
  assert.equal('tabHeader' in st, false);
  assert.equal('lastActionBar' in st, false);
  assert.equal('chat' in st, false);
});

test('status: essenzielle Felder bleiben erhalten', () => {
  const m = makeManager();
  m.connect();
  m.bot.emit('spawn');
  const st = m.status;
  for (const key of ['connected', 'username', 'host', 'port', 'version', 'auth',
    'ping', 'health', 'food', 'position', 'uptimeSec', 'sellCount', 'lastSellAt',
    'lastKickReason', 'reconnectAttempts', 'needsLogin', 'loginCode',
    'sidebar', 'balance', 'window', 'inventory']) {
    assert.ok(key in st, `Feld "${key}" fehlt im Status`);
  }
  cleanup(m);
});
