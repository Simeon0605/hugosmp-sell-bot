// Bot-Manager: hält die mineflayer-Verbindung 24/7 am Leben
// (Auto-Reconnect bei Kick/Fehler, Death-Respawn, Chat-Log, Status)
const mineflayer = require('mineflayer');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const logger = require('./logger');

const MAX_CHAT = 150;

class BotManager extends EventEmitter {
  // Eine Zeile in den Chat-Log schreiben (mit Zeit, max 150)
  pushChat(text) {
    this.chatLog.push({ time: Date.now(), text });
    if (this.chatLog.length > MAX_CHAT) this.chatLog.shift();
  }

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
    this.chatLog = [];
    this.lastActionBar = null; // { time, text } - z.B. /bal-Ergebnis
    this.lastBossBar = null;   // letzter lesbarer Bossbar-Text (HugoSMP: Coins/Infos)
    this.kickBackoffLong = false; // true = Kick "bereits auf dem Server" -> längeres Backoff
    // Projektlokaler Login-Cache (Tokens), damit "neu verbinden" über
    // clearLoginCache() möglich ist, ohne den .minecraft-Cache anzufassen
    this.profilesFolder = path.join(__dirname, '..', 'nmp-cache');
  }

  getChat(n = 60) {
    return this.chatLog.slice(-n);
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

    bot.on('messagestr', (msg) => {
      this.chatLog.push({ time: Date.now(), text: msg });
      if (this.chatLog.length > MAX_CHAT) this.chatLog.shift();
    });

    // ActionBar (Text über der Hotbar): HugoSMP zeigt dort z.B. /bal-Ergebnisse
    bot.on('actionBar', (msg) => {
      const text = typeof msg === 'string' ? msg : (msg && msg.toString ? msg.toString() : '');
      if (!text) return;
      this.chatLog.push({ time: Date.now(), text: `[ActionBar] ${text}` });
      if (this.chatLog.length > MAX_CHAT) this.chatLog.shift();
      this.lastActionBar = { time: Date.now(), text };
    });

    // Titles (HugoSMP zeigt evtl. Meldungen dort)
    bot.on('title', (title, subTitle) => {
      try {
        const t = title ? String(title.toString()) : '';
        const st = subTitle ? String(subTitle.toString()) : '';
        if (!t && !st) return;
        this.pushChat(`[Title] ${t} | ${st}`);
      } catch (e) { /* ignore */ }
    });

    // Scoreboard/Sidebar: HugoSMP zeigt evtl. Kontostand in der Sidebar
    bot.on('scoreboardCreated', (sb) => {
      try { logger.log(`[Scoreboard] erstellt: "${sb.name}" Titel: ${sb.title ? sb.title.toString() : '?'}`); } catch (e) { /* ignore */ }
    });
    bot.on('scoreUpdated', (sb, score) => {
      try {
        if (!sb || sb.name !== 'main') return;
        const text = score && score.displayName ? String(score.displayName.toString()) : (score ? score.name : '?');
        const val = score ? score.value : null;
        const key = `${text}|${val}`;
        if (key !== this._lastSidebarLineKey) {
          this._lastSidebarLineKey = key;
          logger.log(`[Sidebar] ${text} = ${val}`);
        }
      } catch (e) { /* ignore */ }
    });
    bot._client.on('scoreboard_display_objective', (data) => {
      try { logger.log(`[Sidebar] Position ${data.position} -> "${data.name}"`); } catch (e) { /* ignore */ }
    });

    bot.on('kicked', (reason) => {
      this.lastKickReason = typeof reason === 'string'
        ? reason.slice(0, 200)
        : JSON.stringify(reason).slice(0, 200);
      // Account ist woanders online -> sinnlos zu spammen (und Microsoft
      // drosselt nach zu vielen Logins). Längeres Backoff merken.
      this.kickBackoffLong = /bereits|already/i.test(this.lastKickReason);
      logger.log(`Gekickt: ${this.lastKickReason}`);
    });

    // Bossbar: HugoSMP zeigt dort nur Server-Werbung (Tombola-Countdown tickt
    // jede Sekunde!) -> NICHT in den Chat-Log (Flut). Nur Status-Feld.
    const onBossBar = (bar) => {
      try {
        const text = bar && bar.title ? String(bar.title.toString()) : '';
        if (text) this.lastBossBar = text;
      } catch (e) { /* ignore */ }
    };
    bot.on('bossBarUpdated', onBossBar);
    bot.on('bossBarCreated', onBossBar);

    // Tab-Liste (Header/Footer): HugoSMP zeigt dort evtl. den Kontostand.
    // Text roh aus dem Chat-JSON/NBT extrahieren (alle "text"-Werte).
    const chatToText = (obj) => {
      try {
        const s = JSON.stringify(obj);
        const re = /"text"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
        let out = ''; let m;
        while ((m = re.exec(s)) !== null) { out += m[1]; }
        return out;
      } catch (e) { return ''; }
    };
    bot._client.on('playerlist_header', (data) => {
      try {
        const header = data && data.header ? chatToText(data.header) : '';
        const footer = data && data.footer ? chatToText(data.footer) : '';
        this.tabHeader = header || null;
        this.tabFooter = footer || null;
        const changed = footer !== this._lastTabFooter || header !== this._lastTabHeader;
        if (changed && (header || footer)) {
          this._lastTabHeader = header;
          this._lastTabFooter = footer;
          logger.log(`[TabListe] Kopf: ${header || '-'} | Fuß: ${footer || '-'}`);
        }
      } catch (e) { /* ignore */ }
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
      if (this.manualStop) {
        logger.log('Bot bleibt getrennt (manuell gestoppt). Über "Verbinden" wieder starten.');
        return;
      }
      this.scheduleReconnect(this.kickBackoffLong ? 60000 : null);
      this.kickBackoffLong = false;
    });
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
    const old = this.bot;
    this.bot = null;
    this.connected = false;
    this.connecting = false;
    if (old) {
      old.removeAllListeners(); // quit() soll keinen Auto-Reconnect doppelt starten
      // No-Op-Handler: falls der alte Auth-Flow noch feuert, darf nichts crashen
      old.on('error', () => {});
      old.on('end', () => {});
      old.on('kicked', () => {});
      try { old.quit(); } catch (e) { /* ignore */ }
    }
    this.connect();
  }

  // Löscht alle gecachten Microsoft-Tokens -> nächster Verbindungsversuch
  // erzwingt einen frischen Device-Code-Login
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
    const old = this.bot;
    this.bot = null;
    this.connected = false;
    this.connecting = false;
    this.needsLogin = false;
    this.loginCode = null;
    if (old) {
      old.removeAllListeners();
      old.on('error', () => {});
      old.on('end', () => {});
      old.on('kicked', () => {});
      try { old.quit(); } catch (e) { /* ignore */ }
    }
    logger.log('Bot wurde manuell getrennt (Disconnect).');
  }

  // Tasten gedrückt halten / loslassen (W, A, S, D, Springen, Schleichen, Sprint)
  setControl(control, state) {
    const allowed = ['forward', 'back', 'left', 'right', 'jump', 'sneak', 'sprint'];
    if (!allowed.includes(control)) throw new Error(`Unbekannte Steuerung: ${control}`);
    if (!this.connected || !this.bot) throw new Error('Bot ist nicht online');
    this.bot.setControlState(control, !!state);
    return `${control} ${state ? 'gedrückt' : 'losgelassen'}`;
  }

  // Einzelne Taste drücken (kurz antippen)
  pressKey(key) {
    const k = String(key || '').trim().toLowerCase();
    if (!k) throw new Error('Keine Taste angegeben');
    if (!this.connected || !this.bot) throw new Error('Bot ist nicht online');
    const bot = this.bot;

    // Zahl 1-9 -> Hotbar-Slot
    if (/^[1-9]$/.test(k)) {
      bot.setQuickBarSlot(Number(k) - 1);
      logger.log(`Taste ${k}: Hotbar-Slot ${k} gewählt.`);
      return `Hotbar-Slot ${k} gewählt`;
    }

    // Q -> Item aus der Hand fallen lassen
    if (k === 'q') {
      const item = bot.heldItem;
      if (!item) {
        logger.log('Taste Q: Kein Item in der Hand.');
        return 'Kein Item in der Hand';
      }
      try {
        bot.toss(item.type, item.metadata, 1);
        logger.log(`Taste Q: 1x ${item.name} fallen gelassen.`);
        return `1x ${item.name} fallen gelassen`;
      } catch (e) {
        throw new Error(`Wegwerfen fehlgeschlagen: ${e.message}`);
      }
    }

    // F -> Haupthand/Offhand tauschen
    if (k === 'f') {
      try {
        bot._client.write('swap_hands', { hand: 0 });
        logger.log('Taste F: Hände getauscht.');
        return 'Hände getauscht';
      } catch (e) {
        throw new Error('Handwechsel wird von der Server-Version nicht unterstützt');
      }
    }

    // WASD / Space / Shift / Strg -> kurz antippen
    const tapMap = {
      w: 'forward', a: 'left', s: 'back', d: 'right',
      space: 'jump', leertaste: 'jump',
      shift: 'sneak', strg: 'sprint', ctrl: 'sprint',
      forward: 'forward', back: 'back', left: 'left', right: 'right',
      jump: 'jump', sneak: 'sneak', sprint: 'sprint'
    };
    if (tapMap[k]) {
      const control = tapMap[k];
      bot.setControlState(control, true);
      setTimeout(() => {
        try { bot.setControlState(control, false); } catch (e) { /* Bot evtl. offline */ }
      }, 400);
      logger.log(`Taste ${k.toUpperCase()} angetippt (${control}).`);
      return `${k.toUpperCase()} angetippt`;
    }

    // Buchstaben wie y sind clientseitig - der Server sieht davon nichts
    logger.log(`Taste "${k}" hat keine Server-Wirkung - der Bot kann nur: Laufen, Springen, Schleichen, Sprint, Slot 1-9, Q, F.`);
    throw new Error(`Taste "${k}" kann der Bot nicht drücken - nur Laufen, 1-9, Q, F`);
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

  // Sidebar-Scoreboard "main" (HugoSMP zeigt dort vermutlich Coins/Stats)
  getSidebar() {
    try {
      const bot = this.bot;
      const sb = this.connected && bot && bot.scoreboards ? bot.scoreboards.main : null;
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

  // Kontostand aus der Sidebar lesen ("Geld 1,70M" / "Geld 250k")
  getBalance() {
    try {
      const sb = this.getSidebar();
      if (!sb || !sb.items) return null;
      for (const item of sb.items) {
        const m = /Geld\s+([\d.,]+)\s*([KMkm]?)/.exec(item.text);
        if (m) {
          const num = parseFloat(m[1].replace(/\./g, '').replace(',', '.'));
          if (isNaN(num)) return null;
          const suffix = (m[2] || '').toUpperCase();
          let mult = 1;
          if (suffix === 'M') mult = 1000000;
          else if (suffix === 'K') mult = 1000;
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
      lastBossBar: this.lastBossBar,
      lastActionBar: this.lastActionBar,
      tabHeader: this.tabHeader || null,
      tabFooter: this.tabFooter || null,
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
