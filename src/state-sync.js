// StateSync: sichert nmp-cache (Microsoft-Token) und state.json VERSCHLÜSSELT
// (AES-256-GCM) in ein GitHub-Repo, damit der Bot auf Hostern mit flüchtigem
// Dateisystem (z.B. Render Free) nach Neustarts nicht mehr neu bei Microsoft
// anmelden muss und seine Daten (Payroll-Baseline, Ledger, Sell-Config) behält.
//
// Aktiv nur mit vollständigen Umgebungsvariablen:
//   SYNC_TOKEN  GitHub Personal Access Token (Repo-Recht, Contents lesen/schreiben)
//   SYNC_KEY    langer Geheimschlüssel (für AES-256-GCM)
//   SYNC_REPO   "owner/repo" (z.B. Simeon0605/hugosmp-sell-bot)
//   SYNC_BRANCH optional, Standard "main" - ACHTUNG: dieses Repo nutzt "master"!
//
// Zwei Remote-Dateien (beide verschlüsselt, ohne SYNC_KEY unbrauchbar):
//   bot-sync.enc  = state.json + nmp-cache/*.json  (klein, kritisch, alle 5 Min)
//   bot-stats.enc = stats-history.json             (groß, unkritisch, max. alle 6 h)
// Die Aufteilung hält die Repo-History klein: Jeder Push erzeugt einen neuen
// Blob - die große Historie würde bei 5-Minuten-Takt den Explo... (s.u.)
// Wichtig: Sync nur auf EINER Instanz aktivieren (lokal + Render parallel
// würde sich gegenseitig überschreiben).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const logger = require('./logger');

const ROOT = path.join(__dirname, '..');
const SYNC_FILE = 'bot-sync.enc';       // kritisch: state.json + Token-Cache
const STATS_FILE = 'bot-stats.enc';     // unkritisch: Verdienst-/Online-Historie
const SYNC_INTERVAL_MS = 5 * 60 * 1000;        // kritische Daten: alle 5 Min prüfen/pushen
const STATS_INTERVAL_MS = 6 * 60 * 60 * 1000;  // Stats-Historie: höchstens alle 6 h
const SALT = 'fwm-state-sync-v1';
// Nur diese Pfade dürfen aus dem (externen) Paket wiederhergestellt werden
const RESTORE_ALLOWED = /^(state\.json|stats-history\.json|nmp-cache\/[A-Za-z0-9_.-]+\.json)$/;

function keyFromSecret(secret) {
  return crypto.scryptSync(secret, SALT, 32);
}

// true wenn Inhalt leer ist ("{}" oder leer) - prismarine-auth schreibt solche
// Platzhalter bei abgebrochenen/fehlgeschlagenen Logins. Diese DÜRFEN weder
// ins Backup noch zurück ins Projekt geschrieben werden (Vergiftungsschutz).
function isEmptyJson(content) {
  if (typeof content !== 'string') return false;
  const t = content.trim();
  return t === '' || t === '{}';
}

// Lokale Datei hat echten (nicht-leeren) Inhalt?
function localHasRealContent(abs) {
  try {
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return false;
    return !isEmptyJson(fs.readFileSync(abs, 'utf8'));
  } catch (e) { return false; }
}

// Restore-Regel (pur, testbar): Backup-Datei für diesen Pfad schreiben?
// 1. Leere Platzhalter nie. 2. Echte lokale Datei ist authoritative (schützt
// frischen Payroll-Ledger/Token-Cache bei Neustarts mit erhaltener Platte).
// 3. Sonst (flüchtige Platte: Datei fehlt) Backup übernehmen.
function shouldRestore(backupText, localAbs) {
  if (isEmptyJson(backupText)) return false;
  if (localHasRealContent(localAbs)) return false;
  return true;
}

class StateSync {
  constructor() {
    this.token = process.env.SYNC_TOKEN || '';
    this.key = process.env.SYNC_KEY || '';
    this.repo = process.env.SYNC_REPO || '';
    this.branch = process.env.SYNC_BRANCH || 'main';
    this.enabled = Boolean(
      this.token && this.key && this.repo && /^[^/\s]+\/[^/\s]+$/.test(this.repo)
    );
    this.timer = null;
    this.lastFingerprint = null;  // kritischer Block
    this.statsFingerprint = null; // Stats-Historie
    this.lastStatsPushAt = 0;
    if (!this.enabled && (this.token || this.key || this.repo)) {
      logger.log('[Sync] WARNUNG: SYNC_*-Variablen unvollständig - externer Sync ist AUS.');
    }
  }

  // Kritische Dateien: state.json (Payroll-Baseline, Ledger, Sell-Config)
  // und der Microsoft-Token-Cache. Klein (~kB) - darf oft pushed werden.
  // Keys IMMER in Linux-Form (Slash) - auch unter Windows: sonst passt die
  // Restore-Regex (nmp-cache\/...) nicht und der Token-Cache wird nie wieder
  // eingespielt. Leere "{}"-Platzhalter werden übersprungen (Vergiftungsschutz).
  collectCritical() {
    const files = {};
    const add = (rel) => {
      try {
        const abs = path.join(ROOT, rel);
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          const content = fs.readFileSync(abs, 'utf8');
          if (isEmptyJson(content)) return;
          files[rel.replace(/\\/g, '/')] = content;
        }
      } catch (e) { /* ignorieren */ }
    };
    add('state.json');
    try {
      const cacheDir = path.join(ROOT, 'nmp-cache');
      if (fs.existsSync(cacheDir)) {
        for (const f of fs.readdirSync(cacheDir)) {
          if (f.endsWith('.json')) add(path.join('nmp-cache', f));
        }
      }
    } catch (e) { /* ignore */ }
    return files;
  }

  // Stats-Historie: groß (~100 kB), ändert sich minütlich -> seltener pushen.
  collectStats() {
    const files = {};
    try {
      const abs = path.join(ROOT, 'stats-history.json');
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        files['stats-history.json'] = fs.readFileSync(abs, 'utf8');
      }
    } catch (e) { /* ignorieren */ }
    return files;
  }

  fingerprint(files) {
    const h = crypto.createHash('sha256');
    for (const name of Object.keys(files).sort()) {
      h.update(name);
      h.update(files[name]);
    }
    return h.digest('hex');
  }

  encrypt(payload) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', keyFromSecret(this.key), iv);
    const enc = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64');
  }

  decrypt(b64) {
    const buf = Buffer.from(b64, 'base64');
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const data = buf.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyFromSecret(this.key), iv);
    decipher.setAuthTag(tag);
    return JSON.parse(Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8'));
  }

  headers() {
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'fwm-bot-sync',
      'X-GitHub-Api-Version': '2022-11-28'
    };
  }

  apiPath(remoteName) {
    return `https://api.github.com/repos/${this.repo}/contents/${remoteName}?ref=${encodeURIComponent(this.branch)}`;
  }

  // Eine Remote-Datei wiederherstellen (schreibt nur erlaubte Pfade ins Projekt)
  async restoreFrom(remoteName) {
    try {
      const res = await fetch(this.apiPath(remoteName), {
        headers: { ...this.headers(), Accept: 'application/vnd.github.raw' }
      });
      if (res.status === 404) {
        logger.log(`[Sync] Keine externe Sicherung von ${remoteName} gefunden (erster Start?) - wird nach dem Login angelegt.`);
        return 0;
      }
      if (!res.ok) {
        logger.log(`[Sync] Restore ${remoteName} fehlgeschlagen (HTTP ${res.status}).`);
        return 0;
      }
      // Im Repo liegen die Rohbytes (GitHub dekodiert das Base64 beim PUT).
      const payload = this.decrypt(Buffer.from(await res.arrayBuffer()).toString('base64'));
      if (!payload || !payload.files || typeof payload.files !== 'object') {
        logger.log(`[Sync] Restore ${remoteName}: ungültiges Paket (entschlüsselt, aber leer).`);
        return 0;
      }
      let n = 0;
      for (const [rel, content] of Object.entries(payload.files)) {
        // Strikte Pfad-Validierung (kein Path-Traversing aus dem Paket)
        if (!RESTORE_ALLOWED.test(rel)) continue;
        const text = typeof content === 'string' ? content : JSON.stringify(content);
        const norm = path.normalize(rel.replace(/\\/g, '/'));
        if (norm.startsWith('..') || path.isAbsolute(norm)) continue;
        const abs = path.join(ROOT, norm);
        if (!shouldRestore(text, abs)) continue;
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, text);
        n++;
      }
      return n;
    } catch (e) {
      logger.log(`[Sync] Restore-Fehler (${remoteName}): ${(e && e.message) || e}`);
      return 0;
    }
  }

  // Beim Start: externen Stand wiederherstellen. Der externe Stand ist die
  // einzige wahre Quelle, wenn Sync aktiv ist (Host mit flüchtigem FS).
  async restore() {
    if (!this.enabled) return;
    const n1 = await this.restoreFrom(SYNC_FILE);
    const n2 = await this.restoreFrom(STATS_FILE);
    const total = n1 + n2;
    if (total > 0) {
      this.lastFingerprint = this.fingerprint(this.collectCritical());
      this.statsFingerprint = this.fingerprint(this.collectStats());
      logger.log(`[Sync] Externen Stand wiederhergestellt (${total} Dateien) - Tokens/Daten werden wiederverwendet.`);
    }
  }

  // Remote-Datei schreiben (SHA holen + PUT); gibt true bei Erfolg zurück
  async putFile(remoteName, payload) {
    let sha;
    const meta = await fetch(this.apiPath(remoteName), { headers: this.headers() });
    if (meta.ok) {
      const j = await meta.json();
      sha = j.sha;
    } else if (meta.status !== 404) {
      logger.log(`[Sync] Push ${remoteName}: Meta-Abfrage fehlgeschlagen (HTTP ${meta.status}).`);
      return false;
    }
    const res = await fetch(this.apiPath(remoteName), {
      method: 'PUT',
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'bot sync (encrypted)',
        content: this.encrypt(payload),
        branch: this.branch,
        ...(sha ? { sha } : {})
      })
    });
    if (!res.ok) {
      logger.log(`[Sync] Push ${remoteName} fehlgeschlagen (HTTP ${res.status}).`);
      return false;
    }
    return true;
  }

  // Externen Stand aktualisieren (nur wenn sich etwas geändert hat;
  // Stats-Historie zusätzlich per Zeitlimit geglättet)
  async push(force = false) {
    if (!this.enabled) return;
    try {
      const crit = this.collectCritical();
      if (Object.keys(crit).length > 0) {
        const fp = this.fingerprint(crit);
        if (force || fp !== this.lastFingerprint) {
          if (await this.putFile(SYNC_FILE, { v: 1, ts: Date.now(), files: crit })) {
            this.lastFingerprint = fp;
            logger.log(`[Sync] Kritische Sicherung aktualisiert (${Object.keys(crit).length} Dateien).`);
          }
        }
      }
      const stats = this.collectStats();
      if (Object.keys(stats).length > 0) {
        const fp = this.fingerprint(stats);
        const due = force || Date.now() - this.lastStatsPushAt >= STATS_INTERVAL_MS;
        if (due && fp !== this.statsFingerprint) {
          if (await this.putFile(STATS_FILE, { v: 1, ts: Date.now(), files: stats })) {
            this.statsFingerprint = fp;
            this.lastStatsPushAt = Date.now();
            logger.log('[Sync] Stats-Historie gesichert.');
          }
        }
      }
    } catch (e) {
      logger.log(`[Sync] Push-Fehler: ${(e && e.message) || e}`);
    }
  }

  start(manager) {
    if (!this.enabled || this.timer) return;
    this.timer = setInterval(() => { this.push().catch(() => {}); }, SYNC_INTERVAL_MS);
    if (manager) {
      // Direkt nach erfolgreichem Login (frische Tokens) kurz warten und pushen
      manager.on('spawn', () => {
        setTimeout(() => { this.push().catch(() => {}); }, 10000);
      });
    }
    logger.log('[Sync] Externer Sicherungs-Sync aktiv (kritisch alle 5 Min, Stats max. alle 6 h, verschlüsselt).');
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }
}

StateSync.RESTORE_ALLOWED = RESTORE_ALLOWED;
StateSync.isEmptyJson = isEmptyJson;
StateSync.shouldRestore = shouldRestore;
module.exports = StateSync;