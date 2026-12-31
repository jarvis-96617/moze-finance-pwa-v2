import { initializeApp } from "https://www.gstatic.com/firebasejs/10.9.0/firebase-app.js";
import {
  getAuth, signInWithPopup, signInWithRedirect, GoogleAuthProvider, onAuthStateChanged, signOut,
  signInWithEmailAndPassword, createUserWithEmailAndPassword, sendPasswordResetEmail, sendEmailVerification, deleteUser
} from "https://www.gstatic.com/firebasejs/10.9.0/firebase-auth.js";
import {
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  doc, getDoc, getDocFromCache, setDoc, deleteDoc, collection, query, where, getDocs, addDoc, writeBatch, arrayUnion, deleteField
} from "https://www.gstatic.com/firebasejs/10.9.0/firebase-firestore.js";
import {
  esc, isValidGasUrl, round2, fmtLocalIso, normalizeIsoDate, getCurrentRocMonthLabel,
  monthLabelToYmPrefix, monthLabelToKey, ymKeyToLabel, isNearMonthDay,
  loadCachedForexRates, saveCachedForexRates, detectAccountCurrency, toTwd, convertCurrency,
  isTransferOrAdvance, getNetTxAmount, normalizeOverviewArrays, insertMonthAligned,
  estimateLoanPaymentSplit, getLoanRateForMonth, refreshIcons,
  computeSingleTxAccountDeltas, computeSharedBookSettlement, txToTwdLocked,
  suggestExistingDuplicateAccounts, sparkQuota
} from "./utils.js?v=2";

window.__finModuleOK = true;
const firebaseConfig = {
  apiKey: "AIzaSyBrQyAT77t3aZDJa1QQ0gbORKbjg_wu4oY",
  authDomain: "my-salary-eb7bb.firebaseapp.com",
  projectId: "my-salary-eb7bb",
  storageBucket: "my-salary-eb7bb.firebasestorage.app",
  messagingSenderId: "826722016819",
  appId: "1:826722016819:web:d366be792d6bf754aa0d46"
};

const SUPPORT_EMAIL = "";
const ONBOARDING_SEEN_KEY = "financeOnboardingSeenV1";
const STARTER_DISMISSED_KEY = "financeStarterDismissedV1";
const PROJ_COLLAPSED_KEY = "mozeProjCollapsedV1";
const HAS_SESSION_KEY = "financeHasSessionV1";
const GEMINI_KEY_STORAGE = "financeGeminiApiKeyV1";

const DEFAULT_CATEGORIES = {
  "飲食": ["早餐", "午餐", "晚餐", "飲料/點心", "聚餐"],
  "交通": ["捷運/公車", "台鐵/高鐵", "加油/停車", "計程車/Uber"],
  "購物": ["服飾配件", "網購", "日用品"],
  "娛樂": ["電影/影音", "遊戲/訂閱", "旅遊"],
  "個人": ["理髮/美容", "治裝", "交際"],
  "醫療": ["門診/藥局", "保健食品", "牙科"],
  "家居": ["房租/房貸", "水電瓦斯", "網路/電信"],
  "家庭": ["家人孝親", "家庭採買"],
  "生活": ["超商/超市", "雜項"],
  "學習": ["課程/書籍", "考試/工具"],
  "寵物": ["飼料/罐頭", "貓砂/用品", "寵物醫療"],
  "其他": ["薪水", "投資收益", "轉帳/調整", "未分類"]
};

function generateSecureToken() {
  const arr = new Uint8Array(9);
  crypto.getRandomValues(arr);
  return "tk_" + Array.from(arr, b => b.toString(16).padStart(2, "0")).join("");
}

function hasCachedSession() {
  try { return localStorage.getItem(HAS_SESSION_KEY) === "1"; } catch (e) { return false; }
}
function setCachedSession(val) {
  try {
    if (val) localStorage.setItem(HAS_SESSION_KEY, "1");
    else localStorage.removeItem(HAS_SESSION_KEY);
  } catch (e) {}
}

refreshIcons();
const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = initializeFirestore(app, {
  localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() })
});
const provider = new GoogleAuthProvider();

let currentUser = null;
let userProfile = { gasUrl: "", shortcutToken: "" };
let globalData = { assets: { months: [getCurrentRocMonthLabel()], accounts: [] }, salary: {} };
let hiddenAccounts = [];
let portfolioByMonth = {};
let categories = JSON.parse(JSON.stringify(DEFAULT_CATEGORIES));
let projects = [];
let selectedSubCatInManage = "";
let lastDeletedAccountSnapshot = null;
function setLastDeletedAccountSnapshot(snap) {
  lastDeletedAccountSnapshot = snap || null;
}

let subscriptions = [];
let loans = [];
let notifyRulesCache = [];
window.__getSubReminders = function () {
  const nowD = new Date();
  const curMonth = nowD.getMonth() + 1;
  const out = [];
  (subscriptions || []).forEach((sub, idx) => {
    if (sub.splitType !== "shared" && sub.split !== "shared") return;
    const people = Math.max(2, parseInt(sub.people || "2", 10));
    const baseAmt = Number(sub.amount) || 0;
    const isYearly = sub.cycle === "yearly";
    // 年繳項目僅於計費月份提醒，並收取完整年繳分攤額（避免每月誤提醒月折算額）
    if (isYearly && sub.interval) {
      const mMatch = String(sub.interval).match(/(\d{1,2})\s*[月\/\-]/);
      if (mMatch) {
        const billMonth = parseInt(mMatch[1], 10);
        if (billMonth >= 1 && billMonth <= 12 && billMonth !== curMonth) return;
      }
    }
    const periodTotal = baseAmt;
    const perShare = Math.round(periodTotal / people);
    const collectAmt = Math.max(0, Math.round(periodTotal) - perShare);
    const rDay = parseInt(sub.remindDay || "0", 10);
    const nearDue = isNearMonthDay(rDay, nowD, 3);
    if (collectAmt > 0 && nearDue) {
      const stableKey = sub.id || encodeURIComponent(String(sub.name || idx));
      out.push({
        id: `sub:${stableKey}:${nowD.getFullYear()}-${String(curMonth).padStart(2, "0")}`,
        title: `訂閱收款：${sub.name}`,
        sub: `${sub.who || "分攤成員"}（${sub.interval || (rDay ? "每月 " + rDay + " 號" : "當期")}）· 應收 $${collectAmt.toLocaleString()}${isYearly ? "（年繳）" : ""}`,
        amt: collectAmt
      });
    }
  });
  return out;
};

let presetCombos = [];
let sharedBooks = [];
let activeBookId = "personal";
let personalTx = [];
let sharedTx = [];
const sharedTxByBook = new Map();
let forexRates = loadCachedForexRates();
let overviewLoadedRev = 0;
const OFFLINE_OVERVIEW_CACHE_KEY = "valtOfflineOverviewV2";
const OFFLINE_EMAIL_CACHE_KEY = "valtOfflineEmailV2";

const loadedPersonalMonths = new Set();
const loadedSharedMonths = new Map();
let allPersonalFetched = false;
let allSharedFetched = new Set();
let offlinePreviewBooted = false;

function getAllSharedTxList() {
  const seen = new Map();
  sharedTxByBook.forEach((list, bid) => {
    (list || []).forEach(tx => {
      if (tx && tx.id) seen.set(`${bid}:${tx.id}`, { ...tx, _book: bid });
    });
  });
  return Array.from(seen.values());
}

function syncActiveSharedTxAlias() {
  sharedTx = activeBookId && activeBookId !== "personal"
    ? (sharedTxByBook.get(activeBookId) || [])
    : [];
}

function saveOfflineOverviewMirror() {
  try {
    if (!globalData || !Array.isArray(globalData.assets?.months)) return;
    localStorage.setItem(OFFLINE_OVERVIEW_CACHE_KEY, JSON.stringify({
      savedAt: Date.now(),
      globalData,
      hiddenAccounts,
      projects,
      subscriptions,
      loans,
      categories
    }));
    if (currentUser?.email) localStorage.setItem(OFFLINE_EMAIL_CACHE_KEY, currentUser.email);
  } catch (e) {}
}

let projectCollapsed = (() => {
  try { return localStorage.getItem(PROJ_COLLAPSED_KEY) !== "0"; } catch (e) { return true; }
})();


function isAccountArchived(acc) {
  return !!(acc && acc.archived);
}
function isAccountExcludedFromTotal(acc) {
  if (!acc) return false;
  if (acc.excludeFromTotal !== undefined) return !!acc.excludeFromTotal;
  return acc.category === "專戶";
}
async function setAccountFlags(accName, patch = {}) {
  if (!accName || !currentUser) {
    window.showToast("請先連網登入後再修改帳戶設定", true);
    return false;
  }
  const acc = (globalData?.assets?.accounts || []).find(a => a.name === accName);
  if (!acc) return false;
  const prevExcl = acc.excludeFromTotal;
  const prevArch = acc.archived;
  if (patch.excludeFromTotal !== undefined) acc.excludeFromTotal = !!patch.excludeFromTotal;
  if (patch.archived !== undefined) acc.archived = !!patch.archived;
  try {
    const saved = await saveOverviewCloud();
    if (saved === false) {
      acc.excludeFromTotal = prevExcl;
      acc.archived = prevArch;
      renderAll();
      return false;
    }
    renderAll();
    return true;
  } catch (e) {
    acc.excludeFromTotal = prevExcl;
    acc.archived = prevArch;
    renderAll();
    window.showToast("儲存帳戶設定失敗", true);
    return false;
  }
}


function notifyRender() {
  window.dispatchEvent(new CustomEvent("finance:render"));
}

function syncGasVisibilityUI() {
  const hasGas = isValidGasUrl(userProfile.gasUrl);
  document.getElementById("btn-sync-sheet")?.classList.toggle("hidden", !hasGas);
}

function updateStarterBanner() {
  const banner = document.getElementById("starter-setup-banner");
  if (!banner) return;
  let dismissed = false;
  try { dismissed = localStorage.getItem(STARTER_DISMISSED_KEY) === "1"; } catch (e) {}
  const hasAcc = Array.isArray(globalData?.assets?.accounts) && globalData.assets.accounts.length > 0;
  const hasTx = (personalTx && personalTx.length > 0) || (sharedTx && sharedTx.length > 0);
  banner.classList.toggle("hidden", dismissed || hasAcc || hasTx);
}

function findPetFundAccount(accs = []) {
  return accs.find(a => a.name === "國泰嚕哪基金") || accs.find(a => a.name.includes("寵物") || a.name.includes("基金"));
}

function findMortgageAccount(accs = []) {
  return accs.find(a => a.name === "彰化銀行(房貸)") || accs.find(a => a.name.includes("房貸"));
}

function mergeTxById(existingList, incomingDocs) {
  const map = new Map(existingList.map(item => [item.id, item]));
  incomingDocs.forEach(item => map.set(item.id, item));
  return Array.from(map.values());
}

const inFlightMonthFetches = new Map();

async function fetchMonthTransactions(bookId, ymPrefix, force = false) {
  if (!currentUser || !ymPrefix) return;
  const uid = currentUser.uid;
  const normBook = bookId || "personal";
  const isShared = normBook !== "personal";

  if (!isShared) {
    if (allPersonalFetched && !force) return;
    if (loadedPersonalMonths.has(ymPrefix) && !force) return;
  } else {
    if (allSharedFetched.has(normBook) && !force) {
      if (activeBookId === normBook) syncActiveSharedTxAlias();
      return;
    }
    const existingSet = loadedSharedMonths.get(normBook);
    if (existingSet && existingSet.has(ymPrefix) && !force) {
      if (activeBookId === normBook) syncActiveSharedTxAlias();
      return;
    }
  }

  const inflightKey = `${uid}|${normBook}|${ymPrefix}|${force ? "1" : "0"}`;
  if (inFlightMonthFetches.has(inflightKey)) {
    return inFlightMonthFetches.get(inflightKey);
  }

  const task = (async () => {
    if (!isShared) {
      const qMonth = query(
        collection(db, "users", uid, "transactions"),
        where("date", ">=", `${ymPrefix}-01`),
        where("date", "<=", `${ymPrefix}-31`)
      );
      const snap = await getDocs(qMonth);
      sparkQuota.recordRead(Math.max(1, snap.docs.length));
      if (!currentUser || currentUser.uid !== uid) return;
      const rows = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      if (force) {
        personalTx = personalTx.filter(t => !String(t.date || "").startsWith(ymPrefix));
      }
      personalTx = mergeTxById(personalTx, rows);
      loadedPersonalMonths.add(ymPrefix);
    } else {
      let bookSet = loadedSharedMonths.get(normBook);
      if (!bookSet) { bookSet = new Set(); loadedSharedMonths.set(normBook, bookSet); }
      const qMonth = query(
        collection(db, "sharedBooks", normBook, "transactions"),
        where("date", ">=", `${ymPrefix}-01`),
        where("date", "<=", `${ymPrefix}-31`)
      );
      const snap = await getDocs(qMonth);
      sparkQuota.recordRead(Math.max(1, snap.docs.length));
      if (!currentUser || currentUser.uid !== uid) return;
      const rows = snap.docs.map(d => ({ id: d.id, ...d.data(), _book: normBook }));
      let curList = sharedTxByBook.get(normBook) || [];
      if (force) {
        curList = curList.filter(t => !String(t.date || "").startsWith(ymPrefix));
      }
      sharedTxByBook.set(normBook, mergeTxById(curList, rows));
      bookSet.add(ymPrefix);
      if (activeBookId === normBook) syncActiveSharedTxAlias();
    }
  })().finally(() => {
    inFlightMonthFetches.delete(inflightKey);
  });

  inFlightMonthFetches.set(inflightKey, task);
  return task;
}

async function ensureAllSharedBooksMonthLoaded(ymPrefix, force = false) {
  if (!currentUser || !ymPrefix || !Array.isArray(sharedBooks) || !sharedBooks.length) return;
  await Promise.all(
    sharedBooks.map(b => b?.id ? fetchMonthTransactions(b.id, ymPrefix, force).catch(() => {}) : Promise.resolve())
  );
}

async function fetchAllPersonalTransactions(force = false) {
  if (!currentUser) return;
  if (allPersonalFetched && !force) return;
  const uid = currentUser.uid;
  const snap = await getDocs(collection(db, "users", uid, "transactions"));
  sparkQuota.recordRead(Math.max(1, snap.docs.length));
  if (!currentUser || currentUser.uid !== uid) return;
  personalTx = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  allPersonalFetched = true;
}

async function fetchAllTransactionsForActiveBook(force = false) {
  if (!currentUser) return;
  const uid = currentUser.uid;
  if (activeBookId === "personal") {
    await fetchAllPersonalTransactions(force);
  } else {
    const reqBookId = activeBookId;
    if (allSharedFetched.has(reqBookId) && !force) {
      syncActiveSharedTxAlias();
      return;
    }
    const snap = await getDocs(collection(db, "sharedBooks", reqBookId, "transactions"));
    sparkQuota.recordRead(Math.max(1, snap.docs.length));
    if (!currentUser || currentUser.uid !== uid) return;
    const rows = snap.docs.map(d => ({ id: d.id, ...d.data(), _book: reqBookId }));
    sharedTxByBook.set(reqBookId, rows);
    allSharedFetched.add(reqBookId);
    if (activeBookId === reqBookId) syncActiveSharedTxAlias();
  }
}

async function ensureCurrentSelectedMonthLoaded(force = false) {
  if (!currentUser) return;
  const mLabel = selectMonth?.options?.[selectMonth.selectedIndex]?.text || "";
  const ym = monthLabelToYmPrefix(mLabel);
  if (!ym) return;
  const hasActiveInList = sharedBooks.some(b => b?.id === activeBookId);
  // 帳務準則 #2：以單月查詢＋in-flight 去重同步載入個人與所有共同帳本當月明細（絕不並發重複查 2 次）
  await Promise.all([
    fetchMonthTransactions("personal", ym, force),
    ensureAllSharedBooksMonthLoaded(ym, force),
    (activeBookId !== "personal" && !hasActiveInList) ? fetchMonthTransactions(activeBookId, ym, force) : Promise.resolve()
  ]);
  syncActiveSharedTxAlias();
}

async function ensureRecentSixMonthsLoaded() {
  if (!currentUser) return;
  const months = globalData?.assets?.months || [];
  const recent = months.slice(Math.max(0, months.length - 6));
  await Promise.all(
    recent.map(lbl => {
      const ym = monthLabelToYmPrefix(lbl);
      return ym ? fetchMonthTransactions(activeBookId, ym, false) : Promise.resolve();
    })
  );
}

let projectMonthsLoading = false;
async function ensureProjectWindowMonthsLoaded(allowUnlimitedScan = false) {
  if (!currentUser || !projects.length || projectMonthsLoading) return;
  // Spark 免費額度防護：僅在「統計分頁」或「專案頁」可見時才自動拉取跨月專案明細，避免首頁啟動無謂掃 12 個月
  const statsVisible = !document.getElementById("tab-stats")?.classList.contains("hidden");
  const projPageVisible = !document.getElementById("project-page")?.classList.contains("hidden");
  if (!allowUnlimitedScan && !statsVisible && !projPageVisible) return;

  const neededYms = new Set();
  const now = new Date();
  const nowYm = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  let hasUnlimitedProject = false;
  projects.forEach(p => {
    const { start, end } = getActiveCycleBounds(p, now);
    if (!start) { hasUnlimitedProject = true; return; }
    const s = normalizeIsoDate(start);
    const e = normalizeIsoDate(end || fmtLocalIso(now));
    const sm = /^(\d{4})-(\d{2})/.exec(s);
    const em = /^(\d{4})-(\d{2})/.exec(e);
    if (!sm || !em) return;
    let y = parseInt(sm[1], 10), m = parseInt(sm[2], 10);
    const ey = parseInt(em[1], 10), emn = parseInt(em[2], 10);
    let guard = 0;
    while ((y < ey || (y === ey && m <= emn)) && guard++ < 14) {
      const ym = `${y}-${String(m).padStart(2, "0")}`;
      if (ym <= nowYm) neededYms.add(ym);
      m++; if (m > 12) { m = 1; y++; }
    }
  });
  // 不限日期專案在專案頁／統計頁打開時最多補載近 6 個月（避免每次重整狂掃 12 個月爆 Spark 讀取額度）
  if (hasUnlimitedProject && (allowUnlimitedScan || projPageVisible || statsVisible)) {
    (globalData?.assets?.months || []).slice(-6).forEach(lbl => {
      const ym = monthLabelToYmPrefix(lbl);
      if (ym && ym <= nowYm) neededYms.add(ym);
    });
  }
  const missing = Array.from(neededYms).filter(ym => {
    if (activeBookId === "personal") return !allPersonalFetched && !loadedPersonalMonths.has(ym);
    const set = loadedSharedMonths.get(activeBookId);
    return !allSharedFetched.has(activeBookId) && (!set || !set.has(ym));
  });
  if (!missing.length) return;
  projectMonthsLoading = true;
  try {
    await Promise.all(missing.map(ym => fetchMonthTransactions(activeBookId, ym, false)));
    renderAll();
  } finally {
    projectMonthsLoading = false;
  }
}

function getEffectiveUser() {
  if (currentUser) return currentUser;
  if (hasCachedSession()) {
    let cachedEmail = "";
    try { cachedEmail = localStorage.getItem(OFFLINE_EMAIL_CACHE_KEY) || ""; } catch (e) {}
    return { uid: "offline-cache", email: cachedEmail };
  }
  return null;
}

/**
 * 計算指定月份的真實期末即時餘額（期初快照 + 個人當月 + 全部共同帳本中本人付款當月）
 */
function computeMonthEndingBalances(mIdx, monthLabel) {
  const ym = monthLabelToYmPrefix(monthLabel);
  const accs = globalData?.assets?.accounts || [];
  const accCurMap = {};
  const bal = {};
  accs.forEach(a => {
    accCurMap[a.name] = detectAccountCurrency(a) || "TWD";
    bal[a.name] = Number(a.values?.[mIdx] || 0);
  });
  if (!ym) return bal;

  const myEmail = (getEffectiveUser()?.email || "").toLowerCase();
  const monthTxs = [];
  (personalTx || []).forEach(t => {
    if (normalizeIsoDate(t.date || "").startsWith(ym)) monthTxs.push(t);
  });
  getAllSharedTxList().forEach(t => {
    if (!normalizeIsoDate(t.date || "").startsWith(ym)) return;
    if (myEmail && String(t.payerEmail || "").toLowerCase() === myEmail) monthTxs.push(t);
  });

  monthTxs.forEach(tx => {
    const deltas = computeSingleTxAccountDeltas(tx, accCurMap, forexRates);
    Object.entries(deltas).forEach(([accName, d]) => {
      if (bal[accName] !== undefined) bal[accName] = round2(bal[accName] + d);
    });
  });
  return bal;
}

/**
 * 帳務準則 #1：編輯／新增／刪除「過去月份」交易時，自動將差額遞延至所有後續月份期初快照
 */
async function cascadePastMonthDelta(txIsoDate, accountDeltas, opts = {}) {
  const months = globalData?.assets?.months || [];
  if (!months.length || !accountDeltas || !Object.keys(accountDeltas).length) return 0;
  const txYm = normalizeIsoDate(txIsoDate || "").slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(txYm)) return 0;
  const txIdx = months.findIndex(lbl => monthLabelToYmPrefix(lbl) === txYm);
  if (txIdx < 0 || txIdx >= months.length - 1) return 0;

  const accs = globalData?.assets?.accounts || [];
  let touchedMonths = 0;
  for (let i = txIdx + 1; i < months.length; i++) {
    let anyChange = false;
    accs.forEach(a => {
      const d = Number(accountDeltas[a.name] || 0);
      if (Math.abs(d) >= 0.005) {
        a.values[i] = round2((Number(a.values[i]) || 0) + d);
        anyChange = true;
      }
    });
    if (anyChange) touchedMonths++;
  }
  if (touchedMonths > 0) {
    normalizeOverviewArrays(globalData);
    saveOfflineOverviewMirror();
    if (!opts.skipCloudSave && currentUser) {
      await saveOverviewCloud().catch(() => {});
    }
  }
  return touchedMonths;
}

window.__FINANCE_APP__ = {
  saveOverview: () => saveOverviewCloud(),
  savePreferences: () => savePreferences(),
  rerender: () => renderAll(),
  getState: () => ({
    currentUser: getEffectiveUser(), userProfile, globalData, hiddenAccounts, portfolioByMonth,
    categories, projects, presetCombos, subscriptions, loans, notifyRules: notifyRulesCache,
    sharedBooks, activeBookId, personalTx, sharedTx, allSharedTx: getAllSharedTxList(),
    forexRates, sparkQuota: sparkQuota.getStats(),
    allPersonalFetched
  }),
  reloadAll: async () => {
    loadedPersonalMonths.clear();
    loadedSharedMonths.clear();
    sharedTxByBook.clear();
    sharedTx = [];
    allPersonalFetched = false;
    allSharedFetched.clear();
    await loadAllCloudData();
  },
  ensureMonthLoaded: async (ymPrefix, force = false) => {
    const hasActiveInList = sharedBooks.some(b => b?.id === activeBookId);
    await Promise.all([
      fetchMonthTransactions("personal", ymPrefix, force),
      ensureAllSharedBooksMonthLoaded(ymPrefix, force),
      (activeBookId !== "personal" && !hasActiveInList) ? fetchMonthTransactions(activeBookId, ymPrefix, force) : Promise.resolve()
    ]);
    syncActiveSharedTxAlias();
    renderAll();
  },
  ensureAllSharedBooksMonthLoaded: async (ymPrefix, force = false) => {
    await ensureAllSharedBooksMonthLoaded(ymPrefix, force);
    syncActiveSharedTxAlias();
  },
  ensureBookMonthLoaded: async (bookId, ymPrefix, force = false) => {
    await fetchMonthTransactions(bookId || "personal", ymPrefix, force);
    if (bookId === activeBookId) syncActiveSharedTxAlias();
  },
  ensureAllTxLoaded: async (force = false) => {
    await fetchAllTransactionsForActiveBook(force);
    renderAll();
  },
  ensureAllPersonalTxLoaded: async (force = false) => {
    await fetchAllPersonalTransactions(force);
    renderAll();
  },
  upsertLocalTx: (txObj, bookId = activeBookId) => {
    if (!txObj || !txObj.id) return;
    if (!bookId || bookId === "personal") {
      personalTx = mergeTxById(personalTx, [txObj]);
    } else {
      const prev = sharedTxByBook.get(bookId) || [];
      sharedTxByBook.set(bookId, mergeTxById(prev, [{ ...txObj, _book: bookId }]));
      if (bookId === activeBookId) syncActiveSharedTxAlias();
    }
    renderAll();
  },
  upsertLocalTxBatch: (txList, bookId = activeBookId, shouldRender = false) => {
    if (!Array.isArray(txList) || !txList.length) return;
    const valid = txList.filter(t => t && t.id);
    if (!valid.length) return;
    if (!bookId || bookId === "personal") {
      personalTx = mergeTxById(personalTx, valid);
    } else {
      const prev = sharedTxByBook.get(bookId) || [];
      sharedTxByBook.set(bookId, mergeTxById(prev, valid.map(t => ({ ...t, _book: bookId }))));
      if (bookId === activeBookId) syncActiveSharedTxAlias();
    }
    if (shouldRender) renderAll();
  },
  removeLocalTx: (txId, bookId = activeBookId) => {
    if (!txId) return;
    if (!bookId || bookId === "personal") {
      personalTx = personalTx.filter(t => t.id !== txId);
    } else {
      const prev = sharedTxByBook.get(bookId) || [];
      sharedTxByBook.set(bookId, prev.filter(t => t.id !== txId));
      if (bookId === activeBookId) syncActiveSharedTxAlias();
    }
    renderAll();
  },
  removeLocalTxBatch: (txIds, bookId = activeBookId, shouldRender = false) => {
    if (!Array.isArray(txIds) || !txIds.length) return;
    const idSet = new Set(txIds.filter(Boolean));
    if (!idSet.size) return;
    if (!bookId || bookId === "personal") {
      personalTx = personalTx.filter(t => !idSet.has(t.id));
    } else {
      const prev = sharedTxByBook.get(bookId) || [];
      sharedTxByBook.set(bookId, prev.filter(t => !idSet.has(t.id)));
      if (bookId === activeBookId) syncActiveSharedTxAlias();
    }
    if (shouldRender) renderAll();
  },
  cascadePastMonthDelta: (txIsoDate, deltas, opts) => cascadePastMonthDelta(txIsoDate, deltas, opts),
  jumpToCurrentMonth: () => {
    const now = new Date();
    const key = now.getFullYear() * 100 + (now.getMonth() + 1);
    let idx = -1;
    Array.from(selectMonth.options).forEach((o, i) => {
      if (monthLabelToKey(o.text) === key) idx = i;
    });
    if (idx < 0) return false;
    if (selectMonth.value !== String(idx)) {
      selectMonth.value = String(idx);
      updateMonthDisplay();
      ensureCurrentSelectedMonthLoaded(false).then(() => {
        window.dispatchEvent(new CustomEvent("finance:monthChanged"));
        renderAll();
      });
    }
    return true;
  },
  ensureCurrentMonth: async () => {
    normalizeOverviewArrays(globalData);
    const months = globalData?.assets?.months;
    if (!Array.isArray(months) || !months.length) return false;
    const now = new Date();
    const target = now.getFullYear() * 100 + (now.getMonth() + 1);
    const lastLabel = months[months.length - 1];
    const lastKey = monthLabelToKey(lastLabel);
    if (lastKey === null || lastKey >= target) return false;
    const useRoc = parseInt(String(lastLabel).split("/")[0], 10) < 1911;
    let y = Math.floor(lastKey / 100), m = lastKey % 100, guard = 0;
    let portfolioCarried = false;
    while (y * 100 + m < target && guard++ < 24) {
      const prevIdx = months.length - 1;
      const prevLabel = months[prevIdx];
      const prevYm = monthLabelToYmPrefix(prevLabel);
      // 帳務準則 #1：結轉前先載入上月（個人＋全部共同帳本）明細，沿用上月「真實期末餘額」而非期初快照！
      if (prevYm && currentUser) {
        try {
          await Promise.all([
            fetchMonthTransactions("personal", prevYm, false),
            ensureAllSharedBooksMonthLoaded(prevYm, false)
          ]);
        } catch (e) {}
      }
      const prevEndBal = computeMonthEndingBalances(prevIdx, prevLabel);

      m++; if (m > 12) { m = 1; y++; }
      const label = ymKeyToLabel(y * 100 + m, useRoc);
      if (months.includes(label)) continue;
      months.push(label);
      (globalData.assets.accounts || []).forEach(a => {
        const carryVal = prevEndBal[a.name] !== undefined ? prevEndBal[a.name] : (prevIdx >= 0 ? (a.values[prevIdx] || 0) : 0);
        a.values.push(carryVal);
      });
      salaryCarryToNewMonth(prevIdx, months.length - 1);
      if (prevLabel && Array.isArray(portfolioByMonth[prevLabel]) && portfolioByMonth[prevLabel].length && !portfolioByMonth[label]) {
        portfolioByMonth[label] = JSON.parse(JSON.stringify(portfolioByMonth[prevLabel]));
        portfolioCarried = true;
      }
    }
    normalizeOverviewArrays(globalData);
    try { await saveOverviewCloud(); } catch (e) {}
    if (portfolioCarried) { try { await savePreferences(); } catch (e) {} }
    populateMonthsDropdown();
    return true;
  },
  refreshView: () => { renderAll(); },
  syncMonthsWithTransactions: () => syncMonthsWithTransactions(),
  deleteAccount: (name) => deleteAccountByName(name),
  renameAccount: (oldName, newName) => renameAccountAndCascade(oldName, newName),
  setAccountFlags: (accName, patch) => setAccountFlags(accName, patch),
  savePresetsCloud: async (newList) => {
    presetCombos = newList;
    await savePreferences();
  }
};

const selectMonth = document.getElementById("select-month");
const selectBook = document.getElementById("select-book");

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js").catch(() => {});
}

function bootOfflineCachePreview() {
  if (offlinePreviewBooted || currentUser || navigator.onLine || !hasCachedSession()) return;
  offlinePreviewBooted = true;
  // Bug E2 修復：從本機鏡像快取還原帳戶與設定，避免冷啟動離線時顯示 0 帳戶空白畫面
  try {
    const raw = localStorage.getItem(OFFLINE_OVERVIEW_CACHE_KEY);
    if (raw) {
      const cached = JSON.parse(raw);
      if (cached?.globalData?.assets?.months?.length) {
        globalData = normalizeOverviewArrays(cached.globalData);
      }
      if (Array.isArray(cached?.hiddenAccounts)) hiddenAccounts = cached.hiddenAccounts;
      if (Array.isArray(cached?.projects)) projects = cached.projects;
      if (Array.isArray(cached?.subscriptions)) subscriptions = cached.subscriptions;
      if (Array.isArray(cached?.loans)) loans = cached.loans;
      if (cached?.categories && Object.keys(cached.categories).length) categories = cached.categories;
    }
  } catch (e) {}
  document.getElementById("auth-screen").classList.add("hidden");
  document.getElementById("app").classList.remove("hidden");
  populateMonthsDropdown();
  populateBookDropdown();
  renderAll();
  window.dispatchEvent(new CustomEvent("finance:ready", { detail: { user: getEffectiveUser(), offline: true } }));
  refreshIcons();
}
setTimeout(bootOfflineCachePreview, 120);
window.addEventListener("offline", bootOfflineCachePreview);

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || e.defaultPrevented) return;
  // 若 App 鎖或帶 Promise 的批次確認視窗正在顯示，絕不由全域 Escape 強制關閉（由各元件自行處理）
  if (document.getElementById("lock-screen")) return;
  if (document.getElementById("csv-acc-map-modal") || document.getElementById("csv-dup-confirm-modal")) return;

  const removableIds = [
    "qe-lightbox", "qe-inv-sim-modal", "moze-recon-modal", "csv-export-choice",
    "acc-adj-sheet", "dedup-tx-modal", "merge-accounts-modal", "month-summary-detail-sheet", "acc-tx-detail-sheet"
  ];
  for (const id of removableIds) {
    const el = document.getElementById(id);
    if (el && !el.classList.contains("hidden")) {
      el.remove();
      e.preventDefault();
      return;
    }
  }
  const hideableIds = [
    "cat-ai-key-modal", "add-account-modal", "feat-sheet", "qe-modal", "health-check-modal",
    "invoice-modal", "photo-modal", "wizard-modal", "csv-modal", "drafts-modal",
    "stock-modal", "salary-modal", "accounts-modal", "sub-manager-modal", "loan-modal",
    "theme-picker-modal", "profile-modal", "delete-account-modal", "feedback-modal", "privacy-modal",
    "book-picker-modal", "manage-modal", "project-page", "notif-page"
  ];
  for (const id of hideableIds) {
    const el = document.getElementById(id);
    if (el && !el.classList.contains("hidden")) {
      el.classList.add("hidden");
      e.preventDefault();
      return;
    }
  }
});

/* ---------- 新手教學導覽 ---------- */
const ONBOARDING_STEPS = [
  {
    title: "1. 點「＋」快速記一筆",
    desc: "點擊底部中央「＋」可立即開啟快速記帳面板（直接點擊金額欄即呼出原生數字鍵盤）；長按「＋」還能展開常用分類扇形選單。"
  },
  {
    title: "2. 切換月份與個人／共同帳本",
    desc: "頂部左側可切換月份，右側可切換「個人帳本」或與家人、另一半共用的「共同帳本」，即時統計雙方各自已付金額。"
  },
  {
    title: "3. 掌握帳戶餘額與信用卡補水",
    desc: "切到「資產」分頁點擊任一帳戶可查看該帳戶所有牽扯明細，並自動試算各信用卡扣款帳戶還差多少錢（補水試算）。"
  },
  {
    title: "4. 無痛備份與本機資料小提醒",
    desc: "帳務文字已安全同步於雲端；記帳照片與自訂類別圖示存於手機本機（不上傳雲端）。換機或從 MOZE 轉移時可使用「更多 → CSV／JSON 完整備份與資料健檢」。"
  }
];
let onbIdx = 0;
function renderOnboardingStep() {
  const step = ONBOARDING_STEPS[onbIdx] || ONBOARDING_STEPS[0];
  document.getElementById("onb-step-indicator").textContent = `${onbIdx + 1} / ${ONBOARDING_STEPS.length}`;
  document.getElementById("onb-card-body").innerHTML = `
    <div class="p-3.5 rounded-2xl bg-cyan-500/10 border border-cyan-500/20 space-y-2">
      <div class="font-extrabold text-base text-cyan-400">${esc(step.title)}</div>
      <p class="text-xs text-slate-200 leading-relaxed">${esc(step.desc)}</p>
    </div>
    <div class="flex justify-center gap-1.5 pt-2">
      ${ONBOARDING_STEPS.map((_, i) => `<span class="h-1.5 rounded-full transition-all ${i === onbIdx ? "w-5 bg-cyan-400" : "w-1.5 bg-slate-500/40"}"></span>`).join("")}
    </div>`;
  document.getElementById("btn-onb-prev").style.visibility = onbIdx === 0 ? "hidden" : "visible";
  document.getElementById("btn-onb-next").textContent = onbIdx === ONBOARDING_STEPS.length - 1 ? "開始使用" : "下一步";
}
function openOnboarding(idx = 0) {
  onbIdx = idx;
  renderOnboardingStep();
  document.getElementById("onboarding-modal").classList.remove("hidden");
  refreshIcons();
}
function finishOnboarding() {
  try { localStorage.setItem(ONBOARDING_SEEN_KEY, "1"); } catch (e) {}
  document.getElementById("onboarding-modal").classList.add("hidden");
}
document.getElementById("btn-onb-prev")?.addEventListener("click", () => { if (onbIdx > 0) { onbIdx--; renderOnboardingStep(); } });
document.getElementById("btn-onb-next")?.addEventListener("click", () => {
  if (onbIdx < ONBOARDING_STEPS.length - 1) { onbIdx++; renderOnboardingStep(); }
  else finishOnboarding();
});
document.getElementById("btn-onb-skip")?.addEventListener("click", finishOnboarding);
document.getElementById("btn-open-onboarding")?.addEventListener("click", () => openOnboarding(0));
document.getElementById("btn-open-tour-from-banner")?.addEventListener("click", () => openOnboarding(0));

/* ---------- 空白帳號一鍵建立基礎帳戶 ---------- */
document.getElementById("btn-dismiss-starter")?.addEventListener("click", () => {
  try { localStorage.setItem(STARTER_DISMISSED_KEY, "1"); } catch (e) {}
  updateStarterBanner();
});
document.getElementById("btn-init-starter-data")?.addEventListener("click", async () => {
  if (!currentUser) return window.showToast("離線狀態無法建立新帳戶，請連網後再試", true);
  const curLabel = getCurrentRocMonthLabel();
  if (!globalData?.assets?.months?.length) {
    globalData = { assets: { months: [curLabel], accounts: [] }, salary: {} };
  }
  normalizeOverviewArrays(globalData);
  const len = globalData.assets.months.length || 1;
  const zeros = () => Array(len).fill(0);
  if (!globalData.assets.accounts.length) {
    globalData.assets.accounts.push(
      { category: "現金", name: "現金", currency: "TWD", values: zeros() },
      { category: "銀行", name: "常用銀行帳戶", currency: "TWD", values: zeros() },
      { category: "信用卡", name: "常用信用卡", currency: "TWD", values: zeros() }
    );
  }
  await saveOverviewCloud();
  try { localStorage.setItem(STARTER_DISMISSED_KEY, "1"); } catch (e) {}
  populateMonthsDropdown();
  renderAll();
  window.showToast("已建立基礎帳戶（現金、常用銀行、常用信用卡）");
});

/* ---------- 隱私說明、問題回報、完整 JSON 備份匯出、安全刪除帳號 ---------- */
document.getElementById("btn-open-privacy")?.addEventListener("click", () => {
  document.getElementById("privacy-modal").classList.remove("hidden");
  refreshIcons();
});

document.getElementById("btn-open-feedback")?.addEventListener("click", () => {
  document.getElementById("feedback-modal").classList.remove("hidden");
  refreshIcons();
});
function buildFeedbackPayload() {
  const note = document.getElementById("inp-feedback-text").value.trim();
  const info = [
    "【財務與記帳管家 問題回報】",
    note ? `內容：${note}` : "內容：（請填寫問題描述）",
    `時間：${new Date().toISOString()}`,
    `裝置：${navigator.userAgent}`,
    `視窗：${window.innerWidth}x${window.innerHeight}`
  ].join("\n");
  return { note, info };
}
document.getElementById("btn-copy-feedback")?.addEventListener("click", async () => {
  const { info } = buildFeedbackPayload();
  try {
    await navigator.clipboard.writeText(info);
    window.showToast("已複製回報內容，可直接貼給維護者");
  } catch (e) {
    window.showToast("複製失敗，請手動選取複製", true);
  }
});
document.getElementById("btn-mail-feedback")?.addEventListener("click", () => {
  const { info } = buildFeedbackPayload();
  const to = SUPPORT_EMAIL ? encodeURIComponent(SUPPORT_EMAIL) : "";
  window.location.href = `mailto:${to}?subject=${encodeURIComponent("財務與記帳管家 問題回報")}&body=${encodeURIComponent(info)}`;
});

document.getElementById("btn-export-full-json")?.addEventListener("click", async () => {
  if (!currentUser) return window.showToast("請先連網登入後再匯出完整雲端資料", true);
  window.showToast("正在整理 100% 完整資料包（含個人、所有共同帳本、訂閱與貸款）...");
  try {
    await fetchAllPersonalTransactions(false);
    // 同步讀取最新 preferences 以包含 notifyRules 等外掛設定
    let latestNotifyRules = notifyRulesCache;
    try {
      const pSnap = await getDoc(doc(db, "users", currentUser.uid, "settings", "preferences"));
      if (pSnap.exists() && Array.isArray(pSnap.data().notifyRules)) {
        latestNotifyRules = pSnap.data().notifyRules;
      }
    } catch (e) {}

    // 抓取所有已加入共同帳本的完整明細（優先複用快取節省 Spark 讀取額度）
    const sharedBooksTransactions = {};
    for (const sb of (sharedBooks || [])) {
      try {
        if (allSharedFetched.has(sb.id) && sharedTxByBook.has(sb.id)) {
          sharedBooksTransactions[sb.id] = (sharedTxByBook.get(sb.id) || []).map(({ _book, ...rest }) => rest);
        } else {
          const sSnap = await getDocs(collection(db, "sharedBooks", sb.id, "transactions"));
          sparkQuota.recordRead(Math.max(1, sSnap.docs.length));
          const rows = sSnap.docs.map(d => ({ id: d.id, ...d.data() }));
          sharedBooksTransactions[sb.id] = rows;
          sharedTxByBook.set(sb.id, rows.map(r => ({ ...r, _book: sb.id })));
          allSharedFetched.add(sb.id);
        }
      } catch (e) {}
    }

    const bundle = {
      schemaVersion: 2,
      exportedAt: new Date().toISOString(),
      account: { uid: currentUser.uid, email: currentUser.email },
      overview: normalizeOverviewArrays(JSON.parse(JSON.stringify(globalData))),
      preferences: {
        hiddenAccounts,
        portfolioByMonth,
        categories,
        projects,
        presetCombos,
        subscriptions,
        loans,
        notifyRules: latestNotifyRules
      },
      personalTransactions: personalTx,
      sharedBooks: sharedBooks.map(b => ({ id: b.id, title: b.title, ownerEmail: b.ownerEmail })),
      activeSharedTransactions: activeBookId !== "personal" ? (sharedBooksTransactions[activeBookId] || sharedTx) : [],
      sharedBooksTransactions,
      extras: await (window.__featExportExtras ? window.__featExportExtras() : Promise.resolve({}))
    };
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json;charset=utf-8;" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `財務管家完整備份_${fmtLocalIso()}.json`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    window.showToast(`已匯出完整 JSON 備份（個人 ${personalTx.length} 筆、訂閱 ${subscriptions.length} 項、貸款 ${loans.length} 筆）`);
  } catch (err) {
    window.showToast("匯出失敗：" + ((err && err.message) || err), true);
  }
});

document.getElementById("btn-open-delete-account")?.addEventListener("click", () => {
  document.getElementById("inp-confirm-delete-account").value = "";
  document.getElementById("delete-account-modal").classList.remove("hidden");
  refreshIcons();
});
document.getElementById("btn-exec-delete-account")?.addEventListener("click", async () => {
  if (!currentUser) return window.showToast("請先連網登入後再執行刪除帳號", true);
  const confirmTxt = document.getElementById("inp-confirm-delete-account").value.trim();
  if (confirmTxt !== "刪除帳號") {
    return window.showToast("請完整輸入「刪除帳號」四個字", true);
  }
  const btn = document.getElementById("btn-exec-delete-account");
  btn.disabled = true; btn.textContent = "驗證登入狀態...";
  const uid = currentUser.uid;
  try {
    // 安全檢查：先確認登入時間在 5 分鐘內，避免刪除雲端資料後才遇到 auth/requires-recent-login 導致帳號還在但資料全毀
    const tokenRes = await currentUser.getIdTokenResult();
    const authAgeMs = Date.now() - Date.parse(tokenRes.authTime || 0);
    if (!Number.isFinite(authAgeMs) || authAgeMs > 4.5 * 60 * 1000) {
      window.showToast("基於安全驗證，請先登出並重新登入後 5 分鐘內再執行刪除帳號（目前尚未刪除任何資料）", true);
      return;
    }

    btn.textContent = "正在清除資料...";
    const deleteCollectionBatched = async (colRef) => {
      const snap = await getDocs(colRef);
      const docs = snap.docs;
      for (let i = 0; i < docs.length; i += 400) {
        const batch = writeBatch(db);
        docs.slice(i, i + 400).forEach(d => batch.delete(d.ref));
        await batch.commit();
      }
    };
    await deleteCollectionBatched(collection(db, "users", uid, "transactions"));
    await deleteCollectionBatched(collection(db, "users", uid, "drafts"));
    await deleteCollectionBatched(collection(db, "users", uid, "proxies"));
    await deleteCollectionBatched(collection(db, "users", uid, "push"));

    // 從共同帳本成員清單移除自己
    for (const sb of (sharedBooks || [])) {
      try {
        const nextMembers = (sb.members || []).filter(m => m !== uid);
        await setDoc(doc(db, "sharedBooks", sb.id), { members: nextMembers }, { merge: true });
      } catch (e) {}
    }

    await Promise.allSettled([
      deleteDoc(doc(db, "users", uid, "overview", "latest")),
      deleteDoc(doc(db, "users", uid, "settings", "preferences")),
      deleteDoc(doc(db, "users", uid, "settings", "features")),
      deleteDoc(doc(db, "users", uid, "profile", "info"))
    ]);
    try { if (window.__PhotoDB) { const allP = await window.__PhotoDB.all(); for (const [k] of allP) await window.__PhotoDB.del(k); } } catch (e) {}
    setCachedSession(false);
    await deleteUser(currentUser);
    document.getElementById("delete-account-modal").classList.add("hidden");
    window.showToast("帳號與雲端資料已永久刪除");
  } catch (err) {
    if (err && err.code === "auth/requires-recent-login") {
      window.showToast("基於安全驗證，請先登出並重新登入後再執行刪除帳號", true);
    } else {
      window.showToast("刪除失敗：" + ((err && err.message) || err), true);
    }
  } finally {
    btn.disabled = false; btn.textContent = "確認永久刪除";
  }
});

document.querySelectorAll("nav .tabbar-item").forEach(btn => {
  btn.addEventListener("click", async () => {
    const target = btn.dataset.tab;
    if (!target) return;
    document.querySelectorAll(".tab-content").forEach(c => c.classList.add("hidden"));
    document.getElementById(target)?.classList.remove("hidden");
    document.querySelectorAll("nav .tabbar-item").forEach(b => {
      b.classList.toggle("active", b.dataset.tab === target);
    });
    window.__updateDesktopHeader?.(target);
    refreshIcons();
    if (target === "tab-stats") {
      await ensureRecentSixMonthsLoaded();
    }
    notifyRender();
  });
});

document.querySelectorAll(".asset-sub-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    const sub = btn.dataset.asub;
    document.querySelectorAll(".asset-sub-panel").forEach(p => p.classList.add("hidden"));
    document.getElementById(sub)?.classList.remove("hidden");
    document.querySelectorAll(".asset-sub-btn").forEach(b => {
      b.classList.remove("btn-primary");
      b.classList.add("btn-secondary");
    });
    btn.classList.remove("btn-secondary");
    btn.classList.add("btn-primary");
  });
});

function syncProjectCollapseUI() {
  const listEl = document.getElementById("project-budget-list");
  const lblEl = document.getElementById("txt-project-toggle-label");
  const chevEl = document.getElementById("ico-project-chevron");
  if (listEl) listEl.classList.remove("hidden");
  if (lblEl) lblEl.textContent = projectCollapsed ? "展開" : "收合";
  if (chevEl) chevEl.style.transform = projectCollapsed ? "" : "rotate(180deg)";
}
document.getElementById("btn-toggle-projects")?.addEventListener("click", () => {
  document.getElementById("project-page")?.classList.remove("hidden");
  if (window.lucide) lucide.createIcons();
});

document.getElementById("btn-toggle-adv-cfg")?.addEventListener("click", () => {
  const body = document.getElementById("adv-cfg-body");
  const lbl = document.getElementById("txt-adv-cfg-label");
  const chev = document.getElementById("ico-adv-cfg-chevron");
  if (!body) return;
  const willOpen = body.classList.contains("hidden");
  body.classList.toggle("hidden", !willOpen);
  if (lbl) lbl.textContent = willOpen ? "收合" : "展開";
  if (chev) chev.style.transform = willOpen ? "rotate(180deg)" : "";
});

async function shiftMonth(delta) {
  const len = selectMonth.options.length;
  if (!len) return;
  const cur = parseInt(selectMonth.value || "0", 10);
  const next = Math.max(0, Math.min(len - 1, cur + delta));
  if (next !== cur) {
    selectMonth.value = String(next);
    updateMonthDisplay();
    hasUserSelectedMonthOnce = true;
    await ensureCurrentSelectedMonthLoaded(false);
    window.dispatchEvent(new CustomEvent("finance:monthChanged"));
    renderAll();
  }
}
document.getElementById("btn-prev-month").addEventListener("click", () => shiftMonth(-1));
document.getElementById("btn-next-month").addEventListener("click", () => shiftMonth(1));
selectMonth.addEventListener("change", async () => {
  hasUserSelectedMonthOnce = true;
  updateMonthDisplay();
  await ensureCurrentSelectedMonthLoaded(false);
  window.dispatchEvent(new CustomEvent("finance:monthChanged"));
  renderAll();
});

function updateMonthDisplay() {
  const mText = selectMonth.options[selectMonth.selectedIndex]?.text || getCurrentRocMonthLabel();
  const parts = mText.split("/");
  const label = parts.length === 2 ? `${parts[0]} 年 ${parts[1]} 月` : mText;
  document.getElementById("txt-current-month").textContent = label;
}

async function switchActiveBook(nextBookId) {
  activeBookId = nextBookId || "personal";
  selectBook.value = activeBookId;
  document.getElementById("txt-active-book").textContent = activeBookId === "personal"
    ? "個人帳本"
    : (sharedBooks.find(x => x.id === activeBookId)?.title || "共同帳本");
  // Bug C1 修復：改從分帳本 Map 快取讀取，不再清空 sharedTx 導致切回共同帳本後歸零！
  syncActiveSharedTxAlias();
  await ensureCurrentSelectedMonthLoaded(false);
  syncActiveSharedTxAlias();
  renderAll();
}

selectBook.addEventListener("change", () => switchActiveBook(selectBook.value));

document.getElementById("btn-book-picker").addEventListener("click", () => {
  const listEl = document.getElementById("book-picker-list");
  const items = [{ id: "personal", title: "個人帳本" }, ...sharedBooks.map(b => ({ id: b.id, title: "共同：" + (b.title || "共同帳本") }))];
  listEl.innerHTML = items.map(it => `
    <button data-bid="${window.esc(it.id)}" class="pick-book-btn w-full p-3 rounded-2xl flex items-center justify-between font-bold ${it.id === activeBookId ? "btn-primary" : "btn-secondary"}">
      <span>${window.esc(it.title)}</span>
      ${it.id === activeBookId ? `<i data-lucide="check" class="w-4 h-4"></i>` : ""}
    </button>
  `).join("");
  listEl.querySelectorAll(".pick-book-btn").forEach(b => {
    b.addEventListener("click", async () => {
      document.getElementById("book-picker-modal").classList.add("hidden");
      await switchActiveBook(b.dataset.bid);
    });
  });
  document.getElementById("book-picker-modal").classList.remove("hidden");
  if (window.lucide) lucide.createIcons();
});

async function fetchExchangeRates() {
  if (!navigator.onLine) return;
  try {
    const res = await fetch("https://open.er-api.com/v6/latest/TWD");
    const data = await res.json();
    if (data?.rates) {
      if (data.rates.JPY) forexRates.JPY = 1 / data.rates.JPY;
      if (data.rates.KRW) forexRates.KRW = 1 / data.rates.KRW;
      if (data.rates.USD) forexRates.USD = 1 / data.rates.USD;
      saveCachedForexRates(forexRates);
    }
  } catch (e) {}
}

const $auth = (id) => document.getElementById(id);
function showAuthError(msg) { $auth("auth-info").classList.add("hidden"); const el = $auth("auth-error"); el.textContent = msg; el.classList.remove("hidden"); }
function showAuthInfo(msg) { $auth("auth-error").classList.add("hidden"); const el = $auth("auth-info"); el.textContent = msg; el.classList.remove("hidden"); }
function clearAuthMsg() { $auth("auth-error").classList.add("hidden"); $auth("auth-info").classList.add("hidden"); }
function mapAuthError(err) {
  switch (err && err.code) {
    case "auth/invalid-email": return "電子郵件格式不正確";
    case "auth/missing-password": return "請輸入密碼";
    case "auth/weak-password": return "密碼強度不足，請至少 6 碼";
    case "auth/email-already-in-use": return "這個信箱已註冊過，請直接登入（或改用 Google 登入）";
    case "auth/user-not-found":
    case "auth/wrong-password":
    case "auth/invalid-credential":
    case "auth/invalid-login-credentials": return "帳號或密碼錯誤";
    case "auth/too-many-requests": return "嘗試次數過多，請稍後再試";
    case "auth/network-request-failed": return "網路連線失敗，請檢查網路後再試";
    case "auth/account-exists-with-different-credential": return "此信箱已用 Google 註冊，請改用 Google 登入";
    case "auth/operation-not-allowed": return "此登入方式尚未在 Firebase 後台啟用";
    case "auth/popup-closed-by-user":
    case "auth/cancelled-popup-request": return "";
    default: return "登入失敗：" + ((err && err.message) || err);
  }
}
async function socialSignIn(prov) {
  clearAuthMsg();
  try {
    await signInWithPopup(auth, prov);
  } catch (err) {
    if (err && (err.code === "auth/popup-blocked" || err.code === "auth/operation-not-supported-in-this-environment")) {
      try { await signInWithRedirect(auth, prov); return; } catch (e2) { err = e2; }
    }
    const msg = mapAuthError(err);
    if (msg) showAuthError(msg);
  }
}
$auth("btn-login").addEventListener("click", () => socialSignIn(provider));

let authMode = "login";
function applyAuthMode() {
  const reg = authMode === "register";
  $auth("auth-password2").classList.toggle("hidden", !reg);
  $auth("auth-password").autocomplete = reg ? "new-password" : "current-password";
  $auth("btn-login-email").textContent = reg ? "註冊並登入" : "登入";
  $auth("btn-auth-toggle").textContent = reg ? "已有帳號？返回登入" : "還沒有帳號？註冊";
  clearAuthMsg();
}
$auth("btn-auth-toggle").addEventListener("click", () => { authMode = authMode === "login" ? "register" : "login"; applyAuthMode(); });

async function submitEmailAuth() {
  clearAuthMsg();
  const email = $auth("auth-email").value.trim().toLowerCase();
  const pw = $auth("auth-password").value;
  if (!email) return showAuthError("請輸入電子郵件");
  if (!pw) return showAuthError("請輸入密碼");
  const btn = $auth("btn-login-email");
  btn.disabled = true; btn.style.opacity = ".6";
  try {
    if (authMode === "register") {
      if (pw !== $auth("auth-password2").value) throw { code: "", message: "兩次輸入的密碼不一致" };
      const cred = await createUserWithEmailAndPassword(auth, email, pw);
      try {
        await sendEmailVerification(cred.user);
      } catch (vErr) {}
      await signOut(auth);
      authMode = "login";
      applyAuthMode();
      showAuthInfo("註冊成功！已寄出驗證信至 " + email + "，請先至信箱點擊驗證連結後再登入。");
    } else {
      const cred = await signInWithEmailAndPassword(auth, email, pw);
      if (cred.user.providerData.some(p => p.providerId === "password") && !cred.user.emailVerified) {
        try { await sendEmailVerification(cred.user); } catch (vErr) {}
        await signOut(auth);
        showAuthError("此電子郵件尚未完成驗證，已補寄驗證信，請點擊信中連結後再重新登入。");
      }
    }
  } catch (err) {
    showAuthError(err && err.code ? mapAuthError(err) : (err.message || "登入失敗"));
  } finally { btn.disabled = false; btn.style.opacity = ""; }
}
$auth("btn-login-email").addEventListener("click", submitEmailAuth);
["auth-email", "auth-password", "auth-password2"].forEach(id => $auth(id).addEventListener("keydown", (e) => { if (e.key === "Enter") submitEmailAuth(); }));
$auth("btn-auth-reset").addEventListener("click", async () => {
  clearAuthMsg();
  const email = $auth("auth-email").value.trim().toLowerCase();
  if (!email) return showAuthError("請先在上方輸入電子郵件，再按「忘記密碼」");
  try { await sendPasswordResetEmail(auth, email); showAuthInfo("已寄出重設密碼信，請到信箱收信"); }
  catch (err) { showAuthError(mapAuthError(err) || "寄送失敗"); }
});

document.getElementById("btn-logout").addEventListener("click", () => {
  setCachedSession(false);
  offlinePreviewBooted = false;
  loadedPersonalMonths.clear();
  loadedSharedMonths.clear();
  sharedTxByBook.clear();
  allPersonalFetched = false;
  allSharedFetched.clear();
  personalTx = [];
  sharedTx = [];
  overviewLoadedRev = 0;
  lastDeletedAccountSnapshot = null;
  try {
    localStorage.removeItem(OFFLINE_OVERVIEW_CACHE_KEY);
    localStorage.removeItem(OFFLINE_EMAIL_CACHE_KEY);
    localStorage.removeItem("financeGeminiApiKeyV1");
  } catch (e) {}
  window.dispatchEvent(new CustomEvent("finance:logout"));
  signOut(auth);
});

onAuthStateChanged(auth, async (user) => {
  if (window.__bootDone) window.__bootDone();
  if (user) {
    if (user.providerData.some(p => p.providerId === "password") && !user.emailVerified) {
      return;
    }
    currentUser = user;
    setCachedSession(true);
    document.getElementById("auth-screen").classList.add("hidden");
    document.getElementById("app").classList.remove("hidden");
    if (window.lucide) lucide.createIcons();
    window.dispatchEvent(new CustomEvent("finance:ready", { detail: { user } }));
    fetchExchangeRates().then(() => renderAll());
    await loadAllCloudData();
    try {
      const monthCreated = await window.__FINANCE_APP__.ensureCurrentMonth();
      if (monthCreated) setTimeout(() => window.showToast("已自動建立新月份，薪資項目與金額已沿用上月，請到薪水分配確認"), 800);
    } catch (e) {}
    await ensureCurrentSelectedMonthLoaded(false);
    window.__finDataReady = true;
    window.dispatchEvent(new CustomEvent("finance:dataReady"));
    updateStarterBanner();
    let seenOnb = false;
    try { seenOnb = localStorage.getItem(ONBOARDING_SEEN_KEY) === "1"; } catch (e) {}
    if (!seenOnb && navigator.onLine) {
      setTimeout(() => openOnboarding(0), 350);
    }
    if (new URLSearchParams(location.search).get("action") === "add") {
      document.getElementById("qe-center-fan-btn")?.click();
    }
  } else {
    currentUser = null;
    if (!navigator.onLine && hasCachedSession()) {
      bootOfflineCachePreview();
      return;
    }
    window.dispatchEvent(new CustomEvent("finance:logout"));
    document.getElementById("auth-screen").classList.remove("hidden");
    document.getElementById("app").classList.add("hidden");
  }
});

async function loadSharedBooksFor(uid) {
  try {
    const booksMap = new Map();
    const q1 = await getDocs(query(collection(db, "sharedBooks"), where("members", "array-contains", uid)));
    q1.forEach(d => booksMap.set(d.id, { id: d.id, ...d.data() }));

    const rawEmail = (currentUser?.email || "").trim();
    const normEmail = rawEmail.toLowerCase();
    const emailCandidates = Array.from(new Set([rawEmail, normEmail].filter(Boolean)));

    if (currentUser?.emailVerified && emailCandidates.length) {
      for (const em of emailCandidates) {
        const q2 = await getDocs(query(collection(db, "sharedBooks"), where("invitedEmails", "array-contains", em)));
        for (const d of q2.docs) {
          const data = d.data();
          const invitedLower = (Array.isArray(data.invitedEmails) ? data.invitedEmails : []).map(x => String(x || "").toLowerCase());
          if (!invitedLower.includes(normEmail)) continue;
          const members = Array.isArray(data.members) ? data.members : [];
          if (!members.includes(uid) && navigator.onLine) {
            members.push(uid);
            await setDoc(doc(db, "sharedBooks", d.id), { members }, { merge: true });
          }
          booksMap.set(d.id, { id: d.id, ...data, members });
        }
      }
    }
    return Array.from(booksMap.values());
  } catch (e) {
    return null;
  }
}

async function loadAllCloudData() {
  if (!currentUser) return;
  const uid = currentUser.uid;
  const curLabel = getCurrentRocMonthLabel();

  if (!globalData || !Array.isArray(globalData.assets?.months) || !globalData.assets.months.length) {
    globalData = { assets: { months: [curLabel], accounts: [] }, salary: {} };
  }
  populateMonthsDropdown();
  populateBookDropdown();
  renderAll();

  const refProfile = doc(db, "users", uid, "profile", "info");
  const refPrefs = doc(db, "users", uid, "settings", "preferences");
  const refOverview = doc(db, "users", uid, "overview", "latest");

  const applyProfile = (snap) => {
    if (snap && snap.exists()) userProfile = { gasUrl: "", shortcutToken: "", ...snap.data() };
  };
  const applyPrefs = (snap) => {
    if (!snap || !snap.exists()) return;
    const d = snap.data();
    if (d.hiddenAccounts) hiddenAccounts = d.hiddenAccounts;
    if (d.portfolioByMonth) portfolioByMonth = d.portfolioByMonth;
    if (d.categories && Object.keys(d.categories).length) categories = d.categories;
    if (Array.isArray(d.projects)) projects = d.projects;
    if (Array.isArray(d.subscriptions)) subscriptions = d.subscriptions;
    if (Array.isArray(d.loans)) loans = d.loans;
    if (Array.isArray(d.presetCombos)) presetCombos = d.presetCombos;
    if (Array.isArray(d.notifyRules)) notifyRulesCache = d.notifyRules;
  };
  const applyOverview = (snap) => {
    if (!snap || !snap.exists()) return;
    const ov = snap.data();
    if (ov && Array.isArray(ov.assets?.months) && ov.assets.months.length) {
      globalData = normalizeOverviewArrays(ov);
      overviewLoadedRev = Number(ov._rev || 0);
    }
  };

  try {
    const fromCache = (ref) => getDocFromCache(ref).catch(() => null);
    const [pc, prc, oc] = await Promise.all([fromCache(refProfile), fromCache(refPrefs), fromCache(refOverview)]);
    if ((pc && pc.exists()) || (prc && prc.exists()) || (oc && oc.exists())) {
      applyProfile(pc); applyPrefs(prc); applyOverview(oc);
      populateMonthsDropdown();
      syncGasVisibilityUI();
      renderAll();
    }
  } catch (e) {}

  const booksPromise = loadSharedBooksFor(uid);
  const fromServer = (ref) => getDoc(ref).catch(() => null);
  const [ps, prs, ovs] = await Promise.all([fromServer(refProfile), fromServer(refPrefs), fromServer(refOverview)]);
  sparkQuota.recordRead(3);

  try {
    applyProfile(ps);
    if (!userProfile.shortcutToken && navigator.onLine) {
      userProfile.shortcutToken = generateSecureToken();
      await setDoc(refProfile, {
        email: currentUser.email,
        gasUrl: userProfile.gasUrl || "",
        shortcutToken: userProfile.shortcutToken,
        updatedAt: new Date().toISOString()
      }, { merge: true });
      sparkQuota.recordWrite(1);
    }
  } catch (e) {}
  syncGasVisibilityUI();
  try { applyPrefs(prs); } catch (e) {}
  try { applyOverview(ovs); } catch (e) {}

  populateMonthsDropdown();
  saveOfflineOverviewMirror();
  const books = await booksPromise;
  if (books) {
    sharedBooks = books;
    populateBookDropdown();
  }
  await ensureCurrentSelectedMonthLoaded(false);

  renderAll();
}

async function savePreferences() {
  if (!currentUser) return;
  const payload = { hiddenAccounts, portfolioByMonth, categories, projects, presetCombos, subscriptions, loans };
  saveOfflineOverviewMirror();
  const writePromise = setDoc(doc(db, "users", currentUser.uid, "settings", "preferences"), payload, { merge: true });
  sparkQuota.recordWrite(1);
  if (!navigator.onLine) return;
  await Promise.race([writePromise, new Promise(res => setTimeout(res, 4500))]);
}

/* ---------- 薪資分配：可自訂項目 ---------- */
const SALARY_TYPES = {
  add: { label: "加項" },
  deduct: { label: "扣項" },
  alloc: { label: "分配" }
};
const DEFAULT_SALARY_ITEMS = [
  { id: "baseSalary", name: "應發本薪", type: "add" },
  { id: "overtime", name: "加班 / 補發", type: "add" },
  { id: "pension", name: "固定扣除", type: "deduct" },
  { id: "dailyExpense", name: "每月日常花費", type: "alloc" },
  { id: "subscription", name: "訂閱費用", type: "alloc" },
  { id: "mortgage", name: "房貸／房租扣款", type: "alloc" },
  { id: "investment", name: "投資扣款", type: "alloc" },
  { id: "luna", name: "專用基金提撥", type: "alloc" }
];

function getSalaryItems() {
  const stored = Array.isArray(globalData?.salaryItems) ? globalData.salaryItems : [];
  const out = [], seen = new Set();
  stored.forEach(it => {
    if (!it || !it.id || seen.has(it.id)) return;
    seen.add(it.id);
    const def = DEFAULT_SALARY_ITEMS.find(d => d.id === it.id);
    out.push({
      id: String(it.id),
      name: String(it.name || (def ? def.name : "未命名項目")).slice(0, 20),
      type: SALARY_TYPES[it.type] ? it.type : (def ? def.type : "alloc"),
      hidden: !!it.hidden,
      builtin: !!def
    });
  });
  DEFAULT_SALARY_ITEMS.forEach(d => {
    if (!seen.has(d.id)) out.push({ id: d.id, name: d.name, type: d.type, hidden: false, builtin: true });
  });
  return out;
}

function salarySummarize(items, getVal) {
  let add = 0, deduct = 0, alloc = 0;
  items.forEach(it => {
    if (it.hidden) return;
    const v = Number(getVal(it)) || 0;
    if (it.type === "add") add += v;
    else if (it.type === "deduct") deduct += v;
    else alloc += v;
  });
  return { add, deduct, alloc, total: add - deduct, savings: add - deduct - alloc };
}

function computeSalary(mIdx) {
  const s = globalData?.salary || {};
  return salarySummarize(getSalaryItems(), it => s[it.id]?.[mIdx]);
}

function syncSalaryTotals(mIdx) {
  if (!globalData.salary) globalData.salary = {};
  const s = globalData.salary;
  const n = (globalData.assets?.months || []).length;
  ["totalSalary", "savings"].forEach(k => {
    if (!Array.isArray(s[k])) s[k] = [];
    while (s[k].length < n) s[k].push(0);
  });
  const c = computeSalary(mIdx);
  s.totalSalary[mIdx] = c.total;
  s.savings[mIdx] = c.savings;
  return c;
}

function salaryCarryToNewMonth(prevIdx, newIdx) {
  if (!globalData.salary) globalData.salary = {};
  const s = globalData.salary;
  getSalaryItems().forEach(it => {
    if (!Array.isArray(s[it.id])) s[it.id] = [];
    while (s[it.id].length < newIdx) s[it.id].push(0);
    s[it.id][newIdx] = prevIdx >= 0 ? (Number(s[it.id][prevIdx]) || 0) : 0;
  });
  if (Array.isArray(s.investCost) && prevIdx >= 0) {
    while (s.investCost.length < newIdx) s.investCost.push(0);
    s.investCost[newIdx] = Number(s.investCost[prevIdx]) || 0;
  }
  syncSalaryTotals(newIdx);
}

function salaryTemplateFromPrevious(idx) {
  const s = globalData.salary;
  if (!s) return;
  getSalaryItems().forEach(it => {
    const a = s[it.id];
    if (Array.isArray(a) && idx > 0 && a.length === (globalData.assets?.months || []).length) {
      a[idx] = Number(a[idx - 1]) || 0;
    }
  });
  syncSalaryTotals(idx);
}

function fmtSalaryNum(n) { return Math.round(n).toLocaleString(); }

function renderSalaryCard(mIdx) {
  const c = syncSalaryTotals(mIdx);
  const s = globalData.salary;
  const items = getSalaryItems().filter(i => !i.hidden);
  const rowHtml = (it) => {
    const v = Number(s[it.id]?.[mIdx]) || 0;
    let txt;
    if (it.type === "alloc") txt = fmtSalaryNum(v);
    else {
      const shown = it.type === "deduct" ? -v : v;
      txt = (shown > 0 ? "+" : shown < 0 ? "−" : "") + fmtSalaryNum(Math.abs(shown));
    }
    const subBtn = it.id === "subscription"
      ? ` <button type="button" id="btn-open-sub-mgr" class="ml-1.5 px-1.5 py-0.5 rounded bg-cyan-500/15 text-cyan-400 text-[10px] font-bold">明細/分攤</button>`
      : "";
    return `<div class="sal-row sal-${it.type}"><span class="sal-tag">${SALARY_TYPES[it.type].label}</span><span class="sal-name">${window.esc(it.name)}${subBtn}</span><span class="sal-amt">${txt}</span></div>`;
  };
  const inc = items.filter(i => i.type !== "alloc");
  const alloc = items.filter(i => i.type === "alloc");
  document.getElementById("txt-total-salary").textContent = fmtSalaryNum(c.total);
  document.getElementById("salary-income-box").innerHTML = inc.length ? inc.map(rowHtml).join("") : '<div class="text-slate-400">尚未設定加項或扣項，請按「編輯本月薪資」新增。</div>';
  document.getElementById("salary-alloc-box").innerHTML = alloc.length ? alloc.map(rowHtml).join("") : '<div class="text-slate-400">尚未設定分配項目。</div>';
  document.getElementById("txt-savings").textContent = fmtSalaryNum(c.savings);
  const subSumEl = document.getElementById("txt-sub-card-summary");
  if (subSumEl) {
    if (subscriptions.length) {
      const totM = Math.round(subscriptions.reduce((acc, x) => acc + calcSubMonthlyShare(x), 0));
      subSumEl.textContent = `已建 ${subscriptions.length} 項 · 每月個人分攤 NT$ ${totM.toLocaleString()}（目前薪資欄 NT$ ${fmtSalaryNum(Number(s.subscription?.[mIdx]) || 0)}）`;
    } else {
      subSumEl.textContent = `尚未建立訂閱項目 · 點此新增月付／年付與平分收款`;
    }
  }
}

let salDraft = null;

function openSalaryEditor() {
  const mIdx = parseInt(selectMonth.value || "0", 10);
  const s = globalData?.salary || {};
  const items = getSalaryItems();
  const vals = {};
  items.forEach(it => { vals[it.id] = Number(s[it.id]?.[mIdx]) || 0; });
  salDraft = { mIdx, items, vals, deleted: [] };
  const label = selectMonth.options[selectMonth.selectedIndex]?.text || "";
  document.getElementById("salary-modal-title").textContent = label ? `編輯 ${label} 薪資分配` : "編輯薪資分配";
  renderSalaryEditor();
  document.getElementById("salary-modal").classList.remove("hidden");
}

function salaryDraftPreview() {
  if (!salDraft) return;
  const c = salarySummarize(salDraft.items, it => salDraft.vals[it.id]);
  document.getElementById("sal-prev-total").textContent = fmtSalaryNum(c.total);
  document.getElementById("sal-prev-savings").textContent = fmtSalaryNum(c.savings);
}

function renderSalaryEditor(focusId) {
  if (!salDraft) return;
  const order = { add: 0, deduct: 1, alloc: 2 };
  const visible = salDraft.items.filter(i => !i.hidden).sort((a, b) => order[a.type] - order[b.type]);
  const hidden = salDraft.items.filter(i => i.hidden);
  const typeOpts = (cur) => Object.keys(SALARY_TYPES).map(k => `<option value="${k}" ${k === cur ? "selected" : ""}>${SALARY_TYPES[k].label}</option>`).join("");
  document.getElementById("salary-edit-list").innerHTML = visible.map(it => {
    const rawV = Number(salDraft.vals[it.id]) || 0;
    const v = Math.round(rawV * 100) / 100;
    return `
      <div class="sal-compact-row sal-${it.type}" data-id="${window.esc(it.id)}">
        <input type="text" class="sal-name-inp w-full min-w-0" maxlength="20" placeholder="項目名稱" value="${window.esc(it.name)}">
        <select class="sal-type-sel w-full min-w-0" aria-label="項目類型">${typeOpts(it.type)}</select>
        <input type="number" inputmode="decimal" step="any" class="sal-amt-inp w-full min-w-0" placeholder="0" value="${v === 0 ? "0" : v}">
        <div class="flex items-center gap-1 shrink-0">
          ${it.id === "subscription" ? `<button type="button" id="btn-ed-open-sub" class="px-2 py-1 rounded-lg text-[11px] font-bold text-cyan-400" style="background:var(--tint-accent);border:1px solid var(--tint-accent-b)">明細</button>` : ""}
          <button type="button" class="sal-hide-btn btn-secondary px-2 py-1 rounded-lg text-[11px] font-semibold" data-id="${window.esc(it.id)}">隱藏</button>
          ${it.builtin ? "" : `<button type="button" class="sal-del-btn btn-secondary px-1.5 py-1 rounded-lg text-[11px] font-semibold text-rose-400" data-id="${window.esc(it.id)}">×</button>`}
        </div>
      </div>`;
  }).join("") || '<div class="text-slate-400 py-2 text-center">目前沒有項目，請按下方「＋ 新增項目」。</div>';

  const hbox = document.getElementById("salary-hidden-box");
  if (hidden.length) {
    hbox.classList.remove("hidden");
    hbox.innerHTML = '<div class="text-slate-400 font-semibold">已隱藏的項目（不列入計算）</div>' + hidden.map(it => `
      <div class="flex items-center justify-between gap-2 p-2 rounded-xl sal-hidden-row">
        <span class="truncate">${window.esc(it.name)}<span class="text-slate-400 ml-1">· ${SALARY_TYPES[it.type].label}</span></span>
        <span class="flex gap-1.5 shrink-0">
          <button type="button" class="sal-show-btn btn-secondary px-3 py-1 rounded-lg font-semibold" data-id="${window.esc(it.id)}">顯示</button>
          ${it.builtin ? "" : `<button type="button" class="sal-del-btn btn-secondary px-3 py-1 rounded-lg font-semibold text-rose-400" data-id="${window.esc(it.id)}">刪除</button>`}
        </span>
      </div>`).join("");
  } else {
    hbox.classList.add("hidden");
    hbox.innerHTML = "";
  }
  salaryDraftPreview();
  if (focusId) {
    const el = document.querySelector(`#salary-edit-list .sal-compact-row[data-id="${focusId}"] .sal-name-inp`);
    if (el) { el.focus(); el.scrollIntoView({ block: "center", behavior: "smooth" }); }
  }
}

(function bindSalaryEditor() {
  const list = document.getElementById("salary-edit-list");
  const hbox = document.getElementById("salary-hidden-box");
  const findItem = (id) => salDraft?.items.find(i => i.id === id);
  const rowId = (el) => el.closest(".sal-compact-row")?.dataset.id;

  list.addEventListener("input", (e) => {
    if (!salDraft) return;
    const id = rowId(e.target); const it = findItem(id);
    if (!it) return;
    if (e.target.classList.contains("sal-name-inp")) it.name = e.target.value;
    else if (e.target.classList.contains("sal-amt-inp")) { salDraft.vals[id] = parseFloat(e.target.value) || 0; salaryDraftPreview(); }
  });
  list.addEventListener("change", (e) => {
    if (!salDraft || !e.target.classList.contains("sal-type-sel")) return;
    const it = findItem(rowId(e.target));
    if (!it) return;
    it.type = e.target.value;
    renderSalaryEditor();
  });
  const onClick = (e) => {
    if (!salDraft) return;
    const hideBtn = e.target.closest(".sal-hide-btn");
    const showBtn = e.target.closest(".sal-show-btn");
    const delBtn = e.target.closest(".sal-del-btn");
    if (hideBtn) { const it = findItem(hideBtn.dataset.id); if (it) { it.hidden = true; renderSalaryEditor(); } }
    else if (showBtn) { const it = findItem(showBtn.dataset.id); if (it) { it.hidden = false; renderSalaryEditor(); } }
    else if (delBtn) {
      const id = delBtn.dataset.id; const it = findItem(id);
      if (it && !it.builtin) {
        salDraft.items = salDraft.items.filter(x => x.id !== id);
        delete salDraft.vals[id];
        salDraft.deleted.push(id);
        renderSalaryEditor();
      }
    }
  };
  list.addEventListener("click", onClick);
  hbox.addEventListener("click", onClick);

  document.getElementById("btn-sal-add-item").addEventListener("click", () => {
    if (!salDraft) return;
    const id = "c_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    salDraft.items.push({ id, name: "", type: "add", hidden: false, builtin: false });
    salDraft.vals[id] = 0;
    renderSalaryEditor(id);
  });

  document.getElementById("btn-sal-copy-prev").addEventListener("click", () => {
    if (!salDraft) return;
    if (salDraft.mIdx <= 0) return window.showToast("這是第一個月份，沒有上個月可以套用", true);
    const s = globalData?.salary || {};
    const prev = salDraft.mIdx - 1;
    salDraft.items.forEach(it => { salDraft.vals[it.id] = Number(s[it.id]?.[prev]) || 0; });
    renderSalaryEditor();
    window.showToast("已帶入上個月的金額，請再依本月調整");
  });
})();

async function applySalaryEditor() {
  if (!salDraft) return;
  const { mIdx, items, vals, deleted } = salDraft;
  for (const it of items) {
    if (!it.hidden && !String(it.name || "").trim()) {
      if (it.builtin) it.name = (DEFAULT_SALARY_ITEMS.find(d => d.id === it.id) || {}).name || "未命名項目";
      else return window.showToast("有項目還沒填名稱，請輸入名稱或刪除該項目", true);
    }
  }
  if (!globalData.salary) globalData.salary = {};
  const s = globalData.salary;
  const n = (globalData.assets?.months || []).length;
  items.forEach(it => {
    if (!Array.isArray(s[it.id])) s[it.id] = [];
    while (s[it.id].length < n) s[it.id].push(0);
    s[it.id][mIdx] = Number(vals[it.id]) || 0;
  });
  const deletedIds = Array.from(deleted || []);
  deletedIds.forEach(id => { delete s[id]; });
  globalData.salaryItems = items.map(it => ({
    id: it.id,
    name: String(it.name || "").trim() || "未命名項目",
    type: it.type,
    hidden: !!it.hidden
  }));
  for (let i = 0; i < n; i++) syncSalaryTotals(i);
  try {
    const saved = await saveOverviewCloud({ deletedSalaryKeys: deletedIds });
    if (saved === false) return;
  } catch (e) { return window.showToast("儲存失敗，請檢查網路後再試", true); }
  document.getElementById("salary-modal").classList.add("hidden");
  salDraft = null;
  renderAll();
  window.showToast("已更新薪資分配");
}

async function syncMonthsWithTransactions() {
  normalizeOverviewArrays(globalData);
  const months = globalData?.assets?.months;
  if (!Array.isArray(months) || !months.length) return 0;
  const useRoc = parseInt(String(months[0]).split("/")[0], 10) < 1911;
  const now = new Date();
  const nowKey = now.getFullYear() * 100 + (now.getMonth() + 1);
  const keys = new Set();
  const scan = (list) => (list || []).forEach(t => {
    const iso = normalizeIsoDate(t?.date || "");
    const m = /^(\d{4})-(\d{2})/.exec(iso);
    if (!m) return;
    const y = parseInt(m[1], 10), mo = parseInt(m[2], 10);
    if (mo < 1 || mo > 12 || y < 1990) return;
    const k = y * 100 + mo;
    if (k <= nowKey) keys.add(k);
  });
  scan(personalTx); scan(sharedTx);
  const selLabel = selectMonth.options[selectMonth.selectedIndex]?.text || "";
  const missing = Array.from(keys).filter(k => !months.some(x => monthLabelToKey(x) === k)).sort((a, b) => a - b);
  if (!missing.length) return 0;
  if (missing.length > 240) throw new Error("需補的月份超過 240 個，請確認明細日期是否正確");
  if (!globalData.salary) globalData.salary = {};
  missing.forEach(k => {
    const label = ymKeyToLabel(k, useRoc);
    let idx = months.findIndex(x => (monthLabelToKey(x) ?? 0) > k);
    if (idx < 0) idx = months.length;
    insertMonthAligned(globalData, idx, label, 0);
    salaryTemplateFromPrevious(idx);
  });
  await saveOverviewCloud();
  populateMonthsDropdown();
  const keepIdx = months.indexOf(selLabel);
  if (keepIdx >= 0) selectMonth.value = String(keepIdx);
  updateMonthDisplay();
  return missing.length;
}

let hasUserSelectedMonthOnce = false;
let overviewSaveChain = Promise.resolve();

function saveOverviewCloud(opts = {}) {
  const run = async () => {
    if (!currentUser) throw new Error("尚未取得登入階段，請確認網路與登入狀態");
    if (!globalData) throw new Error("找不到資產資料");
    normalizeOverviewArrays(globalData);
    const ref = doc(db, "users", currentUser.uid, "overview", "latest");

    // 帳務準則 #5：多裝置同步防覆蓋（線上時檢查遠端 _rev 是否已被另一台裝置更新）
    if (navigator.onLine && !opts.forceOverwrite && overviewLoadedRev > 0) {
      try {
        const remoteSnap = await getDoc(ref);
        sparkQuota.recordRead(1);
        const remoteRev = remoteSnap.exists() ? Number(remoteSnap.data()?._rev || 0) : 0;
        if (remoteRev > overviewLoadedRev) {
          const overwrite = confirm(
            `偵測到另一台裝置已更新雲端帳戶總覽（雲端版本 #${remoteRev}，本機版本 #${overviewLoadedRev}）。\n\n按「確定」以本機內容覆蓋雲端；按「取消」保留雲端最新版並重新載入。`
          );
          if (!overwrite) {
            const ov = remoteSnap.data();
            if (ov && Array.isArray(ov.assets?.months)) {
              globalData = normalizeOverviewArrays(ov);
              overviewLoadedRev = remoteRev;
              saveOfflineOverviewMirror();
              populateMonthsDropdown();
              renderAll();
            }
            return false;
          }
          overviewLoadedRev = remoteRev;
        }
      } catch (e) {}
    }

    overviewLoadedRev = Math.max(overviewLoadedRev, Number(globalData._rev || 0)) + 1;
    globalData._rev = overviewLoadedRev;
    globalData._updatedAt = new Date().toISOString();
    saveOfflineOverviewMirror();

    const payload = (Array.isArray(opts.deletedSalaryKeys) && opts.deletedSalaryKeys.length)
      ? {
          ...globalData,
          salary: {
            ...(globalData.salary || {}),
            ...Object.fromEntries(opts.deletedSalaryKeys.map(k => [k, deleteField()]))
          }
        }
      : globalData;

    const writePromise = setDoc(ref, payload, { merge: true });
    sparkQuota.recordWrite(1);
    if (!navigator.onLine) {
      writePromise.catch(() => {});
      window.showToast("離線狀態：帳戶總覽已暫存本機，連網後將自動同步");
      return true;
    }
    writePromise.catch((err) => {
      console.warn("Background overview sync failed:", err);
      window.showToast("帳戶總覽背景同步失敗，請確認網路後再試", true);
    });
    await Promise.race([writePromise, new Promise(res => setTimeout(res, 5000))]);
    return true;
  };
  const next = overviewSaveChain.then(run, run);
  overviewSaveChain = next.catch(() => {});
  return next;
}

function populateMonthsDropdown() {
  const months = globalData?.assets?.months || [getCurrentRocMonthLabel()];
  const prevLabel = selectMonth.options[selectMonth.selectedIndex]?.text || "";
  selectMonth.innerHTML = "";
  months.forEach((m, idx) => {
    const opt = document.createElement("option");
    opt.value = idx;
    opt.textContent = m;
    selectMonth.appendChild(opt);
  });
  // Bug E1 修復：改以「月份標籤字串」記住選擇，初次載入一律對齊「當月或最新月份」，絕不因 index="0" 跳到兩年前！
  let targetIdx = -1;
  if (hasUserSelectedMonthOnce && prevLabel) {
    targetIdx = months.indexOf(prevLabel);
  }
  if (targetIdx < 0) {
    const now = new Date();
    const curKey = now.getFullYear() * 100 + (now.getMonth() + 1);
    targetIdx = months.findIndex(m => monthLabelToKey(m) === curKey);
  }
  if (targetIdx < 0) {
    targetIdx = Math.max(0, months.length - 1);
  }
  selectMonth.value = String(targetIdx);
  updateMonthDisplay();
}

function populateBookDropdown() {
  selectBook.innerHTML = `<option value="personal">個人帳本</option>`;
  sharedBooks.forEach(b => {
    const opt = document.createElement("option");
    opt.value = b.id;
    opt.textContent = "共同：" + (b.title || "共同帳本");
    selectBook.appendChild(opt);
  });
  selectBook.value = activeBookId;
  document.getElementById("txt-active-book").textContent = activeBookId === "personal"
    ? "個人帳本"
    : (sharedBooks.find(x => x.id === activeBookId)?.title || "共同帳本");
}

document.getElementById("btn-sync-months")?.addEventListener("click", async () => {
  if (!currentUser) return window.showToast("請連網並登入後再補齊月份", true);
  const btn = document.getElementById("btn-sync-months");
  btn.disabled = true;
  try {
    window.showToast("正在讀取全部明細並比對月份...");
    await window.__FINANCE_APP__.ensureAllTxLoaded(false);
    const n = await syncMonthsWithTransactions();
    await ensureCurrentSelectedMonthLoaded(false);
    renderAll();
    window.showToast(n ? `已補上 ${n} 個有明細的月份` : "月份清單已涵蓋所有明細，不需要補齊");
  } catch (e) {
    window.showToast("補齊失敗：" + (e?.message || "請檢查網路後再試"), true);
  } finally {
    btn.disabled = false;
  }
});

document.getElementById("btn-backfill-month")?.addEventListener("click", async () => {
  if (!currentUser) return window.showToast("請連網並登入後再補齊月份", true);
  normalizeOverviewArrays(globalData);
  const months = globalData?.assets?.months;
  if (!Array.isArray(months) || !months.length) return window.showToast("尚無資產資料，請先建立帳戶", true);
  const useRoc = parseInt(String(months[0]).split("/")[0], 10) < 1911;
  const input = prompt(`輸入要補齊的月份（可一次輸入多個，用逗號或空白分隔）\n例如：${useRoc ? "114/10, 114/11, 114/12" : "2025/10, 2025/11"}`, "");
  if (!input || !input.trim()) return;
  const wanted = [];
  for (const raw of input.split(/[,，、\s]+/).filter(Boolean)) {
    const k = monthLabelToKey(raw);
    if (!k || k < 199001 || k > 209912) return window.showToast(`無法辨識月份「${raw}」，請用 年/月 格式`, true);
    wanted.push({ k, label: ymKeyToLabel(k, useRoc) });
  }
  if (wanted.length > 36) return window.showToast("一次最多補 36 個月", true);
  let added = 0, firstLabel = "";
  wanted.sort((a, b) => a.k - b.k).forEach(({ k, label }) => {
    if (months.some(x => monthLabelToKey(x) === k)) return;
    let idx = months.findIndex(x => (monthLabelToKey(x) ?? 0) > k);
    if (idx < 0) idx = months.length;
    insertMonthAligned(globalData, idx, label, 0);
    salaryTemplateFromPrevious(idx);
    if (!firstLabel) firstLabel = label;
    added++;
  });
  if (!added) return window.showToast("這些月份都已經存在", true);
  try { await saveOverviewCloud(); } catch (e) { return window.showToast("儲存失敗，請檢查網路後再試", true); }
  populateMonthsDropdown();
  selectMonth.value = String(months.indexOf(firstLabel));
  updateMonthDisplay();
  await ensureCurrentSelectedMonthLoaded(false);
  renderAll();
  window.showToast(`已建立 ${added} 個月份，請輸入 ${firstLabel} 的帳戶餘額`);
  document.getElementById("btn-edit-accounts")?.click();
});

function buildAnchorDayOptionsHtml(selectedDay = 1, withPrefix = false) {
  let html = "";
  for (let d = 1; d <= 28; d++) {
    const label = withPrefix ? `結算起始日：每月第 ${d} 天` : `每月第 ${d} 天`;
    html += `<option value="${d}" ${d === selectedDay ? "selected" : ""}>${label}</option>`;
  }
  return html;
}

function toIsoDayKey(d) {
  return normalizeIsoDate(d);
}

function getActiveCycleBounds(p, refDate = new Date()) {
  if (p.cycleType === "recurring") {
    const period = p.period || "monthly";
    const anchor = Math.max(1, Math.min(28, parseInt(p.anchorDay || "1", 10)));
    if (period === "weekly") {
      const start = new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate() - refDate.getDay());
      const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6);
      return { start: fmtLocalIso(start), end: fmtLocalIso(end) };
    }
    if (period === "yearly") {
      const y = refDate.getFullYear();
      return { start: `${y}-01-01`, end: `${y}-12-31` };
    }
    const y = refDate.getFullYear(), m = refDate.getMonth(), day = refDate.getDate();
    let start, end;
    if (day >= anchor) {
      start = new Date(y, m, anchor);
      end = new Date(y, m + 1, anchor - 1);
    } else {
      start = new Date(y, m - 1, anchor);
      end = new Date(y, m, anchor - 1);
    }
    return { start: fmtLocalIso(start), end: fmtLocalIso(end) };
  }
  return {
    start: (p.startDate || "").trim(),
    end: (p.endDate || "").trim()
  };
}

function isTxInProjectWindow(txDate, p) {
  const d = toIsoDayKey(txDate);
  const { start, end } = getActiveCycleBounds(p);
  if (!d) return !start && !end;
  if (start && d < toIsoDayKey(start)) return false;
  if (end && d > toIsoDayKey(end)) return false;
  return true;
}

function formatProjectScheduleLabel(p) {
  if (p.cycleType === "recurring") {
    const period = p.period || "monthly";
    const anchor = Math.max(1, Math.min(28, parseInt(p.anchorDay || "1", 10)));
    const { start, end } = getActiveCycleBounds(p);
    if (period === "weekly") return `每週循環（${start} ～ ${end}）`;
    if (period === "yearly") return `每年循環（${start} ～ ${end}）`;
    return `每月第${anchor}天循環（${start} ～ ${end}）`;
  }
  const s = (p.startDate || "").trim();
  const e = (p.endDate || "").trim();
  if (s && e) return `${s} ～ ${e}`;
  if (s) return `${s} 起`;
  if (e) return `至 ${e}`;
  return "單次 · 不限日期";
}

// ===== 持久化「復原剛刪除的帳戶」與「救回歷史明細中的遺失帳戶（如悠遊卡）」 =====
function findOrphanTxAccounts() {
  const existingNames = new Set((globalData?.assets?.accounts || []).map(a => String(a.name || "").trim()));
  const counts = new Map();
  const scan = (list) => (list || []).forEach(t => {
    [t?.account, t?.toAccount].forEach(n => {
      const name = String(n || "").trim();
      if (!name || existingNames.has(name) || (hiddenAccounts || []).includes(name)) return;
      counts.set(name, (counts.get(name) || 0) + 1);
    });
  });
  scan(personalTx);
  scan(sharedTx);
  return Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
}

async function recreateAccountFromHistory(name, forceCategory = "") {
  if (!name || !currentUser) return;
  if (!globalData?.assets) globalData = { assets: { months: [getCurrentRocMonthLabel()], accounts: [] }, salary: {} };
  if (!Array.isArray(globalData.assets.accounts)) globalData.assets.accounts = [];
  if (globalData.assets.accounts.some(a => a.name === name)) {
    window.showToast(`帳戶「${name}」已經存在於總覽中`);
    return;
  }
  const cat = forceCategory || (/悠遊卡|一卡通|icash|愛金卡/i.test(name) ? "電子票證" : (/卡$/.test(name) ? "信用卡" : (/LINE\s?PAY|街口|全支付|支付/i.test(name) ? "電子支付" : (/現金/.test(name) ? "現金" : "銀行"))));
  const cur = detectAccountCurrency(name);
  const len = (globalData.assets.months || []).length || 1;
  globalData.assets.accounts.push({ category: cat, name, currency: cur, values: Array(len).fill(0) });
  await saveOverviewCloud();
  renderAll();
  window.showToast(`已救回帳戶「${name}」（歸類為${cat}），原有記帳明細與餘額已自動重新連動！`);
}

function syncDeletedAccountBanner() {
  const banner = document.getElementById("undo-deleted-acc-banner");
  const txtEl = document.getElementById("txt-undo-deleted-acc");
  const undoBtn = document.getElementById("btn-undo-deleted-acc");
  if (!banner || !txtEl) return;

  if (lastDeletedAccountSnapshot && lastDeletedAccountSnapshot.account) {
    txtEl.textContent = `剛刪除了帳戶「${lastDeletedAccountSnapshot.account.name}」`;
    if (undoBtn) {
      undoBtn.textContent = "復原帳戶";
      undoBtn.dataset.mode = "snapshot";
    }
    banner.classList.remove("hidden");
    return;
  }

  // 若沒有剛刪除暫存，自動檢查明細裡是否有「已刪除但仍有記帳紀錄」的帳戶（例如悠遊卡）
  const orphans = findOrphanTxAccounts();
  if (orphans.length > 0) {
    const [orphanName, txCnt] = orphans[0];
    txtEl.textContent = `偵測到已移除帳戶「${orphanName}」（尚有 ${txCnt} 筆明細）`;
    if (undoBtn) {
      undoBtn.textContent = `救回「${orphanName}」`;
      undoBtn.dataset.mode = "orphan";
      undoBtn.dataset.orphanName = orphanName;
    }
    banner.classList.remove("hidden");
  } else {
    banner.classList.add("hidden");
  }
}

async function restoreLastDeletedAccount() {
  const undoBtn = document.getElementById("btn-undo-deleted-acc");
  if (undoBtn?.dataset.mode === "orphan" && undoBtn.dataset.orphanName) {
    await recreateAccountFromHistory(undoBtn.dataset.orphanName);
    return;
  }
  if (!lastDeletedAccountSnapshot || !lastDeletedAccountSnapshot.account) return;
  const { account, index } = lastDeletedAccountSnapshot;
  if (!Array.isArray(globalData?.assets?.accounts)) globalData.assets.accounts = [];
  const curList = globalData.assets.accounts;
  if (!curList.some(a => a.name === account.name)) {
    curList.splice(Math.min(index, curList.length), 0, JSON.parse(JSON.stringify(account)));
  }
  try {
    await saveOverviewCloud();
    setLastDeletedAccountSnapshot(null);
    syncDeletedAccountBanner();
    if (!document.getElementById("accounts-modal")?.classList.contains("hidden")) {
      buildAccountsEditor();
    }
    renderAll();
    window.showToast(`已復原帳戶「${account.name}」`);
  } catch (rErr) {
    window.showToast("復原失敗：" + ((rErr && rErr.message) || "請稍後再試"), true);
  }
}

document.getElementById("btn-undo-deleted-acc")?.addEventListener("click", restoreLastDeletedAccount);
document.getElementById("btn-dismiss-undo-acc")?.addEventListener("click", () => {
  setLastDeletedAccountSnapshot(null);
  document.getElementById("undo-deleted-acc-banner")?.classList.add("hidden");
});

function renderAll() {
  updateStarterBanner();
  syncDeletedAccountBanner();
  renderHomeCards();
  const mIdx = parseInt(selectMonth.value || "0", 10);
  const isShared = activeBookId !== "personal";
  const myEmail = (getEffectiveUser()?.email || "").toLowerCase();

  const bar = document.getElementById("shared-balance-bar");
  if (isShared) {
    bar.classList.remove("hidden");
    const mLabel = selectMonth?.options?.[mIdx]?.text || "";
    const curYm = monthLabelToYmPrefix(mLabel);
    const monthShared = (sharedTx || []).filter(tx => !curYm || normalizeIsoDate(tx.date || "").startsWith(curYm));
    const settle = computeSharedBookSettlement(monthShared, myEmail, forexRates);
    document.getElementById("txt-shared-settlement").textContent = settle.summaryText;
  } else {
    bar.classList.add("hidden");
  }

  const sourceList = isShared ? sharedTx : personalTx;
  const projCard = document.getElementById("project-budget-card");
  const projBox = document.getElementById("project-budget-list");
  const projCnt = document.getElementById("txt-project-count");
  if (projCard && projBox) {
    if (!projects.length) {
      projCard.classList.add("hidden");
      projBox.innerHTML = "";
      window.__projectStats = [];
    } else {
      ensureProjectWindowMonthsLoaded();
      projCard.classList.remove("hidden");
      if (projCnt) projCnt.textContent = `(${projects.length})`;
      syncProjectCollapseUI();
      projBox.innerHTML = "";
      let warnN = 0; const pStats = [];
      projects.forEach(p => {
        const spent = sourceList
          .filter(t => t.project === p.name && (t.type === "支出" || t.type === "退款") && !isTransferOrAdvance(t) && isTxInProjectWindow(t.date, p))
          .reduce((s, t) => {
            const netTwd = txToTwdLocked(t, forexRates);
            return s + (t.type === "退款" ? -netTwd : netTwd);
          }, 0);
        const budget = Number(p.budget || 0);
        const pct = budget > 0 ? Math.min(100, Math.round((spent / budget) * 100)) : 0;
        const schedText = formatProjectScheduleLabel(p);
        const over = budget > 0 && spent > budget;
        if (budget > 0 && pct >= 80) warnN++;
        const remain = Math.round(budget - spent);
        const div = document.createElement("div");
        div.className = "py-2.5 border-b text-xs space-y-1.5";
        div.innerHTML = `
          <div class="flex justify-between items-baseline gap-2">
            <span class="truncate text-sm font-bold">${window.esc(p.name)}</span>
            <span class="shrink-0 font-bold ${over ? "text-rose-400" : ""}">${budget > 0 ? (over ? "超支 $" + Math.abs(remain).toLocaleString() : "剩 $" + remain.toLocaleString()) : "$" + Math.round(spent).toLocaleString()}</span>
          </div>
          <div class="w-full h-1.5 rounded-full bg-slate-700/40 overflow-hidden"><div class="h-full ${pct > 90 ? "bg-rose-500" : "bg-cyan-500"}" style="width:${pct}%"></div></div>
          <div class="flex justify-between text-[11px] text-slate-400"><span class="truncate">${window.esc(schedText)}</span><span class="shrink-0">${budget > 0 ? "$" + Math.round(spent).toLocaleString() + " / $" + Math.round(budget).toLocaleString() : "未設預算"}</span></div>`;
        projBox.appendChild(div);
        pStats.push({ name: p.name, spent, budget });
      });
      window.__projectStats = pStats;
      const warnEl = document.getElementById("txt-project-warn");
      if (warnEl) warnEl.textContent = warnN ? `${warnN} 個接近上限` : "";
      const topP = pStats.filter(x => x.budget > 0).sort((a, b) => (b.spent / b.budget) - (a.spent / a.budget))[0];
      const pMain = document.getElementById("txt-project-main");
      const pBar = document.getElementById("bar-project");
      const rawPct = topP ? Math.round((topP.spent / topP.budget) * 100) : 0;
      if (pMain) {
        if (!topP) pMain.textContent = "未設預算";
        else if (rawPct > 100) pMain.textContent = `超支 ${rawPct - 100}%`;
        else pMain.textContent = `已用 ${rawPct}%`;
      }
      if (pBar) {
        const pc = Math.min(100, Math.max(0, rawPct));
        pBar.style.width = pc + "%";
        pBar.classList.toggle("is-warn", rawPct >= 100);
        pBar.classList.toggle("is-mid", rawPct >= 80 && rawPct < 100);
      }
    }
  }

  const s = globalData?.salary || {};
  renderSalaryCard(mIdx);

  const allAccs = (globalData?.assets?.accounts || []).filter(a => !hiddenAccounts.includes(a.name));
  const petAcc = findPetFundAccount(allAccs);
  const mortAcc = findMortgageAccount(allAccs);
  document.getElementById("txt-pet-fund-title").textContent = petAcc ? petAcc.name : "寵物／專用基金";
  document.getElementById("txt-pet-fund-acc").textContent = petAcc ? petAcc.name : "尚未建立專用基金帳戶";
  document.getElementById("txt-mortgage-acc").textContent = mortAcc ? mortAcc.name : "尚未建立房貸專戶";
  document.getElementById("txt-luna-balance").textContent = "NT$ " + Math.round(Number(petAcc?.values?.[mIdx] || 0)).toLocaleString();
  document.getElementById("txt-mortgage-balance").textContent = "NT$ " + Math.round(Number(mortAcc?.values?.[mIdx] || 0)).toLocaleString();
  const prevIdx = mIdx > 0 ? mIdx - 1 : -1;
  const petPrev = prevIdx >= 0 ? Math.round(Number(petAcc?.values?.[prevIdx] || 0)) : 0;
  const petDep = Number(s.luna?.[mIdx] ?? 0);
  document.getElementById("in-pet-deposit").value = petDep;
  document.getElementById("in-pet-balance").value = Math.round(Number(petAcc?.values?.[mIdx] || 0));
  const petHintEl = document.getElementById("txt-pet-prev-hint");
  if (petHintEl) {
    petHintEl.textContent = prevIdx >= 0
      ? `上月結餘 NT$ ${petPrev.toLocaleString()} ＋ 本月存入 NT$ ${Math.round(petDep).toLocaleString()} ＝ NT$ ${(petPrev + Math.round(petDep)).toLocaleString()}`
      : `目前為首月紀錄，可直接輸入本月結餘`;
  }

  const mortPrev = prevIdx >= 0 ? Math.round(Number(mortAcc?.values?.[prevIdx] || 0)) : 0;
  const mortPay = Number(s.mortgage?.[mIdx] ?? 0);
  document.getElementById("in-mortgage-payment").value = mortPay;
  document.getElementById("in-mortgage-balance").value = Math.round(Number(mortAcc?.values?.[mIdx] || 0));
  const mortHintEl = document.getElementById("txt-mort-prev-hint");
  if (mortHintEl) {
    mortHintEl.textContent = prevIdx >= 0
      ? `上月結餘 NT$ ${mortPrev.toLocaleString()} ＋ 本月應繳 NT$ ${Math.round(mortPay).toLocaleString()} ＝ NT$ ${(mortPrev + Math.round(mortPay)).toLocaleString()}`
      : `目前為首月紀錄，可直接輸入專戶結餘`;
  }

  const petDelBtn = document.getElementById("btn-del-pet-fund");
  if (petDelBtn) {
    petDelBtn.classList.toggle("hidden", !petAcc);
    petDelBtn.dataset.accName = petAcc ? petAcc.name : "";
  }
  const mortDelBtn = document.getElementById("btn-del-mortgage-fund");
  if (mortDelBtn) {
    mortDelBtn.classList.toggle("hidden", !mortAcc);
    mortDelBtn.dataset.accName = mortAcc ? mortAcc.name : "";
  }

  renderCustomFunds();
  renderLoansList();

  refreshIcons();
  notifyRender();
  try { window.dispatchEvent(new CustomEvent("fin:rendered")); } catch (e) {}
}

const newAnchorSel = document.getElementById("new-project-anchor-day");
if (newAnchorSel) newAnchorSel.innerHTML = buildAnchorDayOptionsHtml(1, false);

function syncNewProjectCycleUI() {
  const cType = document.getElementById("new-project-cycle-type")?.value || "recurring";
  const period = document.getElementById("new-project-period")?.value || "monthly";
  const isRec = cType === "recurring";
  document.getElementById("new-proj-recurring-wrap")?.classList.toggle("hidden", !isRec);
  document.getElementById("new-proj-anchor-wrap")?.classList.toggle("hidden", !isRec || period !== "monthly");
  document.getElementById("new-proj-range-wrap")?.classList.toggle("hidden", isRec);
}
document.getElementById("new-project-cycle-type")?.addEventListener("change", syncNewProjectCycleUI);
document.getElementById("new-project-period")?.addEventListener("change", syncNewProjectCycleUI);
syncNewProjectCycleUI();

document.getElementById("btn-open-manage").addEventListener("click", () => {
  renderManageModal();
  document.getElementById("manage-modal").classList.remove("hidden");
  if (window.lucide) lucide.createIcons();
});

function renderManageModal() {
  const mSel = document.getElementById("manage-main-cat-select");
  const prevMain = mSel.value;
  const mains = Object.keys(categories);
  mSel.innerHTML = mains.map(m => `<option value="${window.esc(m)}">${window.esc(m)}</option>`).join("");
  if (prevMain && mains.includes(prevMain)) mSel.value = prevMain;

  const renderSubs = () => {
    const chips = document.getElementById("sub-cat-chips");
    const subs = categories[mSel.value] || [];
    if (!subs.includes(selectedSubCatInManage)) {
      selectedSubCatInManage = subs[0] || "";
    }
    chips.innerHTML = subs.map(s => {
      const active = s === selectedSubCatInManage;
      return `<span class="px-2 py-1 rounded-lg flex items-center gap-1 cursor-pointer ${active ? "btn-primary font-bold" : "bg-slate-800"}" data-pick-sub="${window.esc(s)}"><span>${window.esc(s)}</span><button type="button" data-sub="${window.esc(s)}" class="del-sub text-rose-400 font-bold">×</button></span>`;
    }).join("");
    chips.querySelectorAll("[data-pick-sub]").forEach(el => {
      el.addEventListener("click", (ev) => {
        if (ev.target.closest(".del-sub")) return;
        selectedSubCatInManage = el.dataset.pickSub || "";
        renderSubs();
        window.__catIconUI?.refresh?.(mSel.value, selectedSubCatInManage);
      });
    });
    chips.querySelectorAll(".del-sub").forEach(btn => {
      btn.addEventListener("click", async (ev) => {
        ev.stopPropagation();
        categories[mSel.value] = categories[mSel.value].filter(x => x !== btn.dataset.sub);
        if (selectedSubCatInManage === btn.dataset.sub) selectedSubCatInManage = (categories[mSel.value]?.[0]) || "";
        await savePreferences();
        renderSubs();
        window.__catIconUI?.refresh?.(mSel.value, selectedSubCatInManage);
      });
    });
    window.__catIconUI?.refresh?.(mSel.value, selectedSubCatInManage);
  };
  mSel.onchange = () => {
    selectedSubCatInManage = (categories[mSel.value]?.[0]) || "";
    renderSubs();
  };
  renderSubs();

  const pList = document.getElementById("manage-project-list");
  pList.innerHTML = projects.map((p, idx) => {
    const isRec = p.cycleType === "recurring";
    const period = p.period || "monthly";
    const anchor = Math.max(1, Math.min(28, parseInt(p.anchorDay || "1", 10)));
    return `
      <div class="p-2.5 rounded-xl bg-slate-900/40 border space-y-2 min-w-0">
        <div class="flex justify-between items-start gap-2">
          <div class="min-w-0">
            <div class="font-bold text-sm">${window.esc(p.name)} <span class="text-cyan-400">· 預算 $${Number(p.budget || 0).toLocaleString()}</span></div>
            <div class="text-[11px] text-slate-400 mt-0.5">${window.esc(formatProjectScheduleLabel(p))}</div>
          </div>
          <button data-pidx="${idx}" class="del-proj text-rose-400 font-bold shrink-0 px-1.5 py-0.5">刪除</button>
        </div>
        <div class="grid grid-cols-2 gap-1.5 min-w-0">
          <select data-pidx="${idx}" data-pf="cycleType" class="proj-edit-ctrl w-full min-w-0 p-1.5 text-xs">
            <option value="recurring" ${isRec ? "selected" : ""}>重複循環</option>
            <option value="range" ${!isRec ? "selected" : ""}>單次區間 / 不限</option>
          </select>
          ${isRec ? `
            <select data-pidx="${idx}" data-pf="period" class="proj-edit-ctrl w-full min-w-0 p-1.5 text-xs">
              <option value="monthly" ${period === "monthly" ? "selected" : ""}>每月循環</option>
              <option value="weekly" ${period === "weekly" ? "selected" : ""}>每週循環</option>
              <option value="yearly" ${period === "yearly" ? "selected" : ""}>每年循環</option>
            </select>
          ` : `<div></div>`}
        </div>
        ${isRec ? (period === "monthly" ? `
          <div>
            <select data-pidx="${idx}" data-pf="anchorDay" class="proj-edit-ctrl w-full min-w-0 p-1.5 text-xs">
              ${buildAnchorDayOptionsHtml(anchor, true)}
            </select>
          </div>
        ` : "") : `
          <div class="grid grid-cols-2 gap-2 min-w-0">
            <div class="proj-date-cell">
              <span class="text-[10px] text-slate-400 block mb-0.5">開始日期</span>
              <input type="date" data-pidx="${idx}" data-pf="startDate" value="${window.esc(p.startDate || "")}" class="proj-edit-ctrl">
            </div>
            <div class="proj-date-cell">
              <span class="text-[10px] text-slate-400 block mb-0.5">結束日期</span>
              <input type="date" data-pidx="${idx}" data-pf="endDate" value="${window.esc(p.endDate || "")}" class="proj-edit-ctrl">
            </div>
          </div>
        `}
      </div>`;
  }).join("") || `<div class="text-slate-400">尚無專案</div>`;

  pList.querySelectorAll(".proj-edit-ctrl").forEach(ctrl => {
    ctrl.addEventListener("change", async () => {
      const idx = parseInt(ctrl.dataset.pidx, 10);
      const field = ctrl.dataset.pf;
      const proj = projects[idx];
      if (!proj) return;
      if (field === "anchorDay") proj.anchorDay = parseInt(ctrl.value, 10) || 1;
      else proj[field] = ctrl.value || "";
      if (field === "cycleType" && proj.cycleType === "recurring") {
        if (!proj.period) proj.period = "monthly";
        if (!proj.anchorDay) proj.anchorDay = 1;
      }
      await savePreferences();
      renderManageModal();
      renderAll();
      window.showToast("已更新專案週期設定");
    });
  });

  pList.querySelectorAll(".del-proj").forEach(b => {
    b.addEventListener("click", async () => { projects.splice(parseInt(b.dataset.pidx, 10), 1); await savePreferences(); renderManageModal(); renderAll(); });
  });

  const invSel = document.getElementById("invite-book-select");
  invSel.innerHTML = sharedBooks.map(b => `<option value="${window.esc(b.id)}">${window.esc(b.title)}</option>`).join("");
  document.getElementById("my-shared-books-list").innerHTML = sharedBooks.map(b => {
    const mine = !!currentUser && b.ownerUid === currentUser.uid;
    return `<div class="flex items-center justify-between gap-2 py-0.5"><div class="min-w-0 truncate">• <b>${window.esc(b.title)}</b>（受邀信箱：${window.esc((b.invitedEmails || []).join(", ") || "無")}）</div><button type="button" data-bid="${window.esc(b.id)}" class="del-shared-book shrink-0 text-rose-400 font-bold px-2 py-1">${mine ? "刪除" : "退出"}</button></div>`;
  }).join("") || `<div>尚未建立共同帳本</div>`;

  const geminiInp = document.getElementById("cfg-gemini-api-key");
  if (geminiInp) {
    try { geminiInp.value = localStorage.getItem(GEMINI_KEY_STORAGE) || ""; } catch (e) {}
  }
  document.getElementById("cfg-gas-url").value = userProfile.gasUrl || "";
  document.getElementById("cfg-shortcut-token").value = userProfile.shortcutToken || "";
  document.getElementById("cfg-uid-display").textContent = `UID: ${currentUser?.uid || ""}`;
}

document.getElementById("btn-add-main-cat").addEventListener("click", async () => {
  const name = document.getElementById("new-main-cat").value.trim();
  if (!name) return;
  if (!categories[name]) categories[name] = ["一般"];
  document.getElementById("new-main-cat").value = "";
  await savePreferences();
  renderManageModal();
  document.getElementById("manage-main-cat-select").value = name;
  selectedSubCatInManage = (categories[name]?.[0]) || "";
  renderManageModal();
  window.__catIconUI?.refresh?.(name, selectedSubCatInManage);
  notifyRender();
  window.showToast(`已新增主類別「${name}」`);
});
document.getElementById("btn-add-sub-cat").addEventListener("click", async () => {
  const main = document.getElementById("manage-main-cat-select").value;
  const sub = document.getElementById("new-sub-cat").value.trim();
  if (!main || !sub) return;
  if (!categories[main]) categories[main] = [];
  if (!categories[main].includes(sub)) categories[main].push(sub);
  selectedSubCatInManage = sub;
  document.getElementById("new-sub-cat").value = "";
  await savePreferences();
  renderManageModal();
  notifyRender();
  window.showToast(`已新增子類別「${sub}」`);
});
document.getElementById("btn-del-main-cat").addEventListener("click", async () => {
  const main = document.getElementById("manage-main-cat-select").value;
  if (!main || !confirm(`確定刪除主類別「${main}」？`)) return;
  delete categories[main];
  selectedSubCatInManage = "";
  await savePreferences();
  renderManageModal();
  notifyRender();
});
document.getElementById("btn-add-project").addEventListener("click", async () => {
  const name = document.getElementById("new-project-name").value.trim();
  const budget = parseFloat(document.getElementById("new-project-budget").value) || 0;
  const cycleType = document.getElementById("new-project-cycle-type").value || "recurring";
  const period = document.getElementById("new-project-period").value || "monthly";
  const anchorDay = parseInt(document.getElementById("new-project-anchor-day").value || "1", 10);
  const startDate = document.getElementById("new-project-start").value || "";
  const endDate = document.getElementById("new-project-end").value || "";
  if (!name) return;
  if (cycleType === "range" && startDate && endDate && startDate > endDate) {
    return window.showToast("開始日期不能晚於結束日期", true);
  }
  projects.push(
    cycleType === "recurring"
      ? { name, budget, cycleType: "recurring", period, anchorDay }
      : { name, budget, cycleType: "range", startDate, endDate }
  );
  document.getElementById("new-project-name").value = "";
  document.getElementById("new-project-budget").value = "";
  document.getElementById("new-project-start").value = "";
  document.getElementById("new-project-end").value = "";
  await savePreferences(); renderManageModal(); renderAll(); window.showToast("已新增專案");
});
document.getElementById("btn-create-book").addEventListener("click", async () => {
  const title = document.getElementById("new-book-title").value.trim();
  if (!title || !currentUser) return;
  const bookDoc = { title, ownerUid: currentUser.uid, ownerEmail: currentUser.email, members: [currentUser.uid], invitedEmails: [], createdAt: new Date().toISOString() };
  const ref = await addDoc(collection(db, "sharedBooks"), bookDoc);
  sharedBooks.push({ id: ref.id, ...bookDoc });
  document.getElementById("new-book-title").value = "";
  populateBookDropdown(); renderManageModal(); window.showToast("已建立共同帳本");
});
document.getElementById("my-shared-books-list").addEventListener("click", async (e) => {
  const btn = e.target.closest(".del-shared-book"); if (!btn || !currentUser) return;
  const id = btn.dataset.bid;
  const b = sharedBooks.find(x => x.id === id); if (!b) return;
  const isOwner = b.ownerUid === currentUser.uid;
  const msg = isOwner
    ? `確定刪除共同帳本「${b.title}」？\n帳本內所有記帳紀錄會一併刪除，所有成員都無法再看到，且無法復原。`
    : `確定退出共同帳本「${b.title}」？\n退出後你將看不到此帳本；帳本與其他成員的資料不受影響。`;
  if (!confirm(msg)) return;
  btn.disabled = true;
  try {
    if (isOwner) {
      const snap = await getDocs(collection(db, "sharedBooks", id, "transactions"));
      sparkQuota.recordRead(Math.max(1, snap.docs.length));
      let batch = writeBatch(db), n = 0;
      for (const d of snap.docs) {
        batch.delete(d.ref); n++;
        if (n % 400 === 0) { await batch.commit(); sparkQuota.recordDelete(400); batch = writeBatch(db); }
      }
      if (n % 400 !== 0) { await batch.commit(); sparkQuota.recordDelete(n % 400); }
      await deleteDoc(doc(db, "sharedBooks", id));
      sparkQuota.recordDelete(1);
    } else {
      const members = (b.members || []).filter(u => u !== currentUser.uid);
      const myMail = (currentUser.email || "").toLowerCase();
      const invited = (b.invitedEmails || []).filter(m => String(m).toLowerCase() !== myMail);
      await setDoc(doc(db, "sharedBooks", id), { members, invitedEmails: invited }, { merge: true });
      sparkQuota.recordWrite(1);
    }
    sharedBooks = sharedBooks.filter(x => x.id !== id);
    sharedTxByBook.delete(id);
    loadedSharedMonths.delete(id);
    allSharedFetched.delete(id);
    if (activeBookId === id) { activeBookId = "personal"; sharedTx = []; }
    populateBookDropdown();
    renderManageModal();
    await ensureCurrentSelectedMonthLoaded(false);
    renderAll();
    window.showToast(isOwner ? "已刪除共同帳本" : "已退出共同帳本");
  } catch (err) {
    btn.disabled = false;
    window.showToast((isOwner ? "刪除" : "退出") + "失敗：" + (err && err.message ? err.message : "沒有權限"), true);
  }
});

document.getElementById("btn-invite-member").addEventListener("click", async () => {
  const bookId = document.getElementById("invite-book-select").value;
  const email = document.getElementById("invite-member-email").value.trim().toLowerCase();
  if (!bookId || !email) return;
  const b = sharedBooks.find(x => x.id === bookId);
  if (!b) return;
  const list = Array.isArray(b.invitedEmails) ? b.invitedEmails : [];
  if (!list.includes(email)) list.push(email);
  b.invitedEmails = list;
  await setDoc(doc(db, "sharedBooks", bookId), { invitedEmails: arrayUnion(email) }, { merge: true });
  sparkQuota.recordWrite(1);
  document.getElementById("invite-member-email").value = "";
  renderManageModal(); window.showToast("已發送邀請");
});
document.getElementById("btn-gen-token").addEventListener("click", () => {
  document.getElementById("cfg-shortcut-token").value = generateSecureToken();
});
document.getElementById("btn-save-profile-cfg").addEventListener("click", async () => {
  const gKey = (document.getElementById("cfg-gemini-api-key")?.value || "").trim();
  try {
    if (gKey) localStorage.setItem(GEMINI_KEY_STORAGE, gKey);
    else localStorage.removeItem(GEMINI_KEY_STORAGE);
  } catch (e) {}
  userProfile.gasUrl = document.getElementById("cfg-gas-url").value.trim();
  userProfile.shortcutToken = document.getElementById("cfg-shortcut-token").value.trim();
  await setDoc(doc(db, "users", currentUser.uid, "profile", "info"), {
    email: currentUser.email, gasUrl: userProfile.gasUrl, shortcutToken: userProfile.shortcutToken, updatedAt: new Date().toISOString()
  }, { merge: true });
  syncGasVisibilityUI();
  renderManageModal(); window.showToast("已儲存設定（Gemini API Key 僅存於本機）");
});

document.getElementById("btn-sync-sheet").addEventListener("click", async () => {
  const gasUrl = userProfile.gasUrl || "";
  if (!isValidGasUrl(gasUrl)) {
    return window.showToast("尚未設定有效的個人 GAS 網址（免用 Sheet 同步者可忽略）", true);
  }
  window.showToast("正在同步至 Google Sheet...");
  try {
    await fetchAllTransactionsForActiveBook(false);
    const idTok = await currentUser.getIdToken();
    const res = await fetch(gasUrl, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ action: "syncLedger", idToken: idTok, personalTransactions: personalTx, sharedTransactions: sharedTx })
    });
    const json = await res.json();
    if (json.status === "success") window.showToast("已同步至 Google Sheet");
    else window.showToast("同步失敗：" + json.message, true);
  } catch (e) { window.showToast("同步連線失敗", true); }
});

document.getElementById("new-acc-name")?.addEventListener("input", (e) => {
  const curSel = document.getElementById("new-acc-cur");
  if (curSel && !curSel.dataset.touched) {
    curSel.value = detectAccountCurrency(e.target.value);
  }
});
document.getElementById("new-acc-cur")?.addEventListener("change", (e) => {
  e.target.dataset.touched = "1";
});

document.getElementById("btn-add-account-modal").addEventListener("click", () => {
  const curSel = document.getElementById("new-acc-cur");
  if (curSel) { curSel.value = "TWD"; delete curSel.dataset.touched; }
  refreshNewAccCardBox();
  document.getElementById("add-account-modal").classList.remove("hidden");
});
document.getElementById("btn-confirm-add-account").addEventListener("click", async () => {
  const cat = document.getElementById("new-acc-cat").value;
  const nameInp = document.getElementById("new-acc-name");
  const name = nameInp.value.trim();
  const cur = document.getElementById("new-acc-cur")?.value || detectAccountCurrency(name);
  const rawVal = parseFloat(document.getElementById("new-acc-val").value);
  const val = isNaN(rawVal) ? 0 : rawVal;
  if (!name) {
    nameInp.focus();
    return window.showToast("請輸入帳戶名稱", true);
  }
  if (!currentUser) {
    return window.showToast("目前處於離線或未登入狀態，請連網登入後再新增帳戶", true);
  }
  if (!globalData?.assets) {
    globalData = { assets: { months: [getCurrentRocMonthLabel()], accounts: [] }, salary: {} };
  }
  if (!Array.isArray(globalData.assets.accounts)) {
    globalData.assets.accounts = [];
  }
  const normName = name.toLowerCase();
  if (globalData.assets.accounts.some(a => String(a.name || "").trim().toLowerCase() === normName)) {
    nameInp.focus();
    return window.showToast(`已有同名帳戶「${name}」，請換一個名稱`, true);
  }
  let cardCfg = null;
  if (cat === "信用卡") {
    const cd = parseInt(document.getElementById("new-acc-closing").value, 10);
    const dd = parseInt(document.getElementById("new-acc-due").value, 10);
    const okDay = (n) => Number.isInteger(n) && n >= 1 && n <= 31;
    if (document.getElementById("new-acc-closing").value !== "" && !okDay(cd)) return window.showToast("帳單截止日請填 1–31", true);
    if (document.getElementById("new-acc-due").value !== "" && !okDay(dd)) return window.showToast("繳款日請填 1–31", true);
    cardCfg = {
      closingDay: okDay(cd) ? cd : null,
      dueDay: okDay(dd) ? dd : null,
      payAccount: document.getElementById("new-acc-payacc").value || "",
      remindDays: Array.from(document.querySelectorAll(".new-acc-remind:checked")).map(x => parseInt(x.value, 10))
    };
  }
  const btn = document.getElementById("btn-confirm-add-account");
  btn.disabled = true;
  try {
    const len = (globalData.assets.months || []).length || 1;
    const vals = Array(len).fill(0); vals[len - 1] = val;
    globalData.assets.accounts.push({
      category: cat, name, currency: cur, values: vals,
      ...(cardCfg ? { closingDay: cardCfg.closingDay, dueDay: cardCfg.dueDay, card: cardCfg } : {})
    });
    const saved = await saveOverviewCloud();
    if (saved === false) {
      globalData.assets.accounts.pop();
      renderAll();
      return;
    }
    document.getElementById("add-account-modal").classList.add("hidden");
    nameInp.value = "";
    document.getElementById("new-acc-val").value = "0";
    document.getElementById("new-acc-closing").value = "";
    document.getElementById("new-acc-due").value = "";
    renderAll();
    window.showToast(`已新增${cat}帳戶「${name}」（${cur}）`);
  } catch (err) {
    window.showToast("新增帳戶失敗：" + ((err && err.message) || "請檢查網路或權限"), true);
  } finally {
    btn.disabled = false;
  }
});

function refreshNewAccCardBox() {
  const isCard = document.getElementById("new-acc-cat")?.value === "信用卡";
  document.getElementById("new-acc-card-box")?.classList.toggle("hidden", !isCard);
  if (!isCard) return;
  const pay = document.getElementById("new-acc-payacc");
  const banks = (globalData?.assets?.accounts || []).filter(a => a.category === "銀行" || a.category === "現金");
  pay.innerHTML = banks.length
    ? banks.map(b => `<option value="${esc(b.name)}">${esc(b.name)}</option>`).join("")
    : `<option value="">（尚無銀行帳戶，可稍後在卡費補水設定）</option>`;
}
document.getElementById("new-acc-cat")?.addEventListener("change", refreshNewAccCardBox);

function openAddAccount(cat) {
  const sel = document.getElementById("new-acc-cat");
  if (sel && cat) sel.value = cat;
  const curSel = document.getElementById("new-acc-cur");
  if (curSel) { curSel.value = "TWD"; delete curSel.dataset.touched; }
  refreshNewAccCardBox();
  document.getElementById("add-account-modal").classList.remove("hidden");
  setTimeout(() => document.getElementById("new-acc-name")?.focus(), 50);
}
document.getElementById("btn-add-card-account")?.addEventListener("click", () => openAddAccount("信用卡"));
document.getElementById("btn-add-fund-account")?.addEventListener("click", () => openAddAccount("專戶"));

async function deleteAccountByName(name) {
  if (!name) return false;
  if (!currentUser) {
    window.showToast("目前處於離線或未登入狀態，無法刪除雲端帳戶", true);
    return false;
  }
  if (!Array.isArray(globalData?.assets?.accounts)) {
    window.showToast("找不到可刪除的帳戶資料", true);
    return false;
  }
  const list = globalData.assets.accounts;
  const idx = list.findIndex(a => a.name === name);
  if (idx < 0) {
    window.showToast(`找不到帳戶「${name}」，可能已被移除`, true);
    return false;
  }
  const used = [...(personalTx || []), ...(sharedTx || [])].filter(t => t.account === name || t.toAccount === name).length;
  const msg = `確定刪除帳戶「${name}」？` + (used ? `\n已有 ${used} 筆記帳使用此帳戶，記帳紀錄會保留，但餘額不再計入此帳戶。` : "");
  if (!confirm(msg)) return false;
  const removed = JSON.parse(JSON.stringify(list[idx]));
  list.splice(idx, 1);
  setLastDeletedAccountSnapshot({ account: removed, index: idx });
  try {
    const saved = await saveOverviewCloud();
    if (saved === false) {
      list.splice(Math.min(idx, list.length), 0, removed);
      setLastDeletedAccountSnapshot(null);
      renderAll();
      return false;
    }
    renderAll();
    window.showToast(`已刪除帳戶「${name}」`, false, () => restoreLastDeletedAccount());
    return true;
  } catch (err) {
    list.splice(Math.min(idx, list.length), 0, removed);
    setLastDeletedAccountSnapshot(null);
    renderAll();
    window.showToast("刪除帳戶失敗：" + ((err && err.message) || "請檢查網路或權限"), true);
    return false;
  }
}

document.getElementById("btn-del-pet-fund")?.addEventListener("click", async (e) => {
  const n = e.currentTarget.dataset.accName;
  if (n) await deleteAccountByName(n);
});
document.getElementById("btn-del-mortgage-fund")?.addEventListener("click", async (e) => {
  const n = e.currentTarget.dataset.accName;
  if (n) await deleteAccountByName(n);
});


async function renameAccountAndCascade(oldName, rawNewName) {
  const oName = String(oldName || "").trim();
  const nName = String(rawNewName || "").trim();
  if (!oName || !nName || oName === nName) return false;
  if (!currentUser) {
    window.showToast("請先連網登入後再執行帳戶改名", true);
    return false;
  }
  const accs = globalData?.assets?.accounts || [];
  const targetAcc = accs.find(a => a.name === oName);
  if (!targetAcc) {
    window.showToast(`找不到帳戶「${oName}」`, true);
    return false;
  }
  if (accs.some(a => a !== targetAcc && String(a.name || "").trim().toLowerCase() === nName.toLowerCase())) {
    window.showToast(`已有同名帳戶「${nName}」，若要整併兩個帳戶請點「合併帳戶」`, true);
    return false;
  }

  window.showToast(`正在將「${oName}」改名為「${nName}」並同步明細...`);
  try {
    const uid = currentUser.uid;

    // 1. 讀取並更新雲端全部個人交易明細（優先複用快取節省 Spark 讀取額度）
    await fetchAllPersonalTransactions(false);
    const pUpdates = [];
    (personalTx || []).forEach(t => {
      const patch = {};
      if (t.account === oName) patch.account = nName;
      if (t.toAccount === oName) patch.toAccount = nName;
      if (Object.keys(patch).length) pUpdates.push({ ref: doc(db, "users", uid, "transactions", t.id), tx: t, patch });
    });
    for (let i = 0; i < pUpdates.length; i += 400) {
      const chunk = pUpdates.slice(i, i + 400);
      const batch = writeBatch(db);
      chunk.forEach(u => batch.update(u.ref, u.patch));
      await batch.commit();
      sparkQuota.recordWrite(chunk.length);
    }
    pUpdates.forEach(u => Object.assign(u.tx, u.patch));

    // 2. 更新所有共同帳本的交易明細（僅更新本人付款之紀錄，絕不誤改伴侶帳戶）
    let sharedUpdatedCount = 0;
    const myMailLower = String(currentUser?.email || "").toLowerCase();
    for (const sb of (sharedBooks || [])) {
      try {
        let sRows = sharedTxByBook.get(sb.id);
        if (!allSharedFetched.has(sb.id) || !sRows) {
          const sSnap = await getDocs(collection(db, "sharedBooks", sb.id, "transactions"));
          sparkQuota.recordRead(Math.max(1, sSnap.docs.length));
          sRows = sSnap.docs.map(d => ({ id: d.id, ...d.data(), _book: sb.id }));
          sharedTxByBook.set(sb.id, sRows);
          allSharedFetched.add(sb.id);
        }
        const sUpdates = [];
        sRows.forEach(t => {
          const payer = String(t.payerEmail || "").toLowerCase();
          if (payer && myMailLower && payer !== myMailLower) return;
          const patch = {};
          if (t.account === oName) patch.account = nName;
          if (t.toAccount === oName) patch.toAccount = nName;
          if (Object.keys(patch).length) sUpdates.push({ ref: doc(db, "sharedBooks", sb.id, "transactions", t.id), tx: t, patch });
        });
        for (let i = 0; i < sUpdates.length; i += 400) {
          const chunk = sUpdates.slice(i, i + 400);
          const batch = writeBatch(db);
          chunk.forEach(u => batch.update(u.ref, u.patch));
          await batch.commit();
          sparkQuota.recordWrite(chunk.length);
        }
        sharedUpdatedCount += sUpdates.length;
        sUpdates.forEach(u => Object.assign(u.tx, u.patch));
        if (sb.id === activeBookId) syncActiveSharedTxAlias();
      } catch (sbErr) {}
    }

    // 3. 更新帳戶本身名稱、信用卡扣款戶連結、貸款連結、持股歸屬
    targetAcc.name = nName;
    accs.forEach(a => {
      if (a.card && a.card.payAccount === oName) a.card.payAccount = nName;
    });
    (loans || []).forEach(ln => {
      if (ln.account === oName) ln.account = nName;
    });
    Object.values(portfolioByMonth || {}).forEach(list => {
      if (Array.isArray(list)) list.forEach(stk => { if (stk.account === oName) stk.account = nName; });
    });
    if (Array.isArray(hiddenAccounts)) {
      hiddenAccounts = hiddenAccounts.map(x => (x === oName ? nName : x));
    }
    (presetCombos || []).forEach(p => {
      if (p.account === oName) p.account = nName;
    });

    // 4. 更新本機配對設定與類別記憶帳戶
    try {
      const cbMap = JSON.parse(localStorage.getItem("financeCardBankMapV1") || "{}");
      let changedCb = false;
      if (cbMap[oName] !== undefined) { cbMap[nName] = cbMap[oName]; delete cbMap[oName]; changedCb = true; }
      Object.keys(cbMap).forEach(k => { if (cbMap[k] === oName) { cbMap[k] = nName; changedCb = true; } });
      if (changedCb) localStorage.setItem("financeCardBankMapV1", JSON.stringify(cbMap));
    } catch (e) {}
    try {
      const exArr = JSON.parse(localStorage.getItem("financeCardGapExcludedV1") || "[]");
      if (Array.isArray(exArr) && exArr.includes(oName)) {
        localStorage.setItem("financeCardGapExcludedV1", JSON.stringify(exArr.map(x => (x === oName ? nName : x))));
      }
    } catch (e) {}
    try {
      const lca = JSON.parse(localStorage.getItem("mozeLastCatAccV1") || "{}");
      let changedLca = false;
      Object.keys(lca).forEach(k => {
        if (lca[k] === oName) { lca[k] = nName; changedLca = true; }
        else if (lca[k] && typeof lca[k] === "object" && lca[k].account === oName) {
          lca[k].account = nName; changedLca = true;
        }
      });
      if (changedLca) localStorage.setItem("mozeLastCatAccV1", JSON.stringify(lca));
    } catch (e) {}

    await savePreferences();
    await saveOverviewCloud();
    renderAll();
    const totalUpdated = pUpdates.length + sharedUpdatedCount;
    window.showToast(`已將「${oName}」改名為「${nName}」（同步更新 ${totalUpdated} 筆明細）`);
    return true;
  } catch (err) {
    window.showToast("改名失敗：" + ((err && err.message) || "請檢查網路後再試"), true);
    return false;
  }
}

function syncEditorInputsToMemory() {
  const mIdx = parseInt(selectMonth.value || "0", 10);
  document.querySelectorAll("#modal-accounts-inputs .acc-edit-inp").forEach(inp => {
    const acc = (globalData.assets.accounts || []).find(a => a.name === inp.dataset.acc);
    if (acc && inp.value !== "") acc.values[mIdx] = parseFloat(inp.value) || 0;
  });
  document.querySelectorAll("#modal-accounts-inputs .acc-cur-sel").forEach(sel => {
    const acc = (globalData.assets.accounts || []).find(a => a.name === sel.dataset.acccur);
    if (acc) acc.currency = sel.value;
  });
  document.querySelectorAll("#modal-accounts-inputs .acc-excl-chk").forEach(chk => {
    const acc = (globalData.assets.accounts || []).find(a => a.name === chk.dataset.accexcl);
    if (acc) acc.excludeFromTotal = !!chk.checked;
  });
  document.querySelectorAll("#modal-accounts-inputs .acc-arch-chk").forEach(chk => {
    const acc = (globalData.assets.accounts || []).find(a => a.name === chk.dataset.accarch);
    if (acc) acc.archived = !!chk.checked;
  });
}

function applyDomOrderToAccounts() {
  const box = document.getElementById("modal-accounts-inputs");
  if (!box || !Array.isArray(globalData?.assets?.accounts)) return;
  const orderedNames = Array.from(box.querySelectorAll(".acc-sort-row")).map(el => el.dataset.accname);
  if (!orderedNames.length) return;
  const all = globalData.assets.accounts;
  const map = new Map(all.map(a => [a.name, a]));
  const nextList = [];
  orderedNames.forEach(n => { if (map.has(n)) { nextList.push(map.get(n)); map.delete(n); } });
  map.forEach(rem => nextList.push(rem));
  globalData.assets.accounts = nextList;
}

function buildAccountsEditor() {
  const mIdx = parseInt(selectMonth.value || "0", 10);
  const monthStr = selectMonth.options[mIdx]?.text || "";
  const portList = portfolioByMonth?.[monthStr] || [];
  const box = document.getElementById("modal-accounts-inputs");
  const rowsHtml = [];
  (globalData?.assets?.accounts || []).forEach(acc => {
    if (hiddenAccounts.includes(acc.name) || ["股票代號", "股票名", "現值"].includes(acc.name) || acc.name.includes(".TW")) return;
    const cur = detectAccountCurrency(acc);
    const isSec = acc.category === "證券" || acc.name.includes("證券") || acc.name.includes("借券");
    const accHoldings = isSec ? portList.filter(p => p.account === acc.name) : [];
    // Bug D3 修復：依持股自身幣別換算為該證券帳戶主幣別（避免美股美元成本直接混入台幣券商）
    const hMkt = accHoldings.reduce((s, p) => {
      const stkCur = p.currency || (String(p.ticker || "").match(/^[A-Za-z]/) ? "USD" : "TWD");
      return s + convertCurrency((Number(p.price) || 0) * (Number(p.shares) || 0), stkCur, cur, forexRates);
    }, 0);
    const hCost = accHoldings.reduce((s, p) => {
      const stkCur = p.currency || (String(p.ticker || "").match(/^[A-Za-z]/) ? "USD" : "TWD");
      return s + convertCurrency(Number(p.cost) || 0, stkCur, cur, forexRates);
    }, 0);
    const secHintHtml = isSec
      ? (accHoldings.length
        ? `<div class="text-[10px] text-cyan-400 mt-0.5">已連動持股（${accHoldings.length} 檔）：現值 ${cur} ${Math.round(hMkt).toLocaleString()} · 成本 ${cur} ${Math.round(hCost).toLocaleString()}</div>`
        : `<div class="text-[10px] text-amber-400 mt-0.5">建議由「持股管理」維護以自動連動現值與成本</div>`)
      : "";
    const exclChecked = isAccountExcludedFromTotal(acc);
    const archChecked = isAccountArchived(acc);
    rowsHtml.push(`
      <div data-accname="${esc(acc.name)}" class="acc-sort-row py-1.5 px-1.5 rounded-xl transition-transform ${archChecked ? "opacity-60 border border-slate-500/30 bg-slate-800/20" : (isSec ? "border border-amber-500/30 bg-amber-500/5" : "bg-slate-800/30")}">
        <div class="flex justify-between items-center gap-1.5">
          <button type="button" aria-label="上下拖曳排序" class="acc-drag-handle shrink-0 px-1.5 py-2 text-slate-400 cursor-grab active:cursor-grabbing select-none font-extrabold text-sm" style="touch-action:none">≡</button>
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5 min-w-0">
              <label class="truncate font-medium ${exclChecked ? "text-slate-400" : (isSec ? "text-amber-400 font-bold" : "")}">${esc(acc.name)}</label>
              <select data-acccur="${esc(acc.name)}" aria-label="${esc(acc.name)} 幣別" class="acc-cur-sel cur-chip cur-${cur} px-1.5 py-0.5 text-[11px] font-bold shrink-0" style="background:var(--btn-sec-bg)">
                ${["TWD", "JPY", "KRW", "USD"].map(c => `<option value="${c}" ${c === cur ? "selected" : ""}>${c}</option>`).join("")}
              </select>
            </div>
            ${secHintHtml}
            <div class="flex items-center gap-3 mt-1 text-[10.5px] text-slate-400">
              <label class="inline-flex items-center gap-1 cursor-pointer"><input type="checkbox" data-accexcl="${esc(acc.name)}" class="acc-excl-chk" ${exclChecked ? "checked" : ""}><span>不計入總額</span></label>
              <label class="inline-flex items-center gap-1 cursor-pointer"><input type="checkbox" data-accarch="${esc(acc.name)}" class="acc-arch-chk" ${archChecked ? "checked" : ""}><span>封存折疊</span></label>
            </div>
          </div>
          <input type="number" inputmode="decimal" step="any" data-acc="${esc(acc.name)}" value="${acc.values?.[mIdx] ?? 0}" class="acc-edit-inp w-20 p-1.5 text-right shrink-0">
          <button type="button" data-renacc="${esc(acc.name)}" class="ren-acc shrink-0 px-2 py-1 rounded-lg btn-secondary text-cyan-400 font-bold">改名</button>
          <button type="button" data-delacc="${esc(acc.name)}" class="del-acc shrink-0 px-2 py-1 rounded-lg border border-rose-500/40 bg-rose-500/10 text-rose-400 font-bold">刪除</button>
        </div>
      </div>`);
  });
  box.innerHTML = rowsHtml.length ? rowsHtml.join("") : `<div class="text-slate-400 text-center py-3">尚未建立任何帳戶</div>`;
}

// 支援手機觸控與滑鼠上下拖曳排序帳戶
(function bindAccountsDragSort() {
  const box = document.getElementById("modal-accounts-inputs");
  if (!box) return;
  let dragRow = null;
  box.addEventListener("pointerdown", (e) => {
    const handle = e.target.closest(".acc-drag-handle");
    if (!handle) return;
    const row = handle.closest(".acc-sort-row");
    if (!row) return;
    e.preventDefault();
    dragRow = row;
    row.style.opacity = "0.75";
    row.style.outline = "2px solid var(--accent)";
    try { handle.setPointerCapture(e.pointerId); } catch (err) {}
  });
  box.addEventListener("pointermove", (e) => {
    if (!dragRow) return;
    e.preventDefault();
    const y = e.clientY;
    const siblings = Array.from(box.querySelectorAll(".acc-sort-row")).filter(r => r !== dragRow);
    for (const sib of siblings) {
      const rect = sib.getBoundingClientRect();
      const midY = rect.top + rect.height / 2;
      if (y < midY) {
        if (sib.previousElementSibling !== dragRow) box.insertBefore(dragRow, sib);
        return;
      }
    }
    if (box.lastElementChild !== dragRow) box.appendChild(dragRow);
  });
  const endDrag = () => {
    if (!dragRow) return;
    dragRow.style.opacity = "";
    dragRow.style.outline = "";
    dragRow = null;
    syncEditorInputsToMemory();
    applyDomOrderToAccounts();
    if (window.haptic) window.haptic(8);
  };
  box.addEventListener("pointerup", endDrag);
  box.addEventListener("pointercancel", endDrag);
})();

// 單次讀取雲端明細（優先複用快取）並批次執行多組帳戶合併（節省 Spark 額度並保護伴侶紀錄）
async function executeBatchAccountMerges(pairs, sumSnapshots = true) {
  if (!pairs.length || !currentUser) return { mergedCount: 0, txUpdated: 0 };
  const uid = currentUser.uid;
  const myMailLower = String(currentUser.email || "").toLowerCase();
  const mapRename = new Map();
  pairs.forEach(({ source, target }) => {
    if (source && target && source !== target) mapRename.set(source, target);
  });
  if (!mapRename.size) return { mergedCount: 0, txUpdated: 0 };

  const resolveFinal = (name) => {
    let cur = name, guard = 0;
    while (mapRename.has(cur) && guard++ < 10) cur = mapRename.get(cur);
    return cur;
  };

  // 1. 優先複用快取，批次改寫個人明細
  await fetchAllPersonalTransactions(false);
  const pUpdates = [];
  (personalTx || []).forEach(t => {
    const patch = {};
    if (t.account && mapRename.has(t.account)) patch.account = resolveFinal(t.account);
    if (t.toAccount && mapRename.has(t.toAccount)) patch.toAccount = resolveFinal(t.toAccount);
    if (Object.keys(patch).length) pUpdates.push({ ref: doc(db, "users", uid, "transactions", t.id), tx: t, patch });
  });
  for (let i = 0; i < pUpdates.length; i += 400) {
    const chunk = pUpdates.slice(i, i + 400);
    const batch = writeBatch(db);
    chunk.forEach(u => batch.update(u.ref, u.patch));
    await batch.commit();
    sparkQuota.recordWrite(chunk.length);
  }
  pUpdates.forEach(u => Object.assign(u.tx, u.patch));

  // 2. 優先複用快取，僅改寫本人付款的共同帳本紀錄
  let sharedUpdated = 0;
  for (const sb of (sharedBooks || [])) {
    try {
      let sRows = sharedTxByBook.get(sb.id);
      if (!allSharedFetched.has(sb.id) || !sRows) {
        const sSnap = await getDocs(collection(db, "sharedBooks", sb.id, "transactions"));
        sparkQuota.recordRead(Math.max(1, sSnap.docs.length));
        sRows = sSnap.docs.map(d => ({ id: d.id, ...d.data(), _book: sb.id }));
        sharedTxByBook.set(sb.id, sRows);
        allSharedFetched.add(sb.id);
      }
      const sUpdates = [];
      sRows.forEach(t => {
        const payer = String(t.payerEmail || "").toLowerCase();
        if (payer && myMailLower && payer !== myMailLower) return;
        const patch = {};
        if (t.account && mapRename.has(t.account)) patch.account = resolveFinal(t.account);
        if (t.toAccount && mapRename.has(t.toAccount)) patch.toAccount = resolveFinal(t.toAccount);
        if (Object.keys(patch).length) sUpdates.push({ ref: doc(db, "sharedBooks", sb.id, "transactions", t.id), tx: t, patch });
      });
      for (let i = 0; i < sUpdates.length; i += 400) {
        const chunk = sUpdates.slice(i, i + 400);
        const batch = writeBatch(db);
        chunk.forEach(u => batch.update(u.ref, u.patch));
        await batch.commit();
        sparkQuota.recordWrite(chunk.length);
      }
      sharedUpdated += sUpdates.length;
      sUpdates.forEach(u => Object.assign(u.tx, u.patch));
      if (sb.id === activeBookId) syncActiveSharedTxAlias();
    } catch (sbErr) {}
  }

  // 3. 合併所有來源帳戶的快照、卡片設定、貸款、持股、通知規則與本機記憶
  syncEditorInputsToMemory();
  applyDomOrderToAccounts();
  normalizeOverviewArrays(globalData);
  const accs = globalData.assets.accounts || [];
  let mergedCount = 0;
  let notifyRulesChanged = false;

  mapRename.forEach((rawTarget, fName) => {
    const tName = resolveFinal(rawTarget);
    const fromIdx = accs.findIndex(a => a.name === fName);
    const toAcc = accs.find(a => a.name === tName);
    if (fromIdx >= 0 && toAcc && fromIdx !== accs.indexOf(toAcc)) {
      const fromAcc = accs[fromIdx];
      const fromCur = detectAccountCurrency(fromAcc);
      const toCur = detectAccountCurrency(toAcc);
      if (sumSnapshots && Array.isArray(fromAcc.values) && Array.isArray(toAcc.values)) {
        const len = Math.max(fromAcc.values.length, toAcc.values.length);
        for (let k = 0; k < len; k++) {
          const addVal = fromCur === toCur
            ? (Number(fromAcc.values[k]) || 0)
            : convertCurrency(Number(fromAcc.values[k]) || 0, fromCur, toCur, forexRates);
          toAcc.values[k] = round2((Number(toAcc.values[k]) || 0) + addVal);
        }
      }
      // 保留來源卡的結帳日／繳款日／扣款帳戶設定（若目標帳戶未設定）
      if (fromAcc.closingDay && !toAcc.closingDay) toAcc.closingDay = fromAcc.closingDay;
      if (fromAcc.dueDay && !toAcc.dueDay) toAcc.dueDay = fromAcc.dueDay;
      if (fromAcc.card && typeof fromAcc.card === "object") {
        toAcc.card = { ...fromAcc.card, ...(toAcc.card || {}) };
      }
      accs.splice(fromIdx, 1);
      mergedCount++;
    }
    accs.forEach(a => { if (a.card && a.card.payAccount === fName) a.card.payAccount = tName; });
    (loans || []).forEach(ln => { if (ln.account === fName) ln.account = tName; });
    Object.values(portfolioByMonth || {}).forEach(list => {
      if (Array.isArray(list)) list.forEach(stk => { if (stk.account === fName) stk.account = tName; });
    });
    // 修正：僅移除來源帳戶，絕不把原本可見的目標帳戶反向寫進 hiddenAccounts！
    if (Array.isArray(hiddenAccounts)) {
      hiddenAccounts = hiddenAccounts.filter(x => x !== fName);
    }
    (presetCombos || []).forEach(p => { if (p.account === fName) p.account = tName; });
    if (Array.isArray(notifyRulesCache)) {
      notifyRulesCache.forEach(r => { if (r && r.targetAccount === fName) { r.targetAccount = tName; notifyRulesChanged = true; } });
    }
    try {
      const cbMap = JSON.parse(localStorage.getItem("financeCardBankMapV1") || "{}");
      let changedMap = false;
      Object.keys(cbMap).forEach(k => { if (cbMap[k] === fName) { cbMap[k] = tName; changedMap = true; } });
      if (cbMap[fName]) {
        if (!cbMap[tName]) cbMap[tName] = cbMap[fName];
        delete cbMap[fName];
        changedMap = true;
      }
      if (changedMap) localStorage.setItem("financeCardBankMapV1", JSON.stringify(cbMap));
    } catch (e) {}
    try {
      const exArr = JSON.parse(localStorage.getItem("financeCardGapExcludedV1") || "[]");
      if (Array.isArray(exArr) && exArr.includes(fName)) {
        localStorage.setItem("financeCardGapExcludedV1", JSON.stringify(exArr.filter(x => x !== fName)));
      }
    } catch (e) {}
    try {
      const lca = JSON.parse(localStorage.getItem("mozeLastCatAccV1") || "{}");
      let changedLca = false;
      Object.keys(lca).forEach(k => {
        if (lca[k] === fName) { lca[k] = tName; changedLca = true; }
        else if (lca[k] && typeof lca[k] === "object" && lca[k].account === fName) {
          lca[k].account = tName; changedLca = true;
        }
      });
      if (changedLca) localStorage.setItem("mozeLastCatAccV1", JSON.stringify(lca));
    } catch (e) {}
  });

  if (notifyRulesChanged && currentUser) {
    try {
      await setDoc(doc(db, "users", uid, "settings", "preferences"), { notifyRules: notifyRulesCache }, { merge: true });
      sparkQuota.recordWrite(1);
    } catch (e) {}
  }
  await savePreferences();
  await saveOverviewCloud();
  return { mergedCount, txUpdated: pUpdates.length + sharedUpdated };
}

// ===== 合併重複帳戶（含智慧偵測疑似重複帳戶／信用卡一鍵批次合併 + 手動合併） =====
async function openMergeAccountsSheet() {
  document.getElementById("merge-accounts-modal")?.remove();
  const catPriority = { "信用卡": 0, "銀行": 1, "電子支付": 2, "現金": 3, "電子票證": 4, "證券": 5, "專戶": 6 };
  const visibleAccs = (globalData?.assets?.accounts || [])
    .filter(a => !hiddenAccounts.includes(a.name) && !["股票代號", "股票名", "現值"].includes(a.name) && !a.name.includes(".TW"))
    .slice()
    .sort((a, b) => {
      const pa = catPriority[a.category] !== undefined ? catPriority[a.category] : 99;
      const pb = catPriority[b.category] !== undefined ? catPriority[b.category] : 99;
      if (pa !== pb) return pa - pb;
      return String(a.name || "").localeCompare(String(b.name || ""), "zh-Hant");
    });
  if (visibleAccs.length < 2) {
    return window.showToast("至少需要 2 個帳戶才能進行合併", true);
  }
  const suggestedPairs = suggestExistingDuplicateAccounts(visibleAccs);
  const defaultCheckedCnt = suggestedPairs.filter(p => p.autoCheck).length;
  const optsHtml = visibleAccs.map(a => `<option value="${window.esc(a.name)}">[${window.esc(a.category || "其他")}] ${window.esc(a.name)} · ${detectAccountCurrency(a)}</option>`).join("");
  const batchBoxHtml = suggestedPairs.length ? `
    <div class="p-3 rounded-2xl border border-amber-500/35 bg-amber-500/10 space-y-2">
      <div class="flex items-center justify-between gap-2">
        <div class="font-bold text-amber-400">智慧偵測：同類別疑似重複帳戶／信用卡（${suggestedPairs.length} 組）</div>
        <button type="button" id="mrg-batch-toggle-all" class="text-[11px] font-bold text-cyan-400">全選／全不選</button>
      </div>
      <div class="text-[11px] text-slate-300">已嚴格隔離銀行與信用卡（絕不跨類別誤併）；僅極高相似度（≥90%）預設勾選，請確認後一鍵批次合併。</div>
      <div class="space-y-1.5 max-h-40 overflow-y-auto" id="mrg-batch-list">
        ${suggestedPairs.map((p, idx) => `
          <label class="flex items-center justify-between gap-2 p-2 rounded-xl bg-slate-900/40 border cursor-pointer">
            <div class="flex items-center gap-2 min-w-0">
              <input type="checkbox" class="mrg-batch-chk" data-idx="${idx}" ${p.autoCheck ? "checked" : ""}>
              <div class="min-w-0">
                <div class="font-bold truncate">${window.esc(p.source)} <span class="text-cyan-400">→ 併入 →</span> ${window.esc(p.target)}</div>
                <div class="text-[10px] text-slate-400">${window.esc(p.reason)} · ${window.esc(p.currency)}</div>
              </div>
            </div>
          </label>
        `).join("")}
      </div>
      <button type="button" id="mrg-batch-exec-btn" class="w-full py-2.5 rounded-xl btn-primary font-bold">一鍵批次合併已勾選項目（${defaultCheckedCnt} 組）</button>
    </div>
  ` : "";

  const wrap = document.createElement("div");
  wrap.id = "merge-accounts-modal";
  wrap.setAttribute("role", "dialog");
  wrap.setAttribute("aria-modal", "true");
  wrap.className = "fixed inset-0 z-[70] bg-black/65 flex items-end sm:items-center justify-center p-0 sm:p-4";
  wrap.innerHTML = `
    <div class="modal-sheet w-full max-w-lg p-5 space-y-3 max-h-[90vh] overflow-y-auto text-xs">
      <div class="flex justify-between items-center border-b pb-2.5">
        <h3 class="text-base font-bold text-cyan-400">合併帳戶並批次更新明細</h3>
        <button type="button" id="mrg-close" class="text-slate-400 p-1">✕</button>
      </div>
      ${batchBoxHtml}
      <div class="space-y-2.5 pt-1">
        <div class="font-bold text-slate-300">${suggestedPairs.length ? "或手動指定單組帳戶合併" : "指定要合併的帳戶"}</div>
        <p class="text-slate-400 leading-relaxed">將「被合併的舊帳戶」所有個人記帳明細與本人共同帳本明細、月快照餘額，一併轉移到「保留的目標帳戶」，並自動移除舊帳戶。</p>
        <div>
          <span class="text-slate-400 block mb-1">1. 選擇要被合併的帳戶（合併後會移除）</span>
          <select id="mrg-from-sel" class="w-full p-2 font-semibold">${optsHtml}</select>
        </div>
        <div>
          <span class="text-slate-400 block mb-1">2. 選擇要保留的目標帳戶（資料併入此帳戶）</span>
          <select id="mrg-to-sel" class="w-full p-2 font-semibold">${optsHtml}</select>
        </div>
        <label class="flex items-center gap-2 pt-1">
          <input type="checkbox" id="mrg-sum-snap" checked>
          <span>將舊帳戶各月份期初快照金額加總至目標帳戶</span>
        </label>
        <div id="mrg-preview-txt" class="p-2.5 rounded-xl bg-slate-800/50 border text-[11px] text-slate-300"></div>
        <button type="button" id="mrg-exec-btn" class="w-full py-3 rounded-xl btn-secondary font-bold">執行手動單組合併</button>
      </div>
    </div>
  `;
  document.body.appendChild(wrap);
  const fromSel = wrap.querySelector("#mrg-from-sel");
  const toSel = wrap.querySelector("#mrg-to-sel");
  if (visibleAccs.length >= 2) toSel.selectedIndex = 1;

  const updatePreview = () => {
    const fName = fromSel.value;
    const tName = toSel.value;
    const pCnt = (personalTx || []).filter(t => t.account === fName || t.toAccount === fName).length;
    const sCnt = getAllSharedTxList().filter(t => t.account === fName || t.toAccount === fName).length;
    const prevEl = wrap.querySelector("#mrg-preview-txt");
    if (fName === tName) {
      prevEl.innerHTML = `<span class="text-rose-400 font-bold">來源與目標不能是同一個帳戶</span>`;
    } else {
      prevEl.innerHTML = `將把 <b>${window.esc(fName)}</b> 併入 <b>${window.esc(tName)}</b>：<br>• 已載入個人明細 <b>${pCnt}</b> 筆、共同帳本明細 <b>${sCnt}</b> 筆（僅更新本人交易，不影響伴侶帳戶）。`;
    }
  };
  fromSel.onchange = updatePreview;
  toSel.onchange = updatePreview;
  updatePreview();

  wrap.querySelector("#mrg-close").onclick = () => wrap.remove();
  wrap.addEventListener("click", (e) => { if (e.target === wrap) wrap.remove(); });

  const batchBtn = wrap.querySelector("#mrg-batch-exec-btn");
  wrap.querySelector("#mrg-batch-toggle-all")?.addEventListener("click", () => {
    const chks = Array.from(wrap.querySelectorAll(".mrg-batch-chk"));
    const allChecked = chks.every(c => c.checked);
    chks.forEach(c => { c.checked = !allChecked; });
    if (batchBtn) batchBtn.textContent = `一鍵批次合併已勾選項目（${chks.filter(c => c.checked).length} 組）`;
  });
  wrap.querySelectorAll(".mrg-batch-chk").forEach(c => c.addEventListener("change", () => {
    const cnt = wrap.querySelectorAll(".mrg-batch-chk:checked").length;
    if (batchBtn) batchBtn.textContent = `一鍵批次合併已勾選項目（${cnt} 組）`;
  }));

  batchBtn?.addEventListener("click", async () => {
    const chosen = Array.from(wrap.querySelectorAll(".mrg-batch-chk:checked"))
      .map(c => suggestedPairs[parseInt(c.dataset.idx, 10)])
      .filter(Boolean);
    if (!chosen.length) return window.showToast("請至少勾選一組要合併的帳戶", true);
    if (!currentUser) return window.showToast("請先連網登入後再執行合併", true);
    batchBtn.disabled = true;
    batchBtn.textContent = `正在批次合併 ${chosen.length} 組帳戶...`;
    try {
      const res = await executeBatchAccountMerges(chosen, wrap.querySelector("#mrg-sum-snap").checked);
      wrap.remove();
      buildAccountsEditor();
      renderAll();
      window.showToast(`已完成批次合併 ${res.mergedCount} 組帳戶，同步更新 ${res.txUpdated} 筆明細`);
    } catch (err) {
      batchBtn.disabled = false;
      batchBtn.textContent = `一鍵批次合併已勾選項目（${chosen.length} 組）`;
      window.showToast("批次合併失敗：" + ((err && err.message) || "請檢查網路"), true);
    }
  });

  wrap.querySelector("#mrg-exec-btn").onclick = async () => {
    const fName = fromSel.value;
    const tName = toSel.value;
    if (!fName || !tName || fName === tName) return window.showToast("請選擇兩個不同的帳戶", true);
    if (!currentUser) return window.showToast("請先連網登入後再執行合併", true);
    if (!confirm(`確定將「${fName}」合併至「${tName}」？\n所有本人歷史明細的帳戶名稱都會改為「${tName}」，且「${fName}」將被移除。`)) return;

    const execBtn = wrap.querySelector("#mrg-exec-btn");
    execBtn.disabled = true;
    execBtn.textContent = "正在讀取全部歷史明細並合併...";

    try {
      const res = await executeBatchAccountMerges([{ source: fName, target: tName }], wrap.querySelector("#mrg-sum-snap").checked);
      wrap.remove();
      buildAccountsEditor();
      renderAll();
      window.showToast(`已將「${fName}」併入「${tName}」（更新 ${res.txUpdated} 筆明細）`);
      return;
    } catch (err) {
      execBtn.disabled = false;
      execBtn.textContent = "執行手動單組合併";
      window.showToast("合併失敗：" + ((err && err.message) || "請檢查網路後再試"), true);
    }
  };
}

document.getElementById("btn-open-merge-accounts")?.addEventListener("click", openMergeAccountsSheet);

document.getElementById("modal-accounts-inputs").addEventListener("change", (e) => {
  const sel = e.target.closest(".acc-cur-sel");
  if (!sel) return;
  sel.className = `acc-cur-sel cur-chip cur-${sel.value} px-1.5 py-0.5 text-[11px] font-bold shrink-0`;
});
document.getElementById("modal-accounts-inputs").addEventListener("click", async (e) => {
  const renBtn = e.target.closest(".ren-acc");
  if (renBtn) {
    const oldN = renBtn.dataset.renacc;
    const nextN = prompt(`輸入「${oldN}」的新名稱（所有歷史記帳明細與連結也會一併改名）：`, oldN);
    if (nextN === null) return;
    const trimmed = nextN.trim();
    if (!trimmed || trimmed === oldN) return;
    syncEditorInputsToMemory();
    applyDomOrderToAccounts();
    renBtn.disabled = true;
    const ok = await renameAccountAndCascade(oldN, trimmed);
    renBtn.disabled = false;
    if (ok) buildAccountsEditor();
    return;
  }
  const btn = e.target.closest(".del-acc"); if (!btn) return;
  syncEditorInputsToMemory();
  applyDomOrderToAccounts();
  if (await deleteAccountByName(btn.dataset.delacc)) buildAccountsEditor();
});

document.getElementById("btn-edit-accounts").addEventListener("click", () => {
  buildAccountsEditor();
  document.getElementById("accounts-modal").classList.remove("hidden");
});
document.getElementById("btn-apply-accounts").addEventListener("click", async () => {
  syncEditorInputsToMemory();
  applyDomOrderToAccounts();
  const saved = await saveOverviewCloud();
  if (saved === false) return;
  document.getElementById("accounts-modal").classList.add("hidden");
  renderAll(); window.showToast("已更新帳戶順序與快照餘額");
});

function renderCustomFunds() {
  const box = document.getElementById("custom-fund-list"); if (!box) return;
  const mIdx = parseInt(selectMonth.value || "0", 10);
  const mainPet = findPetFundAccount((globalData?.assets?.accounts || []).filter(a => !hiddenAccounts.includes(a.name)));
  const mainMort = findMortgageAccount((globalData?.assets?.accounts || []).filter(a => !hiddenAccounts.includes(a.name)));
  const funds = (globalData?.assets?.accounts || []).filter(a =>
    a.category === "專戶" &&
    !hiddenAccounts.includes(a.name) &&
    a.name !== mainPet?.name &&
    a.name !== mainMort?.name
  );
  box.innerHTML = funds.map(a => `
    <div class="glass-card p-3 space-y-2">
      <div class="flex justify-between items-center gap-2">
        <div class="text-base font-bold truncate">${window.esc(a.name)}</div>
        <div class="text-xl font-bold text-teal-400 shrink-0">NT$ ${Math.round(Number(a.values?.[mIdx] || 0)).toLocaleString()}</div>
      </div>
      <div class="flex items-end gap-2 text-xs pt-2 border-t">
        <div class="flex-1 min-w-0"><span class="text-slate-400">本月結餘</span><input type="number" inputmode="decimal" step="any" data-fund="${window.esc(a.name)}" value="${Math.round(Number(a.values?.[mIdx] || 0))}" class="fund-inp w-full p-2 mt-1"></div>
        <button type="button" data-fund-save="${window.esc(a.name)}" class="fund-save px-3 py-2 rounded-xl btn-primary font-semibold shrink-0">套用</button>
        <button type="button" data-fund-del="${window.esc(a.name)}" class="fund-del px-2.5 py-2 rounded-xl border border-rose-500/40 bg-rose-500/10 text-rose-400 font-bold shrink-0">刪除</button>
      </div>
    </div>`).join("");
}
document.getElementById("custom-fund-list")?.addEventListener("click", async (e) => {
  const sv = e.target.closest(".fund-save"), dl = e.target.closest(".fund-del");
  const mIdx = parseInt(selectMonth.value || "0", 10);
  if (sv) {
    const name = sv.dataset.fundSave;
    const acc = (globalData.assets.accounts || []).find(a => a.name === name);
    const inp = Array.from(document.querySelectorAll(".fund-inp")).find(i => i.dataset.fund === name);
    if (acc && inp) { acc.values[mIdx] = parseFloat(inp.value) || 0; await saveOverviewCloud(); renderAll(); window.showToast("已更新專戶結餘"); }
  } else if (dl) {
    await deleteAccountByName(dl.dataset.fundDel);
  }
});

document.getElementById("btn-edit-salary").addEventListener("click", openSalaryEditor);
document.getElementById("btn-apply-salary").addEventListener("click", applySalaryEditor);

document.getElementById("btn-apply-pet").addEventListener("click", async () => {
  normalizeOverviewArrays(globalData);
  const mIdx = parseInt(selectMonth.value || "0", 10);
  const len = (globalData.assets?.months || []).length || 1;
  const petAcc = findPetFundAccount(globalData?.assets?.accounts || []);
  if (petAcc) petAcc.values[mIdx] = parseFloat(document.getElementById("in-pet-balance").value) || 0;
  if (!globalData.salary) globalData.salary = {};
  if (!Array.isArray(globalData.salary.luna)) globalData.salary.luna = Array(len).fill(0);
  normalizeOverviewArrays(globalData);
  globalData.salary.luna[mIdx] = parseFloat(document.getElementById("in-pet-deposit").value) || 0;
  syncSalaryTotals(mIdx);
  await saveOverviewCloud(); renderAll(); window.showToast("已套用專用基金");
});
document.getElementById("btn-apply-mortgage").addEventListener("click", async () => {
  normalizeOverviewArrays(globalData);
  const mIdx = parseInt(selectMonth.value || "0", 10);
  const len = (globalData.assets?.months || []).length || 1;
  const mortAcc = findMortgageAccount(globalData?.assets?.accounts || []);
  if (mortAcc) mortAcc.values[mIdx] = parseFloat(document.getElementById("in-mortgage-balance").value) || 0;
  if (!globalData.salary) globalData.salary = {};
  if (!Array.isArray(globalData.salary.mortgage)) globalData.salary.mortgage = Array(len).fill(0);
  normalizeOverviewArrays(globalData);
  globalData.salary.mortgage[mIdx] = parseFloat(document.getElementById("in-mortgage-payment").value) || 0;
  syncSalaryTotals(mIdx);
  await saveOverviewCloud(); renderAll(); window.showToast("已套用房貸專戶");
});

document.getElementById("btn-pet-calc-bal")?.addEventListener("click", () => {
  const mIdx = parseInt(selectMonth.value || "0", 10);
  const petAcc = findPetFundAccount(globalData?.assets?.accounts || []);
  const prevVal = mIdx > 0 ? Math.round(Number(petAcc?.values?.[mIdx - 1] || 0)) : 0;
  const depVal = Math.round(parseFloat(document.getElementById("in-pet-deposit").value) || 0);
  document.getElementById("in-pet-balance").value = prevVal + depVal;
  window.showToast(`已帶入 ${prevVal.toLocaleString()} + ${depVal.toLocaleString()} = ${(prevVal + depVal).toLocaleString()}`);
});
document.getElementById("btn-mort-calc-bal")?.addEventListener("click", () => {
  const mIdx = parseInt(selectMonth.value || "0", 10);
  const mortAcc = findMortgageAccount(globalData?.assets?.accounts || []);
  const prevVal = mIdx > 0 ? Math.round(Number(mortAcc?.values?.[mIdx - 1] || 0)) : 0;
  const payVal = Math.round(parseFloat(document.getElementById("in-mortgage-payment").value) || 0);
  document.getElementById("in-mortgage-balance").value = prevVal + payVal;
  window.showToast(`已帶入 ${prevVal.toLocaleString()} + ${payVal.toLocaleString()} = ${(prevVal + payVal).toLocaleString()}`);
});

function normalizeStockTicker(rawInput) {
  const raw = String(rawInput || "").trim().toUpperCase();
  if (!raw) return "";
  if (raw.includes(".")) return raw;
  if (/^\d/.test(raw)) {
    return (/[A-Z]$/.test(raw) && raw.startsWith("00")) ? raw + ".TWO" : raw + ".TW";
  }
  return raw;
}

async function fetchStockQuoteFromGas(ticker) {
  if (!isValidGasUrl(userProfile.gasUrl) || !navigator.onLine) {
    return null;
  }
  try {
    const idTok = await currentUser.getIdToken();
    const res = await fetch(userProfile.gasUrl, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ action: "queryStock", ticker, idToken: idTok })
    });
    const json = await res.json();
    if (json && json.status === "success") {
      return {
        ticker: json.ticker || ticker,
        name: json.name || ticker,
        price: Number(json.price) || 0,
        currency: json.currency || (ticker.endsWith(".TW") || ticker.endsWith(".TWO") ? "TWD" : "USD")
      };
    }
  } catch (e) {}
  return null;
}

function refreshStockTargetAccounts(preferAcc = "") {
  const secAccs = (globalData?.assets?.accounts || [])
    .filter(a => !hiddenAccounts.includes(a.name) && (a.category === "證券" || a.name.includes("證券") || a.name.includes("借券")))
    .map(a => a.name);
  const targetList = secAccs.length ? secAccs : ["證券帳戶"];
  const sel = document.getElementById("new-stock-target-acc");
  if (!sel) return;
  sel.innerHTML = targetList.map(n => `<option value="${window.esc(n)}">${window.esc(n)}</option>`).join("");
  if (preferAcc && targetList.includes(preferAcc)) sel.value = preferAcc;
}

document.getElementById("btn-toggle-quick-sec-acc")?.addEventListener("click", () => {
  const box = document.getElementById("quick-sec-acc-box");
  box?.classList.toggle("hidden");
  if (!box?.classList.contains("hidden")) document.getElementById("quick-sec-acc-name")?.focus();
});

document.getElementById("btn-quick-sec-acc-save")?.addEventListener("click", async () => {
  if (!currentUser) return window.showToast("離線狀態無法新增帳戶", true);
  const nameInp = document.getElementById("quick-sec-acc-name");
  const name = (nameInp?.value || "").trim();
  const cur = document.getElementById("quick-sec-acc-cur")?.value || "TWD";
  if (!name) { nameInp?.focus(); return window.showToast("請輸入證券帳戶名稱", true); }
  if (!globalData?.assets) globalData = { assets: { months: [getCurrentRocMonthLabel()], accounts: [] }, salary: {} };
  if (globalData.assets.accounts.some(a => String(a.name || "").trim().toLowerCase() === name.toLowerCase())) {
    return window.showToast(`已有同名帳戶「${name}」`, true);
  }
  const len = (globalData.assets.months || []).length || 1;
  globalData.assets.accounts.push({ category: "證券", name, currency: cur, values: Array(len).fill(0) });
  await saveOverviewCloud();
  nameInp.value = "";
  document.getElementById("quick-sec-acc-box")?.classList.add("hidden");
  refreshStockTargetAccounts(name);
  renderAll();
  window.showToast(`已新增證券帳戶「${name}」（${cur}）`);
});

document.getElementById("btn-open-stock-modal").addEventListener("click", () => {
  const monthStr = selectMonth.options[selectMonth.selectedIndex]?.text || "";
  if (!portfolioByMonth[monthStr]) portfolioByMonth[monthStr] = [];
  refreshStockTargetAccounts();
  renderStockList(monthStr);
  document.getElementById("stock-modal").classList.remove("hidden");
});

function updateStockSummaryOnly(monthStr) {
  const list = portfolioByMonth[monthStr] || [];
  let totValTwd = 0, totCostTwd = 0;
  list.forEach(stk => {
    const isUsd = stk.currency === "USD" || (!stk.ticker.endsWith(".TW") && !stk.ticker.endsWith(".TWO") && /^[A-Z]/.test(stk.ticker));
    const rate = isUsd ? (forexRates.USD || 32.2) : 1;
    totValTwd += (Number(stk.price) || 0) * (Number(stk.shares) || 0) * rate;
    totCostTwd += (Number(stk.cost) || 0) * rate;
  });
  const sumEl = document.getElementById("calc-stock-summary");
  if (sumEl) {
    sumEl.textContent = `合計現值：NT$ ${Math.round(totValTwd).toLocaleString()} · 合計成本：NT$ ${Math.round(totCostTwd).toLocaleString()}`;
  }
}

function renderStockList(monthStr) {
  const list = portfolioByMonth[monthStr] || [];
  const box = document.getElementById("stock-inputs-container"); box.innerHTML = "";
  if (!list.length) {
    box.innerHTML = `<div class="text-slate-400 text-center py-4">尚未新增持股，請在上方輸入台股或美股代號後按「新增」。</div>`;
  }
  list.forEach((stk, idx) => {
    const isUsd = stk.currency === "USD" || (!stk.ticker.endsWith(".TW") && !stk.ticker.endsWith(".TWO") && /^[A-Z]/.test(stk.ticker));
    const curSym = isUsd ? "US$" : "$";
    const shares = Number(stk.shares) || 0;
    const cost = Number(stk.cost) || 0;
    const price = Number(stk.price) || 0;
    const avgCost = shares > 0 ? Math.round((cost / shares) * 100) / 100 : 0;
    const mktVal = price * shares;
    const pnl = Math.round(mktVal - cost);
    box.innerHTML += `
      <div class="p-2.5 rounded-xl bg-slate-800/40 border space-y-1.5" data-stk-card="${idx}">
        <div class="flex justify-between items-center gap-2 font-bold">
          <span class="truncate">${window.esc(stk.name || stk.ticker)} (${window.esc(stk.ticker)}) · ${window.esc(stk.account)}</span>
          <div class="flex items-center gap-2 shrink-0">
            <button type="button" data-qidx="${idx}" class="quote-stk text-cyan-400 text-[11px] font-bold">抓報價</button>
            <button type="button" data-midx="${idx}" class="merge-stk text-amber-400 text-[11px] font-bold">＋加碼</button>
            <button type="button" data-sidx="${idx}" class="del-stk text-rose-400 text-[11px] font-bold">刪除</button>
          </div>
        </div>
        <div class="grid grid-cols-2 gap-1.5">
          <div><span class="text-[11px] text-slate-400">現價 (${isUsd ? "USD" : "TWD"})</span><input type="number" inputmode="decimal" step="any" data-sidx="${idx}" data-f="price" value="${price}" class="stk-inp w-full p-1.5 text-right"></div>
          <div><span class="text-[11px] text-slate-400">持有股數</span><input type="number" inputmode="decimal" step="any" data-sidx="${idx}" data-f="shares" value="${shares}" class="stk-inp w-full p-1.5 text-right"></div>
          <div><span class="text-[11px] text-slate-400">單股均價 (${isUsd ? "USD" : "TWD"})</span><input type="number" inputmode="decimal" step="any" data-sidx="${idx}" data-f="avgCost" value="${avgCost}" class="stk-inp w-full p-1.5 text-right"></div>
          <div><span class="text-[11px] text-slate-400">持有總成本 (${isUsd ? "USD" : "TWD"})</span><input type="number" inputmode="decimal" step="any" data-sidx="${idx}" data-f="cost" value="${cost}" class="stk-inp w-full p-1.5 text-right"></div>
        </div>
        <div class="flex justify-between text-[11px] text-slate-400 pt-0.5">
          <span>市值：${curSym}${Math.round(mktVal).toLocaleString()}</span>
          <span class="${pnl >= 0 ? "text-emerald-400" : "text-rose-400"} font-bold">損益：${pnl >= 0 ? "+" : ""}${curSym}${pnl.toLocaleString()}</span>
        </div>
      </div>`;
  });
  updateStockSummaryOnly(monthStr);

  box.querySelectorAll(".stk-inp").forEach(inp => inp.addEventListener("input", () => {
    const idx = parseInt(inp.dataset.sidx, 10);
    const field = inp.dataset.f;
    const val = parseFloat(inp.value) || 0;
    const stk = list[idx];
    const card = box.querySelector(`[data-stk-card="${idx}"]`);
    if (field === "avgCost") {
      const s = Number(stk.shares) || 0;
      stk.cost = Math.round(val * s * 100) / 100;
      const costInp = card?.querySelector('[data-f="cost"]');
      if (costInp) costInp.value = stk.cost;
    } else if (field === "cost") {
      stk.cost = val;
      const s = Number(stk.shares) || 0;
      const avgInp = card?.querySelector('[data-f="avgCost"]');
      if (avgInp) avgInp.value = s > 0 ? Math.round((val / s) * 100) / 100 : 0;
    } else if (field === "shares") {
      stk.shares = val;
      const avgInp = card?.querySelector('[data-f="avgCost"]');
      const avgVal = parseFloat(avgInp?.value) || 0;
      if (avgVal > 0 && (!stk.cost || Number(stk.cost) === 0)) {
        stk.cost = Math.round(avgVal * val * 100) / 100;
        const costInp = card?.querySelector('[data-f="cost"]');
        if (costInp) costInp.value = stk.cost;
      } else if (val > 0 && avgInp) {
        avgInp.value = Math.round((Number(stk.cost || 0) / val) * 100) / 100;
      }
    } else {
      stk[field] = val;
    }
    updateStockSummaryOnly(monthStr);
    if (card) {
      const isUsd = stk.currency === "USD" || (!stk.ticker.endsWith(".TW") && !stk.ticker.endsWith(".TWO") && /^[A-Z]/.test(stk.ticker));
      const curSym = isUsd ? "US$" : "$";
      const s = Number(stk.shares) || 0, c = Number(stk.cost) || 0, p = Number(stk.price) || 0;
      const mkt = Math.round(p * s);
      const pnl = Math.round(p * s - c);
      const spans = card.querySelectorAll(".flex.justify-between.text-\\[11px\\] span");
      if (spans[0]) spans[0].textContent = `市值：${curSym}${mkt.toLocaleString()}`;
      if (spans[1]) {
        spans[1].textContent = `損益：${pnl >= 0 ? "+" : ""}${curSym}${pnl.toLocaleString()}`;
        spans[1].className = `${pnl >= 0 ? "text-emerald-400" : "text-rose-400"} font-bold`;
      }
    }
  }));

  box.querySelectorAll(".quote-stk").forEach(btn => btn.addEventListener("click", async () => {
    const idx = parseInt(btn.dataset.qidx, 10);
    const stk = list[idx];
    if (!stk) return;
    btn.disabled = true; btn.textContent = "查詢中...";
    const q = await fetchStockQuoteFromGas(stk.ticker);
    btn.disabled = false; btn.textContent = "抓報價";
    if (q) {
      stk.ticker = q.ticker || stk.ticker;
      stk.name = q.name || stk.name;
      if (q.price > 0) stk.price = q.price;
      stk.currency = q.currency || stk.currency;
      await savePreferences();
      renderStockList(monthStr);
      window.showToast(`已更新 ${stk.name} 現價 ${stk.price}`);
    } else {
      window.showToast("無法自動取得報價（請確認 GAS 網址或直接手動輸入現價）", true);
    }
  }));

  box.querySelectorAll(".merge-stk").forEach(btn => btn.addEventListener("click", async () => {
    const idx = parseInt(btn.dataset.midx, 10);
    const stk = list[idx];
    if (!stk) return;
    const addSharesRaw = prompt(`【${stk.name || stk.ticker}】分批買進加碼\n請輸入本次新增買進股數：`, "");
    if (addSharesRaw === null) return;
    const addShares = parseFloat(addSharesRaw);
    if (isNaN(addShares) || addShares <= 0) return window.showToast("請輸入大於 0 的股數", true);
    const addCostRaw = prompt(`請輸入本次買進總成本（含手續費）：`, "");
    if (addCostRaw === null) return;
    const addCost = parseFloat(addCostRaw) || 0;
    stk.shares = Math.round(((Number(stk.shares) || 0) + addShares) * 10000) / 10000;
    stk.cost = Math.round(((Number(stk.cost) || 0) + addCost) * 100) / 100;
    await savePreferences();
    renderStockList(monthStr);
    window.showToast(`已併入 ${stk.name || stk.ticker}（累計 ${stk.shares} 股）`);
  }));

  box.querySelectorAll(".del-stk").forEach(btn => btn.addEventListener("click", async () => {
    list.splice(parseInt(btn.dataset.sidx, 10), 1);
    await savePreferences();
    renderStockList(monthStr);
  }));
}

document.getElementById("btn-refresh-all-stocks")?.addEventListener("click", async () => {
  const monthStr = selectMonth.options[selectMonth.selectedIndex]?.text || "";
  const list = portfolioByMonth[monthStr] || [];
  if (!list.length) return window.showToast("目前沒有持股項目", true);
  if (!isValidGasUrl(userProfile.gasUrl)) {
    return window.showToast("尚未設定有效的個人 GAS 網址，無法自動抓報價", true);
  }
  const btn = document.getElementById("btn-refresh-all-stocks");
  btn.disabled = true; btn.textContent = "更新中...";
  let ok = 0;
  await Promise.all(list.map(async (stk) => {
    const q = await fetchStockQuoteFromGas(stk.ticker);
    if (q) {
      stk.ticker = q.ticker || stk.ticker;
      stk.name = q.name || stk.name;
      if (q.price > 0) stk.price = q.price;
      stk.currency = q.currency || stk.currency;
      ok++;
    }
  }));
  btn.disabled = false; btn.textContent = "↻ 更新全部報價";
  await savePreferences();
  renderStockList(monthStr);
  window.showToast(ok ? `已更新 ${ok} / ${list.length} 檔報價` : "未取得新報價，請檢查 GAS 設定", !ok);
});

document.getElementById("btn-add-stock-item").addEventListener("click", async () => {
  const monthStr = selectMonth.options[selectMonth.selectedIndex]?.text || "";
  const raw = document.getElementById("new-stock-ticker").value.trim().toUpperCase();
  const acc = document.getElementById("new-stock-target-acc").value;
  if (!raw) return;
  const ticker = normalizeStockTicker(raw);
  if (!portfolioByMonth[monthStr]) portfolioByMonth[monthStr] = [];
  const list = portfolioByMonth[monthStr];

  const baseCode = ticker.replace(/\.(TW|TWO)$/, "");
  const existing = list.find(x => x.account === acc && x.ticker.replace(/\.(TW|TWO)$/, "") === baseCode);
  if (existing) {
    document.getElementById("new-stock-ticker").value = "";
    const addSharesRaw = prompt(`「${existing.name || existing.ticker}」已在 ${acc} 清單中！\n要併入分批買進嗎？請輸入本次新增股數（取消則不變動）：`, "");
    if (addSharesRaw === null) return;
    const addShares = parseFloat(addSharesRaw);
    if (isNaN(addShares) || addShares <= 0) return window.showToast("請輸入大於 0 的股數", true);
    const addCostRaw = prompt(`請輸入本次買進總成本：`, "");
    if (addCostRaw === null) return;
    const addCost = parseFloat(addCostRaw) || 0;
    existing.shares = Math.round(((Number(existing.shares) || 0) + addShares) * 10000) / 10000;
    existing.cost = Math.round(((Number(existing.cost) || 0) + addCost) * 100) / 100;
    await savePreferences();
    renderStockList(monthStr);
    return window.showToast(`已併入既有持股「${existing.name || existing.ticker}」`);
  }

  const btn = document.getElementById("btn-add-stock-item");
  btn.disabled = true; btn.textContent = "查詢中...";
  const isTw = ticker.endsWith(".TW") || ticker.endsWith(".TWO");
  let finalTicker = ticker, name = ticker, price = 0, currency = isTw ? "TWD" : "USD";
  const q = await fetchStockQuoteFromGas(ticker);
  if (q) {
    finalTicker = q.ticker || ticker;
    name = q.name || ticker;
    price = q.price || 0;
    currency = q.currency || currency;
  }
  btn.disabled = false; btn.textContent = "新增";
  list.push({ ticker: finalTicker, name, account: acc, currency, price, shares: 0, cost: 0 });
  document.getElementById("new-stock-ticker").value = "";
  await savePreferences();
  renderStockList(monthStr);
  if (q && price > 0) window.showToast(`已帶入 ${name}（現價 ${price}）`);
});

document.getElementById("btn-apply-stocks").addEventListener("click", async () => {
  normalizeOverviewArrays(globalData);
  const mIdx = parseInt(selectMonth.value || "0", 10);
  const monthStr = selectMonth.options[selectMonth.selectedIndex]?.text || "";
  const list = portfolioByMonth[monthStr] || [];
  const sumByAcc = {};
  let totCostTwd = 0;
  const accs = globalData?.assets?.accounts || [];
  list.forEach(s => {
    const stkCur = s.currency || ((!s.ticker.endsWith(".TW") && !s.ticker.endsWith(".TWO") && /^[A-Z]/.test(s.ticker)) ? "USD" : "TWD");
    const vNative = (Number(s.price) || 0) * (Number(s.shares) || 0);
    const accObj = accs.find(a => a.name === s.account);
    const accCur = accObj ? detectAccountCurrency(accObj) : "TWD";
    const vForAcc = convertCurrency(vNative, stkCur, accCur, forexRates);
    totCostTwd += toTwd(Number(s.cost) || 0, stkCur, forexRates);
    const accKey = s.account || "證券";
    sumByAcc[accKey] = (sumByAcc[accKey] || 0) + vForAcc;
  });
  accs.forEach(a => {
    const isSecAcc = a.category === "證券";
    if (sumByAcc[a.name] !== undefined) {
      const accCur = detectAccountCurrency(a);
      a.values[mIdx] = accCur === "USD" ? round2(sumByAcc[a.name]) : Math.round(sumByAcc[a.name]);
    } else if (isSecAcc && Object.keys(portfolioByMonth).includes(monthStr)) {
      // 若該證券帳戶本月持股全部清空，同步歸零避免殘留舊值
      a.values[mIdx] = 0;
    }
  });
  if (!globalData.salary) globalData.salary = {};
  const len = (globalData.assets?.months || []).length || 1;
  if (!Array.isArray(globalData.salary.investCost)) globalData.salary.investCost = Array(len).fill(0);
  normalizeOverviewArrays(globalData);
  globalData.salary.investCost[mIdx] = Math.round(totCostTwd);
  await savePreferences(); await saveOverviewCloud();
  document.getElementById("stock-modal").classList.add("hidden");
  renderAll(); window.showToast("已寫入當月證券現值與成本");
});

let loanTierDraft = [];

function getActiveRateForLoan(ln) {
  const curPeriod = (parseInt(ln?.paidMonths || "0", 10) || 0) + 1;
  return getLoanRateForMonth(ln, curPeriod);
}

function formatLoanTiersSummary(ln) {
  const tiers = Array.isArray(ln?.rateTiers) ? ln.rateTiers : [];
  if (!tiers.length) return "";
  return tiers.map(t => {
    const s = parseInt(t.startMonth || "1", 10) || 1;
    const eTxt = t.endMonth ? `第${s}–${parseInt(t.endMonth, 10)}期` : `第${s}期起`;
    return `${eTxt} ${Number(t.rate) || 0}%`;
  }).join(" · ");
}

function calcSteppedMonthlyPayment(principal, totalMonths, paidMonths, defaultRate, tiers) {
  const P = Math.max(0, Number(principal) || 0);
  const nTotal = Math.max(1, parseInt(totalMonths || "0", 10) || 0);
  const nPaid = Math.max(0, parseInt(paidMonths || "0", 10) || 0);
  const remMonths = Math.max(1, nTotal - nPaid);
  const activeRate = getActiveRateForLoan({ paidMonths: nPaid, rate: defaultRate, rateTiers: tiers });
  const r = activeRate / 100 / 12;
  if (P <= 0 || nTotal <= 0) return 0;
  if (r > 0) {
    return Math.round((P * r * Math.pow(1 + r, remMonths)) / (Math.pow(1 + r, remMonths) - 1));
  }
  return Math.round(P / remMonths);
}

function renderLoanTiersEditor() {
  const box = document.getElementById("ln-tiers-list");
  if (!box) return;
  if (!loanTierDraft.length) {
    box.innerHTML = `<div class="text-[11px] text-slate-400 py-1">單一利率模式（上方「預設／目前年利率」）；若有多段利率可點「+ 新增區段」。</div>`;
    return;
  }
  box.innerHTML = loanTierDraft.map((t, i) => `
    <div class="grid grid-cols-7 gap-1 items-center bg-slate-900/40 p-1.5 rounded-lg border">
      <input type="number" inputmode="numeric" min="1" data-ti="${i}" data-tf="startMonth" class="ln-tier-inp col-span-2 p-1 text-center" placeholder="起期" value="${esc(t.startMonth ?? "")}">
      <input type="number" inputmode="numeric" min="1" data-ti="${i}" data-tf="endMonth" class="ln-tier-inp col-span-2 p-1 text-center" placeholder="迄期(空=末)" value="${esc(t.endMonth ?? "")}">
      <input type="number" inputmode="decimal" step="0.001" data-ti="${i}" data-tf="rate" class="ln-tier-inp col-span-2 p-1 text-right" placeholder="利率%" value="${esc(t.rate ?? "")}">
      <button type="button" data-tdel="${i}" class="ln-tier-del text-rose-400 font-bold text-center">×</button>
    </div>`).join("");

  box.querySelectorAll(".ln-tier-inp").forEach(inp => inp.addEventListener("input", () => {
    const ti = parseInt(inp.dataset.ti, 10);
    const tf = inp.dataset.tf;
    if (!loanTierDraft[ti]) return;
    loanTierDraft[ti][tf] = tf === "rate" ? (parseFloat(inp.value) || 0) : (inp.value === "" ? "" : (parseInt(inp.value, 10) || ""));
  }));

  box.querySelectorAll(".ln-tier-del").forEach(btn => btn.addEventListener("click", () => {
    loanTierDraft.splice(parseInt(btn.dataset.tdel, 10), 1);
    renderLoanTiersEditor();
  }));
}

function renderHomeCards() {
  const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
  const subs = Array.isArray(subscriptions) ? subscriptions : [];
  setTxt("home-sub-count", `(${subs.length})`);
  if (!subs.length) {
    setTxt("home-sub-main", "＋ 新增");
  } else {
    setTxt("home-sub-main", `${subs.length} 項訂閱`);
  }
  const lns = Array.isArray(loans) ? loans : [];
  setTxt("home-loan-count", `(${lns.length})`);
  const lb = document.getElementById("home-loan-bar");
  if (!lns.length) {
    setTxt("home-loan-main", "＋ 新增");
    if (lb) lb.style.width = "0%";
  } else {
    const total = lns.reduce((a, x) => a + Math.max(1, Number(x.total) || 1), 0);
    const paid = lns.reduce((a, x) => a + Math.max(0, Number(x.paidAmount) || 0), 0);
    const pct = Math.min(100, Math.max(0, Math.round((paid / total) * 100)));
    setTxt("home-loan-main", `已還 ${pct}%`);
    if (lb) lb.style.width = pct + "%";
  }
}
document.getElementById("btn-home-sub")?.addEventListener("click", () => openSubscriptionManager());
document.getElementById("btn-home-loan")?.addEventListener("click", () => {
  if (!loans.length) { openLoanModal(-1); return; }
  document.querySelector('.tabbar-item[data-tab="tab-assets"]')?.click();
  // 先切換到「貸款與專戶」子分頁，否則 #loans-list 位於 hidden 容器內無法捲動顯示
  document.querySelector('.asset-sub-btn[data-asub="sub-luna"]')?.click();
  setTimeout(() => document.getElementById("loans-list")?.scrollIntoView({ behavior: "smooth", block: "center" }), 150);
});

function renderLoansList() {
  renderHomeCards();
  const box = document.getElementById("loans-list");
  if (!box) return;
  if (!loans.length) {
    box.innerHTML = `<div class="py-3 text-center space-y-2">
      <div class="text-xs text-slate-400">尚未建立房貸或車貸追蹤項目</div>
      <button type="button" id="btn-empty-add-loan" class="px-3.5 py-1.5 rounded-xl btn-primary text-xs font-bold">+ 新增第一筆貸款</button>
    </div>`;
    box.querySelector("#btn-empty-add-loan")?.addEventListener("click", () => openLoanModal(-1));
    return;
  }
  box.innerHTML = loans.map((ln, idx) => {
    const total = Math.max(1, Number(ln.total) || 1);
    const paidAmt = Math.max(0, Number(ln.paidAmount) || 0);
    const remain = Math.max(0, Math.round(total - paidAmt));
    const pct = Math.min(100, Math.max(0, Math.round((paidAmt / total) * 100)));
    const mPmt = Math.round(Number(ln.monthlyPayment) || 0);
    const activeRate = getActiveRateForLoan(ln);
    const tiersSummary = formatLoanTiersSummary(ln);
    const pMonths = parseInt(ln.paidMonths || "0", 10) || 0;
    const tMonths = parseInt(ln.months || "0", 10) || 0;
    const payDayTxt = ln.payDay ? " · 每月 " + esc(ln.payDay) + " 號" : "";
    return `
      <div class="glass-card p-3 space-y-2 text-xs">
        <div class="flex justify-between items-start gap-2">
          <div class="min-w-0">
            <div class="font-bold text-sm truncate">${esc(ln.name)} <span class="text-[11px] text-amber-400">目前年息 ${activeRate}%</span></div>
            <div class="text-[11px] text-slate-400 truncate">扣款戶：${esc(ln.account || "未指定")}${payDayTxt}${tMonths ? ` · ${pMonths}/${tMonths} 期` : ""}</div>
            ${tiersSummary ? `<div class="text-[10px] text-cyan-400 mt-0.5 truncate">分段：${esc(tiersSummary)}</div>` : ""}
          </div>
          <div class="text-right shrink-0">
            <div class="text-base font-extrabold text-rose-400">剩 $${remain.toLocaleString()}</div>
            <div class="text-[10px] text-slate-400">總額 $${Math.round(total).toLocaleString()}</div>
          </div>
        </div>
        <div class="w-full h-1.5 rounded-full bg-slate-700/40 overflow-hidden">
          <div class="h-full bg-emerald-500" style="width:${pct}%"></div>
        </div>
        <div class="flex items-center justify-between text-[11px] text-slate-400">
          <span>已還本金 $${Math.round(paidAmt).toLocaleString()}（${pct}%）</span>
          <span>月還款 $${mPmt.toLocaleString()}</span>
        </div>
        <div class="flex gap-1.5 pt-1">
          <button type="button" data-ln-pay="${idx}" class="flex-1 py-1.5 rounded-xl btn-primary font-bold">記錄本期還款</button>
          <button type="button" data-ln-edit="${idx}" class="px-2.5 py-1.5 rounded-xl btn-secondary font-bold">編輯</button>
          <button type="button" data-ln-del="${idx}" class="px-2.5 py-1.5 rounded-xl btn-secondary text-rose-400 font-bold">刪除</button>
        </div>
      </div>`;
  }).join("");

  box.querySelectorAll("[data-ln-pay]").forEach(btn => btn.addEventListener("click", async () => {
    const idx = parseInt(btn.dataset.lnPay, 10);
    const ln = loans[idx]; if (!ln) return;
    const defPmt = Math.round(Number(ln.monthlyPayment) || 0);
    const est = estimateLoanPaymentSplit(ln, defPmt);
    const inp = prompt(
      `【${ln.name}】記錄本期實還本金（NT$，寬限期僅繳息可填 0）：\n（依本期月付 $${defPmt.toLocaleString()} 估算：利息約 $${est.interest.toLocaleString()}、實還本金約 $${est.principal.toLocaleString()}）`,
      Number.isFinite(est.principal) ? String(est.principal) : String(defPmt || "0")
    );
    if (inp === null) return;
    const addPaid = parseFloat(inp);
    if (isNaN(addPaid) || addPaid < 0) return window.showToast("請輸入大於或等於 0 的還款本金金額", true);
    ln.paidAmount = Math.min(Number(ln.total) || Infinity, (Number(ln.paidAmount) || 0) + addPaid);
    ln.paidMonths = (parseInt(ln.paidMonths || "0", 10) || 0) + 1;
    await savePreferences();
    renderLoansList();
    window.showToast(`已記錄 ${ln.name} 償還本金 NT$ ${Math.round(addPaid).toLocaleString()}`);
  }));

  box.querySelectorAll("[data-ln-edit]").forEach(btn => btn.addEventListener("click", () => {
    openLoanModal(parseInt(btn.dataset.lnEdit, 10));
  }));

  box.querySelectorAll("[data-ln-del]").forEach(btn => btn.addEventListener("click", async () => {
    const idx = parseInt(btn.dataset.lnDel, 10);
    if (!confirm(`確定刪除貸款「${loans[idx]?.name || ""}」？`)) return;
    loans.splice(idx, 1);
    await savePreferences();
    renderLoansList();
    window.showToast("已刪除貸款");
  }));
}

function openLoanModal(editIdx = -1) {
  const ln = editIdx >= 0 ? loans[editIdx] : null;
  const accs = (globalData?.assets?.accounts || []).filter(a => !hiddenAccounts.includes(a.name));
  const defAcc = ln?.account || findMortgageAccount(accs)?.name || accs[0]?.name || "";
  document.getElementById("loan-modal-title").textContent = ln ? `編輯貸款：${ln.name}` : "新增貸款追蹤";
  document.getElementById("ln-name").value = ln?.name || "";
  document.getElementById("ln-acc").innerHTML = `<option value="">（不綁定帳戶）</option>` + accs.map(a => `<option value="${esc(a.name)}" ${a.name === defAcc ? "selected" : ""}>${esc(a.name)}</option>`).join("");
  document.getElementById("ln-total").value = ln?.total ?? 0;
  document.getElementById("ln-rate").value = ln?.rate ?? 1.775;
  document.getElementById("ln-months").value = ln?.months ?? 360;
  document.getElementById("ln-paid-months").value = ln?.paidMonths ?? 0;
  document.getElementById("ln-pay-day").value = ln?.payDay ?? 15;
  document.getElementById("ln-monthly").value = ln?.monthlyPayment ?? 0;
  document.getElementById("ln-paid-amt").value = ln?.paidAmount ?? 0;
  loanTierDraft = Array.isArray(ln?.rateTiers) ? ln.rateTiers.map(t => ({ ...t })) : [];
  renderLoanTiersEditor();
  document.getElementById("btn-save-loan").dataset.editIdx = String(editIdx);
  document.getElementById("loan-modal").classList.remove("hidden");
  refreshIcons();
}

document.getElementById("btn-add-loan-modal")?.addEventListener("click", () => openLoanModal(-1));
document.getElementById("btn-ln-add-tier")?.addEventListener("click", () => {
  const last = loanTierDraft[loanTierDraft.length - 1];
  const nextStart = last ? ((parseInt(last.endMonth || "0", 10) || (parseInt(last.startMonth || "1", 10) + 11)) + 1) : 1;
  const defRate = parseFloat(document.getElementById("ln-rate").value) || 1.775;
  loanTierDraft.push({ startMonth: nextStart, endMonth: nextStart + 11, rate: defRate });
  renderLoanTiersEditor();
});
document.getElementById("btn-ln-auto-pmt")?.addEventListener("click", () => {
  const total = parseFloat(document.getElementById("ln-total").value) || 0;
  const paidAmt = parseFloat(document.getElementById("ln-paid-amt").value) || 0;
  const remPrincipal = Math.max(0, total - paidAmt);
  const months = parseInt(document.getElementById("ln-months").value, 10) || 0;
  const paidMonths = parseInt(document.getElementById("ln-paid-months").value, 10) || 0;
  const rate = parseFloat(document.getElementById("ln-rate").value) || 0;
  if (remPrincipal > 0 && months > 0) {
    const pmt = calcSteppedMonthlyPayment(remPrincipal, months, paidMonths, rate, loanTierDraft);
    const curRate = getActiveRateForLoan({ paidMonths, rate, rateTiers: loanTierDraft });
    document.getElementById("ln-monthly").value = pmt;
    window.showToast(`依目前年息 ${curRate}% 試算月還款約 NT$ ${pmt.toLocaleString()}`);
  }
});
document.getElementById("btn-save-loan")?.addEventListener("click", async (e) => {
  const name = document.getElementById("ln-name").value.trim();
  const total = parseFloat(document.getElementById("ln-total").value) || 0;
  if (!name || total <= 0) return window.showToast("請填寫貸款名稱與大於 0 的貸款總額", true);
  const cleanedTiers = loanTierDraft
    .map(t => ({
      startMonth: Math.max(1, parseInt(t.startMonth || "1", 10) || 1),
      endMonth: t.endMonth === "" || t.endMonth === undefined || t.endMonth === null ? "" : Math.max(1, parseInt(t.endMonth, 10) || 1),
      rate: Number(t.rate) || 0
    }))
    .sort((a, b) => a.startMonth - b.startMonth);
  const rec = {
    name,
    account: document.getElementById("ln-acc").value || "",
    total,
    rate: parseFloat(document.getElementById("ln-rate").value) || 0,
    rateTiers: cleanedTiers,
    months: parseInt(document.getElementById("ln-months").value, 10) || 0,
    paidMonths: parseInt(document.getElementById("ln-paid-months").value, 10) || 0,
    payDay: parseInt(document.getElementById("ln-pay-day").value, 10) || 0,
    monthlyPayment: parseFloat(document.getElementById("ln-monthly").value) || 0,
    paidAmount: parseFloat(document.getElementById("ln-paid-amt").value) || 0
  };
  const editIdx = parseInt(e.currentTarget.dataset.editIdx || "-1", 10);
  if (editIdx >= 0 && loans[editIdx]) loans[editIdx] = rec;
  else loans.push(rec);
  await savePreferences();
  document.getElementById("loan-modal").classList.add("hidden");
  renderLoansList();
  window.showToast("已儲存貸款設定");
});

function calcSubMonthlyShare(sub) {
  const amt = Math.max(0, Number(sub.amount) || 0);
  const monthlyRaw = sub.cycle === "yearly" ? (amt / 12) : amt;
  if (sub.splitType === "shared") {
    const people = Math.max(2, parseInt(sub.people || "2", 10));
    return Math.round((monthlyRaw / people) * 100) / 100;
  }
  return Math.round(monthlyRaw * 100) / 100;
}

function renderSubscriptionsList() {
  renderHomeCards();
  const box = document.getElementById("sub-items-list");
  const sumEl = document.getElementById("sub-calc-summary");
  if (!box) return;
  let totalPersonalMonthly = 0;
  if (!subscriptions.length) {
    box.innerHTML = `<div class="text-slate-400 text-center py-3">尚未新增訂閱項目，可在上方新增。</div>`;
  } else {
    box.innerHTML = subscriptions.map((sub, idx) => {
      const myShare = calcSubMonthlyShare(sub);
      totalPersonalMonthly += myShare;
      const cycleTxt = sub.cycle === "yearly" ? `年付 $${Number(sub.amount || 0).toLocaleString()}` : `月付 $${Number(sub.amount || 0).toLocaleString()}`;
      const splitTxt = sub.splitType === "shared"
        ? `${esc(sub.people || 2)} 人平分${sub.who ? "（" + esc(sub.who) + "）" : ""}`
        : "個人付費";
      const remindTxt = sub.remindDay ? ` · 每月 ${esc(sub.remindDay)} 號提醒收款` : "";
      return `
        <div class="p-2.5 rounded-xl bg-slate-800/40 border space-y-1">
          <div class="flex justify-between items-center gap-2">
            <div class="font-bold text-sm truncate">${esc(sub.name)}</div>
            <div class="flex items-center gap-2 shrink-0">
              <span class="font-extrabold text-cyan-400">每月 $${myShare.toLocaleString()}</span>
              <button type="button" data-sub-del="${idx}" class="text-rose-400 font-bold text-[11px]">刪除</button>
            </div>
          </div>
          <div class="text-[11px] text-slate-400">${cycleTxt} · ${splitTxt}${sub.interval ? " · 區間：" + esc(sub.interval) : ""}${remindTxt}</div>
        </div>`;
    }).join("");
  }
  if (sumEl) {
    sumEl.textContent = `訂閱共 ${subscriptions.length} 項 · 您每月個人分攤合計：NT$ ${Math.round(totalPersonalMonthly).toLocaleString()}`;
  }
  box.querySelectorAll("[data-sub-del]").forEach(btn => btn.addEventListener("click", async () => {
    subscriptions.splice(parseInt(btn.dataset.subDel, 10), 1);
    await savePreferences();
    renderSubscriptionsList();
  }));
}

function openSubscriptionManager() {
  document.getElementById("sub-shared-opts")?.classList.toggle("hidden", document.getElementById("sub-item-split")?.value !== "shared");
  renderSubscriptionsList();
  document.getElementById("sub-manager-modal").classList.remove("hidden");
  if (window.lucide) window.lucide.createIcons();
}

document.addEventListener("click", (e) => {
  const id = e.target?.closest?.("#btn-open-sub-mgr, #btn-sub-card-entry, #btn-ed-open-sub")?.id;
  if (id) {
    openSubscriptionManager();
  }
});
document.getElementById("sub-item-split")?.addEventListener("change", (e) => {
  document.getElementById("sub-shared-opts")?.classList.toggle("hidden", e.target.value !== "shared");
});
document.getElementById("btn-add-sub-item")?.addEventListener("click", async () => {
  const name = document.getElementById("sub-item-name").value.trim();
  const amount = parseFloat(document.getElementById("sub-item-amt").value) || 0;
  if (!name || amount <= 0) return window.showToast("請輸入訂閱名稱與大於 0 的金額", true);
  subscriptions.push({
    name,
    amount,
    cycle: document.getElementById("sub-item-cycle").value || "monthly",
    splitType: document.getElementById("sub-item-split").value || "personal",
    people: parseInt(document.getElementById("sub-item-people").value, 10) || 2,
    who: document.getElementById("sub-item-who").value.trim(),
    interval: document.getElementById("sub-item-interval").value.trim(),
    remindDay: parseInt(document.getElementById("sub-item-remind-day").value, 10) || 0
  });
  document.getElementById("sub-item-name").value = "";
  document.getElementById("sub-item-amt").value = "0";
  document.getElementById("sub-item-interval").value = "";
  document.getElementById("sub-item-remind-day").value = "";
  await savePreferences();
  renderSubscriptionsList();
  window.showToast("已加入訂閱項目");
});
document.getElementById("btn-apply-sub-to-salary")?.addEventListener("click", async () => {
  const mIdx = parseInt(selectMonth.value || "0", 10);
  const totalSub = subscriptions.reduce((s, x) => s + calcSubMonthlyShare(x), 0);
  if (!globalData.salary) globalData.salary = {};
  if (!Array.isArray(globalData.salary.subscription)) globalData.salary.subscription = [];
  const n = (globalData.assets?.months || []).length;
  while (globalData.salary.subscription.length < n) globalData.salary.subscription.push(0);
  globalData.salary.subscription[mIdx] = Math.round(totalSub);
  syncSalaryTotals(mIdx);
  await savePreferences();
  await saveOverviewCloud();
  document.getElementById("sub-manager-modal").classList.add("hidden");
  renderAll();
  window.showToast(`已將每月訂閱分攤 NT$ ${Math.round(totalSub).toLocaleString()} 套用至薪資分配`);
});

(function () {
  var btn = document.getElementById("btn-theme"); if (!btn) return;
  var KEY = "themeMode", order = ["auto", "light", "dark", "time"],
      labels = { auto: "外觀：跟隨系統", light: "外觀：日間模式", dark: "外觀：夜間模式", time: "外觀：依時間（06–18 日間）" };
  function mode() { try { var v = localStorage.getItem(KEY) || "auto"; return labels[v] ? v : "auto"; } catch (e) { return "auto"; } }
  function render() {
    var spans = btn.querySelectorAll("span");
    var targetSpan = spans[spans.length - 1];
    if (targetSpan) targetSpan.textContent = labels[mode()];
    if (window.lucide) lucide.createIcons();
  }
  btn.addEventListener("click", function () {
    var m = order[(order.indexOf(mode()) + 1) % order.length];
    try { localStorage.setItem(KEY, m); } catch (e) {}
    window.__applyTheme(); render(); window.showToast(labels[m]);
  });
  render();
})();
