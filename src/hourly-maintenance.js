// Stündliche Wartung für den Bot:
// 1. Einmal pro Stunde "/home farm" -> Bot bleibt sicher an der Farm
// 2. Direkt nach dem Einloggen einmal "/home farm" (kleine Verzögerung)
//
// Der frühere stündliche Re-Login (alle 50-70 Min) wurde ENTFERNT:
// er war nicht essenziell, erzeugte Microsoft-Auth-Last (Drosselungs-
// risiko) und Crash-Flächen. AFK-Guard + Auto-Reconnect bleiben.
const logger = require('./logger');

const HOME_COMMAND = '/home farm';
const HOME_EVERY_MS = 60 * 60 * 1000;        // 1 Stunde
const HOME_AFTER_SPAWN_DELAY_MS = 8000;      // nach Spawn kurz warten, dann /home farm

class HourlyMaintenance {
  constructor(manager, sellMacro) {
    this.manager = manager;
    this.sellMacro = sellMacro || null;
    this.homeTimer = null;
    manager.on('spawn', () => this.onSpawn());
  }

  start() {
    if (this.homeTimer) return;
    // /home farm: jede Stunde (leicht zufällig gestreut)
    const homeDelay = HOME_EVERY_MS + Math.floor(Math.random() * 5 * 60 * 1000);
    this.homeTimer = setInterval(() => this.sendHome(), homeDelay);
    logger.log('Stündliche Wartung aktiv: /home farm jede Stunde.');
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
    if (!this.manager.connected) return;
    // Sell-Macro darf nicht mitten im Verkauf unterbrochen werden
    if (this.sellMacro && this.sellMacro.selling) {
      logger.log(`Stündlich: ${HOME_COMMAND} verschoben - Sell-Macro verkauft gerade noch.`);
      return;
    }
    try {
      this.manager.sendCommand(HOME_COMMAND);
      logger.log(`Stündlich: ${HOME_COMMAND} gesendet.`);
    } catch (e) {
      logger.log(`Konnte ${HOME_COMMAND} nicht senden: ${e.message}`);
    }
  }

  stop() {
    if (this.homeTimer) { clearInterval(this.homeTimer); this.homeTimer = null; }
  }
}

module.exports = HourlyMaintenance;
