// Friends with Money - 24/7 Farm-Bot mit Sell-Macro und Web-Interface

const fs = require('fs');
const path = require('path');
const logger = require('./src/logger');

// --- Crash-Schutz GANZ AM ANFANG ---
// Ein Prozess mit unzuverlässigem internem Zustand darf nicht einfach
// weiterlaufen (frühere Version: nur geloggt -> der Bot "limpfte" weiter,
// z.B. mit halbierten Auszahlungen). Jetzt: Log + kontrolletes Beenden;
// der Hoster (z.B. Render) startet den Prozess danach automatisch neu.
const refs = { manager: null };
let shuttingDown = false;
function shutdown(reason, code) {
  if (shuttingDown) return;
  shuttingDown = true;
  try { logger.log(`Prozess wird beendet: ${reason}`); } catch (e) { /* ignore */ }
  try { if (refs.manager) refs.manager.disconnect(); } catch (e) { /* ignore */ }
  // Kurzer Raum für Log-Flush, dann hart beenden (Hoster startet neu).
  setTimeout(() => process.exit(code), 300);
}
process.on('unhandledRejection', (err) => {
  try { logger.log(`unhandledRejection: ${(err && err.message) || err}`); } catch (e) { /* ignore */ }
  shutdown('unhandledRejection', 1);
});
process.on('uncaughtException', (err) => {
  try { logger.log(`uncaughtException: ${(err && err.message) || err}`); } catch (e) { /* ignore */ }
  shutdown('uncaughtException', 1);
});
process.on('SIGTERM', () => shutdown('SIGTERM (Hosting-Neustart)', 0));
process.on('SIGINT', () => shutdown('SIGINT', 0));

const BotManager = require('./src/bot');
const SellMacro = require('./src/sell-macro');
const AfkGuard = require('./src/afk-guard');
const HourlyMaintenance = require('./src/hourly-maintenance');
const Payroll = require('./src/payroll');
const StatsTracker = require('./src/stats-tracker');
const StateSync = require('./src/state-sync');
const Monitor = require('./src/monitor');
const store = require('./src/store');
const { createWeb } = require('./src/web');

const ROOT = __dirname;
const CONFIG_FILE = path.join(ROOT, 'config.json');
const EXAMPLE_FILE = path.join(ROOT, 'config.example.json');

// Beim allerersten Start config.json aus der Vorlage anlegen
if (!fs.existsSync(CONFIG_FILE)) {
  fs.copyFileSync(EXAMPLE_FILE, CONFIG_FILE);
  logger.log('config.json wurde aus config.example.json erstellt - bitte anpassen!');
}

let config;
try {
  config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
} catch (e) {
  logger.log(`config.json ist kein gültiges JSON: ${e.message}`);
  process.exit(1);
}

// Beim Hosting (z.B. Render.com) gibt es keine config.json mit echten Werten -
// dort werden Server und Account über Umgebungsvariablen gesetzt (Render-Dashboard).
if (config.server) {
  if (process.env.SERVER_HOST) config.server.host = process.env.SERVER_HOST;
  if (process.env.SERVER_PORT) config.server.port = Number(process.env.SERVER_PORT);
  if (process.env.SERVER_VERSION) config.server.version = process.env.SERVER_VERSION;
}
if (config.account) {
  if (process.env.ACCOUNT_USERNAME) config.account.username = process.env.ACCOUNT_USERNAME;
  if (process.env.ACCOUNT_AUTH) config.account.auth = process.env.ACCOUNT_AUTH;
}

async function main() {
  // Externen Sicherungsstand WIEDERHERSTELLEN (Microsoft-Token-Cache,
  // state.json, stats-history.json). Nur aktiv, wenn SYNC_TOKEN/SYNC_KEY/
  // SYNC_REPO gesetzt sind. Auf Hostern mit flüchtigem Dateisystem (Render
  // Free) ist das der Grund, warum der Bot nach Neustarts NICHT mehr neu
  // bei Microsoft anmelden muss. Muss VOR allen Modulen laufen (sie lesen
  // state.json und den Token-Cache beim Konstruieren).
  const sync = new StateSync();
  await sync.restore();

  const manager = new BotManager(config);
  refs.manager = manager;
  const sellMacro = new SellMacro(manager);
  const afkGuard = new AfkGuard(config, manager);
  const maintenance = new HourlyMaintenance(manager, sellMacro);
  const payroll = new Payroll(manager, store);
  const stats = new StatsTracker(manager, sellMacro);
  const monitor = new Monitor();

  // Hosting (z.B. Render.com) gibt den Port über die Umgebungsvariable PORT vor.
  // Lokal gilt weiter der Port aus config.json (Standard 3000).
  const webPort = process.env.PORT || (config.web && config.web.port) || 3000;
  // Passwort optional per Umgebungsvariable überschreiben (empfohlen beim Hosting)
  if (process.env.WEB_PASSWORD && config.web) {
    config.web.password = process.env.WEB_PASSWORD;
  }
  const app = createWeb(manager, sellMacro, config, payroll, stats, monitor);
  const server = app.listen(webPort, () => {
    logger.log(`Web-Interface läuft auf http://localhost:${webPort}`);
  });
  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      logger.log(`Port ${webPort} ist schon belegt - läuft evtl. schon eine andere Instanz? Programm wird beendet.`);
    } else {
      logger.log(`Web-Server-Fehler: ${err && err.message}`);
    }
    process.exit(1);
  });

  manager.connect();
  sellMacro.start();
  afkGuard.start();
  maintenance.start();
  payroll.start();
  stats.start();
  monitor.start();
  sync.start(manager);
}

main().catch((e) => {
  logger.log(`Start fehlgeschlagen: ${(e && e.message) || e}`);
  process.exit(1);
});
