// Friends with Money – Dashboard-Logik
"use strict";

const $ = (id) => document.getElementById(id);
const POLL_MS = 2500;

let token = localStorage.getItem("fwm_token") || "";
let pollTimer = null;
let payrollData = null;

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
}

function logout(clear = true) {
  if (clear) localStorage.removeItem("fwm_token");
  token = "";
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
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
  renderLog($("chat-log"), data.chat || []);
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
        ? ` → ${fmtCoins(pl.amount || 0)} Coins`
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

/* ---------- Tastatur-Steuerung ---------- */

function bindHoldButton(btn) {
  const control = btn.dataset.control;
  const send = (state) => api("/api/keyboard/control", {
    method: "POST",
    body: { control, state }
  });
  const press = async () => {
    btn.classList.add("active");
    try { await send(true); } catch (e) {
      showMsg($("kbd-msg"), e.message, false);
      btn.classList.remove("active");
    }
  };
  const release = async () => {
    if (!btn.classList.contains("active")) return;
    btn.classList.remove("active");
    try { await send(false); } catch (e) { /* ignore */ }
  };
  btn.addEventListener("pointerdown", press);
  btn.addEventListener("pointerup", release);
  btn.addEventListener("pointerleave", release);
  btn.addEventListener("pointercancel", release);
}

document.querySelectorAll(".kbtn[data-control]").forEach(bindHoldButton);

async function pressKeyBtn(key) {
  try {
    const r = await api("/api/keyboard/key", {
      method: "POST",
      body: { key }
    });
    showMsg($("kbd-msg"), r.result || "OK");
  } catch (e) {
    showMsg($("kbd-msg"), e.message, false);
  }
}

document.querySelectorAll(".kbtn[data-key]").forEach((btn) =>
  btn.addEventListener("click", () => pressKeyBtn(btn.dataset.key))
);

$("key-btn").addEventListener("click", () => {
  const key = $("key-input").value.trim();
  if (key) pressKeyBtn(key);
});
$("key-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("key-btn").click();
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
    const data = await api("/api/sell/config", {
      method: "POST",
      body: {
        command: $("sell-command").value,
        intervalSeconds: +$("sell-interval").value || 10,
        fullThreshold: +$("sell-threshold").value || 30,
        sellWhenFull: $("sell-whenfull").checked
      }
    });
    showMsg($("sell-msg"), "Gespeichert ✓");
    render({ bot: (await api("/api/status")).bot, sell: data.sell, chat: [], logs: [] });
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
    showMsg($("pr-msg"), `Anteile wären zusammen ${sum} % – zusammen müssen es genau 100 % sein`, false);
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
    showMsg($("pr-msg"), `${name} hinzugefügt (zusammen ${sum} %)`);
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
    if (r.message) {
      showMsg($("pr-msg"), r.message);
    } else if (r.total != null) {
      const who = (r.results || [])
        .map((x) => `${x.player}: ${fmtCoins(x.amount)}`)
        .join(", ");
      showMsg($("pr-msg"), `Ausgezahlt: ${fmtCoins(r.total)} Coins (Gewinn ${fmtCoins(r.profit)})${who ? " – " + who : ""}`);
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
