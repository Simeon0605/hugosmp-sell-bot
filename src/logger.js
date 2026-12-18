// Logger mit Ring-Puffer: schreibt in die Konsole und merkt sich die letzten
// Zeilen, damit das Web-Interface sie anzeigen kann.
const MAX_LINES = 300;
const lines = [];

function toText(a) {
  if (typeof a === 'string') return a;
  try { return JSON.stringify(a); } catch (e) { return String(a); }
}

function log(...args) {
  const line = `[${new Date().toLocaleTimeString('de-DE')}] ${args.map(toText).join(' ')}`;
  lines.push(line);
  if (lines.length > MAX_LINES) lines.shift();
  console.log(line);
}

function getLines(n = 100) {
  return lines.slice(-n);
}

module.exports = { log, getLines };
