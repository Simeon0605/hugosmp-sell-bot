// Friends with Money – Dashboard-Logik
"use strict";

const $ = (id) => document.getElementById(id);
const POLL_MS = 2500;

let token = localStorage.getItem("fwm_token") || "";
let pollTimer = null;
let payrollData = null;
let statsTimer = null;
let statsRange = "24h";
let lastStats = null;
const STATS_POLL_MS = 30000;

/* ---------- Helpers ---------- */

function show(id, on) {
  $(id).classList.toggle("hidden", !on);
}

function fmtTime(ts) {
  if (!ts) return "–";
  return new Date(ts).toLocaleTimeString("de-DE");
}

function fmtUptime(sec) {
  if (!sec) return "–";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function fmtCoins(n) {
  if (n == null) return "–";
  return new Intl.NumberFormat("de-DE").format(n);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || "GET",
    headers: {
      "Content-Type": "application/json",
      "x-auth": token
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  if (res.status === 401) {
    logout(false);
    throw new Error("Nicht eingeloggt");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Fehler (${res.status})`);
  return data;
}

function showMsg(el, text, ok = true) {
  el.textContent = text;
  el.classList.toggle("error", !ok);
  clearTimeout(el._timer);
  el._timer = setTimeout(() => { el.textContent = ""; }, 5000);
}

// Eingabefelder nur überschreiben, wenn sie gerade nicht im Fokus sind
function setVal(el, value) {
  if (el === document.activeElement) return;
  if (String(el.value) !== String(value ?? "")) el.value = value ?? "";
}

/* ---------- Login / Logout ---------- */

function enterApp() {
  show("login-view", false);
  show("app-view", true);
  refresh();
  if (!pollTimer) pollTimer = setInterval(refresh, POLL_MS);
  refreshStats();
  if (!statsTimer) statsTimer = setInterval(refreshStats, STATS_POLL_MS);
}

function logout(clear = true) {
  if (clear) localStorage.removeItem("fwm_token");
  token = "";
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  if (statsTimer) { clearInterval(statsTimer); statsTimer = null; }
  show("app-view", false);
  show("login-view", true);
}

async function doLogin() {
  const pw = $("login-password").value;
  $("login-error").textContent = "";
  try {
    const data = await fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: pw })
    }).then((r) => r.json());
    if (data.token) {
      token = data.token;
      localStorage.setItem("fwm_token", token);
      $("login-password").value = "";
      enterApp();
    } else {
      $("login-error").textContent = data.error || "Login fehlgeschlagen";
    }
  } catch (e) {
    $("login-error").textContent = "Server nicht erreichbar";
  }
}

/* ---------- Status rendern ---------- */

function renderLog(el, entries) {
  const nearBottom =
    el.scrollTop + el.clientHeight >= el.scrollHeight - 40;
  el.replaceChildren();
  if (!entries.length) {
    const d = document.createElement("div");
    d.className = "log-empty";
    d.textContent = "— noch nichts zu sehen —";
    el.appendChild(d);
    return;
  }
  for (const entry of entries) {
    const line = document.createElement("div");
    line.className = "chatline";
    const time = document.createElement("span");
    time.className = "time";
    time.textContent = fmtTime(entry.time);
    const text = document.createElement("span");
    text.className = "text";
    text.textContent = entry.text ?? "";
    line.append(time, text);
    el.appendChild(line);
  }
  if (nearBottom) el.scrollTop = el.scrollHeight;
}

function render(data) {
  const b = data.bot;
  const sell = data.sell;

  // Kopf-Badge
  const badge = $("status-badge");
  if (b.connected) {
    badge.textContent = "Online";
    badge.className = "badge online";
  } else if (b.connecting) {
    badge.textContent = "Verbinde ...";
    badge.className = "badge connecting";
  } else {
    badge.textContent = b.nextReconnectInSec != null
      ? `Offline (Retry in ${b.nextReconnectInSec}s)`
      : "Offline";
    badge.className = "badge offline";
  }

  // Verbinden/Trennen-Buttons je nach Zustand
  show("connect-btn", !b.connected && !b.connecting);
  show("disconnect-btn", b.connected || b.connecting);

  // Microsoft-Login-Banner
  if (b.needsLogin && b.loginCode) {
    show("login-banner", true);
    $("login-code").textContent = b.loginCode.code || "?";
    const uri = b.loginCode.uri || "https://www.microsoft.com/link";
    $("login-uri").href = uri;
    $("login-uri").textContent = uri.replace(/^https?:\/\//, "");
  } else {
    show("login-banner", false);
  }

  // Status-Karte
  $("st-username").textContent = b.username;
  $("st-server").textContent = `${b.host}:${b.port} (${b.version})`;
  $("st-ping").textContent = b.ping != null ? `${b.ping} ms` : "–";
  $("st-pos").textContent = b.position || "–";
  $("st-uptime").textContent = fmtUptime(b.uptimeSec);
  $("st-sellcount").textContent = b.sellCount != null ? b.sellCount : "–";
  $("st-lastsell").textContent = b.lastSellAt ? fmtTime(b.lastSellAt) : "–";
  $("st-reconnect").textContent =
    b.nextReconnectInSec != null ? `in ${b.nextReconnectInSec}s` : "–";

  if (b.health != null) {
    $("st-health").textContent = `${b.health} / 20`;
    $("bar-health").style.width = `${Math.min(100, (b.health / 20) * 100)}%`;
    $("st-food").textContent = `${b.food} / 20`;
    $("bar-food").style.width = `${Math.min(100, (b.food / 20) * 100)}%`;
  } else {
    $("st-health").textContent = "–";
    $("bar-health").style.width = "0%";
    $("st-food").textContent = "–";
    $("bar-food").style.width = "0%";
  }

  $("st-balance").textContent = b.balance != null ? fmtCoins(b.balance) : "–";

  // Server-Last (Ressourcen-Monitor)
  const mon = data.monitor;
  $("st-monitor").textContent = mon
    ? `RAM ${mon.rssMb} MB · CPU ${mon.cpuPct} %`
    : "–";

  // Payroll-Karte
  payrollData = data.payroll;
  renderPayroll();

  // Sell-Macro-Karte
  const on = !!sell.enabled;
  $("sell-toggle").checked = on;
  const label = $("sell-state-label");
  label.textContent = on ? "AN" : "Aus";
  label.classList.toggle("on", on);
  setVal($("sell-command"), sell.command);
  setVal($("sell-interval"), sell.intervalSeconds ?? 10);
  setVal($("sell-threshold"), sell.fullThreshold);
  $("sell-whenfull").checked = !!sell.sellWhenFull;

  // Logs
  renderLog(
    $("bot-log"),
    (data.logs || []).map((text) => ({ text }))
  );
}

function renderPayroll() {
  const pr = payrollData;
  if (!pr) return;

  $("pr-balance").textContent = pr.balance != null ? fmtCoins(pr.balance) : "–";
  $("pr-profit").textContent =
    pr.profit != null ? fmtCoins(pr.profit) : "–";
  $("pr-lastpaid").textContent = pr.lastPaidAt ? fmtTime(pr.lastPaidAt) : "–";

  const on = !!pr.enabled;
  $("pr-toggle").checked = on;
  const label = $("pr-state-label");
  label.textContent = on
    ? `Automatik: AN (täglich um ${pr.time})`
    : "Automatik: Aus";
  label.classList.toggle("on", on);
  setVal($("pr-time"), pr.time || "18:00");

  renderPayrollWarnings(pr);
  renderPayrollHistory(pr);

  // Spieler-Liste
  const list = $("pr-players");
  list.replaceChildren();
  if (!pr.players || !pr.players.length) {
    const empty = document.createElement("div");
    empty.className = "muted small";
    empty.textContent = "Noch niemand eingetragen.";
    list.appendChild(empty);
    return;
  }
  pr.players.forEach((pl, i) => {
    const row = document.createElement("div");
    row.className = "pr-row";

    const name = document.createElement("span");
    name.className = "pr-name";
    name.textContent = pl.name;

    const share = document.createElement("span");
    share.className = "pr-share";
    const amount =
      pr.profit != null && pr.profit > 0
        ? ` → ${pl.text || fmtCoins(pl.amount || 0)} Coins`
        : "";
    share.textContent = `${pl.share} %${amount}`;

    const del = document.createElement("button");
    del.className = "btn small ghost pr-remove";
    del.textContent = "✕";
    del.addEventListener("click", () => removePlayer(i));

    row.append(name, share, del);
    list.appendChild(row);
  });
}

const TX_STATUS = {
  confirmed: "bestätigt",
  unconfirmed: "UNBESTÄTIGT",
  pending: "offen",
  resolved_paid: "geklärt: bezahlt",
  resolved_failed: "geklärt: fehlgeschlagen"
};

// Unbestätigte Zahlungen: Warnung + Klären-Buttons.
// Solange eine solche Zahlung offen ist, ist die Payroll-Automatik gesperrt
// (Schutz vor Doppel-Auszahlungen nach Crash/Disconnect).
function renderPayrollWarnings(pr) {
  const unEl = $("pr-unconfirmed");
  const open = pr.unconfirmed || [];
  if (!open.length) {
    show("pr-unconfirmed", false);
    unEl.replaceChildren();
    return;
  }
  show("pr-unconfirmed", true);
  unEl.replaceChildren();
  for (const tx of open) {
    const box = document.createElement("div");
    const p = document.createElement("p");
    p.className = "small";
    const who = (tx.players || [])
      .filter((x) => x.amount > 0)
      .map((x) => `${x.name}: ${fmtCoins(x.amount)}`)
      .join(", ") || "–";
    p.textContent = `⚠ Unbestätigte Zahlung (${fmtTime(tx.ts)}, erwartet ${fmtCoins(tx.expectedTotal)}): ${who}. Hat der Server bezahlt? Bis zur Klärung ist die Automatik gesperrt.`;
    const row = document.createElement("div");
    row.className = "btn-row";
    const yes = document.createElement("button");
    yes.className = "btn small";
    yes.textContent = "✅ Bezahlt – Baseline setzen";
    yes.addEventListener("click", () => resolveTx(tx.id, "paid"));
    const no = document.createElement("button");
    no.className = "btn small";
    no.textContent = "❌ Nicht bezahlt – erneut versuchen";
    no.addEventListener("click", () => resolveTx(tx.id, "failed"));
    row.append(yes, no);
    box.append(p, row);
    unEl.appendChild(box);
  }
}

// Verlauf der letzten Zahlungen (aus dem persistenten Ledger in state.json)
function renderPayrollHistory(pr) {
  const txEl = $("pr-tx");
  const txs = pr.transactions || [];
  txEl.replaceChildren();
  if (!txs.length) return;
  const head = document.createElement("div");
  head.className = "muted small";
  head.textContent = "Letzte Zahlungen:";
  txEl.appendChild(head);
  for (const tx of txs) {
    const line = document.createElement("div");
    line.className = "pr-txline small";
    const label = TX_STATUS[tx.status] || tx.status;
    line.textContent = `${fmtTime(tx.ts)} · ${fmtCoins(tx.expectedTotal)} · ${label}${tx.note ? ` · ${tx.note}` : ""}`;
    txEl.appendChild(line);
  }
}

async function resolveTx(id, resolution) {
  try {
    const r = await api("/api/payroll/resolve", {
      method: "POST",
      body: { id, resolution }
    });
    payrollData = r.payroll;
    showMsg($("pr-msg"), resolution === "paid"
      ? "Zahlung als bezahlt geklärt – Baseline aktualisiert."
      : "Zahlung als fehlgeschlagen geklärt – Baseline unverändert, du kannst erneut auszahlen.");
    renderPayroll();
  } catch (err) {
    showMsg($("pr-msg"), err.message, false);
  }
}

async function refresh() {
  try {
    const data = await api("/api/status");
    render(data);
  } catch (e) {
    // 401 -> logout passiert in api(); andere Fehler ignorieren (nächster Poll)
  }
}

/* ---------- Aktionen ---------- */

$("login-btn").addEventListener("click", doLogin);
$("login-password").addEventListener("keydown", (e) => {
  if (e.key === "Enter") doLogin();
});

$("logout-btn").addEventListener("click", () => logout());

$("reconnect-btn").addEventListener("click", async () => {
  try {
    await api("/api/reconnect", { method: "POST" });
  } catch (e) {
    showMsg($("cmd-msg"), e.message, false);
  }
});

$("relogin-btn").addEventListener("click", async () => {
  try {
    await api("/api/relogin", { method: "POST" });
    showMsg($("cmd-msg"), "Neuer Microsoft-Login gestartet – der Code erscheint oben im blauen Banner.");
  } catch (e) {
    showMsg($("cmd-msg"), e.message, false);
  }
  refresh();
});

$("connect-btn").addEventListener("click", async () => {
  try {
    await api("/api/connect", { method: "POST" });
    showMsg($("cmd-msg"), "Bot verbindet sich ...");
  } catch (e) {
    showMsg($("cmd-msg"), e.message, false);
  }
  refresh();
});

$("disconnect-btn").addEventListener("click", async () => {
  try {
    await api("/api/disconnect", { method: "POST" });
    showMsg($("cmd-msg"), "Bot getrennt.");
  } catch (e) {
    showMsg($("cmd-msg"), e.message, false);
  }
  refresh();
});

$("sell-toggle").addEventListener("change", async (e) => {
  try {
    await api("/api/sell/toggle", {
      method: "POST",
      body: { enabled: e.target.checked }
    });
    showMsg($("sell-msg"), e.target.checked ? "Sell-Macro AN" : "Sell-Macro AUS");
  } catch (err) {
    showMsg($("sell-msg"), err.message, false);
    refresh();
  }
});

$("sell-save").addEventListener("click", async () => {
  try {
    await api("/api/sell/config", {
      method: "POST",
      body: {
        command: $("sell-command").value,
        intervalSeconds: +$("sell-interval").value || 10,
        fullThreshold: +$("sell-threshold").value || 30,
        sellWhenFull: $("sell-whenfull").checked
      }
    });
    showMsg($("sell-msg"), "Gespeichert ✓");
    await refresh();
  } catch (e) {
    showMsg($("sell-msg"), e.message, false);
  }
});

$("sell-now").addEventListener("click", async () => {
  try {
    await api("/api/sell/now", { method: "POST" });
    showMsg($("sell-msg"), "Verkauf ausgeführt ✓");
    refresh();
  } catch (e) {
    showMsg($("sell-msg"), e.message, false);
  }
});

/* ---------- Payroll ---------- */

$("pr-toggle").addEventListener("change", async (e) => {
  try {
    const r = await api("/api/payroll", {
      method: "POST",
      body: { enabled: e.target.checked }
    });
    payrollData = r.payroll;
    showMsg($("pr-msg"), e.target.checked
      ? `Automatik AN – zahlt täglich um ${r.payroll.time}`
      : "Automatik AUS");
    renderPayroll();
  } catch (err) {
    showMsg($("pr-msg"), err.message, false);
    refresh();
  }
});

$("pr-time").addEventListener("change", async () => {
  const time = $("pr-time").value;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    showMsg($("pr-msg"), "Uhrzeit im Format HH:MM angeben (z.B. 18:00)", false);
    return;
  }
  try {
    const r = await api("/api/payroll", {
      method: "POST",
      body: { time }
    });
    payrollData = r.payroll;
    showMsg($("pr-msg"), `Auszahlungszeit gespeichert: ${time}`);
    renderPayroll();
  } catch (err) {
    showMsg($("pr-msg"), err.message, false);
  }
});

async function addPlayer() {
  const name = $("pr-new-name").value.trim();
  const share = Math.round(+$("pr-new-share").value);
  if (!/^[A-Za-z0-9_]{1,16}$/.test(name)) {
    showMsg($("pr-msg"), "Name: nur Buchstaben/Zahlen, max. 16 Zeichen", false);
    return;
  }
  if (!(share >= 1 && share <= 100)) {
    showMsg($("pr-msg"), "Anteil muss zwischen 1 und 100 liegen", false);
    return;
  }
  const players = (payrollData?.players || []).slice();
  if (players.some((pl) => pl.name.toLowerCase() === name.toLowerCase())) {
    showMsg($("pr-msg"), `${name} ist schon eingetragen`, false);
    return;
  }
  players.push({ name, share });
  const sum = players.reduce((s, pl) => s + pl.share, 0);
  if (sum > 100) {
    showMsg($("pr-msg"), `Anteile wären zusammen ${sum} % – maximal 100 % erlaubt`, false);
    return;
  }
  try {
    const r = await api("/api/payroll", {
      method: "POST",
      body: { players }
    });
    payrollData = r.payroll;
    $("pr-new-name").value = "";
    $("pr-new-share").value = "";
    const rest = 100 - sum;
    showMsg($("pr-msg"), rest > 0
      ? `${name} hinzugefügt (zusammen ${sum} % – Bot behält ${rest} %)`
      : `${name} hinzugefügt (zusammen ${sum} %)`);
    renderPayroll();
  } catch (err) {
    showMsg($("pr-msg"), err.message, false);
  }
}
$("pr-add").addEventListener("click", addPlayer);
["pr-new-name", "pr-new-share"].forEach((id) =>
  $(id).addEventListener("keydown", (e) => { if (e.key === "Enter") addPlayer(); })
);

async function removePlayer(index) {
  const players = (payrollData?.players || []).slice();
  if (index < 0 || index >= players.length) return;
  const [removed] = players.splice(index, 1);
  try {
    const r = await api("/api/payroll", {
      method: "POST",
      body: { players }
    });
    payrollData = r.payroll;
    showMsg($("pr-msg"), `${removed.name} entfernt`);
    renderPayroll();
  } catch (err) {
    showMsg($("pr-msg"), err.message, false);
  }
}

$("pr-run").addEventListener("click", async () => {
  $("pr-run").disabled = true;
  try {
    const r = await api("/api/payroll/run", { method: "POST" });
    if (r.unconfirmed) {
      showMsg($("pr-msg"), r.message || "Zahlung unbestätigt – bitte im Dashboard klären.", false);
    } else if (r.message) {
      showMsg($("pr-msg"), r.message);
    } else if (r.total != null) {
      const who = (r.results || [])
        .map((x) => `${x.name}: ${x.text || fmtCoins(x.amount)}`)
        .join(", ");
      showMsg($("pr-msg"), `Ausgezahlt + bestätigt: ${fmtCoins(r.total)} Coins (Gewinn ${fmtCoins(r.profit)})${who ? " – " + who : ""}`);
    } else {
      showMsg($("pr-msg"), "Fertig.");
    }
  } catch (err) {
    showMsg($("pr-msg"), err.message, false);
  }
  refresh();
});

async function doPay() {
  try {
    await api("/api/pay", {
      method: "POST",
      body: { player: $("pay-player").value, amount: $("pay-amount").value }
    });
    showMsg($("pay-msg"), `/pay gesendet ✓`);
  } catch (e) {
    showMsg($("pay-msg"), e.message, false);
  }
}
$("pay-btn").addEventListener("click", doPay);
["pay-player", "pay-amount"].forEach((id) =>
  $(id).addEventListener("keydown", (e) => { if (e.key === "Enter") doPay(); })
);

$("cmd-btn").addEventListener("click", async () => {
  try {
    const data = await api("/api/command", {
      method: "POST",
      body: { command: $("cmd-input").value }
    });
    showMsg($("cmd-msg"), `Gesendet: ${data.sent}`);
  } catch (e) {
    showMsg($("cmd-msg"), e.message, false);
  }
});
$("cmd-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("cmd-btn").click();
});

$("chat-btn").addEventListener("click", async () => {
  try {
    await api("/api/chat", {
      method: "POST",
      body: { message: $("chat-input").value }
    });
    showMsg($("cmd-msg"), "Chat gesendet ✓");
  } catch (e) {
    showMsg($("cmd-msg"), e.message, false);
  }
});
$("chat-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("chat-btn").click();
});

/* ---------- Stats & Graphen ---------- */

function fmtCompact(n) {
  if (n == null) return "–";
  const abs = Math.abs(n);
  if (abs >= 1e6) return (n / 1e6).toFixed(2).replace(".", ",") + "M";
  if (abs >= 1e3) return (n / 1e3).toFixed(1).replace(".", ",") + "k";
  return new Intl.NumberFormat("de-DE").format(Math.round(n));
}

function fmtDur(ms) {
  if (ms == null) return "–";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

async function refreshStats() {
  try {
    const data = await api(`/api/stats/history?range=${statsRange}`);
    lastStats = data;
    renderStats();
  } catch (e) {
    // Fehler stillschweigend ignorieren – nächster Poll (30 s) versucht es erneut
  }
}

function renderHealth(h) {
  const el = $("stats-health");
  if (!h) { el.textContent = "–"; el.className = "stats-health muted small"; return; }
  const alerts = h.alerts || [];
  if (!h.online) {
    el.textContent = "Bot offline" + (h.offlineSince ? ` (seit ${fmtDur(Date.now() - h.offlineSince)})` : "");
    el.className = "stats-health warn small";
  } else if (alerts.length) {
    el.textContent = alerts[0];
    el.className = "stats-health warn small";
  } else if (h.sellingEnabled === false) {
    el.textContent = "Bot online – Sell-Macro ist AUS";
    el.className = "stats-health muted small";
  } else {
    el.textContent = "Bot online, verkauft ✓";
    el.className = "stats-health ok small";
  }
}

function renderStats() {
  const st = lastStats;
  if (!st) return;
  const s = st.summary || {};
  $("sg-earned").textContent = s.earned != null ? fmtCoins(s.earned) : "–";
  $("sg-sells").textContent = s.sells != null ? fmtCoins(s.sells) : "–";
  $("sg-online").textContent = s.onlinePct != null ? `${String(s.onlinePct).replace(".", ",")} %` : "–";
  $("sg-offline").textContent = fmtDur(s.longestOfflineMs);
  renderHealth(st.health);

  const r = st.range || {};
  const fmtT = (ts) => ts
    ? new Date(ts).toLocaleString("de-DE", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })
    : "–";
  $("axis-from").textContent = fmtT(r.from);
  $("axis-mid").textContent = fmtT(r.from != null && r.to != null ? (r.from + r.to) / 2 : null);
  $("axis-to").textContent = fmtT(r.to);

  drawEarningsChart(st.points || [], st.offline || [], r);
  drawOnlineStrip(st.periods || [], r);
}

// Canvas scharf skalieren (devicePixelRatio) und Kontext liefern
function setupCanvas(canvas, h) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || (canvas.parentElement ? canvas.parentElement.clientWidth : 600);
  canvas.width = Math.max(1, Math.round(w * dpr));
  canvas.height = Math.max(1, Math.round(h * dpr));
  canvas.style.height = `${h}px`;
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

// Kontostand-Verlauf als Liniengraph; Offline-Lücken als rote Flächen
function drawEarningsChart(points, offline, range) {
  const canvas = $("earnings-chart");
  if (!canvas) return;
  const H = 180;
  const { ctx, w } = setupCanvas(canvas, H);
  ctx.clearRect(0, 0, w, H);

  const from = range.from, to = range.to;
  if (from == null || to == null || to <= from) return;
  const x = (t) => ((t - from) / (to - from)) * w;

  // Y-Skalierung über alle lesbaren Gleichgewichte
  const vals = points.map((p) => p.b).filter((b) => b != null);
  let min = null, max = null;
  for (const v of vals) {
    if (min == null || v < min) min = v;
    if (max == null || v > max) max = v;
  }
  if (min == null) {
    ctx.fillStyle = "#5b6880";
    ctx.font = "13px 'Segoe UI', sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("Noch keine Messwerte – der Tracker sammelt alle 60 s.", w / 2, H / 2);
    return;
  }
  if (max - min < 1) { max = min + 1; min = min - 1; }
  const pad = (max - min) * 0.12;
  min -= pad; max += pad;
  const y = (v) => H - ((v - min) / (max - min)) * (H - 16) - 8;

  // Gitterlinien
  ctx.strokeStyle = "#1c2537";
  ctx.lineWidth = 1;
  for (let i = 1; i < 4; i++) {
    const gy = (H / 4) * i;
    ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(w, gy); ctx.stroke();
  }

  // Offline-Lücken (rote Flächen)
  ctx.fillStyle = "rgba(248, 113, 113, 0.16)";
  for (const g of offline || []) {
    const x0 = Math.max(0, x(g.start));
    const x1 = Math.min(w, x(g.end));
    if (x1 > x0) ctx.fillRect(x0, 0, x1 - x0, H);
  }

  // Kontostand-Linie (Lücken überspringen, wo b == null)
  ctx.strokeStyle = "#4ade80";
  ctx.lineWidth = 2;
  ctx.beginPath();
  let started = false;
  for (const p of points) {
    if (p.b == null) { started = false; continue; }
    const px = x(p.t), py = y(p.b);
    if (!started) { ctx.moveTo(px, py); started = true; }
    else ctx.lineTo(px, py);
  }
  ctx.stroke();

  // Currently-Wert am Ende
  const last = [...points].reverse().find((p) => p.b != null);
  if (last) {
    ctx.fillStyle = "#4ade80";
    ctx.beginPath();
    ctx.arc(x(last.t), y(last.b), 3.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.font = "12px 'Segoe UI', sans-serif";
    ctx.textAlign = "right";
    const label = fmtCompact(last.b);
    const ly = Math.min(H - 6, Math.max(14, y(last.b) - 8));
    ctx.fillText(label, w - 6, ly);
  }
}

// Online-Leiste: grün = online, dunkel = offline
function drawOnlineStrip(periods, range) {
  const canvas = $("online-chart");
  if (!canvas) return;
  const H = 26;
  const { ctx, w } = setupCanvas(canvas, H);
  ctx.clearRect(0, 0, w, H);

  const from = range.from, to = range.to;
  if (from == null || to == null || to <= from) return;
  const x = (t) => ((t - from) / (to - from)) * w;

  ctx.fillStyle = "#0b0f1a";
  ctx.fillRect(0, 0, w, H);
  ctx.fillStyle = "#16a34a";
  for (const p of periods) {
    const x0 = Math.max(0, x(p.start));
    const x1 = Math.min(w, x(p.end));
    if (x1 > x0) ctx.fillRect(x0, 4, x1 - x0, H - 8);
  }
}

document.querySelectorAll(".range-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    statsRange = btn.dataset.range;
    document.querySelectorAll(".range-btn").forEach((b) => b.classList.toggle("active", b === btn));
    refreshStats();
  });
});

let statsResizeTimer = null;
window.addEventListener("resize", () => {
  clearTimeout(statsResizeTimer);
  statsResizeTimer = setTimeout(() => { if (lastStats) renderStats(); }, 200);
});

/* ---------- Start ---------- */

(async function init() {
  if (!token) { show("login-view", true); return; }
  try {
    await api("/api/status");
    enterApp();
  } catch (e) {
    show("login-view", true);
  }
})();
