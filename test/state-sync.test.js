// Tests für StateSync: Verschlüsselungs-Roundtrip, Key-Trennung und
// Pfad-Validierung beim Restore (alles ohne Netzwerk).
const test = require('node:test');
const assert = require('node:assert');
const StateSync = require('../src/state-sync');

function makeSync(key = 'geheim') {
  process.env.SYNC_TOKEN = 'token-x';
  process.env.SYNC_KEY = key;
  process.env.SYNC_REPO = 'owner/repo';
  return new StateSync();
}

test('encrypt/decrypt-Roundtrip erhält alle Dateien exakt', () => {
  const s = makeSync();
  const payload = {
    v: 1,
    ts: Date.now(),
    files: {
      'state.json': '{"sell":{"enabled":true}}',
      'nmp-cache/63bd44_live-cache.json': '{"access_token":"a","refresh_token":"r"}'
    }
  };
  const back = s.decrypt(s.encrypt(payload));
  assert.deepStrictEqual(back.files, payload.files);
});

test('falscher Key kann nicht entschlüsseln (GCM-Auth-Tag)', () => {
  const enc = makeSync('key-eins').encrypt({ v: 1, files: { 'state.json': '{}' } });
  const sZwei = makeSync('key-zwei');
  assert.throws(() => sZwei.decrypt(enc));
});

test('RESTORE_ALLOWED blockiert Path-Traversing und fremde Pfade', () => {
  const re = StateSync.RESTORE_ALLOWED;
  assert.ok(re.test('state.json'));
  assert.ok(re.test('stats-history.json'));
  assert.ok(re.test('nmp-cache/63bd44_live-cache.json'));
  assert.ok(!re.test('../evil.json'));
  assert.ok(!re.test('nmp-cache/../../evil.json'));
  assert.ok(!re.test('src/bot.js'));
  assert.ok(!re.test('/etc/passwd'));
  assert.ok(!re.test('nmp-cache/sub/dir_x.json'));
});

test('enabled nur bei vollständigen SYNC_*-Variablen', () => {
  const saved = {
    SYNC_TOKEN: process.env.SYNC_TOKEN,
    SYNC_KEY: process.env.SYNC_KEY,
    SYNC_REPO: process.env.SYNC_REPO
  };
  delete process.env.SYNC_TOKEN;
  assert.strictEqual(new StateSync().enabled, false);
  delete process.env.SYNC_KEY;
  assert.strictEqual(new StateSync().enabled, false);
  process.env.SYNC_TOKEN = 't';
  process.env.SYNC_KEY = 'k';
  process.env.SYNC_REPO = 'nicht-gueltig'; // ohne owner/repo-Format
  assert.strictEqual(new StateSync().enabled, false);
  process.env.SYNC_REPO = 'owner/repo';
  assert.strictEqual(new StateSync().enabled, true);
  // Umgebungsvariablen der übrigen Test-Dateien nicht verändern
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

test('isEmptyJson erkennt leere Platzhalter', () => {
  assert.strictEqual(StateSync.isEmptyJson('{}'), true);
  assert.strictEqual(StateSync.isEmptyJson('  {} \n'), true);
  assert.strictEqual(StateSync.isEmptyJson(''), true);
  assert.strictEqual(StateSync.isEmptyJson('{"a":1}'), false);
  assert.strictEqual(StateSync.isEmptyJson('null'), false);
});

test('shouldRestore: leeres Backup nie, echte lokale Datei gewinnt', () => {
  const os = require('os');
  const fsx = require('fs');
  const pathx = require('path');
  const dir = fsx.mkdtempSync(pathx.join(os.tmpdir(), 'synctest-'));
  const missing = pathx.join(dir, 'nicht-da.json');
  const emptyLocal = pathx.join(dir, 'leer.json');
  const realLocal = pathx.join(dir, 'echt.json');
  fsx.writeFileSync(emptyLocal, '{}');
  fsx.writeFileSync(realLocal, '{"token":"echt"}');
  // Leeres Backup wird nie geschrieben (Vergiftungsschutz)
  assert.strictEqual(StateSync.shouldRestore('{}', missing), false);
  // Echtes Backup auf fehlende lokale Datei -> schreiben (flüchtige Platte)
  assert.strictEqual(StateSync.shouldRestore('{"token":"x"}', missing), true);
  // Echtes Backup auf "{}"-verseuchte lokale Datei -> ersetzen ist OK
  assert.strictEqual(StateSync.shouldRestore('{"token":"x"}', emptyLocal), true);
  // Echtes Backup auf ECHTE lokale Datei -> lokal gewinnt (Ledger-Schutz)
  assert.strictEqual(StateSync.shouldRestore('{"token":"alt"}', realLocal), false);
});
test('restore liest die Rohbytes, so wie GitHub sie nach dem PUT ausliefert', async (t) => {
  const s = makeSync();
  const stored = Buffer.from(s.encrypt({ v: 1, files: { 'state.json': '{}' } }), 'base64');
  t.mock.method(global, 'fetch', async () => new Response(stored));
  let decrypted;
  const decrypt = s.decrypt.bind(s);
  s.decrypt = (b64) => (decrypted = decrypt(b64));
  await s.restoreFrom('bot-sync.enc');
  assert.deepStrictEqual(decrypted.files, { 'state.json': '{}' });
});
