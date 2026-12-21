// Stats-Tracker ("Wächter"): prüft laufend, ob der Bot ONLINE ist und
// VERKÄUFT, und zeichnet den Verlauf für die Graphen im Web-Interface auf.
//
// - alle 60 Sekunden wird ein Sample gespeichert (Zeit, Kontostand, Verkäufe)
// - Online-Zeiten werden über die spawn/end-Events exakt mitgeschrieben
// - alles liegt in stats-history.json (max. 7 Tage; Samples älter als 24 h
//   werden beim Speichern auf 10-Minuten-Buckets verkleinert)
// - Health-Check: warnt im Log, wenn der Bot lange offline ist oder das
//   Sell-Macro obwohl aktiv keine Verkäufe mehr schafft
const fs = require('fs');
const path = require('path');
const logger = require('./logger');

const FILE = path.join(__dirname, '..', 'stats-history.json');
const TICK_MS = 60000;                      // Sample alle 60 Sekunden
const RETENTION_MS = 7 * 24 * 3600 * 1000;  // 7 Tage aufbewahren
const FINE_MS = 24 * 3600 * 1000;           // letzte 24 h im Minutentakt behalten
const BUCKET_MS = 10 * 60 * 1000;           // ältere Samples: 10-Minuten-Buckets
const MAX_PERIODS = 400;                    // Online-Periodenobergrenze
const OFFLINE_ALERT_MS = 5 * 60 * 1000;     // nach 5 Min offline warnen
const SELL_STALL_MS = 15 * 60 * 1000;       // 15 Min ohne Verkauf (bei aktivem Macro) warnen

function loadFile() {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return {
      updated: Number(raw.updated) || Date.now(),
      periods: Array.isArray(raw.periods) ? raw.periods : [],
      samples: Array.isArray(raw.samples) ? raw.samples : []
    };
  } catch (e) {
    return { updated: Date.now(), periods: [], samples: [] };
  }
}

// Liste gleichmäßig auf max. Punkte dünnen (für die Graphen)
function stride(arr, max) {
  if (arr.length <= max) return arr;
  const step = Math.ceil(arr.length / max);
  const out = [];
  for (let i = 0; i < arr.length; i += step) out.push(arr[i]);
  const last = arr[arr.length - 1];
  if (out[out.length - 1] !== last) out.push(last);
  return out;
}

class StatsTracker {
  constructor(manager, sellMacro) {
    this.manager = manager;
    this.sellMacro = sellMacro || null;
    this.data = loadFile();
    this.timer = null;
    this.offlineSince = null;
    this.lastSellCount = manager.sellCount || 0;
    this.sellChangedAt = Date.now();
    this.alerts = [];

    // Nach einem Absturz/Neustart: eine offene Periode bei der letzten
    // Speicherung schließen (damals war der Prozess tot oder im Relog -
    // das ist die beste Schätzung für das echte Ende).
    for (const p of this.data.periods) {
      if (p.end == null) p.end = this.data.updated || Date.now();
    }

    // Online/Offline-Übergänge exakt mitnehmen (spawn/end feuert auch bei
    // manuellem Trennen und beim stündlichen Relog).
    manager.on('spawn', () => this._onSpawn());
    manager.on('end', () => this._onEnd());
  }

  _onSpawn() {
    this.offlineSince = null;
    const open = this.data.periods.find((p) => p.end == null);
    if (open) return; // hängt schon dran (sollte nicht passieren)
    this.data.periods.push({ start: Date.now(), end: null });
    if (this.data.periods.length > MAX_PERIODS) {
      this.data.periods = this.data.periods.slice(-MAX_PERIODS);
    }
    this.save();
  }

  _onEnd() {
    this.offlineSince = Date.now();
    const open = this.data.periods.find((p) => p.end == null);
    if (open) open.end = Date.now();
    this.save();
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), TICK_MS);
    logger.log('[Stats] Wächter aktiv: prüft jede Minute, ob der Bot online ist und verkauft.');
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  tick() {
    const now = Date.now();
    const online = !!this.manager.connected;
    const balance = online ? this.manager.getBalance() : null;
    const sells = Number(this.manager.sellCount) || 0;

    this.data.samples.push({ t: now, b: balance, s: sells });
    this._trim();

    // Verkaufs-Zähler beobachten (für die Stockungs-Warnung)
    if (sells !== this.lastSellCount) {
      this.lastSellCount = sells;
      this.sellChangedAt = now;
    }

    this._checkHealth(now);
    this.save();
  }

  _trim() {
    const cutoff = Date.now() - RETENTION_MS;
    if (this.data.samples.length && this.data.samples[0].t < cutoff) {
      this.data.samples = this.data.samples.filter((s) => s.t >= cutoff);
    }
    if (this.data.periods.length > MAX_PERIODS) {
      this.data.periods = this.data.periods.slice(-MAX_PERIODS);
    }
  }

  // Health-Check: ist der Bot online und verkauft er noch?
  _checkHealth(now) {
    const alerts = [];
    const online = !!this.manager.connected;
    if (!online) {
      if (this.offlineSince == null) this.offlineSince = now;
      const mins = Math.round((now - this.offlineSince) / 60000);
      if (mins * 60000 >= OFFLINE_ALERT_MS) {
        alerts.push(`Bot ist seit ${mins} Min. offline (Auto-Reconnect läuft).`);
      }
    } else {
      this.offlineSince = null;
      const sellOn = this.sellMacro ? !!(this.sellMacro.sell && this.sellMacro.sell.enabled) : false;
      if (sellOn) {
        const stallMs = now - this.sellChangedAt;
        if (stallMs >= SELL_STALL_MS) {
          alerts.push(`Sell-Macro ist aktiv, aber seit ${Math.round(stallMs / 60000)} Min. kein Verkauf erfolgreich.`);
        }
      }
    }
    const had = this.alerts.join('|');
    this.alerts = alerts;
    // Neue Warnung nur einmal loggen (nicht jede Minute denselben Text)
    if (alerts.length && alerts.join('|') !== had) {
      for (const a of alerts) logger.log(`[Stats-Warnung] ${a}`);
    }
  }

  // History für die Web-UI: Samples (gedünnt), Online-Perioden, Offline-
  // Lücken und eine Kurzzusammenfassung für den gewählten Zeitraum.
  getHistory(rangeMs) {
    const to = Date.now();
    const from = to - rangeMs;

    const inRange = this.data.samples.filter((s) => s.t >= from);
    const points = stride(inRange, 500);

    // Online-Perioden auf den Bereich zuschneiden
    const periods = [];
    let onlineMs = 0;
    for (const p of this.data.periods) {
      const start = Math.max(p.start, from);
      const end = Math.min(p.end == null ? to : p.end, to);
      if (end > start) {
        periods.push({ start, end });
        onlineMs += end - start;
      }
    }

    // Offline-Lücken (Komplement der Perioden im Bereich)
    const offline = [];
    let cursor = from;
    for (const p of periods) {
      if (p.start > cursor) offline.push({ start: cursor, end: p.start });
      cursor = Math.max(cursor, p.end);
    }
    if (cursor < to) offline.push({ start: cursor, end: to });
    let longestOfflineMs = 0;
    for (const g of offline) longestOfflineMs = Math.max(longestOfflineMs, g.end - g.start);

    // Erstes/letztes lesbares Gleichgewicht + Verkäufe im Bereich
    let balanceStart = null;
    let balanceEnd = null;
    for (const s of inRange) {
      if (s.b != null) { balanceStart = s.b; break; }
    }
    for (let i = inRange.length - 1; i >= 0; i--) {
      if (inRange[i].b != null) { balanceEnd = inRange[i].b; break; }
    }
    const sellStart = inRange.length ? inRange[0].s : null;
    const sellEnd = inRange.length ? inRange[inRange.length - 1].s : null;
    const sells = (sellStart != null && sellEnd != null)
      ? Math.max(0, sellEnd - sellStart)
      : null;
    const earned = (balanceStart != null && balanceEnd != null)
      ? balanceEnd - balanceStart
      : null;

    return {
      range: { from, to, ms: rangeMs },
      points,
      periods,
      offline,
      summary: {
        balanceStart,
        balanceEnd,
        earned,
        sells,
        onlineMs,
        offlineMs: rangeMs - onlineMs,
        onlinePct: Math.round((onlineMs / rangeMs) * 1000) / 10,
        longestOfflineMs
      },
      health: this.getHealth()
    };
  }

  // Live-Zustand für die Status-Anzeige im Dashboard
  getHealth() {
    const online = !!this.manager.connected;
    const sellOn = this.sellMacro ? !!(this.sellMacro.sell && this.sellMacro.sell.enabled) : null;
    return {
      online,
      sellingEnabled: sellOn,
      alerts: this.alerts.slice(),
      offlineSince: (!online && this.offlineSince) ? this.offlineSince : null,
      lastSellAt: this.manager.lastSellAt || null,
      sellCount: Number(this.manager.sellCount) || 0
    };
  }

  // Atomar schreiben (wie store.js): erst Temp-Datei, dann umbenennen.
  // Samples älter als 24 h werden zu 10-Minuten-Buckets zusammengefasst,
  // damit die Datei auch nach 7 Tagen klein bleibt.
  save() {
    try {
      const now = Date.now();
      const fineFrom = now - FINE_MS;
      const samples = [];
      let cur = null;
      for (const s of this.data.samples) {
        if (s.t >= fineFrom) {
          samples.push(s);
          cur = null;
          continue;
        }
        const key = Math.floor(s.t / BUCKET_MS) * BUCKET_MS;
        if (!cur || cur.t !== key) {
          cur = { t: key, b: s.b, s: s.s };
          samples.push(cur);
        } else {
          if (s.b != null) cur.b = s.b;
          cur.s = s.s;
        }
      }
      const payload = { updated: now, periods: this.data.periods, samples };
      const tmp = FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(payload));
      fs.renameSync(tmp, FILE);
      this.data.updated = now;
    } catch (e) {
      logger.log(`[Stats] Konnte Historie nicht speichern: ${e.message}`);
    }
  }
}

module.exports = StatsTracker;