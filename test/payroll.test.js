// Tests für die Payroll-Statemachine: Ledger, Bestätigung, Klärung,
// Crash-Schutz gegen Doppel-Auszahlungen.
const { test } = require('node:test');
const assert = require('node:assert');
const Payroll = require('../src/payroll');

// Fake-Store (State in-memory statt state.json - die Tests dürfen die
// echte Datei nicht anfassen)
function fakeStore(initial) {
  let state = JSON.parse(JSON.stringify(initial));
  return {
    load: () => JSON.parse(JSON.stringify(state)),
    save: (s) => { state = JSON.parse(JSON.stringify(s)); }
  };
}

// Fake-Manager: einstellbarer Kontostand, gesendete Befehle werden aufgezeichnet
function fakeManager({ balance, connected = true }) {
  const sent = [];
  let current = balance;
  return {
    sent,
    connected,
    getBalance: () => current,
    setBalance: (v) => { current = v; },
    sendCommand: (cmd) => { sent.push(cmd); return cmd; }
  };
}

function payrollState(overrides) {
  return {
    sell: {},
    stats: {},
    payroll: {
      enabled: true,
      players: [{ name: 'Spieler1', share: 10 }],
      time: '00:00',
      balanceAtLastPay: 1000000,
      lastPaidAt: null,
      lastPaidDay: null,
      transactions: [],
      ...(overrides || {})
    }
  };
}

function withOpenTx(store, pr) {
  const st = store.load();
  st.payroll.transactions = [{
    id: 'open-1', ts: Date.now(), trigger: 'automatik',
    balanceBefore: 1000000, profit: 200000, expectedTotal: 20000,
    players: [{ name: 'Spieler1', amount: 20000, sent: true }],
    status: 'unconfirmed', note: 'Testfall'
  }];
  store.save(st);
}

test('erster Lauf: nur Baseline setzen, nichts zahlen', async () => {
  const store = fakeStore(payrollState({ balanceAtLastPay: null }));
  const mgr = fakeManager({ balance: 1500000 });
  const pr = new Payroll(mgr, store);
  const r = await pr.payout('manuell');
  assert.equal(r.ok, true);
  assert.match(r.message, /Startpunkt/);
  assert.equal(store.load().payroll.balanceAtLastPay, 1500000);
  assert.equal(mgr.sent.length, 0);
});

test('kein Gewinn: Baseline aktualisieren, nichts zahlen', async () => {
  const store = fakeStore(payrollState({ balanceAtLastPay: 2000000 }));
  const mgr = fakeManager({ balance: 1500000 });
  const pr = new Payroll(mgr, store);
  const r = await pr.payout('manuell');
  assert.equal(r.ok, true);
  assert.equal(r.profit, 0);
  assert.equal(store.load().payroll.balanceAtLastPay, 1500000);
  assert.equal(mgr.sent.length, 0);
});

test('Auszahlung bestätigt: Delta passt, Baseline wandert', async () => {
  // Gewinn = 1.200.000 - 1.000.000 = 200.000; Spieler1 10 % -> 20.000
  const store = fakeStore(payrollState());
  const mgr = fakeManager({ balance: 1200000 });
  const pr = new Payroll(mgr, store);
  const p = pr.payout('manuell');
  // Server bucht ab, bevor die Bestätigungliest (sendet bei ~0s, prüft bei ~5s)
  await new Promise((r) => setTimeout(r, 1500));
  mgr.setBalance(1180000); // Delta 20.000 = erwartet -> bestätigt
  const r = await p;
  assert.equal(r.ok, true);
  assert.equal(r.total, 20000);
  // Betrag wird als Kurz-Format gesendet (HugoSMP versteht "20k" = 20.000)
  assert.deepEqual(mgr.sent, ['/pay Spieler1 20k']);
  const st = store.load().payroll;
  assert.equal(st.balanceAtLastPay, 1180000);
  assert.equal(st.transactions[0].status, 'confirmed');
  assert.ok(st.lastPaidDay, 'lastPaidDay muss gesetzt sein');
});

test('Beträge werden als Kurz-Format gesendet (z.B. 3.3m / 661.72k)', async () => {
  // Gewinn = 7.617.280 - 1.000.000 = 6.617.280
  // Spieler1 50 % -> 3.308.640 -> auf "3.3m" (3.300.000) gerundet
  // Spieler2 10 % ->   661.728 -> auf "661.72k" (661.720) gerundet
  const store = fakeStore(payrollState({
    players: [{ name: 'Spieler1', share: 50 }, { name: 'Spieler2', share: 10 }]
  }));
  const mgr = fakeManager({ balance: 7617280 });
  const pr = new Payroll(mgr, store);
  const p = pr.payout('manuell');
  await new Promise((r) => setTimeout(r, 1500));
  mgr.setBalance(7617280 - 3961720); // Delta = 3.300.000 + 661.720 -> bestätigt
  const r = await p;
  assert.equal(r.ok, true);
  assert.equal(r.total, 3961720);
  assert.deepEqual(mgr.sent, ['/pay Spieler1 3.3m', '/pay Spieler2 661.72k']);
});

test('Auszahlung unbestätigt: Delta passt nicht -> Baseline bleibt, gesperrt', async () => {
  const store = fakeStore(payrollState());
  const mgr = fakeManager({ balance: 1200000 });
  const pr = new Payroll(mgr, store);
  const p = pr.payout('manuell');
  await new Promise((r) => setTimeout(r, 1500));
  mgr.setBalance(1000000); // Delta 200.000 != 20.000 -> unbestätigt
  const r = await p;
  assert.equal(r.ok, false);
  assert.equal(r.unconfirmed, true);
  const st = store.load().payroll;
  assert.equal(st.balanceAtLastPay, 1000000, 'Baseline darf NICHT wandern');
  assert.equal(st.transactions[0].status, 'unconfirmed');
  assert.equal(st.lastPaidDay, null);
  // Zweite Auszahlung muss jetzt blockiert sein (kein Doppel- payout)
  const r2 = await pr.payout('manuell');
  assert.ok(r2.error && /Unbestätigt/i.test(r2.error));
});

test('Sendfehler -> unbestätigt, auch wenn der Delta passen würde', async () => {
  const store = fakeStore(payrollState());
  const mgr = fakeManager({ balance: 1200000 });
  mgr.sendCommand = () => { throw new Error('Bot ist nicht online'); };
  const pr = new Payroll(mgr, store);
  const p = pr.payout('manuell');
  await new Promise((r) => setTimeout(r, 1500));
  mgr.setBalance(1180000);
  const r = await p;
  assert.equal(r.ok, false);
  assert.equal(r.unconfirmed, true);
  const tx = store.load().payroll.transactions[0];
  assert.equal(tx.players[0].sent, false);
  assert.match(tx.note, /Sendefehler: 1/);
});

test('Crash-Simulation: offene "pending"-Transaktion blockiert die Auszahlung', async () => {
  const store = fakeStore(payrollState());
  const st = store.load();
  // Simuliert: Prozess zwischen dem Senden und der Bestätigung abgestürzt
  st.payroll.transactions = [{
    id: 'crash-1', ts: Date.now(), trigger: 'automatik',
    balanceBefore: 1000000, profit: 200000, expectedTotal: 20000,
    players: [{ name: 'Spieler1', amount: 20000, sent: true }],
    status: 'pending'
  }];
  store.save(st);
  const mgr = fakeManager({ balance: 1200000 });
  const pr = new Payroll(mgr, store);
  const r = await pr.payout('manuell');
  assert.ok(r.error && /Unbestätigt/i.test(r.error));
  assert.equal(mgr.sent.length, 0, 'es darf nichts gesendet werden');
});

test('Klärung "paid": Baseline = aktueller Stand, für heute erledigt', () => {
  const store = fakeStore(payrollState());
  const st = store.load();
  st.payroll.transactions = [{
    id: 't1', ts: 1, status: 'unconfirmed',
    balanceBefore: 1000000, expectedTotal: 50000, players: []
  }];
  store.save(st);
  const mgr = fakeManager({ balance: 950000 });
  const pr = new Payroll(mgr, store);
  const r = pr.resolveTransaction('t1', 'paid');
  assert.equal(r.ok, true);
  const st2 = store.load().payroll;
  assert.equal(st2.transactions[0].status, 'resolved_paid');
  assert.equal(st2.balanceAtLastPay, 950000);
  assert.ok(st2.lastPaidDay);
});

test('Klärung "failed": Baseline unverändert, Blockierung aufgehoben', () => {
  const store = fakeStore(payrollState());
  const st = store.load();
  st.payroll.transactions = [{
    id: 't1', ts: 1, status: 'unconfirmed',
    balanceBefore: 1000000, expectedTotal: 50000, players: []
  }];
  store.save(st);
  const mgr = fakeManager({ balance: 1000000 });
  const pr = new Payroll(mgr, store);
  const r = pr.resolveTransaction('t1', 'failed');
  assert.equal(r.ok, true);
  const st2 = store.load().payroll;
  assert.equal(st2.transactions[0].status, 'resolved_failed');
  assert.equal(st2.balanceAtLastPay, 1000000);
  assert.equal(st2.lastPaidDay, null);
  assert.equal(pr.openTransactions().length, 0);
});

test('Klärung unbekannter Transaktion -> Fehler', () => {
  const store = fakeStore(payrollState());
  const pr = new Payroll(fakeManager({ balance: 1 }), store);
  const r = pr.resolveTransaction('gibt-es-nicht', 'paid');
  assert.ok(r.error && /nicht gefunden/i.test(r.error));
});

test('getRuntime: unconfirmed-Liste + Verlauf (neueste zuerst)', () => {
  const store = fakeStore(payrollState());
  const st = store.load();
  st.payroll.transactions = [
    { id: 't1', ts: 1000, expectedTotal: 100, players: [], status: 'confirmed' },
    { id: 't2', ts: 2000, expectedTotal: 200, players: [{ name: 'A', amount: 200 }], status: 'unconfirmed' }
  ];
  store.save(st);
  const pr = new Payroll(fakeManager({ balance: 1200000 }), store);
  const rt = pr.getRuntime();
  assert.equal(rt.unconfirmed.length, 1);
  assert.equal(rt.unconfirmed[0].id, 't2');
  assert.equal(rt.transactions[0].id, 't2');
  assert.equal(rt.transactions[1].id, 't1');
});
