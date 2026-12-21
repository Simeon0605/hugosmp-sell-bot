// Web-Interface: Express-Server mit Passwort-Login und API für das Dashboard
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const logger = require('./logger');

function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function createWeb(manager, sellMacro, config, payroll, statsTracker, monitor) {
  const app = express();
  app.set('trust proxy', 1); // Render & Co. laufen hinter einem Reverse-Proxy
  app.use(express.json());
  app.use(express.static(path.join(__dirname, '..', 'public')));

  // Sessions: Map mit Ablauf (24 h) statt Set - unbegrenztes Wachstum und
  // ewig gültige Tokens waren eine der Sicherheitslücken.
  const TOKEN_TTL_MS = 24 * 3600 * 1000;
  const tokens = new Map(); // token -> expiresAt
  const password = (config.web && config.web.password) || '';

  function issueToken() {
    const now = Date.now();
    for (const [t, exp] of tokens) if (exp <= now) tokens.delete(t);
    const token = crypto.randomBytes(24).toString('hex');
    tokens.set(token, now + TOKEN_TTL_MS);
    return token;
  }

  // Login-Rate-Limiting: 10 Versuche pro 15 Minuten pro IP (Brute-Force-Schutz)
  const LOGIN_WINDOW_MS = 15 * 60 * 1000;
  const LOGIN_MAX_ATTEMPTS = 10;
  const loginAttempts = new Map(); // ip -> { count, resetAt }
  function loginBlocked(ip) {
    const rec = loginAttempts.get(ip);
    if (!rec) return false;
    if (rec.resetAt <= Date.now()) { loginAttempts.delete(ip); return false; }
    return rec.count >= LOGIN_MAX_ATTEMPTS;
  }
  function noteLoginAttempt(ip, ok) {
    const now = Date.now();
    if (ok) { loginAttempts.delete(ip); return; }
    let rec = loginAttempts.get(ip);
    if (!rec || rec.resetAt <= now) {
      rec = { count: 0, resetAt: now + LOGIN_WINDOW_MS };
      loginAttempts.set(ip, rec);
      if (loginAttempts.size > 500) {
        for (const [k, v] of loginAttempts) if (v.resetAt <= now) loginAttempts.delete(k);
      }
    }
    rec.count++;
  }

  if (!password || password === 'aendere-dieses-passwort') {
    logger.log('WARNUNG: Bitte ändere das Web-Passwort in config.json (web.password)!');
  }

  function auth(req, res, next) {
    const token = req.get('x-auth') || '';
    const exp = token ? tokens.get(token) : null;
    if (exp && exp > Date.now()) return next();
    if (exp) tokens.delete(token); // abgelaufen -> verwerfen
    res.status(401).json({ error: 'Nicht eingeloggt' });
  }

  app.post('/api/login', (req, res) => {
    const ip = req.ip || 'unknown';
    if (loginBlocked(ip)) {
      return res.status(429).json({ error: 'Zu viele Fehlversuche - bitte 15 Minuten warten.' });
    }
    const pw = String((req.body && req.body.password) || '');
    if (pw && safeEqual(pw, password)) {
      noteLoginAttempt(ip, true);
      return res.json({ ok: true, token: issueToken() });
    }
    noteLoginAttempt(ip, false);
    res.status(401).json({ error: 'Falsches Passwort' });
  });

  app.get('/api/status', auth, (req, res) => {
    res.json({
      bot: manager.status,
      sell: sellMacro.sell,
      payroll: payroll ? payroll.getRuntime() : null,
      monitor: monitor ? monitor.sample() : null,
      logs: logger.getLines(60)
    });
  });

  // Stats-Verlauf für die Graphen (Verdienst + Online-Zeiten)
  app.get('/api/stats/history', auth, (req, res) => {
    if (!statsTracker) return res.status(400).json({ error: 'Stats-Tracker nicht aktiv' });
    const RANGES = {
      '1h': 3600 * 1000,
      '6h': 6 * 3600 * 1000,
      '24h': 24 * 3600 * 1000,
      '7d': 7 * 24 * 3600 * 1000
    };
    const range = RANGES[String(req.query.range || '')] || RANGES['24h'];
    res.json(statsTracker.getHistory(range));
  });

  // Payroll: Einstellungen speichern (Spieler, Anteile, Uhrzeit, an/aus)
  app.post('/api/payroll', auth, (req, res) => {
    if (!payroll) return res.status(400).json({ error: 'Payroll nicht aktiv' });
    const b = req.body || {};
    const patch = {};
    if (typeof b.enabled === 'boolean') patch.enabled = b.enabled;
    if (typeof b.time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(b.time.trim())) {
      patch.time = b.time.trim();
    }
    if (Array.isArray(b.players)) {
      if (b.players.length > 20) return res.status(400).json({ error: 'Maximal 20 Spieler' });
      const players = [];
      let total = 0;
      for (const pl of b.players) {
        const name = String((pl && pl.name) || '').trim();
        const share = Math.round(Number(pl && pl.share));
        if (!/^[A-Za-z0-9_]{1,16}$/.test(name)) {
          return res.status(400).json({ error: `Ungültiger Spielername: "${name}"` });
        }
        if (!Number.isFinite(share) || share < 1 || share > 100) {
          return res.status(400).json({ error: `Ungültiger Anteil für ${name} (1-100 %)` });
        }
        total += share;
        players.push({ name, share });
      }
      if (total > 100) {
        return res.status(400).json({ error: `Anteile dürfen zusammen maximal 100 % ergeben (aktuell ${total} %) - den Rest behält der Bot` });
      }

      patch.players = players;
    }
    payroll.setPayroll(patch);
    res.json({ ok: true, payroll: payroll.getRuntime() });
  });

  // Payroll: jetzt sofort auszahlen
  app.post('/api/payroll/run', auth, async (req, res) => {
    if (!payroll) return res.status(400).json({ error: 'Payroll nicht aktiv' });
    const result = await payroll.payout('manuell');
    if (result.error) return res.status(400).json(result);
    res.json(result);
  });

  // Payroll: unbestätigte Zahlung manuell klären.
  // resolution "paid"   = Server hat gezahlt -> Baseline aktualisieren
  // resolution "failed" = Server hat nicht gezahlt -> Baseline bleibt,
  //                       erneuter Versuch ist möglich
  app.post('/api/payroll/resolve', auth, (req, res) => {
    if (!payroll) return res.status(400).json({ error: 'Payroll nicht aktiv' });
    const b = req.body || {};
    const id = String(b.id || '').trim();
    const resolution = String(b.resolution || '');
    if (!id || (resolution !== 'paid' && resolution !== 'failed')) {
      return res.status(400).json({ error: 'Ungültige Anfrage (id + resolution=paid|failed nötig)' });
    }
    const result = payroll.resolveTransaction(id, resolution);
    if (result.error) return res.status(400).json(result);
    res.json({ ok: true, payroll: payroll.getRuntime() });
  });

  app.post('/api/sell/toggle', auth, (req, res) => {
    sellMacro.setEnabled(!!(req.body && req.body.enabled));
    res.json({ ok: true, sell: sellMacro.sell });
  });

  app.post('/api/sell/config', auth, (req, res) => {
    const b = req.body || {};
    const patch = {};
    if (typeof b.command === 'string' && b.command.trim()) patch.command = b.command.trim();
    if (Number.isFinite(+b.intervalSeconds) && +b.intervalSeconds >= 5) {
      patch.intervalSeconds = Math.floor(+b.intervalSeconds);
    }
    if (typeof b.sellWhenFull === 'boolean') patch.sellWhenFull = b.sellWhenFull;
    if (Number.isFinite(+b.fullThreshold) && +b.fullThreshold >= 1 && +b.fullThreshold <= 36) {
      patch.fullThreshold = Math.floor(+b.fullThreshold);
    }
    sellMacro.setConfig(patch);
    res.json({ ok: true, sell: sellMacro.sell });
  });

  app.post('/api/sell/now', auth, async (req, res) => {
    if (!manager.connected) return res.status(400).json({ error: 'Bot ist offline' });
    if (sellMacro.selling) return res.json({ ok: true, message: 'Verkauf läuft bereits' });
    const ok = await sellMacro.sellOnce('manuell');
    if (!ok) return res.status(400).json({ error: 'Verkauf fehlgeschlagen' });
    res.json({ ok: true });
  });

  app.post('/api/pay', auth, (req, res) => {
    const b = req.body || {};
    const player = String(b.player || '').trim();
    const amount = String(b.amount ?? '').trim().replace(',', '.');
    if (!/^[A-Za-z0-9_]{1,16}$/.test(player)) {
      return res.status(400).json({ error: 'Ungültiger Spielername' });
    }
    if (!/^\d+(\.\d{1,2})?$/.test(amount) || +amount <= 0) {
      return res.status(400).json({ error: 'Ungültiger Betrag' });
    }
    try {
      manager.sendCommand(`pay ${player} ${amount}`);
      res.json({ ok: true });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  app.post('/api/command', auth, (req, res) => {
    const cmd = String((req.body && req.body.command) || '').trim();
    if (!cmd) return res.status(400).json({ error: 'Leerer Befehl' });
    if (cmd.length > 256) return res.status(400).json({ error: 'Befehl zu lang' });
    try {
      const sent = manager.sendCommand(cmd);
      res.json({ ok: true, sent });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  app.post('/api/chat', auth, (req, res) => {
    const msg = String((req.body && req.body.message) || '').trim();
    if (!msg) return res.status(400).json({ error: 'Leere Nachricht' });
    if (msg.length > 256) return res.status(400).json({ error: 'Nachricht zu lang' });
    try {
      manager.sendChat(msg);
      res.json({ ok: true });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  app.post('/api/reconnect', auth, (req, res) => {
    manager.reconnectNow();
    res.json({ ok: true });
  });

  app.post('/api/relogin', auth, (req, res) => {
    manager.relogin();
    res.json({ ok: true });
  });

  app.post('/api/connect', auth, (req, res) => {
    manager.connect();
    res.json({ ok: true });
  });

  app.post('/api/disconnect', auth, (req, res) => {
    manager.disconnect();
    res.json({ ok: true });
  });

  return app;
}

module.exports = { createWeb };
