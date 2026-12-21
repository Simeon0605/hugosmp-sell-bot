// Leichtgewichtiges Ressourcen-Monitoring:
// RSS, Heap, externe Memory, CPU% und Event-Loop-Lag werden regelmäßig
// gemessen, sparsam geloggt und dem Dashboard über /api/status bereitgestellt.
// Der Monitor selbst kostet messbar wenig (process.memoryUsage/cpuUsage-
// Aufrufe + ein Event-Loop-Histogramm pro Minute).
const { monitorEventLoopDelay } = require('perf_hooks');
const logger = require('./logger');

const SAMPLE_MS = 60 * 1000;          // Messung alle 60 Sekunden
const LOG_EVERY_MS = 10 * 60 * 1000;  // Log-Zusammenfassung alle 10 Minuten
const WARN_RSS_MB = 450;              // Warnschwelle (512-MB-Container)
const WARN_CPU_PCT = 90;
const WARN_LAG_MS = 500;

const round1 = (n) => Math.round(n * 10) / 10;

class Monitor {
  constructor() {
    this.timer = null;
    this.latest = null;
    this.lastCpu = process.cpuUsage();
    this.lastCpuAt = Date.now();
    this.lastLogAt = 0;
    this.histogram = monitorEventLoopDelay({ resolution: 20 });
  }

  start() {
    if (this.timer) return;
    this.histogram.enable();
    this.timer = setInterval(() => this.tick(), SAMPLE_MS);
    logger.log('[Monitor] Ressourcen-Monitoring aktiv (Messung/min, Log alle 10 Min).');
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    try { this.histogram.disable(); } catch (e) { /* ignore */ }
  }

  // CPU-Auslastung seit der letzten Messung (in % eines Kerns; >100 = Multi-Core)
  cpuPercent(elapsedMs) {
    const usage = process.cpuUsage(this.lastCpu);
    this.lastCpu = process.cpuUsage();
    const cpuMs = (usage.user + usage.system) / 1000;
    if (elapsedMs <= 0) return 0;
    return Math.round((cpuMs / elapsedMs) * 100);
  }

  tick() {
    const now = Date.now();
    const elapsed = now - this.lastCpuAt;
    this.lastCpuAt = now;
    const m = process.memoryUsage();
    let lagP99Ms = 0;
    try {
      lagP99Ms = round1(this.histogram.percentile(99) / 1e6);
      this.histogram.reset();
    } catch (e) { /* Histogramm evtl. nicht aktiv */ }
    const s = {
      t: now,
      rssMb: round1(m.rss / 1048576),
      heapUsedMb: round1(m.heapUsed / 1048576),
      heapTotalMb: round1(m.heapTotal / 1048576),
      externalMb: round1(m.external / 1048576),
      cpuPct: this.cpuPercent(elapsed),
      lagP99Ms,
      uptimeSec: Math.floor(process.uptime())
    };
    this.latest = s;

    const noteworthy = s.rssMb >= WARN_RSS_MB || s.cpuPct >= WARN_CPU_PCT || s.lagP99Ms >= WARN_LAG_MS;
    if (noteworthy || now - this.lastLogAt >= LOG_EVERY_MS) {
      this.lastLogAt = now;
      logger.log(`[Monitor] RSS ${s.rssMb} MB | Heap ${s.heapUsedMb}/${s.heapTotalMb} MB | CPU ${s.cpuPct}% | Loop-Lag p99 ${s.lagP99Ms} ms | Laufzeit ${Math.floor(s.uptimeSec / 3600)}h${noteworthy ? ' (AUFFÄLLIG)' : ''}`);
    }
  }

  sample() {
    return this.latest;
  }
}

module.exports = Monitor;
