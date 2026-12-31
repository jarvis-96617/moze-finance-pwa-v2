/* features.js — 通知中心（含已讀確認）、信用卡帳單週期、代付/還款、完整 JSON 還原、App 鎖、匯率歷史、預算提醒、推播 */
import { getApps } from "https://www.gstatic.com/firebasejs/10.9.0/firebase-app.js";
import {
  getFirestore, doc, getDoc, setDoc, updateDoc, deleteDoc, addDoc, collection, getDocs, writeBatch
} from "https://www.gstatic.com/firebasejs/10.9.0/firebase-firestore.js";
import {
  normalizeOverviewArrays, normalizeIsoDate, toTwd, detectAccountCurrency, refreshIcons,
  computeCardStatementStatus, sparkQuota
} from "./js/utils.js?v=3";

const db = getFirestore(getApps()[0]);
const $ = (id) => document.getElementById(id);
const esc = (s) => (window.esc ? window.esc(s) : String(s ?? ""));
const S = () => (window.__FINANCE_APP__?.getState?.() || {});
const UID = () => { const u = S().currentUser; return u && u.uid && u.uid !== "offline-cache" ? u.uid : null; };
const money = (n) => "$" + Math.round(Number(n) || 0).toLocaleString();
const icons = () => refreshIcons();

/* ---------- 日期工具 ---------- */
const pad = (n) => String(n).padStart(2, "0");
const isoOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
function parseD(s) {
  const norm = normalizeIsoDate(s);
  const p = String(norm || "").split("-").map(Number);
  if (p.length !== 3 || p.some(isNaN)) return null;
  return new Date(p[0], p[1] - 1, p[2]);
}
const today0 = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate()); };
const daysBetween = (a, b) => Math.round((b - a) / 86400000);
const clampDay = (y, m, d) => Math.min(d, new Date(y, m + 1, 0).getDate());
const closeOn = (y, m, c) => new Date(y, m, clampDay(new Date(y, m, 1).getFullYear(), new Date(y, m, 1).getMonth(), c));

/* ---------- 雲端設定（users/{uid}/settings/features） ---------- */
let feat = { billActual: {}, fxHistory: {}, readNotifs: {} };
let featLoaded = false;
function pruneReadNotifsMap(map) {
  const out = {};
  const cutoff = Date.now() - 90 * 86400000;
  Object.entries(map || {}).forEach(([k, v]) => {
    const ts = Date.parse(v);
    if (!Number.isFinite(ts) || ts >= cutoff) out[k] = v;
  });
  return out;
}
async function loadFeat() {
  const uid = UID(); if (!uid || featLoaded) return;
  featLoaded = true;
  try {
    const s = await getDoc(doc(db, "users", uid, "settings", "features"));
    sparkQuota.recordRead(1);
    if (s.exists()) {
      feat = Object.assign({ billActual: {}, fxHistory: {}, readNotifs: {} }, s.data());
      feat.readNotifs = pruneReadNotifsMap(feat.readNotifs);
    }
  } catch (e) {}
}
async function saveFeat(patch) {
  const uid = UID(); if (!uid) return;
  Object.assign(feat, patch);
  try {
    await setDoc(doc(db, "users", uid, "settings", "features"), patch, { merge: true });
    sparkQuota.recordWrite(1);
  } catch (e) {}
}

/* ---------- 信用卡帳單週期（個人 + 自己代墊之共同帳本，嚴格以結帳日 L 後繳款抵扣本期帳單） ---------- */
function txDelta(t, card, rates) {
  const amt = Math.abs(Number(t.amount || 0)), fee = Math.abs(Number(t.fee || 0)), disc = Math.abs(Number(t.discount || 0));
  const cur = t.currency || detectAccountCurrency(card);
  const out = toTwd(Math.max(0, amt - disc) + fee, cur, rates);
  const inn = toTwd(Math.max(0, amt - disc), cur, rates);
  if (t.account === card) {
    if (["支出", "應付款項", "轉出", "轉帳"].includes(t.type)) return { spend: out, pay: 0 };
    if (t.type === "退款" || t.type === "收入" || t.type === "應收款項") return { spend: -inn, pay: 0 };
    if (t.type === "轉入") return { spend: 0, pay: inn };
  }
  if (t.toAccount === card && t.type === "轉帳") {
    const payAmt = Number(t.toAmount) > 0
      ? toTwd(Math.max(0, Number(t.toAmount) - Math.abs(Number(t.toFee || 0))), t.toCurrency || detectAccountCurrency(card), rates)
      : Math.max(0, inn - toTwd(Math.abs(Number(t.toFee || 0)), cur, rates));
    return { spend: 0, pay: payAmt };
  }
  return { spend: 0, pay: 0 };
}
const effDate = (t) => parseD(t.postDate || t.date);

function getCombinedMyCardTxs() {
  const st = S();
  const myEmail = String(st.currentUser?.email || "").trim().toLowerCase();
  const list = (st.personalTx || []).map((t) => ({ ...t, _book: "personal" }));
  const seen = new Set(list.map(t => t?.id ? `personal:${t.id}` : "").filter(Boolean));
  const sharedPool = Array.isArray(st.allSharedTx) ? st.allSharedTx : (st.sharedTx || []);
  sharedPool.forEach((t) => {
    const bookId = t?._book || st.activeBookId || "shared";
    const key = t?.id ? `${bookId}:${t.id}` : "";
    if (!t || (key && seen.has(key))) return;
    const pe = String(t.payerEmail || "").trim().toLowerCase();
    if (myEmail && pe && pe !== myEmail) return;
    if (key) seen.add(key);
    list.push({ ...t, _book: bookId });
  });
  return list;
}

function cardStatus(acc) {
  const c = Number(acc.closingDay || acc.card?.closingDay);
  if (!c) return null;
  const rates = S().forexRates || { JPY: 0.21, KRW: 0.024, USD: 32.2 };
  const T = today0();
  const combinedTxs = getCombinedMyCardTxs();
  const calc = computeCardStatementStatus(acc, combinedTxs, T, rates);
  if (!calc) return null;

  const L = parseD(calc.lastClose);
  const P = parseD(calc.prevClose);
  const due = calc.dueDate ? parseD(calc.dueDate) : null;

  const items = [];
  combinedTxs.forEach((t) => {
    const e = effDate(t); if (!e) return;
    const d = txDelta(t, acc.name, rates);
    if (!d.spend && !d.pay) return;
    // P1-2：未出帳明細亦嚴格截止至今日 T，不把未來分期與未來預繳混入本期未出帳清單
    if (e > L && e <= T) {
      items.push({ t, cycle: "unbilled", d });
    } else if (e > P && e <= L) {
      // 結帳日 L 之前繳交的是「上一期」帳單，不計入本期 payAfter
      if (d.spend) items.push({ t, cycle: "billed", d: { spend: d.spend, pay: 0 } });
    }
  });

  const accCur = calc.currency || "TWD";
  const toTwdVal = (v) => accCur === "TWD" ? v : toTwd(v, accCur, rates);
  const billedSpend = toTwdVal(calc.billed);
  const unbilled = toTwdVal(calc.unbilled);
  const payAfter = toTwdVal(calc.paidAfter);
  const owe = toTwdVal(calc.owe);
  const key = acc.name + "|" + calc.lastClose;
  return {
    acc, L, P, due, unbilled, billedSpend, payAfter, owe, items, key,
    daysLeft: calc.daysToDue, actual: feat.billActual?.[key]
  };
}
const allCards = () => (S().globalData?.assets?.accounts || [])
  .filter((a) => a.category === "信用卡" && (a.closingDay || a.card?.closingDay) && !a.archived && !(S().hiddenAccounts || []).includes(a.name))
  .map(cardStatus).filter(Boolean);

const unsetCards = () => (S().globalData?.assets?.accounts || [])
  .filter((a) => a.category === "信用卡" && !(a.closingDay || a.card?.closingDay) && !a.archived && !(S().hiddenAccounts || []).includes(a.name));

function openCardSettings(name) {
  const acc = (S().globalData?.assets?.accounts || []).find((a) => a.name === name); if (!acc) return;
  openSheet(`${sheetHead("設定結帳日／繳款日")}
    <div class="font-bold">${esc(name)}</div>
    <p class="text-xs text-slate-400">結帳日＝每月帳單截止的日子；繳款日＝每月最後要繳錢的日子。例如結帳日 5 號、繳款日 20 號。</p>
    <label class="block"><span class="text-slate-400">結帳日（每月幾號，1–31）</span><input id="cs-close" type="number" inputmode="numeric" min="1" max="31" class="w-full p-2 mt-1" value="${acc.closingDay || acc.card?.closingDay || ""}"></label>
    <label class="block"><span class="text-slate-400">繳款日（每月幾號，1–31）</span><input id="cs-due" type="number" inputmode="numeric" min="1" max="31" class="w-full p-2 mt-1" value="${acc.dueDay || acc.card?.dueDay || ""}"></label>
    <button type="button" id="cs-ok" class="w-full py-2.5 rounded-xl btn-primary font-bold">儲存</button>`, (m) => {
    bindClose(m);
    m.querySelector("#cs-ok").addEventListener("click", async (ev) => {
      const c = parseInt(m.querySelector("#cs-close").value, 10), d = parseInt(m.querySelector("#cs-due").value, 10);
      const ok = (n) => Number.isInteger(n) && n >= 1 && n <= 31;
      if (!ok(c)) return window.showToast("結帳日請填 1–31", true);
      if (m.querySelector("#cs-due").value !== "" && !ok(d)) return window.showToast("繳款日請填 1–31", true);
      ev.target.disabled = true;
      acc.closingDay = c; acc.dueDay = ok(d) ? d : null;
      if (acc.card && typeof acc.card === "object") { acc.card.closingDay = c; acc.card.dueDay = ok(d) ? d : null; }
      try {
        await window.__FINANCE_APP__.saveOverview();
        window.__FINANCE_APP__.rerender();
        window.showToast("已儲存"); closeSheet(); ensureCardMonths().then(renderNotifPage); renderNotifPage();
      } catch (e) { window.showToast("儲存失敗：" + (e.message || e), true); ev.target.disabled = false; }
    });
  });
}

const loadedMonths = new Set();
async function ensureCardMonths() {
  // P1-1：若用戶沒有設定任何含結帳日的信用卡，略過 3 個月跨帳本預載以節省 Spark 免費額度
  const hasConfiguredCards = (S().globalData?.assets?.accounts || [])
    .some((a) => a.category === "信用卡" && (a.closingDay || a.card?.closingDay) && !a.archived && !(S().hiddenAccounts || []).includes(a.name));
  if (!hasConfiguredCards) return;
  const T = today0(); const need = [];
  for (let k = 0; k < 3; k++) { const d = new Date(T.getFullYear(), T.getMonth() - k, 1); need.push(`${d.getFullYear()}-${pad(d.getMonth() + 1)}`); }
  for (const m of need) {
    if (loadedMonths.has(m)) continue; loadedMonths.add(m);
    try {
      // 固定載入個人帳本＋全部共同帳本當月明細，避免在共同帳本頁時漏載個人卡費
      if (window.__FINANCE_APP__?.ensureBookMonthLoaded) {
        await window.__FINANCE_APP__.ensureBookMonthLoaded("personal", m);
      } else {
        await window.__FINANCE_APP__?.ensureMonthLoaded?.(m);
      }
      await window.__FINANCE_APP__?.ensureAllSharedBooksMonthLoaded?.(m);
    } catch (e) {}
  }
}

/* ---------- 代付 / 應收款 ---------- */
let proxies = []; let proxiesLoaded = false;
const proxyPaid = (p) => (p.repayments || []).reduce((s, r) => s + Number(r.amount || 0), 0);
const proxyRemain = (p) => Math.max(0, Number(p.amount || 0) - proxyPaid(p));
async function loadProxies(force) {
  const uid = UID(); if (!uid || (proxiesLoaded && !force)) return;
  try {
    const snap = await getDocs(collection(db, "users", uid, "proxies"));
    sparkQuota.recordRead(Math.max(1, snap.size));
    proxies = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => String(a.date).localeCompare(String(b.date)));
    proxiesLoaded = true;
  } catch (e) {}
}
const curOf = (name = "") => {
  const accObj = (S().globalData?.assets?.accounts || []).find((a) => a.name === name);
  if (accObj?.currency && ["TWD", "JPY", "KRW", "USD"].includes(accObj.currency)) return accObj.currency;
  return (/JPY|日幣|日圓/i.test(name) ? "JPY" : /KRW|韓/i.test(name) ? "KRW" : /USD|美/i.test(name) ? "USD" : "TWD");
};
async function addTx(p) {
  const uid = UID(), u = S().currentUser; if (!uid) throw new Error("尚未登入");
  const now = new Date(), time = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const payload = {
    type: p.type, account: p.account, toAccount: "", currency: curOf(p.account), amount: p.amount, fee: 0, discount: 0,
    mainCat: "代付", subCat: "", name: p.name, merchant: "", date: isoOf(now), time, ts: now.getTime(),
    project: "", tags: "", payerEmail: u.email || "", payerLabel: u.email || "", hasPhoto: false,
    proxyId: p.proxyId || "", proxyFor: p.who || "", updatedAt: now.toISOString()
  };
  const ref = await addDoc(collection(db, "users", uid, "transactions"), payload);
  sparkQuota.recordWrite(1);
  window.__FINANCE_APP__?.upsertLocalTx?.({ id: ref.id, ...payload }, "personal");
  return ref.id;
}
async function createProxy({ who, amount, account, note }) {
  const uid = UID();
  const pref = doc(collection(db, "users", uid, "proxies"));
  const txId = await addTx({ type: "轉出", account, amount, name: `代付 ${who}${note ? "・" + note : ""}`, proxyId: pref.id, who });
  const rec = { who, amount, account, note: note || "", date: isoOf(new Date()), txId, repayments: [], createdAt: new Date().toISOString() };
  await setDoc(pref, rec);
  sparkQuota.recordWrite(1);
  proxies.push({ id: pref.id, ...rec });
}
async function repay(selected, total, account) {
  const uid = UID(); let left = total;
  for (const p of selected) {
    if (left <= 0) break;
    const take = Math.min(left, proxyRemain(p)); if (take <= 0) continue;
    const txId = await addTx({ type: "轉入", account, amount: take, name: `${p.who} 還款`, proxyId: p.id, who: p.who });
    p.repayments = [...(p.repayments || []), { amount: take, date: isoOf(new Date()), account, txId }];
    await updateDoc(doc(db, "users", uid, "proxies", p.id), { repayments: p.repayments });
    sparkQuota.recordWrite(1);
    left -= take;
  }
}

/* ---------- 通知項目與已讀狀態管理 ---------- */
const READ_LOCAL_KEY = "financeReadNotifsV1";
function getLocalReadMap() {
  try { return JSON.parse(localStorage.getItem(READ_LOCAL_KEY) || "{}"); } catch (e) { return {}; }
}
function setLocalReadMap(m) {
  try { localStorage.setItem(READ_LOCAL_KEY, JSON.stringify(m)); } catch (e) {}
}
function isNotifRead(nid) {
  if (!nid) return false;
  return !!(feat.readNotifs?.[nid] || getLocalReadMap()[nid]);
}
async function markNotifsRead(ids) {
  if (!Array.isArray(ids) || !ids.length) return;
  const nowIso = new Date().toISOString();
  const localMap = getLocalReadMap();
  const nextCloud = { ...(feat.readNotifs || {}) };
  ids.forEach((id) => {
    if (!id) return;
    localMap[id] = nowIso;
    nextCloud[id] = nowIso;
  });
  setLocalReadMap(localMap);
  feat.readNotifs = nextCloud;
  refreshBadge();
  renderNotifPage();
  await saveFeat({ readNotifs: nextCloud });
}

function projectStats() { return Array.isArray(window.__projectStats) ? window.__projectStats : []; }
function buildNotifs() {
  const out = [];
  allCards().forEach((c) => {
    if (c.owe > 0 && c.daysLeft !== null) {
      const late = c.daysLeft < 0;
      const stage = late ? "late" : (c.daysLeft <= 3 ? "urgent" : "open");
      const nid = `card:${c.key}:${stage}`;
      out.push({
        id: nid, read: isNotifRead(nid),
        kind: "card", level: late || c.daysLeft <= 3 ? "warn" : "info", card: c,
        title: c.acc.name,
        sub: late ? `${isoOf(c.due).slice(5).replace("-", "/")} 繳費期限已過` : `${isoOf(c.due).slice(5).replace("-", "/")} 截止（${c.daysLeft} 天後）`,
        amt: -c.owe
      });
    }
  });
  proxies.filter((p) => proxyRemain(p) > 0).forEach((p) => {
    const nid = `recv:${p.id}:${proxyRemain(p)}`;
    out.push({
      id: nid, read: isNotifRead(nid),
      kind: "recv", level: "info", proxy: p,
      title: p.who,
      sub: `代付 ${p.date}${p.note ? "・" + p.note : ""}`,
      amt: proxyRemain(p)
    });
  });
  if (typeof window.__getSubReminders === "function") {
    window.__getSubReminders().forEach((sr) => {
      out.push({
        id: sr.id,
        read: isNotifRead(sr.id),
        kind: "recv",
        level: "info",
        title: sr.title,
        sub: sr.sub,
        amt: sr.amt
      });
    });
  }
  const ymTag = isoOf(new Date()).slice(0, 7);
  projectStats().forEach((p) => {
    if (p.budget > 0 && p.spent / p.budget >= 0.8) {
      const over = p.spent > p.budget;
      const stage = over ? "100" : "80";
      const nid = `budget:${ymTag}:${p.name}:${stage}`;
      out.push({
        id: nid, read: isNotifRead(nid),
        kind: "budget", level: over ? "warn" : "info",
        title: p.name,
        sub: over ? `已超支 ${money(p.spent - p.budget)}` : `已用 ${Math.round((p.spent / p.budget) * 100)}%，剩 ${money(p.budget - p.spent)}`,
        amt: -(p.spent)
      });
    }
  });
  return out;
}
function refreshBadge() {
  const unread = buildNotifs().filter((i) => !i.read).length;
  const b = $("notif-badge"); if (b) { b.textContent = String(unread); b.classList.toggle("hidden", !unread); }
  try { if (navigator.setAppBadge) (unread ? navigator.setAppBadge(unread) : navigator.clearAppBadge()); } catch (e) {}
  return unread;
}

/* ---------- 共用：頁面/彈窗 ---------- */
function openSheet(html, onMount) {
  let m = $("feat-sheet");
  if (!m) {
    m = document.createElement("div"); m.id = "feat-sheet";
    m.setAttribute("role", "dialog");
    m.setAttribute("aria-modal", "true");
    m.className = "hidden fixed inset-0 z-[60] bg-black/60 flex items-end sm:items-center justify-center p-0 sm:p-4";
    m.addEventListener("click", (e) => { if (e.target === m) m.classList.add("hidden"); });
    document.body.appendChild(m);
  }
  m.innerHTML = `<div class="modal-sheet w-full max-w-md p-5 space-y-3 text-sm" style="max-height:88vh;overflow:auto">${html}</div>`;
  m.classList.remove("hidden"); icons();
  if (onMount) onMount(m);
  return m;
}
const closeSheet = () => $("feat-sheet")?.classList.add("hidden");
const sheetHead = (t) => `<div class="flex items-center justify-between"><h3 class="text-base font-bold">${t}</h3><button type="button" data-close class="text-slate-400 p-1">✕</button></div>`;
const bindClose = (m) => m.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", closeSheet));
const accountOptions = (sel) => (S().globalData?.assets?.accounts || [])
  .filter((a) => !(S().hiddenAccounts || []).includes(a.name))
  .map((a) => `<option value="${esc(a.name)}" ${a.name === sel ? "selected" : ""}>${esc(a.name)}</option>`).join("");

/* ---------- 通知中心頁 ---------- */
let notifFilter = "all";
function openNotifPage() {
  $("notif-page")?.classList.remove("hidden");
  Promise.all([loadFeat(), loadProxies(), ensureCardMonths()]).then(renderNotifPage);
  renderNotifPage();
}
function renderNotifPage() {
  const box = $("notif-body"); if (!box) return;
  const items = buildNotifs();
  const unreadItems = items.filter((i) => !i.read);
  const unreadMap = new Map(items.map((i) => [i.id, i]));
  const cards = allCards();
  const f = notifFilter;

  const markReadAllBtn = $("btn-notif-read-all");
  if (markReadAllBtn) {
    markReadAllBtn.classList.toggle("hidden", unreadItems.length === 0);
    markReadAllBtn.textContent = `全部已讀 (${unreadItems.length})`;
  }

  const readChipHtml = (nid) => {
    const it = unreadMap.get(nid);
    if (!it) return "";
    if (it.read) {
      return `<span class="px-1.5 py-0.5 rounded-md text-[10px] font-semibold text-slate-400 border border-slate-500/20">已確認</span>`;
    }
    return `<button type="button" data-read-id="${esc(nid)}" class="px-2 py-0.5 rounded-md btn-secondary text-[10px] font-bold text-cyan-400">已讀</button>`;
  };

  let h = "";
  if (f === "all" || f === "card") {
    h += `<div class="flex items-center justify-between pt-3 pb-1"><h3 class="text-sm font-extrabold">信用卡帳單</h3><span class="text-xs text-slate-400">已出帳待繳 ${money(cards.reduce((s, c) => s + c.owe, 0))}</span></div>`;
    h += cards.length ? cards.map((c) => {
      const late = c.daysLeft !== null && c.daysLeft < 0;
      const stage = late ? "late" : (c.daysLeft !== null && c.daysLeft <= 3 ? "urgent" : "open");
      const nid = c.owe > 0 && c.daysLeft !== null ? `card:${c.key}:${stage}` : "";
      const isRead = nid ? isNotifRead(nid) : false;
      const st = c.owe > 0 ? (late ? `<span style="color:var(--red)">逾期</span>` : "待繳") : "已繳／無帳單";
      return `<div class="py-2.5 border-b flex items-center justify-between gap-2 ${isRead ? "opacity-65" : ""}">
        <button type="button" data-card="${esc(c.acc.name)}" class="min-w-0 flex-1 text-left">
          <div class="font-bold truncate">${esc(c.acc.name)}</div>
          <div class="text-[11px] text-slate-400">${st}${c.due ? "・截止 " + isoOf(c.due).slice(5).replace("-", "/") : ""}・未出帳 ${money(c.unbilled)}</div>
        </button>
        <div class="flex items-center gap-2 shrink-0">
          ${nid ? readChipHtml(nid) : ""}
          <button type="button" data-card="${esc(c.acc.name)}" class="text-right">
            <div class="font-bold" style="color:${c.owe > 0 ? "var(--red)" : "inherit"}">${money(c.owe)}</div>
            <div class="text-[11px] text-slate-400">已出帳</div>
          </button>
        </div>
      </div>`;
    }).join("") : "";
    h += unsetCards().map((a) => `<button type="button" data-setcard="${esc(a.name)}" class="w-full text-left py-2.5 border-b flex items-center justify-between gap-2"><div class="min-w-0"><div class="font-bold truncate">${esc(a.name)}</div><div class="text-[11px]" style="color:var(--amber)">尚未設定結帳日，點此設定</div></div><i data-lucide="chevron-right" class="w-4 h-4 opacity-60 shrink-0"></i></button>`).join("");
    if (!cards.length && !unsetCards().length) h += `<div class="text-xs text-slate-400 py-3">目前沒有信用卡帳戶。</div>`;
  }
  if (f === "all" || f === "recv") {
    const open = proxies.filter((p) => proxyRemain(p) > 0);
    const subReminders = typeof window.__getSubReminders === "function" ? window.__getSubReminders() : [];
    h += `<div class="flex items-center justify-between pt-4 pb-1"><h3 class="text-sm font-extrabold">借還款追蹤（代付）</h3><span class="flex gap-1.5"><button type="button" id="btn-proxy-add" class="px-2 py-1 rounded-lg btn-secondary text-[11px] font-bold">＋代付</button><button type="button" id="btn-proxy-repay" class="px-2 py-1 rounded-lg btn-primary text-[11px] font-bold">還款</button></span></div>`;
    h += open.length ? open.map((p) => {
      const nid = `recv:${p.id}:${proxyRemain(p)}`;
      const isRead = isNotifRead(nid);
      return `<div class="py-2.5 border-b flex items-center justify-between gap-2 ${isRead ? "opacity-65" : ""}">
        <button type="button" data-proxy="${esc(p.id)}" class="min-w-0 flex-1 text-left">
          <div class="font-bold truncate">${esc(p.who)}</div>
          <div class="text-[11px] text-slate-400">${esc(p.date)}${p.note ? "・" + esc(p.note) : ""}${proxyPaid(p) ? "・已還 " + money(proxyPaid(p)) : ""}</div>
        </button>
        <div class="flex items-center gap-2 shrink-0">
          ${readChipHtml(nid)}
          <button type="button" data-proxy="${esc(p.id)}" class="font-bold" style="color:var(--green)">${money(proxyRemain(p))}</button>
        </div>
      </div>`;
    }).join("") : `<div class="text-xs text-slate-400 py-3">目前沒有未收回的代付。</div>`;
    if (subReminders.length) {
      h += `<div class="pt-3 pb-1"><h3 class="text-sm font-extrabold">訂閱分攤收款提醒</h3></div>`;
      h += subReminders.map((sr) => {
        const isRead = isNotifRead(sr.id);
        return `<div class="py-2.5 border-b flex items-center justify-between gap-2 ${isRead ? "opacity-65" : ""}">
          <div class="min-w-0 flex-1">
            <div class="font-bold truncate">${esc(sr.title)}</div>
            <div class="text-[11px] text-slate-400">${esc(sr.sub)}</div>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            ${readChipHtml(sr.id)}
            <span class="font-bold" style="color:var(--green)">${money(sr.amt)}</span>
          </div>
        </div>`;
      }).join("");
    }
  }
  if (f === "all" || f === "budget") {
    const b = items.filter((i) => i.kind === "budget");
    h += `<div class="pt-4 pb-1"><h3 class="text-sm font-extrabold">預算提醒</h3></div>`;
    h += b.length ? b.map((i) => `
      <div class="py-2.5 border-b flex items-center justify-between gap-2 ${i.read ? "opacity-65" : ""}">
        <div class="min-w-0">
          <div class="font-bold truncate">${esc(i.title)}</div>
          <div class="text-[11px] text-slate-400">${esc(i.sub)}</div>
        </div>
        <div class="shrink-0">${readChipHtml(i.id)}</div>
      </div>`).join("") : `<div class="text-xs text-slate-400 py-3">所有專案預算都在安全範圍。</div>`;
  }
  box.innerHTML = h;
  $("btn-proxy-add")?.addEventListener("click", openProxyAdd);
  $("btn-proxy-repay")?.addEventListener("click", () => openRepay());
  box.querySelectorAll("[data-card]").forEach((b) => b.addEventListener("click", () => openCardDetail(b.dataset.card)));
  box.querySelectorAll("[data-setcard]").forEach((b) => b.addEventListener("click", () => openCardSettings(b.dataset.setcard)));
  box.querySelectorAll("[data-read-id]").forEach((b) => b.addEventListener("click", (e) => {
    e.stopPropagation();
    markNotifsRead([b.dataset.readId]);
    window.showToast("已標記為已讀");
  }));
  icons();
  box.querySelectorAll("[data-proxy]").forEach((b) => b.addEventListener("click", () => openRepay(b.dataset.proxy)));
  document.querySelectorAll("#notif-tabs button").forEach((b) => b.classList.toggle("on", b.dataset.f === f));
  refreshBadge();
}

function openProxyAdd() {
  const accs = S().globalData?.assets?.accounts || [];
  const m = openSheet(`${sheetHead("新增代付")}
    <p class="text-xs text-slate-400">會從下方帳戶扣掉這筆錢（記為轉出，不計入支出統計），並在「借還款追蹤」留下應收款。</p>
    <label class="block"><span class="text-slate-400">代付對象</span><input id="px-who" class="w-full p-2 mt-1" placeholder="例如：妹妹"></label>
    <label class="block"><span class="text-slate-400">金額</span><input id="px-amt" type="number" inputmode="decimal" class="w-full p-2 mt-1"></label>
    <label class="block"><span class="text-slate-400">扣款帳戶</span><select id="px-acc" class="w-full p-2 mt-1">${accountOptions(accs[0]?.name)}</select></label>
    <label class="block"><span class="text-slate-400">備註（選填）</span><input id="px-note" class="w-full p-2 mt-1"></label>
    <button type="button" id="px-ok" class="w-full py-2.5 rounded-xl btn-primary font-bold">確認代付</button>`, (m) => {
    bindClose(m);
    m.querySelector("#px-ok").addEventListener("click", async (ev) => {
      const who = m.querySelector("#px-who").value.trim(), amount = Math.abs(parseFloat(m.querySelector("#px-amt").value) || 0);
      if (!who || !amount) return window.showToast("請填對象與金額", true);
      ev.target.disabled = true;
      try { await createProxy({ who, amount, account: m.querySelector("#px-acc").value, note: m.querySelector("#px-note").value.trim() }); window.showToast("已記錄代付"); closeSheet(); renderNotifPage(); }
      catch (e) { window.showToast("代付儲存失敗：" + (e.message || e), true); ev.target.disabled = false; }
    });
  });
}

function openRepay(preId) {
  const open = proxies.filter((p) => proxyRemain(p) > 0);
  if (!open.length) return window.showToast("目前沒有未收回的代付");
  const m = openSheet(`${sheetHead("代付還款")}
    <p class="text-xs text-slate-400">勾選要沖銷的項目；金額可小於合計（部分還款，由舊到新沖銷）。還款會把錢加回所選帳戶，不計入收入。</p>
    <div id="rp-list">${open.map((p) => `<label class="flex items-center gap-2 py-2 border-b"><input type="checkbox" data-id="${esc(p.id)}" ${p.id === preId || !preId ? "checked" : ""}><span class="flex-1 min-w-0 truncate">${esc(p.who)}・${esc(p.date)}${p.note ? "・" + esc(p.note) : ""}</span><b>${money(proxyRemain(p))}</b></label>`).join("")}</div>
    <label class="block"><span class="text-slate-400">還款金額</span><input id="rp-amt" type="number" inputmode="decimal" class="w-full p-2 mt-1"></label>
    <label class="block"><span class="text-slate-400">收款帳戶（預設為原扣款帳戶）</span><select id="rp-acc" class="w-full p-2 mt-1"></select></label>
    <button type="button" id="rp-ok" class="w-full py-2.5 rounded-xl btn-primary font-bold">確認還款</button>`, (m) => {
    bindClose(m);
    const sel = () => {
      const checkedIds = new Set(Array.from(m.querySelectorAll("#rp-list input[type=checkbox]:checked")).map((el) => el.dataset.id));
      return open.filter((p) => checkedIds.has(p.id));
    };
    const sync = () => {
      const s = sel(); m.querySelector("#rp-amt").value = s.reduce((t, p) => t + proxyRemain(p), 0) || "";
      m.querySelector("#rp-acc").innerHTML = accountOptions(s[0]?.account);
    };
    m.querySelectorAll("[data-id]").forEach((c) => c.addEventListener("change", sync)); sync();
    m.querySelector("#rp-ok").addEventListener("click", async (ev) => {
      const s = sel(), amt = Math.abs(parseFloat(m.querySelector("#rp-amt").value) || 0);
      if (!s.length || !amt) return window.showToast("請勾選項目並輸入金額", true);
      if (amt > s.reduce((t, p) => t + proxyRemain(p), 0)) return window.showToast("還款金額超過應收合計", true);
      ev.target.disabled = true;
      try { await repay(s, amt, m.querySelector("#rp-acc").value); window.showToast("已記錄還款，餘額已加回"); closeSheet(); renderNotifPage(); }
      catch (e) { window.showToast("還款失敗：" + (e.message || e), true); ev.target.disabled = false; }
    });
  });
}

function openCardDetail(name) {
  const c = allCards().find((x) => x.acc.name === name); if (!c) return;
  const fmt = (d) => (d ? isoOf(d) : "—");
  const rows = c.items.sort((a, b) => String(b.t.date).localeCompare(String(a.t.date))).slice(0, 80).map((i) =>
    `<div class="py-1.5 border-b flex items-center justify-between gap-2 text-xs"><div class="min-w-0"><div class="truncate font-semibold">${esc(i.t.name || i.t.mainCat || i.t.type)}</div><div class="text-slate-400">${esc(i.t.date)}${i.t.postDate ? " → 入帳 " + esc(i.t.postDate) : ""}・${i.cycle === "billed" ? "已出帳" : "未出帳"}</div></div><div class="flex items-center gap-2 shrink-0"><b>${i.d.pay ? "繳 " + money(i.d.pay) : money(i.d.spend)}</b><button type="button" data-post="${esc(i.t.id)}" data-book="${esc(i.t._book || "personal")}" class="px-1.5 py-0.5 rounded-md btn-secondary text-[10px] font-bold">入帳日</button></div></div>`).join("");
  const hasActual = c.actual !== undefined && c.actual !== null && c.actual !== "";
  const diff = hasActual ? Number(c.actual) - c.billedSpend : null;
  openSheet(`${sheetHead(esc(name))}
    <div class="grid grid-cols-2 gap-2 text-center">
      <div class="p-2 rounded-xl" style="background:var(--slate-bg)"><div class="text-[11px] text-slate-400">已出帳待繳</div><div class="font-extrabold text-base" style="color:${c.owe ? "var(--red)" : "inherit"}">${money(c.owe)}</div></div>
      <div class="p-2 rounded-xl" style="background:var(--slate-bg)"><div class="text-[11px] text-slate-400">未出帳（本期累積）</div><div class="font-extrabold text-base">${money(c.unbilled)}</div></div>
    </div>
    <button type="button" id="cd-edit" class="w-full py-2 rounded-xl btn-secondary text-xs font-bold">修改結帳日／繳款日（目前 ${c.acc.closingDay} 號／${c.acc.dueDay ? c.acc.dueDay + " 號" : "未設"}）</button>
    <div class="text-[11px] text-slate-400 leading-relaxed">上次結帳日 ${fmt(c.L)}（帳單區間 ${fmt(new Date(c.P.getTime() + 86400000))} ~ ${fmt(c.L)}），帳單合計 ${money(c.billedSpend)}，已繳 ${money(c.payAfter)}；繳款截止 ${fmt(c.due)}。<br>繳款請用「轉帳（銀行→信用卡）」記錄，才不會被當成支出。</div>
    <div class="p-2.5 rounded-xl border space-y-1.5"><div class="font-bold text-xs">對帳：輸入銀行帳單實際金額</div>
    <div class="flex gap-2"><input id="bill-actual" type="number" inputmode="decimal" class="flex-1 p-2" value="${hasActual ? c.actual : ""}" placeholder="例如 12345"><button id="bill-save" type="button" class="px-3 rounded-xl btn-primary font-bold">比對</button></div>
    ${diff === null ? "" : `<div class="text-xs" style="color:${Math.abs(diff) < 1 ? "var(--green)" : "var(--red)"}">${Math.abs(diff) < 1 ? "與記帳完全吻合" : `銀行金額比記帳${diff > 0 ? "多" : "少"} ${money(Math.abs(diff))}，${diff > 0 ? "可能漏記消費" : "可能有入帳日差異或多記"}`}</div>`}</div>
    <div class="font-bold text-xs pt-1">本期與上期明細（點「入帳日」可改歸屬）</div><div>${rows || '<div class="text-xs text-slate-400 py-2">沒有資料</div>'}</div>`, (m) => {
    bindClose(m);
    m.querySelector("#cd-edit").addEventListener("click", () => openCardSettings(name));
    m.querySelector("#bill-save").addEventListener("click", async () => {
      const v = parseFloat(m.querySelector("#bill-actual").value);
      await saveFeat({ billActual: { ...(feat.billActual || {}), [c.key]: isNaN(v) ? null : v } });
      openCardDetail(name);
    });
    m.querySelectorAll("[data-post]").forEach((b) => b.addEventListener("click", async () => {
      const uid = UID();
      if (!uid) return window.showToast("目前為離線模式，請連網登入後修改", true);
      const targetBook = b.dataset.book || "personal";
      const t = getCombinedMyCardTxs().find((x) => x.id === b.dataset.post && (x._book || "personal") === targetBook);
      if (!t) return;
      const v = prompt("輸入實際入帳日（YYYY-MM-DD），留空代表恢復為消費日：", t.postDate || t.date || "");
      if (v === null) return;
      const trimmed = v.trim();
      const ok = trimmed === "" || parseD(trimmed);
      if (!ok) return window.showToast("日期格式錯誤", true);
      const norm = trimmed ? normalizeIsoDate(trimmed) : "";
      try {
        const ref = targetBook !== "personal"
          ? doc(db, "sharedBooks", targetBook, "transactions", t.id)
          : doc(db, "users", uid, "transactions", t.id);
        await updateDoc(ref, { postDate: norm });
        sparkQuota.recordWrite(1);
        const cleanTx = { ...t, postDate: norm };
        delete cleanTx._book;
        window.__FINANCE_APP__?.upsertLocalTx?.(cleanTx, targetBook);
        openCardDetail(name);
      } catch (e) { window.showToast("更新失敗", true); }
    }));
  });
}

/* ---------- 建立 UI：鈴鐺、通知頁 ---------- */
function mountNotifUI() {
  const grp = document.querySelector("header .flex.items-center.gap-1\\.5.min-w-0");
  if (grp && !$("btn-bell")) {
    const b = document.createElement("button");
    b.id = "btn-bell"; b.type = "button"; b.setAttribute("aria-label", "通知中心");
    b.className = "relative w-8 h-8 rounded-lg btn-secondary flex items-center justify-center shrink-0";
    b.innerHTML = `<i data-lucide="bell" class="w-4 h-4"></i><span id="notif-badge" class="hidden absolute -top-1 -right-1 min-w-[16px] h-4 px-1 rounded-full text-[10px] font-bold flex items-center justify-center text-white" style="background:var(--red)">0</span>`;
    b.addEventListener("click", openNotifPage);
    grp.insertBefore(b, grp.firstChild);
  }
  if (!$("notif-page")) {
    const p = document.createElement("div");
    p.id = "notif-page"; p.className = "hidden fixed inset-0 z-[45] overflow-y-auto"; p.style.cssText = "background:var(--bg);padding-top:env(safe-area-inset-top,0px)";
    p.innerHTML = `<div class="max-w-3xl mx-auto px-3 pb-24">
      <div class="sticky top-0 flex items-center justify-between py-3 border-b" style="background:var(--bg);z-index:2">
        <button type="button" id="btn-notif-back" class="flex items-center gap-1 text-sm font-bold"><i data-lucide="chevron-left" class="w-5 h-5"></i> 返回</button>
        <h2 class="text-base font-extrabold">通知中心</h2>
        <button type="button" id="btn-notif-read-all" class="hidden text-xs font-bold px-2.5 py-1 rounded-lg btn-secondary text-cyan-400">全部已讀</button>
      </div>
      <div id="notif-tabs" class="flex gap-1.5 pt-3 text-xs">
        <button data-f="all" class="px-3 py-1 rounded-full btn-secondary font-bold">全部</button>
        <button data-f="card" class="px-3 py-1 rounded-full btn-secondary font-bold">信用卡帳單</button>
        <button data-f="recv" class="px-3 py-1 rounded-full btn-secondary font-bold">借還款追蹤</button>
        <button data-f="budget" class="px-3 py-1 rounded-full btn-secondary font-bold">預算</button></div>
      <div id="notif-body"></div></div>`;
    document.body.appendChild(p);
    $("btn-notif-back").addEventListener("click", () => p.classList.add("hidden"));
    $("btn-notif-read-all").addEventListener("click", () => {
      const unreadIds = buildNotifs().filter((i) => !i.read).map((i) => i.id);
      if (unreadIds.length) {
        markNotifsRead(unreadIds);
        window.showToast("已將全部提醒標記為已讀");
      }
    });
    $("notif-tabs").addEventListener("click", (e) => { const f = e.target.dataset?.f; if (f) { notifFilter = f; renderNotifPage(); } });
  }
  icons();
}

/* ---------- 完整 JSON 還原（相容 v1 / v2 備份包，含訂閱、貸款、規則與共同帳本） ---------- */
function openRestore() {
  openSheet(`${sheetHead("還原 JSON 備份（v1 / v2 全相容）")}
    <p class="text-xs text-slate-400 leading-relaxed">選擇先前用「匯出我的全部資料」下載的 JSON（相容原版與 v2 備份包）。明細會以原編號安全寫回（重複還原不會重複）；分類、專案、訂閱、貸款、捷徑規則、帳戶餘額與代付會完整還原。<b>建議先匯出一份目前的備份。</b></p>
    <input id="rs-file" type="file" accept="application/json,.json" class="w-full text-xs">
    <div id="rs-info" class="text-xs space-y-1"></div>
    <button type="button" id="rs-ok" disabled class="w-full py-2.5 rounded-xl btn-primary font-bold">開始完整還原</button>`, (m) => {
    bindClose(m); let bundle = null;
    m.querySelector("#rs-file").addEventListener("change", async (e) => {
      const f = e.target.files[0]; if (!f) return;
      try {
        bundle = JSON.parse(await f.text());
        if (!Array.isArray(bundle.personalTransactions)) throw new Error("不是本 App 的完整備份格式");
        const pr = bundle.preferences || {};
        const sharedCount = bundle.sharedBooksTransactions
          ? Object.values(bundle.sharedBooksTransactions).reduce((s, arr) => s + (Array.isArray(arr) ? arr.length : 0), 0)
          : (Array.isArray(bundle.activeSharedTransactions) ? bundle.activeSharedTransactions.length : 0);
        const proxyCount = (bundle.extras?.proxies || []).length;
        const estWrites = bundle.personalTransactions.length + sharedCount + proxyCount + 3;
        const isV1Shared = !bundle.sharedBooksTransactions && Array.isArray(bundle.activeSharedTransactions) && bundle.activeSharedTransactions.length > 0;
        const activeBook = S().activeBookId;
        m.querySelector("#rs-info").innerHTML = `
          <div class="p-2.5 rounded-xl bg-slate-800/40 border space-y-0.5">
            <div>版本：<b>v${esc(bundle.schemaVersion || 1)}</b> · 備份時間：${esc(bundle.exportedAt || "未知")}</div>
            <div>個人明細：<b>${bundle.personalTransactions.length}</b> 筆 · 共同帳本明細：<b>${sharedCount}</b> 筆</div>
            <div>帳戶：<b>${(bundle.overview?.assets?.accounts || []).length}</b> 個 · 月份：<b>${(bundle.overview?.assets?.months || []).length}</b> 個</div>
            <div>訂閱：<b>${(pr.subscriptions || []).length}</b> 項 · 貸款：<b>${(pr.loans || []).length}</b> 筆 · 代付：<b>${proxyCount}</b> 筆</div>
            <div class="text-[11px] ${estWrites > 15000 ? "text-rose-400 font-bold" : "text-slate-400"}">預計寫入雲端約 <b>${estWrites.toLocaleString()}</b> 筆（Firebase Spark 免費每日上限 20,000 寫入）</div>
            ${estWrites > 15000 ? `<div class="p-2 rounded-lg bg-rose-500/15 border border-rose-500/40 text-rose-300 text-[11px] font-bold">⚠ 此備份超過 15,000 筆寫入，單日完整還原可能觸及免費方案每日 20,000 寫入上限；若中途失敗，隔日免費額度重置後可再次匯入同一份備份續傳（以原 ID 覆寫不會重複）。</div>` : ""}
            ${isV1Shared ? `<div class="text-amber-300 pt-1">ℹ 此為 v1 備份的舊格式共同帳本明細${activeBook && activeBook !== "personal" ? `，將自動寫回目前選中的共同帳本` : `（請先切換到目標共同帳本再還原，或僅還原個人資料）`}。</div>` : ""}
          </div>`;
        m.querySelector("#rs-ok").disabled = false;
      } catch (err) { bundle = null; m.querySelector("#rs-info").textContent = "讀取失敗：" + err.message; m.querySelector("#rs-ok").disabled = true; }
    });
    m.querySelector("#rs-ok").addEventListener("click", async (ev) => {
      const uid = UID();
      if (!bundle || !uid) return;
      const sharedCnt = bundle.sharedBooksTransactions
        ? Object.values(bundle.sharedBooksTransactions).reduce((s, arr) => s + (Array.isArray(arr) ? arr.length : 0), 0)
        : (Array.isArray(bundle.activeSharedTransactions) ? bundle.activeSharedTransactions.length : 0);
      const totalWrites = bundle.personalTransactions.length + sharedCnt + (bundle.extras?.proxies || []).length + 3;
      if (totalWrites > 15000) {
        if (!confirm(`⚠ 免費額度警示：此備份預計寫入 ${totalWrites.toLocaleString()} 筆文件，接近或超過 Firebase Spark 免費版每日 20,000 寫入上限。\n\n若單日超過上限會回傳 quota exceeded，隔日可再匯入同份 JSON 續傳（不會重複）。仍要繼續還原嗎？`)) return;
      } else if (!confirm("確定要還原此 JSON 備份？這會將備份內容完整寫回雲端。")) {
        return;
      }
      ev.target.disabled = true; const info = m.querySelector("#rs-info");
      try {
        const txs = bundle.personalTransactions; let done = 0;
        for (let i = 0; i < txs.length; i += 400) {
          const chunk = txs.slice(i, i + 400);
          const batch = writeBatch(db);
          chunk.forEach((t) => {
            if (!t || !t.id) return;
            const { id, _book, ...rest } = t;
            if (rest.date) rest.date = normalizeIsoDate(rest.date);
            batch.set(doc(db, "users", uid, "transactions", id), rest);
          });
          await batch.commit();
          sparkQuota.recordWrite(chunk.length);
          done = Math.min(txs.length, i + 400);
          info.textContent = `個人明細還原中 ${done} / ${txs.length}`;
        }

        // 還原已加入共同帳本的明細（支援 v2 sharedBooksTransactions 與 v1 activeSharedTransactions）
        const myBookIds = new Set((S().sharedBooks || []).map((b) => b.id));
        const sbTxMap = { ...(bundle.sharedBooksTransactions || {}) };
        if (!Object.keys(sbTxMap).length && Array.isArray(bundle.activeSharedTransactions) && bundle.activeSharedTransactions.length) {
          const curBid = S().activeBookId;
          if (curBid && curBid !== "personal" && myBookIds.has(curBid)) {
            sbTxMap[curBid] = bundle.activeSharedTransactions;
          }
        }
        for (const [bid, list] of Object.entries(sbTxMap)) {
          if (!myBookIds.has(bid) || !Array.isArray(list) || !list.length) continue;
          for (let i = 0; i < list.length; i += 400) {
            const chunk = list.slice(i, i + 400);
            const batch = writeBatch(db);
            chunk.forEach((t) => {
              if (!t || !t.id) return;
              const { id, _book, ...rest } = t;
              if (rest.date) rest.date = normalizeIsoDate(rest.date);
              batch.set(doc(db, "sharedBooks", bid, "transactions", id), rest);
            });
            await batch.commit();
            sparkQuota.recordWrite(chunk.length);
          }
        }

        const pr = bundle.preferences || {}; const prefs = {};
        ["hiddenAccounts", "portfolioByMonth", "categories", "projects", "presetCombos", "subscriptions", "loans", "notifyRules"].forEach((k) => {
          if (pr[k] !== undefined) prefs[k] = pr[k];
        });
        if (Object.keys(prefs).length) {
          await setDoc(doc(db, "users", uid, "settings", "preferences"), prefs, { merge: true });
          sparkQuota.recordWrite(1);
        }
        if (bundle.overview && typeof bundle.overview === "object") {
          const safeOverview = normalizeOverviewArrays(JSON.parse(JSON.stringify(bundle.overview)));
          const curRev = Number(S().globalData?._rev || 0);
          safeOverview._rev = Math.max(curRev, Number(safeOverview._rev || 0)) + 1;
          safeOverview.updatedAt = new Date().toISOString();
          await setDoc(doc(db, "users", uid, "overview", "latest"), safeOverview, { merge: true });
          sparkQuota.recordWrite(1);
        }
        const proxyList = bundle.extras?.proxies || [];
        for (let i = 0; i < proxyList.length; i += 400) {
          const chunk = proxyList.slice(i, i + 400);
          const batch = writeBatch(db);
          chunk.forEach((p) => {
            if (!p || !p.id) return;
            const { id, ...rest } = p;
            batch.set(doc(db, "users", uid, "proxies", id), rest);
          });
          await batch.commit();
          sparkQuota.recordWrite(chunk.length);
        }
        if (bundle.extras?.features) {
          await setDoc(doc(db, "users", uid, "settings", "features"), bundle.extras.features, { merge: true });
          sparkQuota.recordWrite(1);
        }
        proxiesLoaded = false; featLoaded = false;
        await window.__FINANCE_APP__?.reloadAll?.();
        info.textContent = "✓ 全部資料還原完成（含明細、設定、訂閱與貸款）";
        window.showToast("已完整還原 JSON 備份");
      } catch (e) { info.textContent = "還原失敗：" + (e.message || e); ev.target.disabled = false; }
    });
  });
}
window.__featExportExtras = async () => { await loadProxies(true); await loadFeat(); return { proxies, features: feat }; };

/* ---------- App 鎖（含暴力破解冷卻、防餘額閃現與 WebAuthn 嚴格驗證） ---------- */
const LOCK_KEY = "appLockV1";
const LOCK_FAIL_KEY = "appLockFailV1";
const lockCfg = () => { try { return JSON.parse(localStorage.getItem(LOCK_KEY) || "null"); } catch (e) { return null; } };
const getLockFailState = () => {
  try { return JSON.parse(localStorage.getItem(LOCK_FAIL_KEY) || '{"fails":0,"until":0}'); }
  catch (e) { return { fails: 0, until: 0 }; }
};
const saveLockFailState = (st) => { try { localStorage.setItem(LOCK_FAIL_KEY, JSON.stringify(st)); } catch (e) {} };
const clearLockFailState = () => { try { localStorage.removeItem(LOCK_FAIL_KEY); } catch (e) {} };
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function hashPin(pin, salt) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(salt + ":" + pin)); return b64(d);
}
let lockedNow = false, hiddenAt = 0, lockTick = null;
function setAppHiddenForLock(hide) {
  document.documentElement.classList.toggle("app-locked", !!hide);
  const appEl = $("app");
  if (appEl) appEl.style.visibility = hide ? "hidden" : "";
}
function showLock() {
  const cfg = lockCfg(); if (!cfg || lockedNow) return; lockedNow = true;
  setAppHiddenForLock(true);
  let el = $("lock-screen");
  if (!el) {
    el = document.createElement("div");
    el.id = "lock-screen";
    // P0-2：不使用 role="dialog"，改用 data-lock-overlay="1"，確保背景點擊／下滑手勢／Esc 永遠無法隱藏解鎖畫面造成軟磚
    el.dataset.lockOverlay = "1";
    el.setAttribute("aria-modal", "true");
    el.setAttribute("aria-label", "App 鎖定驗證");
    el.className = "fixed inset-0 z-[200] flex flex-col items-center justify-center gap-5 p-6";
    el.style.background = "var(--bg)";
    document.body.appendChild(el);
  }
  let pin = "";
  const unlock = () => {
    lockedNow = false;
    clearInterval(lockTick);
    lockTick = null;
    clearLockFailState();
    setAppHiddenForLock(false);
    el.remove();
  };
  const draw = () => {
    const fs = getLockFailState();
    const remainSec = Math.max(0, Math.ceil((fs.until - Date.now()) / 1000));
    const isCooldown = remainSec > 0;
    const msgTxt = isCooldown ? `連續錯誤過多，請於 ${remainSec} 秒後再試` : "請輸入 PIN";
    el.innerHTML = `<div class="text-lg font-extrabold">財務與記帳管家</div><div class="text-xs ${isCooldown ? "text-rose-400 font-bold" : "text-slate-400"}" id="lk-msg">${msgTxt}</div>
      <div class="flex gap-2">${[0, 1, 2, 3, 4, 5].slice(0, cfg.len || 4).map((i) => `<span class="w-3 h-3 rounded-full border" style="background:${i < pin.length ? "var(--accent)" : "transparent"}"></span>`).join("")}</div>
      <div class="grid grid-cols-3 gap-3">${[1, 2, 3, 4, 5, 6, 7, 8, 9, cfg.cred ? "bio" : "", 0, "del"].map((k) => k === "" ? "<span></span>" : `<button type="button" data-k="${k}" ${isCooldown && k !== "bio" ? "disabled" : ""} class="w-16 h-16 rounded-full btn-secondary text-xl font-bold disabled:opacity-40">${k === "del" ? "⌫" : k === "bio" ? "🔓" : k}</button>`).join("")}</div>
      <button type="button" id="lk-forgot-logout" class="text-xs text-slate-400 underline pt-2">忘記 PIN？登出並重設本機鎖</button>`;
    if (isCooldown && !lockTick) {
      lockTick = setInterval(() => {
        if (Date.now() >= getLockFailState().until) {
          clearInterval(lockTick);
          lockTick = null;
          draw();
        } else {
          const left = Math.max(0, Math.ceil((getLockFailState().until - Date.now()) / 1000));
          const msgEl = $("lk-msg");
          if (msgEl) msgEl.textContent = `連續錯誤過多，請於 ${left} 秒後再試`;
        }
      }, 500);
    }
    el.querySelectorAll("[data-k]").forEach((b) => b.addEventListener("click", async () => {
      const k = b.dataset.k;
      if (k === "bio") return bioUnlock();
      if (Date.now() < getLockFailState().until) return;
      if (k === "del") pin = pin.slice(0, -1); else if (pin.length < (cfg.len || 4)) pin += k;
      draw();
      if (pin.length === (cfg.len || 4)) {
        if ((await hashPin(pin, cfg.salt)) === cfg.hash) { unlock(); }
        else {
          pin = "";
          const curFs = getLockFailState();
          const nextFails = (curFs.fails || 0) + 1;
          const nextUntil = nextFails >= 5 ? Date.now() + 30000 : 0;
          saveLockFailState({ fails: nextFails >= 5 ? 0 : nextFails, until: nextUntil });
          draw();
          const msgEl = $("lk-msg");
          if (msgEl && !nextUntil) {
            msgEl.textContent = `PIN 錯誤（再錯 ${5 - nextFails} 次將鎖定 30 秒）`;
            msgEl.style.color = "var(--red)";
          }
        }
      }
    }));
    el.querySelector("#lk-forgot-logout")?.addEventListener("click", () => {
      if (!confirm("忘記 PIN 將清除本機 App 鎖並登出帳號（雲端資料不會遺失），確定嗎？")) return;
      try { localStorage.removeItem(LOCK_KEY); } catch (e) {}
      unlock();
      $("btn-logout")?.click();
    });
  };
  async function bioUnlock() {
    try {
      const assertion = await navigator.credentials.get({
        publicKey: {
          challenge: crypto.getRandomValues(new Uint8Array(32)),
          allowCredentials: [{ type: "public-key", id: unb64(cfg.cred) }],
          userVerification: "required",
          timeout: 60000
        }
      });
      if (!assertion || !assertion.rawId) throw new Error("Empty assertion");
      unlock();
    } catch (e) {}
  }
  draw(); if (cfg.cred) setTimeout(bioUnlock, 250);
}
function openLockSettings() {
  const cfg = lockCfg();
  openSheet(`${sheetHead("App 鎖")}
    <p class="text-xs text-slate-400 leading-relaxed">開啟後，每次打開 App 或離開超過 1 分鐘再回來，都要輸入 PIN${"credentials" in navigator ? "，也可搭配 Face ID／Touch ID" : ""}。PIN 只存在這台裝置，忘記時可點鎖定頁下方登出重設。</p>
    <div class="text-sm font-bold">${cfg ? "目前：已啟用（" + (cfg.len || 4) + " 碼" + (cfg.cred ? "，含生物辨識" : "") + "）" : "目前：未啟用"}</div>
    <input id="lk-pin1" type="password" inputmode="numeric" maxlength="6" class="w-full p-2" placeholder="設定新 PIN（4～6 位數字）">
    <input id="lk-pin2" type="password" inputmode="numeric" maxlength="6" class="w-full p-2" placeholder="再輸入一次">
    <label class="flex items-center gap-2"><input id="lk-bio" type="checkbox" ${cfg?.cred ? "checked" : ""}> 同時啟用 Face ID／Touch ID</label>
    <button id="lk-save" type="button" class="w-full py-2.5 rounded-xl btn-primary font-bold">儲存</button>
    ${cfg ? '<button id="lk-off" type="button" class="w-full py-2.5 rounded-xl btn-secondary font-bold">關閉 App 鎖</button>' : ""}`, (m) => {
    bindClose(m);
    m.querySelector("#lk-save").addEventListener("click", async () => {
      const a = m.querySelector("#lk-pin1").value, b = m.querySelector("#lk-pin2").value;
      if (!/^\d{4,6}$/.test(a)) return window.showToast("PIN 需為 4～6 位數字", true);
      if (a !== b) return window.showToast("兩次輸入不一致", true);
      const salt = b64(crypto.getRandomValues(new Uint8Array(12)));
      const next = { salt, hash: await hashPin(a, salt), len: a.length };
      if (m.querySelector("#lk-bio").checked) {
        try {
          const c = await navigator.credentials.create({ publicKey: { challenge: crypto.getRandomValues(new Uint8Array(32)), rp: { name: "財務管家" }, user: { id: crypto.getRandomValues(new Uint8Array(16)), name: "owner", displayName: "owner" }, pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }], authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required" }, timeout: 60000 } });
          next.cred = b64(c.rawId);
        } catch (e) { window.showToast("生物辨識設定失敗，已僅啟用 PIN", true); }
      }
      localStorage.setItem(LOCK_KEY, JSON.stringify(next)); closeSheet(); window.showToast("App 鎖已啟用");
    });
    m.querySelector("#lk-off")?.addEventListener("click", () => { if (confirm("確定關閉 App 鎖？")) { localStorage.removeItem(LOCK_KEY); closeSheet(); window.showToast("已關閉 App 鎖"); } });
  });
}

/* ---------- 匯率歷史 ---------- */
async function recordFx() {
  const r = S().forexRates; const uid = UID(); if (!r || !uid) return;
  const d = isoOf(new Date()); if (feat.fxHistory?.[d]) return;
  const snap = {}; ["JPY", "KRW", "USD"].forEach((k) => { if (Number(r[k]) > 0) snap[k] = Number(Number(r[k]).toFixed(5)); });
  if (!Object.keys(snap).length) return;
  feat.fxHistory = { ...(feat.fxHistory || {}), [d]: snap };
  try {
    await setDoc(doc(db, "users", uid, "settings", "features"), { fxHistory: { [d]: snap } }, { merge: true });
    sparkQuota.recordWrite(1);
  } catch (e) {}
}
function openFxHistory(cur = "JPY") {
  const h = feat.fxHistory || {}; const days = Object.keys(h).filter((d) => h[d][cur]).sort().slice(-120);
  let chart = `<div class="text-xs text-slate-400 py-6 text-center">資料不足（至少需要 2 天）。App 之後每天開啟時會自動記錄當日匯率。</div>`;
  if (days.length >= 2) {
    const v = days.map((d) => h[d][cur]); const mn = Math.min(...v), mx = Math.max(...v), rg = mx - mn || mx * 0.01;
    const W = 320, H = 140, pts = v.map((y, i) => `${(i / (v.length - 1)) * W},${H - ((y - mn) / rg) * (H - 16) - 8}`).join(" ");
    chart = `<svg viewBox="0 0 ${W} ${H}" class="w-full" style="height:150px"><polyline points="${pts}" fill="none" stroke="var(--accent)" stroke-width="2"/></svg>
      <div class="flex justify-between text-[11px] text-slate-400"><span>${esc(days[0])}</span><span>${esc(days[days.length - 1])}</span></div>
      <div class="text-xs">最低 ${mn} ／ 最高 ${mx} ／ 最新 <b>${v[v.length - 1]}</b>（1 ${esc(cur)} 約 NT$）</div>`;
  }
  openSheet(`${sheetHead("匯率歷史（對台幣）")}<div class="flex gap-2">${["JPY", "KRW", "USD"].map((c) => `<button data-c="${esc(c)}" class="px-3 py-1 rounded-full text-xs font-bold ${c === cur ? "btn-primary" : "btn-secondary"}">${esc(c)}</button>`).join("")}</div>${chart}`, (m) => {
    bindClose(m); m.querySelectorAll("[data-c]").forEach((b) => b.addEventListener("click", () => openFxHistory(b.dataset.c)));
  });
}

/* ---------- 推播（客戶端） ---------- */
const vapid = () => window.PUSH_CONFIG?.vapidPublicKey || "";
function urlB64(s) { const p = "=".repeat((4 - (s.length % 4)) % 4); const r = atob((s + p).replace(/-/g, "+").replace(/_/g, "/")); return Uint8Array.from([...r].map((c) => c.charCodeAt(0))); }
function hasNotifPermissionGranted() {
  return typeof Notification !== "undefined" && Notification.permission === "granted";
}
async function enablePush() {
  const uid = UID();
  if (!uid) return window.showToast("請先連網登入後再開啟推播", true);
  if (!vapid()) return window.showToast("尚未設定推播金鑰（push-config.js），請依教學完成設定", true);
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || typeof Notification === "undefined") {
    return window.showToast("此環境不支援推播（iOS 需加到主畫面且 16.4 以上）", true);
  }
  const perm = await Notification.requestPermission();
  if (perm !== "granted") return window.showToast("未允許通知權限", true);
  const reg = await navigator.serviceWorker.ready;
  const sub = (await reg.pushManager.getSubscription()) || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64(vapid()) });
  const json = sub.toJSON(); const key = btoa(json.endpoint).replace(/[^A-Za-z0-9]/g, "").slice(-32);
  await setDoc(doc(db, "users", uid, "push", "subs"), { subs: { [key]: json }, updatedAt: new Date().toISOString() }, { merge: true });
  sparkQuota.recordWrite(1);
  window.showToast("已開啟手機推播"); syncPushPlan(true);
}
let planTimer = null;
let lastPushPlanSig = "";
function syncPushPlan(now) {
  clearTimeout(planTimer);
  planTimer = setTimeout(async () => {
    const uid = UID(); if (!uid || !hasNotifPermissionGranted()) return;
    await Promise.all([loadFeat(), loadProxies()]);
    const T = today0(); const items = [];
    const at = (d, h) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, 0, 0);
    allCards().forEach((c) => {
      if (c.owe <= 0 || !c.due) return;
      [[-3, "3 天後到期"], [-1, "明天到期"], [0, "今天到期"], [1, "已逾期"]].forEach(([off, txt]) => {
        const d = new Date(c.due.getFullYear(), c.due.getMonth(), c.due.getDate() + off);
        if (d >= T && d <= new Date(T.getTime() + 35 * 86400000)) items.push({ id: `card:${c.key}:${off}`, at: at(d, 9).toISOString(), title: `${c.acc.name} 帳單${txt}`, body: `待繳 ${money(c.owe)}，截止 ${isoOf(c.due)}` });
      });
    });
    proxies.filter((p) => proxyRemain(p) > 0).forEach((p) => {
      const d0 = parseD(p.date); if (!d0) return;
      const d = new Date(d0.getFullYear(), d0.getMonth(), d0.getDate() + 7);
      const when = d >= T ? d : T;
      items.push({ id: `recv:${p.id}:${isoOf(when)}`, at: at(when, 10).toISOString(), title: `${p.who} 還沒還款`, body: `代付 ${money(proxyRemain(p))}（${p.date}）` });
    });
    const sig = JSON.stringify(items);
    if (!now && sig === lastPushPlanSig) return;
    lastPushPlanSig = sig;
    try {
      await setDoc(doc(db, "users", uid, "push", "plan"), { items, updatedAt: new Date().toISOString() });
      sparkQuota.recordWrite(1);
    } catch (e) {}
  }, now ? 200 : 4000);
}

/* ---------- 設定入口（更多頁） ---------- */
function mountMoreButtons() {
  const anchor = $("btn-export-full-json"); if (!anchor || $("btn-open-restore")) return;
  const mk = (id, icon, text, fn) => {
    const b = document.createElement("button"); b.id = id; b.type = "button";
    b.className = "w-full p-2.5 rounded-xl btn-secondary flex items-center justify-between font-semibold";
    b.innerHTML = `<span class="flex items-center gap-2.5"><i data-lucide="${icon}" class="w-4 h-4"></i> ${text}</span><i data-lucide="chevron-right" class="w-4 h-4 opacity-60"></i>`;
    b.addEventListener("click", fn); return b;
  };
  const restore = mk("btn-open-restore", "upload", "還原 JSON 備份", openRestore);
  anchor.after(restore);
  const card = anchor.closest(".glass-card");
  const sec = document.createElement("div"); sec.className = "glass-card p-3 space-y-1.5";
  sec.innerHTML = `<div class="text-xs font-bold text-slate-400 uppercase px-1 pb-1 border-b">安全、通知與工具</div>`;
  sec.append(
    mk("btn-open-lock", "lock", "App 鎖（PIN／Face ID）", openLockSettings),
    mk("btn-open-push", "bell-ring", "開啟手機推播通知", enablePush),
    mk("btn-open-fx", "line-chart", "匯率歷史（日幣／韓幣／美元）", async () => { await loadFeat(); openFxHistory(); })
  );
  card?.after(sec); icons();
}

/* ---------- 預算超支提醒（每日每專案每級只提示一次 + 自動清理 7 天前舊鍵） ---------- */
function pruneOldBudgetAlerts(todayIso) {
  try {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 7);
    const cutoffIso = isoOf(cutoff);
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k && k.startsWith("budgetAlert:")) {
        const dayPart = k.split(":")[1] || "";
        if (dayPart && dayPart < cutoffIso && dayPart !== todayIso) {
          localStorage.removeItem(k);
        }
      }
    }
  } catch (e) {}
}
function budgetToasts() {
  const day = isoOf(new Date());
  projectStats().forEach((p) => {
    if (!(p.budget > 0)) return;
    const r = p.spent / p.budget, lv = r >= 1 ? 100 : r >= 0.8 ? 80 : 0; if (!lv) return;
    const k = `budgetAlert:${day}:${p.name}:${lv}`;
    try { if (localStorage.getItem(k)) return; localStorage.setItem(k, "1"); } catch (e) {}
    window.showToast(lv === 100 ? `「${p.name}」預算已超支` : `「${p.name}」預算已用 ${Math.round(r * 100)}%`, lv === 100);
  });
}

/* ---------- 啟動與登出隔離（防止換帳號資料殘留） ---------- */
let booted = false, renderT = null;
window.addEventListener("finance:logout", () => {
  feat = { billActual: {}, fxHistory: {}, readNotifs: {} };
  featLoaded = false;
  proxies = [];
  proxiesLoaded = false;
  loadedMonths.clear();
  booted = false;
  lastPushPlanSig = "";
  clearTimeout(renderT);
  clearTimeout(planTimer);
  clearLockFailState();
  setAppHiddenForLock(false);
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k && k.startsWith("budgetAlert:")) localStorage.removeItem(k);
    }
  } catch (e) {}
  $("notif-page")?.classList.add("hidden");
  $("feat-sheet")?.classList.add("hidden");
});
function onRendered() {
  if (!UID()) return;
  if (!booted) {
    booted = true;
    pruneOldBudgetAlerts(isoOf(new Date()));
    mountNotifUI();
    mountMoreButtons();
    loadFeat().then(() => { recordFx(); refreshBadge(); });
    loadProxies().then(refreshBadge);
    ensureCardMonths().then(refreshBadge);
  }
  clearTimeout(renderT);
  renderT = setTimeout(() => {
    mountMoreButtons();
    refreshBadge();
    budgetToasts();
    recordFx();
    syncPushPlan();
  }, 600);
}
window.addEventListener("fin:rendered", onRendered);
if (lockCfg()) showLock();
document.addEventListener("visibilitychange", () => {
  if (document.hidden) hiddenAt = Date.now();
  else if (lockCfg() && hiddenAt && Date.now() - hiddenAt > 60000) showLock();
});
