// Bot-Manager: hält die mineflayer-Verbindung 24/7 am Leben
// (Auto-Reconnect bei Kick/Fehler, Death-Respawn, Status)
//
// Bewusst ENTFERNT (unnötige Features / CPU- und Memory-Last):
// - Tastatur-Steuerung (setControl/pressKey)
// - Server-Live-Chat (messagestr/actionBar/title-Handler + chatLog)
// - playerlist_header-Handler (JSON.stringify + Regex pro Tablisten-Update)
// - bossBar-Handler (Tombola-Countdown tickt jede Sekunde)
// - scoreboard-Debug-Logging (scoreboardCreated/scoreUpdated/display_objective)
// Geblieben ist, was für Sell-Macro, Payroll und Status essenziell ist.
const mineflayer = require('mineflayer');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const logger = require('./logger');

class BotManager extends EventEmitter {
  constructor(config) {
    super();
    this.config = config;
    this.bot = null;
    this.connected = false;
    this.connecting = false;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.nextReconnectAt = null;
    this.spawnedAt = null;
    this.lastSellAt = null;
    this.sellCount = 0;
    this.lastKickReason = null;
    this.manualStop = false; // true = User hat "Trennen" gedrückt -> kein Auto-Reconnect
    this.needsLogin = false; // Microsoft-Device-Code wartet auf Eingabe
    this.loginCode = null;   // { code, uri }
    this.kickBackoffLong = false; // true = Kick "bereits auf dem Server" -> längeres Backoff
    // Projektlokaler Login-Cache (Tokens), damit "neu verbinden" über
    // clearLoginCache() möglich ist, ohne den .minecraft-Cache anzufassen
    this.profilesFolder = path.join(__dirname, '..', 'nmp-cache');
  }

  connect() {
    if (this.connected || this.connecting) return;
    this.manualStop = false;
    this.connecting = true;
    this.needsLogin = false;
    this.loginCode = null;

    const srv = this.config.server || {};
    const acc = this.config.account || {};
    const opts = {
      host: srv.host,
      port: Number(srv.port) || 25565,
      username: acc.username || 'Bot',
      auth: acc.auth || 'offline',
      version: srv.version && srv.version !== 'auto' ? srv.version : false,
      profilesFolder: this.profilesFolder,
      // Microsoft-Device-Code-Flow: Code ans Web-Interface durchreichen
      onMsaCode: (code, data) => {
        const c = typeof code === 'string'
          ? code
          : (code && (code.user_code || code.code)) || null;
        const uri = (data && data.verification_uri)
          || (code && code.verification_uri)
          || 'https://www.microsoft.com/link';
        this.needsLogin = true;
        this.loginCode = { code: c, uri };
        logger.log(`Microsoft-Login nötig: ${uri} -> Code: ${c} (NUR dieser Code gilt - alte Codes sind jetzt ungueltig!)`);
      }
    };

    logger.log(`Verbinde mit ${opts.host}:${opts.port} (Account: ${opts.username}, Auth: ${opts.auth}, Version: ${opts.version || 'auto'}) ...`);

    let bot;
    try {
      bot = mineflayer.createBot(opts);
    } catch (err) {
      this.connecting = false;
      logger.log(`Verbindung fehlgeschlagen: ${err.message}`);
      this.scheduleReconnect();
      return;
    }
    this.bot = bot;

    // error-Listener als ALLERSTER Handler (Auth-Fehler können sofort feuern)
    bot.on('error', (err) => this.onError(err));

    bot.once('login', () => {
      logger.log(`Login als ${bot.username} erfolgreich.`);
    });

    bot.once('spawn', () => {
      this.connecting = false;
      this.connected = true;
      this.spawnedAt = Date.now();
      this.reconnectAttempts = 0;
      this.nextReconnectAt = null;
      this.needsLogin = false;
      this.loginCode = null;
      logger.log('Bot ist online und steht an der Farm.');
      this.emit('spawn');
    });

    // Scoreboard/Sidebar wird von mineflayer selbst gepflegt (bot.scoreboards);
    // hier braucht es KEINE Extra-Handler - getSidebar()/getBalance() lesen
    // den aktuellen Stand bei Bedarf direkt. (Debug-Logging entfernt: CPU-Last.)

    bot.on('kicked', (reason) => {
      this.lastKickReason = typeof reason === 'string'
        ? reason.slice(0, 200)
        : JSON.stringify(reason).slice(0, 200);
      // Account ist woanders online -> sinnlos zu spammen (und Microsoft
      // drosselt nach zu vielen Logins). Längeres Backoff merken.
      this.kickBackoffLong = /bereits|already/i.test(this.lastKickReason);
      logger.log(`Gekickt: ${this.lastKickReason}`);
    });

    bot.on('death', () => {
      logger.log('Bot ist gestorben - respawne automatisch ...');
      try { bot.respawn(); } catch (e) { logger.log(`Respawn fehlgeschlagen: ${e.message}`); }
    });

    bot.on('end', (reason) => {
      this.connecting = false;
      this.connected = false;
      this.spawnedAt = null;
      logger.log(`Verbindung getrennt${reason ? ` (${reason})` : ''}.`);
      this.emit('end');
      // Memory-Leak-Fix: alte Bot-Instanz SOFORT entsorgen (Listener
      // entfernen, Referenz freigeben). Vorher hing die tote Instanz mit
      // allen Listenern bis zum nächsten connect() im Speicher.
      this.retireBot(bot);
      if (this.manualStop) {
        logger.log('Bot bleibt getrennt (manuell gestoppt). Über "Verbinden" wieder starten.');
        return;
      }
      this.scheduleReconnect(this.kickBackoffLong ? 60000 : null);
      this.kickBackoffLong = false;
    });
  }

  // Alte Bot-Instanz sauber entsorgen: alle Listener entfernen, Verbindung
  // schließen, Referenz freigeben. Verhindert Memory-Leaks bei Reconnects
  // und doppelt gestartete Reconnect-Loops.
  retireBot(bot) {
    if (!bot) return;
    try { bot.removeAllListeners(); } catch (e) { /* ignore */ }
    try { bot.quit(); } catch (e) { /* ignore */ }
    if (this.bot === bot) this.bot = null;
  }

  scheduleReconnect(minDelayMs) {
    if (this.reconnectTimer) return;
    if (this.connected || this.connecting) return;
    this.reconnectAttempts++;
    const normal = Math.min(60000, 5000 * this.reconnectAttempts);
    const delay = Math.max(normal, Number(minDelayMs) || 0);
    this.nextReconnectAt = Date.now() + delay;
    logger.log(`Neuer Verbindungsversuch in ${Math.round(delay / 1000)}s (Versuch ${this.reconnectAttempts}) ...`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.nextReconnectAt = null;
      this.connect();
    }, delay);
  }

  reconnectNow() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempts = 0;
    this.retireBot(this.bot);
    this.connected = false;
    this.connecting = false;
    this.connect();
  }

  // Löscht alle gecachten Microsoft-Tokens -> nächster Verbindungsversuch
  // erzwingt einen frischen Device-Code-Login.
  // WICHTIG: wird NUR über den "Microsoft neu verbinden"-Button gerufen.
  // Bei normalen Disconnects/Neustarts darf der Cache NIEMALS gelöscht
  // werden - sonst müsste der Nutzer sich ständig neu bei Microsoft anmelden.
  clearLoginCache() {
    try {
      if (!fs.existsSync(this.profilesFolder)) return;
      for (const f of fs.readdirSync(this.profilesFolder)) {
        if (!f.endsWith('.json')) continue;
        try { fs.unlinkSync(path.join(this.profilesFolder, f)); } catch (e) { /* ignore */ }
      }
      logger.log('Microsoft-Login-Cache geloescht - neuer Device-Code wird angefordert.');
    } catch (e) {
      logger.log(`Login-Cache konnte nicht geloescht werden: ${e.message}`);
    }
  }

  // "Microsoft neu verbinden": Cache leeren + sofort neu verbinden
  relogin() {
    logger.log('Neuer Microsoft-Login gestartet ...');
    this.clearLoginCache();
    this.reconnectNow();
  }

  // Bot manuell trennen (kein Auto-Reconnect bis "connect()")
  disconnect() {
    this.manualStop = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.nextReconnectAt = null;
    }
    this.retireBot(this.bot);
    this.connected = false;
    this.connecting = false;
    this.needsLogin = false;
    this.loginCode = null;
    logger.log('Bot wurde manuell getrennt (Disconnect).');
  }

  onError(err) {
    const msg = (err && err.message) || String(err);
    logger.log(`Fehler: ${msg}`);

    // Microsoft-Login fehlgeschlagen (z.B. "Failed to obtain profile data"):
    // Häufig nach ZU VIELEN schnellen Login-Versuchen (Microsoft drosselt dann).
    if (/profile data|does the account own minecraft|sign in failed|login/i.test(msg)) {
      logger.log('Hinweis: Microsoft-Login fehlgeschlagen (oft nur eine Drosselung). Der Bot versucht es automatisch wieder. Falls es bleibt: Web-UI -> "🔐 Microsoft neu verbinden" drücken.');
    } else if (/invalid session|failed to verify|verify username|invalid token|premium/i.test(msg)) {
      logger.log('Hinweis: Der Server verlangt Premium-Accounts. In config.json "account.auth" auf "microsoft" setzen.');
    } else if (/ENOTFOUND|EAI_AGAIN/i.test(msg)) {
      logger.log('Hinweis: Server-Adresse nicht gefunden - "server.host" in config.json prüfen.');
    } else if (/ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH/i.test(msg)) {
      logger.log('Hinweis: Server nicht erreichbar - "server.host" / "server.port" in config.json prüfen.');
    } else if (/unsupported protocol|outdated|bad packet id|not supported|handshaking/i.test(msg)) {
      logger.log('Hinweis: Versionsproblem. "server.version" in config.json prüfen; auf dem Server muss ViaVersion installiert sein.');
    }

    // WICHTIG: Fehler ohne 'end'-Event (z.B. Microsoft-Auth schlägt fehl, bevor
    // eine Verbindung steht) dürfen den Bot NICHT ewig in "connecting" hängen
    // lassen -> selbst für den nächsten Versuch sorgen.
    if (!this.connected && !this.reconnectTimer) {
      this.connecting = false;
      this.scheduleReconnect();
    }
  }

  sendCommand(cmd) {
    if (!this.connected || !this.bot) throw new Error('Bot ist nicht online');
    const full = cmd.startsWith('/') ? cmd : `/${cmd}`;
    this.bot.chat(full);
    logger.log(`Befehl gesendet: ${full}`);
    return full;
  }

  sendChat(msg) {
    if (!this.connected || !this.bot) throw new Error('Bot ist nicht online');
    this.bot.chat(msg);
    logger.log(`Chat gesendet: ${msg}`);
  }

  // Sidebar-Scoreboard (HugoSMP zeigt dort den Kontostand). Bevorzugt "main",
  // fällt aber auf ein beliebiges Scoreboard zurück, falls HugoSMP das Ziel
  // anders nennt - sonst wäre der Kontostand für die Payroll immer leer.
  getSidebar() {
    try {
      const bot = this.bot;
      if (!this.connected || !bot || !bot.scoreboards) return null;
      const names = Object.keys(bot.scoreboards);
      const sb = bot.scoreboards.main || (names.length ? bot.scoreboards[names[0]] : null);
      if (!sb) return null;
      return {
        title: sb.title ? String(sb.title.toString()) : null,
        items: sb.items.map(s => ({
          text: s.displayName ? String(s.displayName.toString()) : s.name,
          value: s.value
        }))
      };
    } catch (e) { return null; }
  }

  // Kontostand aus der Sidebar lesen ("Geld 1,70M" / "Geld: 250k" / "Geld 1.700.000").
  // Robust: SUCHT in ALLEN Scoreboards (nicht nur "main") und akzeptiert
  // optionalen Doppelpunkt. HugoSMP nennt das Ziel ggf. anders -> sonst null.
  getBalance() {
    try {
      const bot = this.bot;
      if (!this.connected || !bot || !bot.scoreboards) return null;
      for (const name of Object.keys(bot.scoreboards)) {
        const sb = bot.scoreboards[name];
        if (!sb || !sb.items) continue;
        for (const s of sb.items) {
          let text;
          try {
            text = s.displayName ? String(s.displayName.toString()) : String(s.name || '');
          } catch (e) { continue; }
          const m = /Geld\s*:?\s*([\d.,]+)\s*([KMkmTB]?)/.exec(text);
          if (!m) continue;
          const suffix = (m[2] || '').toUpperCase();
          let mult = 1;
          if (suffix === 'T') mult = 1e12;
          else if (suffix === 'B') mult = 1e9;
          else if (suffix === 'M') mult = 1e6;
          else if (suffix === 'K') mult = 1e3;
          // Deutsches Zahlenformat: Komma = Dezimal, Punkt = Tausender.
          const num = parseFloat(m[1].replace(/\./g, '').replace(',', '.'));
          if (isNaN(num)) return null;
          return Math.round(num * mult);
        }
      }
      return null;
    } catch (e) { return null; }
  }

  get status() {
    const bot = this.bot;
    const pos = this.connected && bot && bot.entity ? bot.entity.position : null;
    const me = this.connected && bot && bot.players ? bot.players[bot.username] : null;
    return {
      connected: this.connected,
      connecting: this.connecting,
      username: (this.config.account && this.config.account.username) || 'Bot',
      host: (this.config.server && this.config.server.host) || '?',
      port: (this.config.server && this.config.server.port) || 25565,
      version: (this.config.server && this.config.server.version) || 'auto',
      auth: (this.config.account && this.config.account.auth) || 'offline',
      ping: me ? me.ping : null,
      health: this.connected && bot ? Math.max(0, Math.round((bot.health || 0) * 10) / 10) : null,
      food: this.connected && bot ? Math.max(0, Math.round((bot.food || 0) * 10) / 10) : null,
      position: pos ? `${Math.floor(pos.x)} ${Math.floor(pos.y)} ${Math.floor(pos.z)}` : null,
      uptimeSec: this.connected && this.spawnedAt ? Math.floor((Date.now() - this.spawnedAt) / 1000) : 0,
      sellCount: this.sellCount,
      lastSellAt: this.lastSellAt,
      lastKickReason: this.lastKickReason,
      reconnectAttempts: this.reconnectAttempts,
      nextReconnectInSec: this.nextReconnectAt
        ? Math.max(0, Math.ceil((this.nextReconnectAt - Date.now()) / 1000))
        : null,
      needsLogin: this.needsLogin,
      loginCode: this.loginCode,
      sidebar: this.getSidebar(),
      balance: this.getBalance(),
      window: this.connected && bot && bot.currentWindow
        ? String(bot.currentWindow.title ? bot.currentWindow.title.toString() : '') || 'offen'
        : null,
      inventory: this.connected && bot ? bot.inventory.items().map(i => ({ name: i.name, count: i.count, slot: i.slot })) : []
    };
  }
}

module.exports = BotManager;
