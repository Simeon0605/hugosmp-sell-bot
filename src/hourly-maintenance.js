// Stündliche Wartung für den Bot:
// 1. Einmal pro Stunde (zufälliger Zeitpunkt) logout + wieder login
//    -> wirkt menschlicher, verhindert "eingeschlafene" Sessions
// 2. Einmal pro Stunde "/home farm" -> Bot bleibt sicher an der Farm
// 3. Direkt nach dem Einloggen einmal "/home farm" (kleine Verzögerung)
const logger = require('./logger');

const HOME_COMMAND = '/home farm';
const HOME_EVERY_MS = 60 * 60 * 1000;        // 1 Stunde
const RELOG_MIN_MS = 50 * 60 * 1000;         // frühestens nach 50 Min
const RELOG_MAX_MS = 70 * 60 * 1000;         // spätestens nach 70 Min
const RECONNECT_AFTER_RELOG_MS = 5000;       // Pause zwischen Logout und Login
const HOME_AFTER_SPAWN_DELAY_MS = 8000;      // nach Spawn kurz warten, dann /home farm

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class HourlyMaintenance {
  constructor(manager, sellMacro) {
    this.manager = manager;
    this.sellMacro = sellMacro || null;
    this.homeTimer = null;
    this.relogTimer = null;
    this.relogging = false;
    manager.on('spawn', () => this.onSpawn());
  }

  start() {
    if (this.homeTimer) return;
    // /home farm: jede Stunde (leicht zufällig gestreut)
    const homeDelay = HOME_EVERY_MS + Math.floor(Math.random() * 5 * 60 * 1000);
    this.homeTimer = setInterval(() => this.sendHome(), homeDelay);
    this.scheduleRelog();
    logger.log('Stündliche Wartung aktiv: /home farm jede Stunde + zufälliger Relog.');
  }

  onSpawn() {
    // Nach dem Einloggen sicherstellen, dass der Bot an der Farm steht
    setTimeout(() => {
      if (!this.manager.connected) return;
      try {
        this.manager.sendCommand(HOME_COMMAND);
        logger.log(`Nach dem Einloggen: ${HOME_COMMAND} gesendet.`);
      } catch (e) { /* Bot evtl. schon wieder offline */ }
    }, HOME_AFTER_SPAWN_DELAY_MS);
  }

  sendHome() {
    if (!this.manager.connected || this.relogging) return;
    try {
      this.manager.sendCommand(HOME_COMMAND);
      logger.log(`Stündlich: ${HOME_COMMAND} gesendet.`);
    } catch (e) {
      logger.log(`Konnte ${HOME_COMMAND} nicht senden: ${e.message}`);
    }
  }

  // Nächsten Relog zufällig in der Zukunft planen (ca. alle Stunde)
  scheduleRelog() {
    if (this.relogTimer) clearTimeout(this.relogTimer);
    const delay = RELOG_MIN_MS + Math.floor(Math.random() * (RELOG_MAX_MS - RELOG_MIN_MS));
    const min = Math.round(delay / 60000);
    logger.log(`Nächster Relog in ca. ${min} Minuten (zufällig).`);
    this.relogTimer = setTimeout(async () => {
      this.relogTimer = null;
      await this.doRelog();
      this.scheduleRelog(); // danach wieder neu planen
    }, delay);
  }

  async doRelog() {
    if (this.relogging) return;
    if (!this.manager.connected) {
      // Bot ist eh offline (Auto-Reconnect läuft) -> nichts zu tun
      return;
    }
    this.relogging = true;
    try {
      // Sell-Macro darf nicht mitten im Verkauf unterbrochen werden
      if (this.sellMacro && this.sellMacro.selling) {
        logger.log('Relog verschoben - Sell-Macro verkauft gerade noch.');
        await sleep(15000);
        if (this.sellMacro.selling) await sleep(15000);
      }
      if (!this.manager.connected) return;

      logger.log('Stündlicher Relog startet: Bot loggt sich aus und wieder ein ...');
      this.manager.disconnect();
      await sleep(RECONNECT_AFTER_RELOG_MS);
      if (this.manager.manualStop) {
        // User hat in der Zwischenzeit "Trennen" gedrückt -> respektieren
        logger.log('Relog abgebrochen - Bot wurde manuell getrennt.');
        return;
      }
      this.manager.connect();
      logger.log('Relog: Verbindung wird wieder aufgebaut ...');
    } catch (e) {
      logger.log(`Relog fehlgeschlagen: ${e.message}`);
    } finally {
      this.relogging = false;
    }
  }

  stop() {
    if (this.homeTimer) { clearInterval(this.homeTimer); this.homeTimer = null; }
    if (this.relogTimer) { clearTimeout(this.relogTimer); this.relogTimer = null; }
  }
}

module.exports = HourlyMaintenance;
