// Payroll: teilt den Gewinn (seit der letzten Auszahlung) automatisch
// unter eingetragenen Spielern auf und zahlt per /pay aus.
// Gewinn = aktueller Kontostand - Kontostand bei der letzten Auszahlung.
// Der Kontostand wird aus der Sidebar gelesen ("Geld 1,70M" -> bot.getBalance()).
const logger = require('./logger');

const TICK_MS = 30000;   // prüft alle 30 Sekunden, ob die Uhrzeit erreicht ist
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

class Payroll {
  constructor(manager, store) {
    this.manager = manager;
    this.store = store;
    this.timer = null;
    this.paying = false;
    this.lastResult = null;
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

  start() {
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
      this.payout('automatik').catch(e => logger.log(`[Payroll] Fehler: ${e.message}`));
    } catch (e) {
      logger.log(`[Payroll] Tick-Fehler: ${e.message}`);
    }
  }

  // Eine Auszahlung durchführen (automatik oder manuell)
  async payout(trigger) {
    if (this.paying) return { error: 'Eine Auszahlung laeuft schon.' };
    if (!this.manager.connected) return { error: 'Bot ist nicht online.' };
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
        return { ok: true, message: `Startpunkt gemerkt: ${fmt(balance)} Coins.` };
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

      logger.log(`[Payroll] Auszahlung (${trigger}): Stand ${fmt(balance)}, Gewinn ${fmt(profit)} auf ${players.length} Spieler verteilen.`);

      const results = [];
      let total = 0;
      for (const pl of players) {
        const share = Number(pl.share) || 0;
        const amount = Math.floor(profit * share / 100);
        if (amount < 1) {
          results.push({ name: pl.name, amount: 0, note: 'Anteil zu klein (unter 1 Coin)' });
          continue;
        }
        try {
          this.manager.sendCommand(`/pay ${pl.name} ${amount}`);
          results.push({ name: pl.name, amount });
          total += amount;
          logger.log(`[Payroll] Gesendet: /pay ${pl.name} ${fmt(amount)}`);
        } catch (e) {
          results.push({ name: pl.name, amount: 0, note: e.message });
        }
        await sleep(1000);
      }

      // Nach den Zahlungen den neuen Kontostand als Referenz merken
      await sleep(4000);
      const newBalance = this.manager.getBalance();
      this.setPayroll({
        balanceAtLastPay: newBalance !== null ? newBalance : balance,
        lastPaidAt: Date.now(),
        lastPaidDay: todayStr()
      });
      this.lastResult = { at: Date.now(), trigger, profit, results, total };

      logger.log(`[Payroll] Fertig. ${fmt(total)} von ${fmt(profit)} verteilt.`);
      return { ok: true, profit, total, results };
    } finally {
      this.paying = false;
    }
  }

  // Anzeige-Daten für die Web-UI
  getRuntime() {
    const p = this.payroll;
    const balance = this.manager.getBalance();
    const profit = (balance !== null && p.balanceAtLastPay !== null && p.balanceAtLastPay !== undefined)
      ? balance - p.balanceAtLastPay
      : null;
    const players = (p.players || []).map(pl => ({
      ...pl,
      amount: (profit !== null && profit > 0) ? Math.floor(profit * (Number(pl.share) || 0) / 100) : 0
    }));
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
      lastResult: this.lastResult
    };
  }
}

module.exports = Payroll;
