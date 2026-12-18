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

function createWeb(manager, sellMacro, config, payroll) {
  const app = express();
  app.use(express.json());
  app.use(express.static(path.join(__dirname, '..', 'public')));

  const tokens = new Set();
  const password = (config.web && config.web.password) || '';

  if (!password || password === 'aendere-dieses-passwort') {
    logger.log('WARNUNG: Bitte ändere das Web-Passwort in config.json (web.password)!');
  }

  function auth(req, res, next) {
    const token = req.get('x-auth') || '';
    if (token && tokens.has(token)) return next();
    res.status(401).json({ error: 'Nicht eingeloggt' });
  }

  app.post('/api/login', (req, res) => {
    const pw = String((req.body && req.body.password) || '');
    if (pw && safeEqual(pw, password)) {
      const token = crypto.randomBytes(24).toString('hex');
      tokens.add(token);
      return res.json({ ok: true, token });
    }
    res.status(401).json({ error: 'Falsches Passwort' });
  });

  app.get('/api/status', auth, (req, res) => {
    res.json({
      bot: manager.status,
      sell: sellMacro.state.sell,
      payroll: payroll ? payroll.getRuntime() : null,
      chat: manager.getChat(60),
      logs: logger.getLines(60)
    });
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
      if (players.length > 0 && total !== 100) {
        return res.status(400).json({ error: `Anteile müssen zusammen 100 % ergeben (aktuell ${total} %)` });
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

  app.post('/api/sell/toggle', auth, (req, res) => {
    sellMacro.setEnabled(!!(req.body && req.body.enabled));
    res.json({ ok: true, sell: sellMacro.state.sell });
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
    res.json({ ok: true, sell: sellMacro.state.sell });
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

  app.post('/api/keyboard/control', auth, (req, res) => {
    try {
      const { control, state } = req.body || {};
      const result = manager.setControl(control, state);
      res.json({ ok: true, result });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  app.post('/api/keyboard/key', auth, (req, res) => {
    try {
      const result = manager.pressKey((req.body || {}).key);
      res.json({ ok: true, result });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  return app;
}

module.exports = { createWeb };
