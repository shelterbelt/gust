// Trainer HUD: trigger operations, then poll run status + the live log.
// Vanilla JS, no build step. The server enforces the operation allowlist and
// VERSION validation; this is just the control surface.
"use strict";

const $ = (sel) => document.querySelector(sel);
const POLL_MS = 1500;

// Display-only: render "train+publish" as "train + publish". The wire form
// (data-op, API payload, server response) keeps the bare "+".
const humanizeOp = (op) => op.replace(/\+/g, " + ");

let followId = null; // run whose log we're tailing
let timer = null;

async function api(path, options) {
  const res = await fetch(path, { credentials: "same-origin", ...options });
  if (res.status === 401) {
    window.location = "/auth/login";
    throw new Error("unauthenticated");
  }
  return res;
}

function showError(msg) {
  const el = $("#error");
  el.textContent = msg;
  el.hidden = !msg;
}

async function trigger(operation) {
  showError("");
  const version = $("#version").value.trim();
  const res = await api("/api/runs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ operation, version }),
  });
  if (res.status === 201) {
    const run = await res.json();
    followId = run.id;
    await refresh();
  } else if (res.status === 409) {
    showError("A run is already active — wait for it to finish.");
  } else if (res.status === 400) {
    const body = await res.json().catch(() => ({}));
    showError(body.detail || "Invalid request.");
  } else {
    showError(`Unexpected error (${res.status}).`);
  }
}

function renderActive(runs) {
  const active = runs.find((r) => r.status === "active");
  const el = $("#active");
  if (active) {
    el.textContent = `${humanizeOp(active.operation)} (VERSION=${active.version}) — running…`;
    el.className = "active running";
    if (!followId) followId = active.id;
  } else {
    el.textContent = "No run in progress.";
    el.className = "active idle";
  }
}

function renderRuns(runs) {
  const ul = $("#runs");
  ul.innerHTML = "";
  for (const r of runs) {
    const li = document.createElement("li");
    li.className = `run ${r.status}`;
    li.textContent = `${humanizeOp(r.operation)} · v${r.version} · ${r.status}`;
    li.addEventListener("click", () => {
      followId = r.id;
      refreshLog();
    });
    ul.appendChild(li);
  }
}

async function refreshLog() {
  if (!followId) return;
  const res = await api(`/api/runs/${followId}/log`);
  if (res.ok) {
    const body = await res.json();
    const log = $("#log");
    log.textContent = body.log || "";
    log.scrollTop = log.scrollHeight;
  }
}

async function refreshEval() {
  const res = await api("/api/eval");
  if (!res.ok) return;
  const { eval: ev } = await res.json();
  const el = $("#eval");
  if (!ev) {
    el.textContent = "No eval metrics yet.";
    return;
  }
  el.innerHTML =
    `<div>model <strong>v${ev.version}</strong></div>` +
    `<div>micro-F1 <strong>${ev.micro_f1.toFixed(3)}</strong></div>` +
    `<div>macro-F1 <strong>${ev.macro_f1.toFixed(3)}</strong></div>` +
    `<div>train/test ${ev.n_train}/${ev.n_test}</div>`;
}

async function refresh() {
  const res = await api("/api/runs");
  if (!res.ok) return;
  const { runs } = await res.json();
  renderActive(runs);
  renderRuns(runs);
  await refreshLog();
  await refreshEval();
}

function init() {
  document.querySelectorAll("button.op").forEach((b) => {
    b.addEventListener("click", () => trigger(b.dataset.op));
  });
  // The sign-out button is absent when auth is disabled (GST_TRAINER_UI_AUTH=none).
  const logout = $("#logout");
  if (logout) {
    logout.addEventListener("click", async () => {
      await api("/auth/logout", { method: "POST" });
      window.location = "/auth/login";
    });
  }
  refresh();
  timer = setInterval(refresh, POLL_MS);
}

window.addEventListener("beforeunload", () => clearInterval(timer));
document.addEventListener("DOMContentLoaded", init);
