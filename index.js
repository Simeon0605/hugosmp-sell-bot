// Friends with Money - 24/7 Farm-Bot mit Sell-Macro und Web-Interface

// Crash-Schutz GANZ AM ANFANG: Der 24/7-Bot darf niemals wegen eines
// einzelnen Fehlers komplett sterben (z.B. Microsoft-Auth-Zwischenschritte).
process.on('unhandledRejection', (err) => {
  try { require('./src/logger').log(`unhandledRejection: ${err && err.message}`); } catch (e) { /* ignore */ }
});
process.on('uncaughtException', (err) => {
  try { require('./src/logger').log(`uncaughtException: ${err && err.message}`); } catch (e) { /* ignore */ }
});

const fs = require('fs');
const path = require('path');
const logger = require('./src/logger');
const BotManager = require('./src/bot');
const SellMacro = require('./src/sell-macro');
const AfkGuard = require('./src/afk-guard');
const HourlyMaintenance = require('./src/hourly-maintenance');
const Payroll = require('./src/payroll');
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

const manager = new BotManager(config);
const sellMacro = new SellMacro(manager);
const afkGuard = new AfkGuard(config, manager);
const maintenance = new HourlyMaintenance(manager, sellMacro);
const payroll = new Payroll(manager, store);

// Hosting (z.B. Render.com) gibt den Port über die Umgebungsvariable PORT vor.
// Lokal gilt weiter der Port aus config.json (Standard 3000).
const webPort = process.env.PORT || (config.web && config.web.port) || 3000;
// Passwort optional per Umgebungsvariable überschreiben (empfohlen beim Hosting)
if (process.env.WEB_PASSWORD && config.web) {
  config.web.password = process.env.WEB_PASSWORD;
}
const app = createWeb(manager, sellMacro, config, payroll);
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

// Stabil laufen lassen, auch wenn irgendwo etwas undefiniertes passiert
// (Haupt-Handler stehen oben ganz am Anfang der Datei.)

manager.connect();
sellMacro.start();
afkGuard.start();
maintenance.start();
payroll.start();
