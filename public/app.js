// SplitnDutch front end: plain JS, no framework, no build step.

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const app = $("#app");
const dlg = $("#dlg");

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const CURRENCIES = ["INR", "USD", "EUR", "GBP", "AED", "THB", "SGD", "IDR", "NPR", "LKR", "VND", "MYR", "JPY", "AUD"];

let state = null; // latest trip state from the server
let tab = "expenses";
let pollTimer = null;

// ---------- small helpers ----------

function money(minor, currency = state?.trip.currency ?? "INR") {
  const v = minor / 100;
  try {
    return new Intl.NumberFormat("en-IN", { style: "currency", currency, maximumFractionDigits: minor % 100 ? 2 : 0 }).format(v);
  } catch {
    return `${currency} ${v.toFixed(2)}`;
  }
}
const plain = (minor) => (minor / 100).toFixed(2).replace(/\.00$/, "");

function toast(msg, bad = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "show" + (bad ? " bad" : "");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.className = ""), 2600);
}

function niceDate(iso) {
  const d = new Date(iso + (iso.length === 10 ? "T00:00:00" : ""));
  return d.toLocaleDateString("en-IN", { day: "numeric", month: "short", weekday: iso.length === 10 ? "short" : undefined });
}
function ago(iso) {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(iso).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
}

// Who is using this phone, per trip (just a label for the history log).
const meKey = (id) => `snd:me:${id}`;
const getMe = () => (state ? localStorage.getItem(meKey(state.trip.id)) : null);
const setMe = (name) => localStorage.setItem(meKey(state.trip.id), name);

function rememberTrip(trip) {
  const list = JSON.parse(localStorage.getItem("snd:trips") || "[]").filter((t) => t.id !== trip.id);
  list.unshift({ id: trip.id, name: trip.name, at: Date.now() });
  localStorage.setItem("snd:trips", JSON.stringify(list.slice(0, 20)));
}

async function call(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify({ ...body, actor: getMe() ?? "" }) : undefined,
  });
  const data = await res.json().catch(() => ({ error: "Network error" }));
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

const tripPath = (suffix = "") => `/api/trips/${state.trip.id}${suffix}`;

async function mutate(method, suffix, body, okMsg) {
  try {
    state = await call(method, tripPath(suffix), body);
    render();
    if (okMsg) toast(okMsg);
    return true;
  } catch (err) {
    toast(err.message, true);
    return false;
  }
}

// ---------- routing ----------

function route() {
  clearInterval(pollTimer);
  const m = location.pathname.match(/^\/t\/([A-Za-z0-9]+)/);
  if (m) return openTrip(m[1]);
  state = null;
  renderHome();
}

async function openTrip(id) {
  try {
    state = await call("GET", `/api/trips/${id}`);
  } catch (err) {
    app.innerHTML = `<section class="card pad center"><h2>Trip not found</h2><p class="muted">${esc(err.message)}</p><a class="btn" href="/">Start a new trip</a></section>`;
    return;
  }
  rememberTrip(state.trip);
  render();
  if (!getMe() && state.members.length) pickMe();
  // Friends' changes show up without a reload.
  pollTimer = setInterval(async () => {
    if (document.hidden || dlg.open) return;
    try {
      const next = await call("GET", tripPath());
      if (JSON.stringify(next.entries) !== JSON.stringify(state.entries) || next.members.length !== state.members.length) {
        state = next;
        render();
      }
    } catch {}
  }, 15000);
}

// ---------- home ----------

function renderHome() {
  $("#me").textContent = "";
  document.title = "SplitnDutch: split trip expenses";
  const recent = JSON.parse(localStorage.getItem("snd:trips") || "[]");
  app.innerHTML = `
    <section class="hero">
      <h1>Split the trip, not the friendship.</h1>
      <p class="muted">No sign-up. Make a trip, share the link in your group chat, everyone adds what they paid. Settle up by UPI at the end.</p>
    </section>
    <form class="card pad stack" id="new-trip">
      <h2>Start a trip</h2>
      <label>Trip name <input name="name" required maxlength="80" placeholder="Goa, Dec 2026" autocomplete="off"></label>
      <label>Who's going? <span class="muted small">one name per line or separated by commas</span>
        <textarea name="members" rows="4" placeholder="Saisab, Rohan, Priya, Aman, Neha" required></textarea></label>
      <label>Your name <span class="muted small">so the history shows who did what</span>
        <input name="me" maxlength="40" placeholder="Saisab" autocomplete="given-name"></label>
      <label>Currency <select name="currency">${CURRENCIES.map((c) => `<option>${c}</option>`).join("")}</select></label>
      <button class="btn primary">Create trip</button>
    </form>
    ${recent.length ? `<section class="card pad"><h2>Your trips on this phone</h2><ul class="list">${recent.map((t) => `<li><a href="/t/${esc(t.id)}" data-link>${esc(t.name)}</a></li>`).join("")}</ul></section>` : ""}
  `;
  $("#new-trip").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const me = String(f.get("me") || "").trim();
    const members = String(f.get("members")).split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
    if (me && !members.some((m) => m.toLowerCase() === me.toLowerCase())) members.unshift(me);
    const btn = $("button", e.target);
    btn.disabled = true;
    try {
      const { id } = await call("POST", "/api/trips", { name: f.get("name"), currency: f.get("currency"), members, actor: me });
      if (me) localStorage.setItem(meKey(id), members.find((m) => m.toLowerCase() === me.toLowerCase()));
      history.pushState(null, "", `/t/${id}`);
      await openTrip(id);
      shareDialog(true);
    } catch (err) {
      toast(err.message, true);
      btn.disabled = false;
    }
  });
}

// ---------- trip ----------

const nameOf = (id) => state.members.find((m) => m.id === id)?.name ?? "Someone";
const memberOf = (id) => state.members.find((m) => m.id === id);

function render() {
  if (!state) return;
  document.title = `${state.trip.name} · SplitnDutch`;
  const me = getMe();
  $("#me").innerHTML = me ? `<button class="link" id="who">You: ${esc(me)}</button>` : "";
  $("#who")?.addEventListener("click", pickMe);

  const mine = state.members.find((m) => m.name === me);
  const summary = mine
    ? mine.balance > 0
      ? `<span class="pos">You get back ${money(mine.balance)}</span>`
      : mine.balance < 0
        ? `<span class="neg">You owe ${money(-mine.balance)}</span>`
        : `<span class="muted">You're all square</span>`
    : "";

  app.innerHTML = `
    <section class="trip-head">
      <div>
        <h1>${esc(state.trip.name)}</h1>
        <p class="muted">${state.members.length} people · ${money(state.total)} spent ${summary ? "· " + summary : ""}</p>
      </div>
      <button class="btn" id="share">Share link</button>
    </section>
    <nav class="tabs" role="tablist">
      ${[["expenses", "Expenses"], ["balances", "Settle up"], ["people", "People"], ["history", "History"]]
        .map(([k, l]) => `<button role="tab" data-tab="${k}" aria-selected="${tab === k}">${l}</button>`)
        .join("")}
    </nav>
    <section id="panel">${panels[tab]()}</section>
    ${tab === "expenses" ? `<button class="fab" id="add">+ Add expense</button>` : ""}
  `;
  $("#share").addEventListener("click", () => shareDialog(false));
  $$("[data-tab]").forEach((b) => b.addEventListener("click", () => ((tab = b.dataset.tab), render())));
  $("#add")?.addEventListener("click", () => expenseDialog());
  wire[tab]?.();
}

const panels = {
  expenses() {
    if (!state.members.length) return `<div class="card pad center muted">Add people first in the People tab.</div>`;
    if (!state.entries.length) return `<div class="card pad center"><p>No expenses yet.</p><p class="muted">Tap <b>+ Add expense</b> after the first chai.</p></div>`;
    let lastDate = "";
    return `<ul class="card entries">${state.entries
      .map((e) => {
        const head = e.date !== lastDate ? `<li class="day">${niceDate(e.date)}</li>` : "";
        lastDate = e.date;
        if (e.kind === "payment") {
          return `${head}<li class="entry pay" data-entry="${e.id}"><div><b>${esc(nameOf(e.paidBy))}</b> paid <b>${esc(nameOf(e.shares[0]?.memberId))}</b></div><div class="amt">${money(e.amount)}</div></li>`;
        }
        const who = e.shares.length === state.members.length ? "everyone" : e.shares.map((s) => nameOf(s.memberId)).join(", ");
        return `${head}<li class="entry" data-entry="${e.id}"><div><div>${esc(e.description)}</div><div class="muted small">${esc(nameOf(e.paidBy))} paid · split ${e.splitMode === "exact" ? "by amount" : "equally"} with ${esc(who)}</div></div><div class="amt">${money(e.amount)}</div></li>`;
      })
      .join("")}</ul>`;
  },

  balances() {
    const rows = [...state.members].sort((a, b) => b.balance - a.balance);
    const plan = state.settlements;
    return `
      <div class="card pad">
        <h2>Who owes whom</h2>
        ${plan.length ? `<ul class="list settle">${plan
          .map((s, i) => {
            const to = memberOf(s.to);
            const upi = to?.upi && state.trip.currency === "INR";
            return `<li><div><b>${esc(nameOf(s.from))}</b> pays <b>${esc(nameOf(s.to))}</b> <span class="amt">${money(s.amount)}</span></div>
              <div class="row">${upi ? `<a class="btn small upi" href="${esc(upiLink(to, s.amount))}">Pay by UPI</a>` : ""}<button class="btn small" data-paid="${i}">Mark as paid</button></div></li>`;
          })
          .join("")}</ul>
          <p class="muted small">Fewest payments to settle everyone. Add a UPI ID in People to get a "Pay by UPI" button.</p>`
          : `<p class="muted">Everyone is settled up. 🎉</p>`}
      </div>
      <div class="card pad">
        <h2>Balances</h2>
        <ul class="list">${rows
          .map((m) => `<li class="spread"><span>${esc(m.name)} <span class="muted small">spent share ${money(m.share)}</span></span>
            <span class="${m.balance > 0 ? "pos" : m.balance < 0 ? "neg" : "muted"}">${m.balance > 0 ? "gets " + money(m.balance) : m.balance < 0 ? "owes " + money(-m.balance) : "settled"}</span></li>`)
          .join("")}</ul>
        <p class="small"><a href="${tripPath("/export.csv")}" download>Download as spreadsheet (CSV)</a></p>
      </div>`;
  },

  people() {
    return `
      <ul class="card list pad">${state.members
        .map((m) => `<li class="spread"><span>${esc(m.name)}${m.upi ? ` <span class="muted small">${esc(m.upi)}</span>` : ""}</span>
          <span class="row"><button class="btn small" data-edit-member="${m.id}">Edit</button><button class="btn small ghost" data-del-member="${m.id}" aria-label="Remove ${esc(m.name)}">Remove</button></span></li>`)
        .join("")}</ul>
      <form class="card pad stack" id="add-member">
        <h2>Add someone</h2>
        <label>Name <input name="name" required maxlength="40"></label>
        <label>UPI ID <span class="muted small">optional, for one-tap payback</span><input name="upi" maxlength="120" placeholder="name@okicici" inputmode="email" autocapitalize="off"></label>
        <button class="btn primary">Add</button>
      </form>`;
  },

  history() {
    if (!state.activity.length) return `<div class="card pad muted center">Nothing yet.</div>`;
    return `<ul class="card list pad history">${state.activity
      .map((a) => `<li><div>${esc(a.detail)}</div><div class="muted small">${a.actor ? esc(a.actor) + " · " : ""}${ago(a.at)}</div></li>`)
      .join("")}</ul>`;
  },
};

const wire = {
  expenses() {
    $$("[data-entry]").forEach((li) =>
      li.addEventListener("click", () => {
        const e = state.entries.find((x) => x.id === Number(li.dataset.entry));
        if (e.kind === "payment") paymentDialog(e);
        else expenseDialog(e);
      }),
    );
  },
  balances() {
    $$("[data-paid]").forEach((b) =>
      b.addEventListener("click", async () => {
        const s = state.settlements[Number(b.dataset.paid)];
        b.disabled = true;
        await mutate("POST", "/payments", { from: s.from, to: s.to, amount: plain(s.amount) }, `Recorded: ${nameOf(s.from)} paid ${nameOf(s.to)}`);
      }),
    );
  },
  people() {
    $("#add-member").addEventListener("submit", async (e) => {
      e.preventDefault();
      const f = new FormData(e.target);
      if (await mutate("POST", "/members", { name: f.get("name"), upi: f.get("upi") }, `Added ${f.get("name")}`)) {
        if (!getMe()) pickMe();
      }
    });
    $$("[data-del-member]").forEach((b) =>
      b.addEventListener("click", () => {
        const m = memberOf(Number(b.dataset.delMember));
        if (confirm(`Remove ${m.name} from this trip?`)) mutate("DELETE", `/members/${m.id}`, {}, `Removed ${m.name}`);
      }),
    );
    $$("[data-edit-member]").forEach((b) => b.addEventListener("click", () => memberDialog(memberOf(Number(b.dataset.editMember)))));
  },
};

function upiLink(member, minor) {
  const p = new URLSearchParams({ pa: member.upi, pn: member.name.slice(0, 40), am: (minor / 100).toFixed(2), cu: "INR", tn: `${state.trip.name} settle-up`.slice(0, 60) });
  return `upi://pay?${p.toString().replace(/\+/g, "%20")}`;
}

// ---------- dialogs ----------

function openDialog(html, onSubmit) {
  const form = $("#dlg-form");
  form.innerHTML = html;
  form.oninput = null;
  form.className = "";
  form.onsubmit = async (e) => {
    e.preventDefault();
    const btn = $("button.primary", form);
    if (btn) btn.disabled = true;
    const ok = await onSubmit(new FormData(form), e.submitter);
    if (ok !== false) dlg.close();
    else if (btn) btn.disabled = false;
  };
  $$("[data-close]", form).forEach((b) => b.addEventListener("click", (e) => (e.preventDefault(), dlg.close())));
  dlg.showModal();
  $("input:not([type=checkbox]):not([type=radio]), select", form)?.focus();
}

function pickMe() {
  if (!state.members.length) return;
  openDialog(
    `<h2>Who are you?</h2>
     <p class="muted small">Only used to label changes in History on this phone.</p>
     <div class="stack">${state.members.map((m) => `<button class="btn" name="me" value="${esc(m.name)}">${esc(m.name)}</button>`).join("")}</div>
     <div class="row end"><button class="btn ghost" data-close>Skip</button></div>`,
    (_f, submitter) => {
      if (submitter?.value) setMe(submitter.value);
      render();
    },
  );
}

function shareDialog(fresh) {
  const url = `${location.origin}/t/${state.trip.id}`;
  const text = `Add your expenses for ${state.trip.name} here: ${url}`;
  openDialog(
    `<h2>${fresh ? "Trip created. Share it!" : "Share this trip"}</h2>
     <p class="muted small">Anyone with this link can view and add expenses. No sign-up needed.</p>
     <input readonly value="${esc(url)}" id="share-url">
     <div class="row">
       <button class="btn primary" id="copy" type="button">Copy link</button>
       <a class="btn wa" href="https://wa.me/?text=${encodeURIComponent(text)}" target="_blank" rel="noopener">WhatsApp</a>
     </div>
     <div class="row end"><button class="btn ghost" data-close>Done</button></div>`,
    () => {},
  );
  $("#copy").addEventListener("click", async () => {
    try {
      if (navigator.share) await navigator.share({ title: state.trip.name, text, url });
      else await navigator.clipboard.writeText(url), toast("Link copied");
    } catch {
      $("#share-url").select();
    }
  });
}

function memberDialog(m) {
  openDialog(
    `<h2>Edit ${esc(m.name)}</h2>
     <div class="stack">
       <label>Name <input name="name" value="${esc(m.name)}" required maxlength="40"></label>
       <label>UPI ID <input name="upi" value="${esc(m.upi ?? "")}" maxlength="120" placeholder="name@okicici" autocapitalize="off"></label>
     </div>
     <div class="row end"><button class="btn ghost" data-close>Cancel</button><button class="btn primary">Save</button></div>`,
    async (f) => {
      const old = m.name;
      const ok = await mutate("PATCH", `/members/${m.id}`, { name: f.get("name"), upi: f.get("upi") }, "Saved");
      if (ok && getMe() === old) setMe(String(f.get("name")).trim());
      return ok;
    },
  );
}

function paymentDialog(e) {
  openDialog(
    `<h2>${esc(nameOf(e.paidBy))} paid ${esc(nameOf(e.shares[0]?.memberId))}</h2>
     <p class="amt big">${money(e.amount)}</p><p class="muted small">${niceDate(e.date)}</p>
     <div class="row end"><button class="btn danger" value="delete">Delete payment</button><button class="btn ghost" data-close>Close</button></div>`,
    async () => (confirm("Delete this payment?") ? mutate("DELETE", `/payments/${e.id}`, {}, "Payment deleted") : false),
  );
}

function expenseDialog(e) {
  const me = state.members.find((m) => m.name === getMe());
  const payer = e?.paidBy ?? me?.id ?? state.members[0]?.id;
  const exact = e?.splitMode === "exact";
  const inSplit = new Set(e ? e.shares.map((s) => s.memberId) : state.members.map((m) => m.id));
  const shareOf = (id) => e?.shares.find((s) => s.memberId === id)?.amount ?? 0;
  const today = new Date().toISOString().slice(0, 10);

  openDialog(
    `<h2>${e ? "Edit expense" : "Add expense"}</h2>
     <div class="stack">
       <label>What for? <input name="description" required maxlength="100" value="${esc(e?.description ?? "")}" placeholder="Dinner at Thalassa" autocomplete="off"></label>
       <div class="row two">
         <label>Amount (${esc(state.trip.currency)}) <input name="amount" required inputmode="decimal" value="${e ? plain(e.amount) : ""}" placeholder="0" autocomplete="off"></label>
         <label>Date <input name="date" type="date" value="${e?.date ?? today}"></label>
       </div>
       <label>Paid by <select name="paidBy">${state.members.map((m) => `<option value="${m.id}" ${m.id === payer ? "selected" : ""}>${esc(m.name)}</option>`).join("")}</select></label>
       <fieldset>
         <legend>Split</legend>
         <div class="seg">
           <label><input type="radio" name="mode" value="equal" ${exact ? "" : "checked"}> Equally</label>
           <label><input type="radio" name="mode" value="exact" ${exact ? "checked" : ""}> By amount</label>
         </div>
         <ul class="split" id="split">${state.members
           .map((m) => `<li><label class="chk"><input type="checkbox" name="m" value="${m.id}" ${inSplit.has(m.id) ? "checked" : ""}> ${esc(m.name)}</label>
             <span class="each muted small" data-each="${m.id}"></span>
             <input class="exact" name="x${m.id}" inputmode="decimal" value="${exact && shareOf(m.id) ? plain(shareOf(m.id)) : ""}" placeholder="0" aria-label="${esc(m.name)} share"></li>`)
           .join("")}</ul>
         <p class="muted small" id="split-note"></p>
       </fieldset>
     </div>
     <div class="row end">
       ${e ? `<button class="btn danger" value="delete" formnovalidate>Delete</button>` : ""}
       <button class="btn ghost" data-close>Cancel</button>
       <button class="btn primary" value="save">${e ? "Save" : "Add"}</button>
     </div>`,
    async (f, submitter) => {
      if (submitter?.value === "delete") {
        return confirm(`Delete “${e.description}”?`) ? mutate("DELETE", `/expenses/${e.id}`, {}, "Deleted") : false;
      }
      const mode = f.get("mode");
      const body = { description: f.get("description"), amount: f.get("amount"), paidBy: Number(f.get("paidBy")), date: f.get("date") };
      if (mode === "exact") {
        const amounts = {};
        for (const m of state.members) amounts[m.id] = String(f.get(`x${m.id}`) || "");
        body.split = { mode, amounts };
      } else body.split = { mode, members: f.getAll("m").map(Number) };
      const ok = e ? await mutate("PUT", `/expenses/${e.id}`, body, "Saved") : await mutate("POST", "/expenses", body, "Added");
      if (ok && !e) tab = "expenses";
      return ok;
    },
  );

  const form = $("#dlg-form");
  const update = () => {
    const mode = form.mode.value;
    form.classList.toggle("exact-mode", mode === "exact");
    const total = Math.round(parseFloat(String(form.amount.value).replace(/,/g, "")) * 100) || 0;
    const note = $("#split-note");
    if (mode === "equal") {
      const n = $$("input[name=m]:checked", form).length;
      $$("[data-each]", form).forEach((s) => {
        const on = $(`input[name=m][value="${s.dataset.each}"]`, form).checked;
        s.textContent = on && n ? money(Math.floor(total / n)) : "";
      });
      note.textContent = n ? "" : "Pick at least one person.";
    } else {
      const sum = state.members.reduce((a, m) => a + (Math.round(parseFloat(String(form[`x${m.id}`].value).replace(/,/g, "")) * 100) || 0), 0);
      const left = total - sum;
      note.textContent = left === 0 ? "Adds up ✓" : left > 0 ? `${money(left)} left to assign` : `${money(-left)} over`;
    }
  };
  form.oninput = update;
  update();
}

// ---------- boot ----------

document.addEventListener("click", (e) => {
  const a = e.target.closest("a[data-link], a.brand");
  if (!a || e.metaKey || e.ctrlKey) return;
  e.preventDefault();
  history.pushState(null, "", a.getAttribute("href"));
  tab = "expenses";
  route();
});
window.addEventListener("popstate", route);
dlg.addEventListener("click", (e) => e.target === dlg && dlg.close());
route();
