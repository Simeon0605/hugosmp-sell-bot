// Payroll: teilt den Gewinn (seit der letzten Auszahlung) automatisch
// unter eingetragenen Spielern auf und zahlt per /pay aus.
// Gewinn = aktueller Kontostand - Kontostand bei der letzten Auszahlung.
// Der Kontostand wird aus der Sidebar gelesen ("Geld 1,70M" -> bot.getBalance()).
//
// Absicherung durch Transaktions-Ledger (state.json -> payroll.transactions):
// - Vor dem Senden wird die Zahlung als "pending" persistent gespeichert
//   (überlebt einen Crash mitten im Lauf).
// - Nach dem Senden wird der Kontostand-Delta gegen die Erwartung geprüft.
//   Nur wenn alles gesendet wurde und der Delta zur Erwartung passt, gilt
//   die Zahlung als "confirmed" und die neue Referenz (Baseline) wird gesetzt.
// - Solange "pending"/"unconfirmed"-Zahlungen offen sind, wird NICHT blind
//   erneut ausgezahlt (Schutz vor Doppel-Auszahlung nach Crash/Disconnect).
//   Die Klärung erfolgt manuell im Dashboard (/api/payroll/resolve).
const logger = require('./logger');

const TICK_MS = 30000;          // prüft alle 30 Sekunden, ob die Uhrzeit erreicht ist
const MAX_TX = 50;              // Ledger-Größe (älteste Einträge werden verworfen)
const CONFIRM_WAIT_MS = 8000;   // Wartezeit, bis der Server den Delta zeigt (Sidebar-Ticks abwarten)
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function todayStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function nowHHMM() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmt(n) {
  return new Intl.NumberFormat('de-DE').format(n);
}

// HugoSMP versteht Kurz-Beträge: "2m" = 2.000.000, "250k" = 250.000.
// Der Bot zahlt im Chat z.B. "/pay matheo_o_algo 2m" aus. Der Wert wird
// auf die Genauigkeit der Kürzel ABGERUNDET, damit der gesendete Betrag
// exakt dem im Ledger erwarteten Betrag entspricht (Bestätigungs-Check).
function shortAmount(n) {
  n = Math.floor(Number(n) || 0);
  const trim = (x) => x.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
  if (n >= 1e12) { const v = Math.floor(n / 1e10) * 1e10; return { text: trim(v / 1e12) + 't', value: v }; }
  if (n >= 1e9)  { const v = Math.floor(n / 1e7) * 1e7;  return { text: trim(v / 1e9) + 'b', value: v }; }
  if (n >= 1e6)  { const v = Math.floor(n / 1e4) * 1e4;  return { text: trim(v / 1e6) + 'm', value: v }; }
  if (n >= 1e3)  { const v = Math.floor(n / 10) * 10;    return { text: trim(v / 1e3) + 'k', value: v }; }
  return { text: String(n), value: n };
}

class Payroll {
  constructor(manager, store) {
    this.manager = manager;
    this.store = store;
    this.timer = null;
    this.paying = false;
  }

  // payroll-Einstellungen aus state.json
  get payroll() {
    return this.store.load().payroll || {};
  }

  setPayroll(patch) {
    const state = this.store.load();
    state.payroll = { ...state.payroll, ...patch };
    this.store.save(state);
  }

  transactions() {
    return this.payroll.transactions || [];
  }

  // Offene (= noch nicht geklärte) Zahlungen
  openTransactions() {
    return this.transactions().filter(t => t.status === 'pending' || t.status === 'unconfirmed');
  }

  // Transaktion persistent speichern (anlegen oder aktualisieren)
  saveTx(tx) {
    const state = this.store.load();
    const list = state.payroll.transactions || [];
    const idx = list.findIndex(t => t.id === tx.id);
    if (idx >= 0) list[idx] = tx; else list.push(tx);
    while (list.length > MAX_TX) list.shift();
    state.payroll.transactions = list;
    this.store.save(state);
  }

  start() {
    if (this.timer) return;
    const open = this.openTransactions();
    if (open.length > 0) {
      logger.log(`[Payroll] WARNUNG: ${open.length} unbestätigte Zahlung(en) aus einem früheren Lauf gefunden - automatische Auszahlungen bleiben bis zur manuellen Klärung im Dashboard gesperrt.`);
    }
    this.timer = setInterval(() => this.tick(), TICK_MS);
    logger.log('[Payroll] Automatik aktiv (prueft alle 30 Sekunden die Uhrzeit).');
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // Automatik: um die eingestellte Uhrzeit (z.B. 18:00) einmal pro Tag auszahlen
  tick() {
    try {
      const p = this.payroll;
      if (!p.enabled || this.paying) return;
      if (p.lastPaidDay === todayStr()) return; // heute schon gezahlt
      if (!p.players || p.players.length === 0) return;
      if (nowHHMM() < (p.time || '18:00')) return;
      // Offene Zahlungen blockieren die Automatik (im Dashboard sichtbar)
      if (this.openTransactions().length > 0) return;
      this.payout('automatik').catch(e => logger.log(`[Payroll] Fehler: ${e.message}`));
    } catch (e) {
      logger.log(`[Payroll] Tick-Fehler: ${e.message}`);
    }
  }

  // Eine Auszahlung durchführen (automatik oder manuell)
  async payout(trigger) {
    if (this.paying) return { error: 'Eine Auszahlung laeuft schon.' };
    if (!this.manager.connected) return { error: 'Bot ist nicht online.' };
    const open = this.openTransactions();
    if (open.length > 0) {
      return {
        error: `Unbestätigte Zahlung offen (${open.map(t => t.id).join(', ')}). Bitte im Dashboard klären, bevor erneut ausgezahlt wird - sonst droht eine Doppel-Auszahlung.`
      };
    }
    const p = this.payroll;
    const players = p.players || [];
    if (players.length === 0) return { error: 'Keine Spieler eingetragen.' };

    this.paying = true;
    try {
      const balance = this.manager.getBalance();
      if (balance === null) {
        return { error: 'Kontostand nicht lesbar (Sidebar zeigt kein Geld).' };
      }

      // Erster Start: nur Startpunkt merken, nichts zahlen
      if (p.balanceAtLastPay === null || p.balanceAtLastPay === undefined) {
        this.setPayroll({ balanceAtLastPay: balance });
        logger.log(`[Payroll] Startpunkt gemerkt: ${fmt(balance)} Coins (ab jetzt wird der Gewinn gerechnet).`);
        return {
          ok: true,
          message: `Startpunkt gemerkt: ${fmt(balance)} Coins. Das war der erste Klick - ab der NÄCHSTEN Auszahlung wird der Gewinn seitdem geteilt und wirklich ausgezahlt.`
        };
      }

      const profit = balance - p.balanceAtLastPay;
      if (profit <= 0) {
        this.setPayroll({
          balanceAtLastPay: balance,
          lastPaidAt: Date.now(),
          lastPaidDay: todayStr()
        });
        logger.log(`[Payroll] Kein Gewinn seit der letzten Auszahlung (${fmt(balance)} Coins).`);
        return { ok: true, message: 'Kein Gewinn seit der letzten Auszahlung.', profit: 0 };
      }

      // Zuzahlungs-Beträge pro Spieler berechnen (als Kurz-Betrag, z.B. "2m")
      const entries = [];
      let expectedTotal = 0;
      for (const pl of players) {
        const share = Number(pl.share) || 0;
        const exact = Math.floor(profit * share / 100);
        if (exact < 1) {
          entries.push({ name: pl.name, amount: 0, sent: false, note: 'Anteil zu klein (unter 1 Coin)' });
          continue;
        }
        const s = shortAmount(exact);
        entries.push({ name: pl.name, amount: s.value, text: s.text, sent: false });
        expectedTotal += s.value;
      }

      const paidCount = entries.filter(e => e.amount > 0).length;
      logger.log(`[Payroll] Auszahlung (${trigger}): Stand ${fmt(balance)}, Gewinn ${fmt(profit)}, ${fmt(expectedTotal)} an ${paidCount} Spieler.`);

      // 1) Transaktion VOR dem Senden als "pending" persistieren -
      //    überlebt einen Crash zwischen Senden und Bestätigung.
      const tx = {
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        ts: Date.now(),
        trigger,
        balanceBefore: balance,
        profit,
        expectedTotal,
        players: entries.map(e => ({ name: e.name, amount: e.amount, sent: false })),
        status: 'pending'
      };
      this.saveTx(tx);

      // 2) /pay-Befehle senden (1 Sekunde Abstand)
      let sendFailures = 0;
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        if (e.amount < 1) continue;
        if (!this.manager.connected) {
          e.sent = false;
          e.note = 'Verbindung verloren - Befehl nicht gesendet';
          sendFailures++;
          continue;
        }
        try {
          this.manager.sendCommand(`/pay ${e.name} ${e.text}`);
          e.sent = true;
          tx.players[i].sent = true;
          logger.log(`[Payroll] Gesendet: /pay ${e.name} ${e.text}`);
        } catch (err) {
          e.sent = false;
          e.note = err.message;
          sendFailures++;
          logger.log(`[Payroll] Senden fehlgeschlagen (/pay ${e.name} ${e.text}): ${err.message}`);
        }
        await sleep(1000);
      }
      tx.players = entries;
      this.saveTx(tx); // Sende-Status persistent nachziehen (Crash-Sicherheit)

      // 3) Bestätigung prüfen: ist der Kontostand um ~expectedTotal gesunken?
      await sleep(CONFIRM_WAIT_MS);
      const balanceAfter = this.manager.getBalance();
      if (!this.manager.connected || balanceAfter === null) {
        tx.status = 'unconfirmed';
        tx.balanceAfter = balanceAfter;
        tx.note = !this.manager.connected
          ? 'Verbindung während der Bestätigung verloren'
          : 'Kontostand nach Zahlung nicht lesbar';
        this.saveTx(tx);
        logger.log(`[Payroll] UNBESTÄTIGT (${tx.id}): ${tx.note}. Baseline bleibt unverändert; Auszahlungen bis zur Klärung gesperrt.`);
        return { ok: false, unconfirmed: true, id: tx.id, message: `${tx.note} - im Dashboard klären.` };
      }

      tx.balanceAfter = balanceAfter;
      const delta = balance - balanceAfter; // um wieviel der Kontostand gesunken ist
      // Toleranz: Die Sidebar zeigt gerundete Werte ("1,70M" => ±5k pro Messung)
      const tol = Math.max(6000, Math.round(expectedTotal * 0.10));
      const confirmed = sendFailures === 0 && Math.abs(delta - expectedTotal) <= tol;
      tx.delta = delta;
      tx.status = confirmed ? 'confirmed' : 'unconfirmed';
      if (!confirmed) {
        tx.note = `Delta ${fmt(delta)} weicht von erwartet ${fmt(expectedTotal)} ab (Toleranz ${fmt(tol)}), Sendefehler: ${sendFailures}`;
      }
      this.saveTx(tx);

      if (confirmed) {
        this.setPayroll({
          balanceAtLastPay: balanceAfter,
          lastPaidAt: Date.now(),
          lastPaidDay: todayStr()
        });
        logger.log(`[Payroll] Bestätigt (${tx.id}): Kontostand ${fmt(balance)} -> ${fmt(balanceAfter)} (erwartet ${fmt(expectedTotal)}). Neue Baseline gesetzt.`);
        return { ok: true, profit, total: expectedTotal, id: tx.id, results: tx.players };
      }

      logger.log(`[Payroll] UNBESTÄTIGT (${tx.id}): ${tx.note}. Baseline bleibt unverändert; Auszahlungen bis zur Klärung gesperrt.`);
      return { ok: false, unconfirmed: true, id: tx.id, message: `Zahlung nicht bestätigt: ${tx.note}. Im Dashboard klären.` };
    } finally {
      this.paying = false;
    }
  }

  // Unbestätigte Zahlung manuell klären (Dashboard-Button)
  resolveTransaction(id, resolution) {
    const list = this.transactions();
    const tx = list.find(t => t.id === id);
    if (!tx) return { error: 'Transaktion nicht gefunden.' };
    if (tx.status !== 'pending' && tx.status !== 'unconfirmed') {
      return { error: 'Diese Transaktion ist nicht offen (bereits geklärt).' };
    }
    if (resolution === 'paid') {
      // Server hat (vermutlich) gezahlt: Baseline auf den aktuellen Stand
      // setzen, damit derselbe Gewinn nicht noch einmal ausgezahlt wird.
      tx.status = 'resolved_paid';
      tx.resolvedAt = Date.now();
      this.saveTx(tx);
      const balance = this.manager.getBalance();
      this.setPayroll({
        balanceAtLastPay: balance !== null
          ? balance
          : (tx.balanceBefore !== undefined ? tx.balanceBefore - (tx.expectedTotal || 0) : null),
        lastPaidAt: Date.now(),
        lastPaidDay: todayStr()
      });
      logger.log(`[Payroll] ${id} als "bezahlt" geklärt - Baseline = ${balance !== null ? fmt(balance) : 'Fallback (alter Stand minus Erwartung)'}.`);
      return { ok: true };
    }
    // Server hat (vermutlich) NICHT gezahlt: Baseline bleibt unverändert,
    // ein erneuter Versuch ist möglich (nächster Automatikk-Lauf oder manuell).
    tx.status = 'resolved_failed';
    tx.resolvedAt = Date.now();
    this.saveTx(tx);
    logger.log(`[Payroll] ${id} als "fehlgeschlagen" geklärt - Baseline unverändert, nächsten Auszahlungslauf abwarten oder manuell auslösen.`);
    return { ok: true };
  }

  // Anzeige-Daten für die Web-UI
  getRuntime() {
    const p = this.payroll;
    const balance = this.manager.getBalance();
    const profit = (balance !== null && p.balanceAtLastPay !== null && p.balanceAtLastPay !== undefined)
      ? balance - p.balanceAtLastPay
      : null;
    const players = (p.players || []).map(pl => {
      const exact = (profit !== null && profit > 0) ? Math.floor(profit * (Number(pl.share) || 0) / 100) : 0;
      const s = exact >= 1 ? shortAmount(exact) : { text: String(exact), value: exact };
      return { ...pl, amount: s.value, text: s.text };
    });
    const open = this.openTransactions();
    const txs = this.transactions();
    return {
      enabled: !!p.enabled,
      time: p.time || '18:00',
      players,
      balance,
      balanceAtLastPay: p.balanceAtLastPay ?? null,
      profit,
      lastPaidAt: p.lastPaidAt ?? null,
      lastPaidDay: p.lastPaidDay ?? null,
      today: todayStr(),
      now: nowHHMM(),
      paying: this.paying,
      unconfirmed: open.map(t => ({ id: t.id, ts: t.ts, expectedTotal: t.expectedTotal, players: t.players })),
      transactions: txs.slice(-10).reverse()
    };
  }
}

module.exports = Payroll;
