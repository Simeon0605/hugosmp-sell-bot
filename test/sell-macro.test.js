// Tests für das Sell-Macro: Button-Erkennung (kein Blind-Klick!),
// ehrliche Zählung, Abbruch bei Disconnect.
const { test } = require('node:test');
const assert = require('node:assert');

// Store stubben, BEVOR sell-macro.js ihn benutzt (gleiche Modul-Instanz,
// Export-Properties werden überschrieben - die echte state.json bleibt weg).
const store = require('../src/store');
let fakeState;
store.load = () => JSON.parse(JSON.stringify(fakeState));
store.save = (s) => { fakeState = JSON.parse(JSON.stringify(s)); };

const SellMacro = require('../src/sell-macro');

function resetState() {
  fakeState = {
    sell: { enabled: true, command: '/sell', intervalSeconds: 5, sellWhenFull: false, fullThreshold: 30 },
    stats: { sellCount: 0 },
    payroll: { transactions: [] }
  };
}

function makeManager(connected = true) {
  return { connected, bot: null, sellCount: 0, lastSellAt: null, on: () => {} };
}

// Fenster-Stub: 46 Slots (10 Top-Slots 0-9, 36 Spieler-Slots 10-45)
function makeWindow(topItems = {}, playerItems = {}) {
  const slots = new Array(46).fill(null);
  for (const [i, item] of Object.entries(topItems)) slots[Number(i)] = item;
  for (const [i, item] of Object.entries(playerItems)) slots[Number(i)] = item;
  return { slots };
}

function makeBot(win, manager, opts = {}) {
  const bot = {
    currentWindow: null,
    chatCalls: [],
    clickCalls: [],
    async clickWindow(slot, button, mode) {
      bot.clickCalls.push({ slot, mode });
      if (opts.throwOnClick) throw new Error('Klick abgelehnt');
      if (mode === 1 && win.slots[slot]) win.slots[slot] = null; // Shift-Klick entfernt
    },
    closeWindow() { bot.currentWindow = null; },
    chat(msg) {
      bot.chatCalls.push(msg);
      if (opts.noWindow) return;
      bot.currentWindow = win;
      if (opts.dropOnChat) manager.connected = false; // Disconnect direkt nach dem Befehl
    }
  };
  return bot;
}

test('findSellButton: erkennt Button über Item-ID', () => {
  resetState();
  const sm = new SellMacro(makeManager());
  const win = makeWindow({ 3: { name: 'minecraft:chest' }, 7: { name: 'minecraft:lime_stained_glass_pane' } });
  assert.equal(sm.findSellButton(win, 10), 7);
});

test('findSellButton: erkennt Button über Anzeigename', () => {
  resetState();
  const sm = new SellMacro(makeManager());
  const win = makeWindow({ 2: { name: 'minecraft:stone', displayName: '✔ Bestätigen' } });
  assert.equal(sm.findSellButton(win, 10), 2);
});

test('findSellButton: KEIN Blind-Klick mehr -> null ohne Treffer', () => {
  resetState();
  const sm = new SellMacro(makeManager());
  const win = makeWindow(
    { 4: { name: 'minecraft:chest' } },           // belegt, aber kein Sell-Button
    { 40: { name: 'minecraft:dirt', count: 5 } }
  );
  assert.equal(sm.findSellButton(win, 10), null);
});

test('verkauf erfolgreich: Button erkannt -> sellCount +1, persistiert', async () => {
  resetState();
  const manager = makeManager();
  const sm = new SellMacro(manager);
  const win = makeWindow(
    { 5: { name: 'minecraft:lime_stained_glass_pane' } },
    { 40: { name: 'minecraft:oak_log', count: 20 }, 41: { name: 'minecraft:stone', count: 30 } }
  );
  manager.bot = makeBot(win, manager);
  const ok = await sm.sellOnce('test');
  assert.equal(ok, true);
  assert.equal(manager.sellCount, 1);
  assert.ok(manager.lastSellAt, 'lastSellAt muss gesetzt sein');
  assert.equal(fakeState.stats.sellCount, 1, ' muss in den State persistiert sein');
  assert.deepEqual(manager.bot.chatCalls, ['/sell']);
  // Sell-Button wurde mit LINKSKLICK (mode 0) geklickt
  assert.ok(manager.bot.clickCalls.some((c) => c.slot === 5 && c.mode === 0));
});

test('verkauf fehlgeschlagen (kein Button): sellCount bleibt 0, Fehler geloggt', async () => {
  resetState();
  const manager = makeManager();
  const sm = new SellMacro(manager);
  const win = makeWindow(
    { 4: { name: 'minecraft:chest' } }, // kein Sell-Button-Muster
    { 40: { name: 'minecraft:oak_log', count: 20 } }
  );
  manager.bot = makeBot(win, manager);
  const ok = await sm.sellOnce('test');
  assert.equal(ok, false);
  assert.equal(manager.sellCount, 0, 'Fehlschlag darf NICHT gezählt werden');
  assert.equal(fakeState.stats.sellCount, 0);
  assert.ok(manager.lastSellAt, 'Backoff-Zeitstempel wird trotzdem gesetzt');
});

test('Disconnect während des Verkaufs: zählt NICHT als Verkauf', async () => {
  resetState();
  const manager = makeManager();
  const sm = new SellMacro(manager);
  const win = makeWindow(
    { 5: { name: 'minecraft:lime_stained_glass_pane' } },
    { 40: { name: 'minecraft:oak_log', count: 20 } }
  );
  manager.bot = makeBot(win, manager, { dropOnChat: true });
  const ok = await sm.sellOnce('test');
  assert.equal(ok, false);
  assert.equal(manager.sellCount, 0);
});

test('kein Verkaufsfenster: kein Zähler, Backoff gesetzt', async () => {
  resetState();
  const manager = makeManager();
  const sm = new SellMacro(manager);
  const win = makeWindow({}, { 40: { name: 'minecraft:oak_log', count: 20 } });
  manager.bot = makeBot(win, manager, { noWindow: true });
  const ok = await sm.sellOnce('test');
  assert.equal(ok, false);
  assert.equal(manager.sellCount, 0);
  assert.ok(manager.lastSellAt);
});

test('selling-Guard: parallele Durchläufe werden verhindert', async () => {
  resetState();
  const manager = makeManager();
  const sm = new SellMacro(manager);
  const win = makeWindow(
    { 5: { name: 'minecraft:lime_stained_glass_pane' } },
    { 40: { name: 'minecraft:oak_log', count: 20 } }
  );
  manager.bot = makeBot(win, manager);
  sm.selling = true; // simulierter laufender Verkauf
  const ok = await sm.sellOnce('test');
  assert.equal(ok, false);
  assert.equal(manager.bot.chatCalls.length, 0, 'es darf kein zweiter Befehl gesendet werden');
});

test('findSellButton: Papier unten rechts ist der HugoSMP-Sell-Button', () => {
  resetState();
  const sm = new SellMacro(makeManager());
  assert.equal(sm.findSellButton(makeWindow({ 9: { name: 'paper' } }), 10), 9);
  assert.equal(sm.findSellButton(makeWindow({ 4: { name: 'paper' } }), 10), null);
});
