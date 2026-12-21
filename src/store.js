// Persistente Einstellungen in state.json (Sell-Macro-Zustand überlebt Neustarts)
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'state.json');

const DEFAULTS = {
  sell: {
    enabled: true,
    command: '/sell',
    intervalSeconds: 10,
    sellWhenFull: false,
    fullThreshold: 30
  },
  stats: {
    sellCount: 0
  },
  payroll: {
    enabled: false,
    players: [], // [{ name, share }] - Anteil in Prozent
    time: '18:00',
    balanceAtLastPay: null,
    lastPaidAt: null,
    lastPaidDay: null,
    // Ledger der Auszahlungen (Bestätigung + Verlauf):
    // [{ id, ts, trigger, balanceBefore, balanceAfter, profit, expectedTotal,
    //    players: [{ name, amount, sent, note }], status, note, delta }]
    transactions: []
  }
};

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    const sell = { ...DEFAULTS.sell, ...(raw.sell || {}) };
    // Migration vom alten Minuten-Format auf den neuen Sekunden-Ablauf
    // (/sell -> ganzes Inventar ins Fenster -> Escape), Standard: alle 10 Sekunden
    if (raw.sell && !('intervalSeconds' in raw.sell)) {
      sell.intervalSeconds = DEFAULTS.sell.intervalSeconds;
      sell.command = DEFAULTS.sell.command;
      sell.sellWhenFull = DEFAULTS.sell.sellWhenFull;
    }
    return {
      sell,
      stats: { ...DEFAULTS.stats, ...(raw.stats || {}) },
      payroll: { ...DEFAULTS.payroll, ...(raw.payroll || {}) }
    };
  } catch (e) {
    return JSON.parse(JSON.stringify(DEFAULTS));
  }
}

function save(state) {
  // Atomar schreiben: erst Temp-Datei, dann umbenennen.
  // Verhindert kaputte state.json, falls der Prozess mitten im Schreiben stoppt.
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, FILE);
}

module.exports = { load, save };
