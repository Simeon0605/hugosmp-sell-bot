// Anti-AFK: lasst den Bot in festen Abständen kurz springen, damit der
// Server ihn nicht als AFK kickt. Der Bot bleibt dabei an derselben Stelle.
const logger = require('./logger');

class AfkGuard {
  constructor(config, manager) {
    this.manager = manager;
    const afk = (config && config.afk) || {};
    this.enabled = afk.enabled !== false;
    this.intervalMs = Math.max(1, Number(afk.intervalMinutes) || 3) * 60000;
    this.timer = null;
  }

  start() {
    if (!this.enabled || this.timer) return;
    this.timer = setInterval(() => this.pulse(), this.intervalMs);
    logger.log(`Anti-AFK aktiv (Sprung alle ${Math.round(this.intervalMs / 60000)} Min.).`);
  }

  pulse() {
    const bot = this.manager.bot;
    if (!this.manager.connected || !bot) return;
    try {
      bot.setControlState('jump', true);
      setTimeout(() => {
        try { bot.setControlState('jump', false); } catch (e) { /* ignore */ }
      }, 400);
    } catch (e) { /* Bot evtl. gerade offline */ }
  }
}

module.exports = AfkGuard;
