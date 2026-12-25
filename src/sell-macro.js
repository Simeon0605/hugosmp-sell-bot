// Sell-Macro im HugoSMP-Stil (wie die FWM-Mod):
// 1. Sell-Befehl senden (z.B. "/sell")
// 2. Server öffnet ein Verkaufsfenster (GUI)
// 3. Bot shift-klickt sein GANZES Inventar ins Fenster (letzte 36 Slots)
// 4. Bot klickt den SELL/BESTÄTIGEN-Button im oberen Bereich (LINKSKLICK)
// 5. GUI bleibt offen: weiter füllen + Button klicken, bis das Inventar leer ist
// 6. Erst dann wird das Fenster geschlossen
//
// Wichtig (von der Referenz: Padawan986/Hugo-Auto-Sell-Macro):
// - Spielerbereich = letzte 36 Slots des Fensters (slots.length - 36)
// - 2 Füll-Pässe (damit nichts übrig bleibt)
// - Sell-Button-Erkennung über Name/Lore (bestätig/verkauf/confirm/sell/ja/accept)
//   oder Item-ID (lime/green/emerald/check). Wird kein Button gefunden, wird
//   abgebrochen und der Fehler geloggt - es wird NICHT blind irgendwo geklickt.
// - Sell-Button wird mit LINKSKLICK (mode 0) gedrückt, NICHT mit Escape!
const store = require('./store');
const logger = require('./logger');

const TICK_MS = 500;           // prüft alle 0,5s (schnellere Reaktion)
const CLICK_DELAY_MS = 50;     // Pause zwischen Shift-Klicks (50ms = 20/s, Vanilla-Maximum)
const SELL_WAIT_MS = 400;      // Pause nach dem Sell-Button-Klick
const REFILL_WAIT_MS = 3000;   // GUI bleibt bis zu 3s offen, falls die Farm neue Items liefert
const MAX_CYCLES = 20;         // max. Sell-Button-Klicks pro GUI-Session
const MIN_INTERVAL_SECONDS = 2; // untere Grenze für das Sell-Intervall

// Muster für den Sell-Button
const SELL_ID_PATTERNS = [/lime/i, /green/i, /emerald/i, /check/i];
const SELL_NAME_PATTERNS = [
  /bestätig/i, /bestaetig/i, /verkauf/i, /confirm/i, /\bsell\b/i, /accept/i, /\bja\b/i,
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class SellMacro {
  constructor(manager) {
    this.manager = manager;
    const initial = store.load();
    this.sell = { ...initial.sell };
    manager.sellCount = initial.stats.sellCount || 0;
    this.lastFullSellAt = 0;
    this.selling = false; // schützt vor doppelten Verkäufen
    this.timer = null;
    manager.on('spawn', () => this.onSpawn());
  }

  onSpawn() {
    if (this.sell.enabled) {
      logger.log('[Sell-Macro] ist aktiv - Verkäufe laufen nach dem Verbinden automatisch weiter.');
    }
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), TICK_MS);
    const iv = Math.max(MIN_INTERVAL_SECONDS, Number(this.sell.intervalSeconds) || 10);
    logger.log(`[Sell-Macro] Automatik aktiv - Intervall: ${iv}s, Klick-Tempo: ${CLICK_DELAY_MS}ms/Klick, GUI bleibt bei Nachschub offen.`);
  }

  usedSlots() {
    const bot = this.manager.bot;
    if (!bot || !this.manager.connected) return 0;
    try {
      return bot.inventory.items().length;
    } catch (e) {
      return 0;
    }
  }

  shouldSellNow() {
    const s = this.sell;
    if (!s.enabled || !this.manager.connected) return false;

    const intervalMs = Math.max(MIN_INTERVAL_SECONDS, Number(s.intervalSeconds) || 10) * 1000;
    const since = this.manager.lastSellAt ? Date.now() - this.manager.lastSellAt : Infinity;
    if (since >= intervalMs) return true;

    if (s.sellWhenFull && this.usedSlots() >= Math.max(1, Number(s.fullThreshold) || 30)) {
      // wegen "Inventar voll" höchstens 1x pro Minute verkaufen
      return Date.now() - this.lastFullSellAt >= 60000;
    }
    return false;
  }

  tick() {
    if (this.shouldSellNow()) this.sellOnce('auto');
  }

  // Wartet, bis der Server das Verkaufsfenster öffnet (max. timeoutMs)
  async waitForWindow(bot, timeoutMs = 5000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (bot.currentWindow) return bot.currentWindow;
      await sleep(100);
    }
    return null;
  }

  // Item-Text (Anzeigename + Lore) für die Button-Erkennung
  itemText(item) {
    let display = '';
    let lore = '';
    try { display = String(item.displayName || ''); } catch (e) { display = ''; }
    try { lore = String(item.customLoredName || ''); } catch (e) { lore = ''; }
    return (display + ' ' + lore).toLowerCase();
  }

  isSellButton(item) {
    if (!item) return false;
    const id = String(item.name || '');
    for (const p of SELL_ID_PATTERNS) {
      if (p.test(id)) return true;
    }
    const text = this.itemText(item);
    for (const p of SELL_NAME_PATTERNS) {
      if (p.test(text)) return true;
    }
    return false;
  }

  // Sucht den Sell-Button im TOP-Bereich (0 .. playerStart-1).
  // Von hinten nach vorne (Buttons liegen meist rechts unten).
  // Kein Blind-Fallback mehr: ohne Treffer -> null, sellOnce bricht ab.
  findSellButton(window, playerStart) {
    for (let i = playerStart - 1; i >= 0; i--) {
      const item = window.slots[i];
      if (!item) continue;
      if (this.isSellButton(item)) return i;
    }
    // HugoSMP: der Sell-Button ist Papier unten rechts im Verkaufsfenster.
    // Nur genau dieser Fall - sonst wird weiterhin nicht blind geklickt.
    const corner = window.slots[playerStart - 1];
    if (corner && corner.name === 'paper') return playerStart - 1;
    return null;
  }

  // Anzahl Items im Spielerbereich des Fensters
  countPlayerItems(window, playerStart) {
    let count = 0;
    for (let i = playerStart; i < window.slots.length; i++) {
      if (window.slots[i]) count++;
    }
    return count;
  }

  // Shift-Klick auf alle Spieler-Slots MIT Items (2 Pässe, wie beim Referenz-Macro)
  async fillInventory(bot, window, playerStart) {
    let moved = 0;
    let failed = 0;
    for (let pass = 1; pass <= 2; pass++) {
      for (let src = playerStart; src < window.slots.length; src++) {
        const item = window.slots[src];
        if (!item) continue;
        try {
          await bot.clickWindow(src, 0, 1); // Shift-Linksklick (mode 1) = Stack bewegen
          moved++;
        } catch (e) {
          failed++;
        }
        await sleep(CLICK_DELAY_MS);
      }
    }
    if (failed > 0) {
      logger.log(`[Sell-Macro] ${failed} Shift-Klicks vom Server abgelehnt (übersprungen).`);
    }
    return moved;
  }

  async sellOnce(trigger = 'manuell') {
    if (this.selling) return false;
    const bot = this.manager.bot;
    if (!this.manager.connected || !bot) return false;
    this.selling = true;
    const cmd = String(this.sell.command || '/sell').trim();
    const full = cmd.startsWith('/') ? cmd : `/${cmd}`;
    try {
      logger.log(`[Sell-Macro] ${full} wird gesendet (${trigger}) ...`);
      bot.chat(full);

      // Auf das Verkaufsfenster warten
      const window = await this.waitForWindow(bot, 5000);
      if (!window) {
        logger.log('[Sell-Macro] Kein Verkaufsfenster gekommen (evtl. Cooldown/Anti-Spam) - nächster Versuch später.');
        this.manager.lastSellAt = Date.now(); // Backoff, nicht spammen
        return false;
      }

      const totalSlots = window.slots.length;
      const playerStart = Math.max(0, totalSlots - 36); // letzte 36 Slots = Spielerinventar
      logger.log(`[Sell-Macro] Fenster offen (${totalSlots} Slots, Spielerbereich ab Slot ${playerStart}).`);

      let rounds = 0;    // wie oft der Sell-Button geklickt wurde
      let clicks = 0;    // Shift-Klicks insgesamt
      let disconnected = false;

      let cycles = 0; // zählt nur echte Sell-Button-Klicks
      while (cycles < MAX_CYCLES) {
        if (!this.manager.connected || !this.manager.bot) {
          disconnected = true;
          logger.log('[Sell-Macro] Verbindung verloren - Verkauf abgebrochen (zählt NICHT als Verkauf).');
          break;
        }
        if (bot.currentWindow !== window) {
          logger.log('[Sell-Macro] Fenster wurde vom Server geschlossen - Runde beendet.');
          break;
        }

        if (this.countPlayerItems(window, playerStart) === 0) {
          // FWM-Stil: GUI bleibt kurz offen, falls die Farm neue Items nachliefert.
          // Spart das teure Neu-Oeffnen (/sell + Wartezeit + Intervall-Pause).
          let got = false;
          for (let waited = 0; waited < REFILL_WAIT_MS; waited += 250) {
            if (!this.manager.connected || bot.currentWindow !== window) break;
            await sleep(250);
            if (this.countPlayerItems(window, playerStart) > 0) { got = true; break; }
          }
          if (!got) break; // wirklich leer -> Session fertig
        }

        // Top-Bereich einmalig loggen (hilft beim Debuggen des Buttons)
        if (cycles === 0) {
          const top = [];
          for (let i = 0; i < playerStart; i++) {
            const it = window.slots[i];
            if (it) top.push(`${i}:${it.name}`);
          }
          if (top.length > 0) logger.log('[Sell-Macro] Top-Bereich: ' + top.join(', '));
        }

        // 1) Inventar ins Fenster füllen
        clicks += await this.fillInventory(bot, window, playerStart);

        // 2) Sell-Button suchen
        const sellSlot = this.findSellButton(window, playerStart);
        if (sellSlot === null) {
          logger.log('[Sell-Macro] FEHLER: Kein Sell-Button im Top-Bereich gefunden (unerwarteter GUI-Zustand) - Abbruch, es wird nicht blind geklickt.');
          break;
        }
        const btn = window.slots[sellSlot];
        if (cycles === 0 && btn) {
          logger.log(`[Sell-Macro] Sell-Button erkannt: Slot ${sellSlot} (${btn.name})`);
        }

        // 3) Sell-Button LINKSKLICKEN (mode 0) - NICHT Escape!
        try {
          await bot.clickWindow(sellSlot, 0, 0);
          rounds++;
          cycles++;
        } catch (e) {
          logger.log(`[Sell-Macro] Sell-Button-Klick fehlgeschlagen: ${e.message}`);
          break;
        }

        // 4) kurz warten - GUI bleibt offen, danach erneut füllen (FWM-Stil)
        await sleep(SELL_WAIT_MS);
      }

      logger.log(`[Sell-Macro] Fertig: ${rounds}x Sell-Button geklickt, ${clicks} Shift-Klicks, Rest im Spielerbereich: ${this.countPlayerItems(window, playerStart)}.`);

      await sleep(100);
      try { bot.closeWindow(window); } catch (e) { /* ignorieren */ }
      logger.log('[Sell-Macro] Fenster geschlossen - Verkaufsrunde fertig.');

      // Zeitstempel (Backoff) in jedem Fall setzen - der Zähler aber NUR
      // bei echtem Erfolg: rounds > 0 und Verbindung bis zum Ende intakt.
      // Sonst würde ein Fehlschlag als erfolgter Verkauf buchen.
      this.manager.lastSellAt = Date.now();
      this.lastFullSellAt = Date.now();
      if (rounds > 0 && !disconnected) {
        this.manager.sellCount++;
        this.persist();
        return true;
      }
      logger.log(`[Sell-Macro] FEHLSCHLAG (zählt nicht): ${disconnected ? 'Verbindung während des Verkaufs verloren' : 'Sell-Button nie geklickt (rounds=0)'}.`);
      return false;
    } catch (e) {
      logger.log(`[Sell-Macro] Fehler beim Verkaufen: ${e.message}`);
      return false;
    } finally {
      this.selling = false;
    }
  }

  setEnabled(enabled) {
    this.sell.enabled = !!enabled;
    this.persist();
    logger.log(`[Sell-Macro] ${enabled ? 'AKTIVIERT' : 'DEAKTIVIERT'}.`);
  }

  setConfig(patch) {
    const allowed = ['command', 'intervalSeconds', 'sellWhenFull', 'fullThreshold'];
    for (const k of allowed) {
      if (k in patch) this.sell[k] = patch[k];
    }
    this.persist();
  }

  // Neu speichern: immer frisch aus state.json laden, damit Änderungen von
  // anderen (z.B. Payroll) nicht überschrieben werden.
  persist() {
    const state = store.load();
    state.sell = this.sell;
    state.stats = { ...state.stats, sellCount: this.manager.sellCount };
    store.save(state);
  }
}

module.exports = SellMacro;
