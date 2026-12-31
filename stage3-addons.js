import { getApps } from "https://www.gstatic.com/firebasejs/10.9.0/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/10.9.0/firebase-auth.js";
import {
  getFirestore, doc, getDoc, setDoc, collection, addDoc, updateDoc, deleteDoc,
  query, where, getDocs, writeBatch, deleteField
} from "https://www.gstatic.com/firebasejs/10.9.0/firebase-firestore.js";
import {
  PhotoDB, CSV_HEADERS, toCsvLine, decodeCsvBuffer, parseMozeCsv, pairMozeTransfers,
  buildMozeCsvString, computePreMonthSnapshots, normalizeIsoDate, monthLabelToYmPrefix,
  getDayDiffLocal, fmtLocalIso, normalizeOverviewArrays, round2, refreshIcons,
  getNetTxAmount, applyLockedFxToTx, detectAccountCurrency, computeSingleTxAccountDeltas,
  suggestSimilarAccountMatches, classifyCsvDuplicates, buildMozeReconciliationReport,
  recomputeBalancesFromRecords, annotateSimultaneousDraftDuplicates, sparkQuota
} from "./js/utils.js?v=3";

const app = getApps()[0];
const auth = getAuth(app);
const db = getFirestore(app);

const BACKUP_META_KEY = "mozeLastBackupIso";
const LAST_MOZE_RECON_KEY = "valtLastMozeReconV2";
const BACKUP_INTERVAL_DAYS = 7;

let notifyRules = [];
let pendingDrafts = [];
let stage3Booted = false;
let moreButtonsBound = false;

const yieldUI = () => new Promise((r) => setTimeout(r, 16));

function ensurePhotoDbHandle() {
  window.__PhotoDB = PhotoDB;
  return PhotoDB;
}

function bootStage3() {
  if (stage3Booted) return;
  const state = window.__FINANCE_APP__?.getState?.();
  if (state && state.currentUser && document.getElementById("more-open-drafts")) {
    stage3Booted = true;
    initStage3(state.currentUser);
  }
}

window.addEventListener("finance:ready", bootStage3);
window.addEventListener("finance:render", bootStage3);
window.addEventListener("finance:logout", () => {
  notifyRules = [];
  pendingDrafts = [];
  stage3Booted = false;
  try { localStorage.removeItem(LAST_MOZE_RECON_KEY); } catch (e) {}
});
bootStage3();

async function initStage3(user) {
  bindMoreButtons();
  injectStage3Modals();
  await loadNotifyRules(user.uid);
  await fetchPendingDrafts(user.uid);
  checkPeriodicBackupReminder();
}

function bindMoreButtons() {
  if (moreButtonsBound) return;
  moreButtonsBound = true;
  document.getElementById("more-open-drafts")?.addEventListener("click", async () => {
    if (auth.currentUser) await fetchPendingDrafts(auth.currentUser.uid);
    renderDraftsModal();
    document.getElementById("drafts-modal").classList.remove("hidden");
    refreshIcons();
  });
  document.getElementById("more-open-csv")?.addEventListener("click", () => {
    document.getElementById("csv-modal").classList.remove("hidden");
    refreshIcons();
  });
  document.getElementById("more-open-photos")?.addEventListener("click", openPhotoModal);
  document.getElementById("more-open-invoice")?.addEventListener("click", openInvoiceModal);
  document.getElementById("more-open-wizard")?.addEventListener("click", () => {
    openSettlementWizard();
  });
  document.getElementById("more-open-health")?.addEventListener("click", openHealthCheckModal);
  document.getElementById("btn-open-app-manual")?.addEventListener("click", () => openAppManualModal("beginner"));
  document.getElementById("btn-open-shortcut-guide-inline")?.addEventListener("click", () => openAppManualModal("shortcut"));
}

function checkPeriodicBackupReminder() {
  const lastIso = localStorage.getItem(BACKUP_META_KEY);
  const daysPassed = lastIso ? Math.floor((Date.now() - new Date(lastIso).getTime()) / 86400000) : 999;
  if (daysPassed < BACKUP_INTERVAL_DAYS || document.getElementById("backup-reminder-banner")) return;

  const ledgerSec = document.getElementById("tab-ledger");
  if (!ledgerSec) return;

  const banner = document.createElement("div");
  banner.id = "backup-reminder-banner";
  banner.className = "glass-card p-3 border border-emerald-500/30 bg-emerald-500/10 flex items-center justify-between gap-2 text-xs";
  banner.innerHTML = `
    <div>
      <div class="font-bold text-emerald-400">CSV 定期備份提醒</div>
      <div class="text-slate-300">${lastIso ? `距上次匯出已過 ${daysPassed} 天` : "尚未匯出過 CSV 備份"}，可產出存至雲端硬碟。</div>
    </div>
    <div class="flex gap-1.5 shrink-0">
      <button id="btn-do-periodic-backup" class="px-2.5 py-1.5 rounded-xl btn-primary font-bold">立即產出</button>
      <button id="btn-dismiss-backup" class="px-2.5 py-1.5 rounded-xl btn-secondary">稍後</button>
    </div>
  `;
  ledgerSec.insertBefore(banner, ledgerSec.firstChild);

  document.getElementById("btn-do-periodic-backup").addEventListener("click", () => {
    document.getElementById("btn-export-csv")?.click();
    localStorage.setItem(BACKUP_META_KEY, new Date().toISOString());
    banner.remove();
    window.showToast("已產出 CSV，請選擇存入您的雲端硬碟");
  });
  document.getElementById("btn-dismiss-backup").addEventListener("click", () => banner.remove());
}

function injectStage3Modals() {
  if (document.getElementById("drafts-modal")) return;
  const wrap = document.createElement("div");
  wrap.innerHTML = `
  <div id="drafts-modal" role="dialog" aria-modal="true" class="hidden fixed inset-0 z-50 bg-black/60 flex items-end sm:items-center justify-center p-0 sm:p-4">
    <div class="modal-sheet w-full max-w-lg p-5 space-y-3 max-h-[92vh] overflow-y-auto text-xs">
      <div class="flex justify-between items-center border-b pb-2.5">
        <h3 class="text-base font-bold flex items-center gap-1.5"><i data-lucide="bell-ring" class="w-4 h-4 text-amber-400"></i> iOS 捷徑通知草稿箱</h3>
        <div class="flex items-center gap-1.5">
          <button type="button" id="btn-drafts-open-shortcut-guide" class="px-2.5 py-1 rounded-lg btn-secondary text-[11px] font-bold text-cyan-400">iPhone 捷徑教學</button>
          <button aria-label="關閉視窗" onclick="document.getElementById('drafts-modal').classList.add('hidden')" class="text-slate-400 p-1"><i data-lucide="x" class="w-5 h-5"></i></button>
        </div>
      </div>
      <div class="p-2.5 rounded-xl bg-amber-500/10 border border-amber-500/20 text-xs text-slate-300 leading-relaxed">
        收到<b>銀行 App／行動支付（Apple Pay、LINE Pay、街口）／LINE 刷卡通知</b>後會自動出現於此。同時間（5 分鐘內）若多個 App 推播同一筆消費，系統會自動標記多餘項目為<b>「重複」</b>。
      </div>
      <div id="drafts-dup-banner" class="hidden"></div>
      <div id="drafts-list" class="space-y-2.5"></div>
      <div id="draft-editor-box" class="hidden p-3 rounded-2xl bg-slate-800/60 border space-y-2.5"></div>
      <div class="pt-2 border-t space-y-1.5">
        <div class="font-bold text-slate-300">已記憶的自動帶入規則 (<span id="rule-count">0</span>)</div>
        <div id="notify-rules-list" class="space-y-1 max-h-36 overflow-y-auto"></div>
      </div>
    </div>
  </div>

  <div id="csv-modal" role="dialog" aria-modal="true" class="hidden fixed inset-0 z-50 bg-black/60 flex items-end sm:items-center justify-center p-0 sm:p-4">
    <div class="modal-sheet w-full max-w-lg p-5 space-y-3 max-h-[92vh] overflow-y-auto text-xs">
      <div class="flex justify-between items-center border-b pb-2.5">
        <h3 class="text-base font-bold flex items-center gap-1.5"><i data-lucide="file-spreadsheet" class="w-4 h-4 text-emerald-400"></i> CSV 轉移與備份</h3>
        <button aria-label="關閉視窗" onclick="document.getElementById('csv-modal').classList.add('hidden')" class="text-slate-400 p-1"><i data-lucide="x" class="w-5 h-5"></i></button>
      </div>

      <div class="p-3 rounded-2xl bg-slate-800/50 border space-y-2">
        <div class="font-bold text-emerald-400">一、匯出標準 16 欄位 CSV 與範本</div>
        <p class="text-slate-400">產出標準 16 欄位 UTF-8 CSV（僅文字，不含照片），匯出時可選「存到本機」或「分享／寄信」，也可先下載範本查看格式。</p>
        <div class="grid grid-cols-2 gap-2">
          <button id="btn-export-csv" class="w-full py-2.5 rounded-xl btn-secondary font-bold">下載 CSV 備份</button>
          <button id="btn-download-csv-template" class="w-full py-2.5 rounded-xl btn-secondary font-bold">下載 CSV 範本</button>
        </div>
      </div>

      <div class="p-3 rounded-2xl bg-slate-800/50 border space-y-2.5">
        <div class="flex items-center justify-between gap-2">
          <div class="font-bold text-cyan-400">二、MOZE / 歷史 CSV 無痛匯入</div>
          <button type="button" id="btn-open-last-recon" class="px-2 py-1 rounded-lg btn-secondary text-[11px] font-bold">上次對帳表</button>
        </div>
        <p class="text-slate-400">支援 UTF-8 / Big5、未來分期自動區隔、外幣刷台幣卡主幣別保護，並提供<b>相似帳戶／信用卡一鍵批次對應</b>與<b>重複明細批次處理</b>。</p>
        <input type="file" id="inp-moze-csv" accept=".csv,text/csv" class="w-full p-2">
        <div class="grid grid-cols-2 gap-1.5 pt-0.5">
          <label class="p-2 rounded-xl border border-cyan-500/30 bg-slate-900/40 cursor-pointer flex items-start gap-1.5">
            <input type="radio" name="csv-import-mode" value="rebuild" checked class="mt-0.5">
            <span><b class="text-cyan-300 block">完整重建（MOZE 轉移）</b><span class="text-[10px] text-slate-400">錨定初始金額並反推當月期初快照</span></span>
          </label>
          <label class="p-2 rounded-xl border border-slate-700/60 bg-slate-900/40 cursor-pointer flex items-start gap-1.5">
            <input type="radio" name="csv-import-mode" value="incremental" class="mt-0.5">
            <span><b class="text-emerald-300 block">增量補入（日常補帳）</b><span class="text-[10px] text-slate-400">僅寫入新明細，不覆蓋既有餘額快照</span></span>
          </label>
        </div>
        <div class="flex flex-col gap-1.5">
          <label class="flex items-center gap-2"><input type="checkbox" id="chk-csv-import-tx" checked> <span>寫入交易明細至 Firestore（Multiset 智慧過濾重複，保留同日多筆合法消費）</span></label>
          <label class="flex items-center gap-2"><input type="checkbox" id="chk-csv-auto-cat" checked> <span>自動建立 CSV 中尚未存在的主類別與子類別</span></label>
          <label class="flex items-center gap-2"><input type="checkbox" id="chk-csv-recalc-bal" checked> <span>依全部紀錄加總（含初始金額，不含未來分期）更新當月帳戶期初快照</span></label>
        </div>
        <div id="csv-preview-box" class="hidden p-2.5 rounded-xl bg-slate-900/60 border space-y-1.5"></div>
        <div id="csv-progress-wrap" class="hidden p-2.5 rounded-xl bg-slate-900/60 border space-y-1.5">
          <div class="flex justify-between text-xs font-bold">
            <span id="csv-progress-label" class="text-cyan-400">準備匯入...</span>
            <span id="csv-progress-pct" class="text-slate-300">0%</span>
          </div>
          <div class="w-full h-2.5 rounded-full bg-slate-700/60 overflow-hidden">
            <div id="csv-progress-bar" class="h-full rounded-full transition-all duration-150" style="width:0%;background:linear-gradient(90deg,#528580,#5b8291)"></div>
          </div>
        </div>
        <button id="btn-run-csv-import" disabled class="w-full py-2.5 rounded-xl btn-primary font-bold disabled:opacity-40">請先選擇 CSV 檔案</button>
      </div>
    </div>
  </div>

  <div id="wizard-modal" role="dialog" aria-modal="true" class="hidden fixed inset-0 z-50 bg-black/60 flex items-end sm:items-center justify-center p-0 sm:p-4">
    <div class="modal-sheet w-full max-w-lg p-5 space-y-3 max-h-[92vh] overflow-y-auto text-xs">
      <div class="flex justify-between items-center border-b pb-2.5">
        <h3 class="text-base font-bold flex items-center gap-1.5"><i data-lucide="clipboard-check" class="w-4 h-4 text-purple-400"></i> 每月薪資與資產確認精靈</h3>
        <button aria-label="關閉視窗" onclick="document.getElementById('wizard-modal').classList.add('hidden')" class="text-slate-400 p-1"><i data-lucide="x" class="w-5 h-5"></i></button>
      </div>
      <div id="wizard-body" class="space-y-3"></div>
    </div>
  </div>
  `;
  document.body.appendChild(wrap);
  wrap.querySelectorAll('input[name="csv-import-mode"]').forEach(r => {
    r.addEventListener("change", () => {
      const recalcChk = document.getElementById("chk-csv-recalc-bal");
      if (recalcChk) recalcChk.checked = (r.value === "rebuild");
    });
  });
  bindCsvEvents();
}

async function setCsvProgress(pct, labelText) {
  const wrap = document.getElementById("csv-progress-wrap");
  const bar = document.getElementById("csv-progress-bar");
  const pctEl = document.getElementById("csv-progress-pct");
  const lblEl = document.getElementById("csv-progress-label");
  if (!wrap) return;
  wrap.classList.remove("hidden");
  const clamped = Math.max(0, Math.min(100, Math.round(pct)));
  if (bar) bar.style.width = `${clamped}%`;
  if (pctEl) pctEl.textContent = `${clamped}%`;
  if (lblEl && labelText) lblEl.textContent = labelText;
  await yieldUI();
}

function normalizeDateSlash(d) {
  return normalizeIsoDate(d);
}

function normTypeGroup(t) {
  const s = String(t || "").trim();
  if (s === "轉出" || s === "轉入" || s === "轉帳") return "轉帳";
  return s || "支出";
}

function buildTxFingerprint(item) {
  return [
    normalizeDateSlash(item.date),
    String(item.time || "").trim(),
    String(item.account || "").trim(),
    normTypeGroup(item.type),
    String(Math.round(Math.abs(Number(item.amount || 0)) * 100) / 100),
    String(item.name || "").trim()
  ].join("|");
}

// 批次相似帳戶／信用卡對應視窗（免一筆筆點，預設套用系統建議，一鍵批次切換或微調）
function askBatchAccountMapping(suggestions, existingAccs) {
  return new Promise((resolve) => {
    document.getElementById("csv-acc-map-modal")?.remove();
    const wrap = document.createElement("div");
    wrap.id = "csv-acc-map-modal";
    wrap.setAttribute("role", "dialog");
    wrap.setAttribute("aria-modal", "true");
    wrap.className = "fixed inset-0 bg-black/70 flex items-end sm:items-center justify-center p-0 sm:p-4";
    wrap.style.zIndex = "86";

    const exNames = (existingAccs || []).map(a => typeof a === "string" ? a : a.name).filter(Boolean);
    const strongCount = suggestions.filter(s => s.suggestedAction === "merge").length;
    const sorted = suggestions.slice().sort((a, b) => (b.suggestedAction === "merge" ? 1 : 0) - (a.suggestedAction === "merge" ? 1 : 0) || b.score - a.score);

    const buildOptionVal = (s) => s.suggestedAction === "merge" && s.suggestedTarget ? `merge::${s.suggestedTarget}` : "create";

    wrap.innerHTML = `
      <div class="modal-sheet w-full max-w-xl px-5 max-h-[90vh] text-xs">
        <div class="flex justify-between items-center border-b">
          <div>
            <h3 class="text-base font-bold text-cyan-400">批次處理匯入帳戶／信用卡（共 ${sorted.length} 個）</h3>
            <p class="text-[11px] text-slate-400 mt-0.5">
              偵測到 <b class="text-amber-300">${strongCount}</b> 個與既有帳戶／信用卡疑似相同，系統已預填建議處理方式，您只需一鍵套用或微調下拉選單。
            </p>
          </div>
          <button type="button" id="amap-close-x" class="text-slate-400 p-1">✕</button>
        </div>

        <div class="modal-scroll-body space-y-2.5">
          <div class="flex flex-wrap gap-1.5 pb-1">
            <button type="button" id="amap-preset-suggest" class="px-2.5 py-1.5 rounded-lg btn-primary text-[11px] font-bold">套用全部系統建議（推薦）</button>
            <button type="button" id="amap-preset-create" class="px-2.5 py-1.5 rounded-lg btn-secondary text-[11px] font-bold">全部建立為新帳戶</button>
            <button type="button" id="amap-preset-skip-new" class="px-2.5 py-1.5 rounded-lg btn-secondary text-[11px] font-bold">僅合併相似，其餘略過</button>
          </div>

          <div class="space-y-2">
            ${sorted.map((s, idx) => {
              const isMerge = s.suggestedAction === "merge";
              const defVal = buildOptionVal(s);
              return `
                <div class="p-2.5 rounded-xl border ${isMerge ? "border-amber-500/40 bg-amber-500/5" : "border-slate-700/60 bg-slate-800/40"} space-y-1.5">
                  <div class="flex items-center justify-between gap-2">
                    <div class="min-w-0">
                      <span class="font-bold text-sm text-slate-100">${escHtml(s.incomingName)}</span>
                      <span class="ml-1 px-1.5 py-0.5 rounded bg-slate-700/60 text-[10px] font-bold text-slate-300">${escHtml(s.incomingCurrency || "TWD")}</span>
                    </div>
                    <span class="shrink-0 text-[10px] font-bold px-2 py-0.5 rounded-full ${isMerge ? "bg-amber-500/20 text-amber-300" : "bg-cyan-500/20 text-cyan-300"}">
                      ${isMerge ? `系統建議：合併（${s.score}%）` : "系統建議：建新帳戶"}
                    </span>
                  </div>
                  <div class="text-[11px] text-slate-400">${escHtml(s.reason)}</div>
                  <select class="amap-sel w-full p-1.5 text-xs font-semibold" data-aidx="${idx}" data-inc="${escHtml(s.incomingName)}" data-suggest="${escHtml(defVal)}">
                    <option value="create" ${defVal === "create" ? "selected" : ""}>＋ 建立新帳戶「${escHtml(s.incomingName)}」</option>
                    <option value="skip">✕ 略過此帳戶的明細</option>
                    ${exNames.map(en => {
                      const val = `merge::${en}`;
                      const tag = (isMerge && en === s.suggestedTarget) ? "（系統建議）" : "";
                      return `<option value="${escHtml(val)}" ${defVal === val ? "selected" : ""}>⇄ 合併至既有「${escHtml(en)}」${tag}</option>`;
                    }).join("")}
                  </select>
                </div>`;
            }).join("")}
          </div>
        </div>

        <div class="modal-sticky-foot grid grid-cols-2 gap-2">
          <button type="button" id="amap-cancel" class="py-2.5 rounded-xl btn-secondary font-bold">取消匯入</button>
          <button type="button" id="amap-confirm" class="py-2.5 rounded-xl btn-primary font-bold">套用批次設定並繼續</button>
        </div>
      </div>
    `;

    document.body.appendChild(wrap);
    let settled = false;
    const onKey = (ev) => {
      if (ev.key === "Escape" && !document.getElementById("lock-screen")) finish(null);
    };
    const obs = new MutationObserver(() => {
      if (wrap.classList.contains("hidden") || !wrap.isConnected) finish(null);
    });
    const finish = (result) => {
      if (settled) return;
      settled = true;
      obs.disconnect();
      window.removeEventListener("keydown", onKey);
      wrap.remove();
      resolve(result);
    };
    obs.observe(wrap, { attributes: true, attributeFilter: ["class"] });
    window.addEventListener("keydown", onKey);
    wrap.addEventListener("click", (e) => { if (e.target === wrap) finish(null); });

    wrap.querySelector("#amap-preset-suggest").onclick = () => {
      wrap.querySelectorAll(".amap-sel").forEach(sel => { sel.value = sel.dataset.suggest || "create"; });
    };
    wrap.querySelector("#amap-preset-create").onclick = () => {
      wrap.querySelectorAll(".amap-sel").forEach(sel => { sel.value = "create"; });
    };
    wrap.querySelector("#amap-preset-skip-new").onclick = () => {
      wrap.querySelectorAll(".amap-sel").forEach(sel => {
        const sug = sel.dataset.suggest || "create";
        sel.value = sug.startsWith("merge::") ? sug : "skip";
      });
    };
    wrap.querySelector("#amap-close-x").onclick = () => finish(null);
    wrap.querySelector("#amap-cancel").onclick = () => finish(null);
    wrap.querySelector("#amap-confirm").onclick = () => {
      const mapping = {};
      wrap.querySelectorAll(".amap-sel").forEach(sel => {
        const inc = sel.dataset.inc;
        const val = sel.value;
        if (val.startsWith("merge::")) mapping[inc] = { action: "merge", target: val.slice(7) };
        else if (val === "skip") mapping[inc] = { action: "skip", target: "" };
        else mapping[inc] = { action: "create", target: inc };
      });
      finish(mapping);
    };
  });
}

// 批次確認疑似重複交易視窗（一鍵「套用系統建議 / 全部略過 / 全部匯入」，Esc/取消不卡死）
function askConfirmSuspectDuplicates(suspectItems) {
  return new Promise((resolve) => {
    document.getElementById("csv-dup-confirm-modal")?.remove();
    const wrap = document.createElement("div");
    wrap.id = "csv-dup-confirm-modal";
    wrap.setAttribute("role", "dialog");
    wrap.setAttribute("aria-modal", "true");
    wrap.className = "fixed inset-0 bg-black/70 flex items-end sm:items-center justify-center p-0 sm:p-4";
    wrap.style.zIndex = "85";

    wrap.innerHTML = `
      <div class="modal-sheet w-full max-w-lg px-5 max-h-[90vh] text-xs">
        <div class="flex justify-between items-center border-b">
          <div>
            <h3 class="text-base font-bold text-amber-400">批次處理 ${suspectItems.length} 筆疑似重複明細</h3>
            <p class="text-[11px] text-slate-400 mt-0.5">同份 CSV 內同日多次消費（如搭兩次捷運）已自動保留；以下為與雲端既有紀錄高度重疊者，預設依系統建議略過。</p>
          </div>
          <button type="button" id="dup-close-x" class="text-slate-400 p-1">✕</button>
        </div>
        <div class="modal-scroll-body space-y-2">
          <div class="flex flex-wrap items-center gap-1.5 pb-1">
            <button type="button" id="dup-preset-suggest" class="px-2.5 py-1 rounded-lg btn-primary text-[11px] font-bold">套用系統建議（略過疑似重複）</button>
            <button type="button" id="dup-check-all" class="px-2.5 py-1 rounded-lg btn-secondary text-[11px] font-bold">全部照常匯入</button>
            <button type="button" id="dup-uncheck-all" class="px-2.5 py-1 rounded-lg btn-secondary text-[11px] font-bold">全部略過</button>
          </div>
          ${suspectItems.map((entry, idx) => {
            const inc = entry.record || entry.incoming;
            const incMeta = [inc.mainCat, inc.subCat, inc.time, inc.tags, inc.note].filter(Boolean).join(" · ");
            const defaultChecked = entry.recommended === "import";
            return `
              <label class="block p-2.5 rounded-xl border border-amber-500/30 bg-slate-800/50 space-y-1 cursor-pointer">
                <div class="flex items-start justify-between gap-2">
                  <div class="flex items-center gap-2 min-w-0">
                    <input type="checkbox" class="csv-dup-chk" data-didx="${idx}" data-rec="${defaultChecked ? "1" : "0"}" ${defaultChecked ? "checked" : ""}>
                    <span class="font-bold text-sm truncate">${escHtml(inc.name || inc.subCat || inc.mainCat || inc.type)}</span>
                  </div>
                  <span class="font-extrabold text-rose-400 shrink-0">${escHtml(inc.currency || "TWD")} ${Math.abs(Number(inc.amount || 0)).toLocaleString()}</span>
                </div>
                <div class="pl-5 space-y-0.5 text-[11px]">
                  <div class="text-cyan-400">• ${escHtml(inc.date)} · ${escHtml(inc.account)}${incMeta ? " · " + escHtml(incMeta) : ""}</div>
                  <div class="text-amber-300/90">• 判斷依據：${escHtml(entry.reason || "與雲端既有明細相近")}（建議：${defaultChecked ? "匯入" : "略過"}）</div>
                </div>
              </label>
            `;
          }).join("")}
        </div>
        <div class="modal-sticky-foot grid grid-cols-2 gap-2">
          <button type="button" id="dup-cancel-btn" class="py-2.5 rounded-xl btn-secondary font-bold">取消匯入</button>
          <button type="button" id="dup-confirm-btn" class="py-2.5 rounded-xl btn-primary font-bold">確認並寫入雲端</button>
        </div>
      </div>
    `;

    document.body.appendChild(wrap);
    let settled = false;
    const onKey = (ev) => {
      if (ev.key === "Escape" && !document.getElementById("lock-screen")) finish(null);
    };
    const obs = new MutationObserver(() => {
      if (wrap.classList.contains("hidden") || !wrap.isConnected) finish(null);
    });
    const finish = (chosenList) => {
      if (settled) return;
      settled = true;
      obs.disconnect();
      window.removeEventListener("keydown", onKey);
      wrap.remove();
      resolve(chosenList);
    };
    obs.observe(wrap, { attributes: true, attributeFilter: ["class"] });
    window.addEventListener("keydown", onKey);
    wrap.addEventListener("click", (e) => { if (e.target === wrap) finish(null); });

    wrap.querySelector("#dup-preset-suggest").onclick = () => {
      wrap.querySelectorAll(".csv-dup-chk").forEach(c => { c.checked = c.dataset.rec === "1"; });
    };
    wrap.querySelector("#dup-check-all").onclick = () => {
      wrap.querySelectorAll(".csv-dup-chk").forEach(c => { c.checked = true; });
    };
    wrap.querySelector("#dup-uncheck-all").onclick = () => {
      wrap.querySelectorAll(".csv-dup-chk").forEach(c => { c.checked = false; });
    };
    wrap.querySelector("#dup-close-x").onclick = () => finish(null);
    wrap.querySelector("#dup-cancel-btn").onclick = () => finish(null);
    wrap.querySelector("#dup-confirm-btn").onclick = () => {
      const selected = [];
      wrap.querySelectorAll(".csv-dup-chk:checked").forEach(c => {
        const idx = parseInt(c.dataset.didx, 10);
        const entry = suspectItems[idx];
        if (entry) selected.push(entry.record || entry.incoming);
      });
      finish(selected);
    };
  });
}

// 帳務準則 #4：《MOZE CSV vs VALT 即時餘額》逐帳戶對帳表
function showMozeReconciliationModal(reconData) {
  let data = reconData;
  if (!data) {
    try { data = JSON.parse(localStorage.getItem(LAST_MOZE_RECON_KEY) || "null"); } catch (e) {}
  }
  if (!data || !data.accBalances) {
    return window.showToast("尚未有 MOZE CSV 匯入紀錄可供對帳", true);
  }
  const state = window.__FINANCE_APP__?.getState?.();
  const months = state?.globalData?.assets?.months || [];
  const selEl = document.getElementById("select-month");
  const cutoffIso = normalizeIsoDate(data.asOfDate || fmtLocalIso());
  const cutoffYm = cutoffIso ? cutoffIso.slice(0, 7) : "";
  // 優先對齊匯入基準日所在月份（避免使用者停在歷史月份時誤拿舊月快照對帳）
  let mIdx = cutoffYm ? months.findIndex(lbl => monthLabelToYmPrefix(lbl) === cutoffYm) : -1;
  if (mIdx < 0) mIdx = parseInt(selEl?.value || "0", 10);
  const mLabel = months[mIdx] || selEl?.options?.[mIdx]?.text || "";
  const ymPrefix = monthLabelToYmPrefix(mLabel) || cutoffYm;
  const accList = state?.globalData?.assets?.accounts || [];
  const accCurMap = {};
  accList.forEach(a => { if (a?.name) accCurMap[a.name] = a.currency || detectAccountCurrency(a.name); });
  const rates = state?.forexRates || { JPY: 0.21, KRW: 0.024, USD: 32.2 };
  const myEmail = (state?.currentUser?.email || auth.currentUser?.email || "").toLowerCase();
  const sharedPool = Array.isArray(state?.allSharedTx) ? state.allSharedTx : (state?.sharedTx || []);
  const allRelevantTx = [
    ...(state?.personalTx || []),
    ...sharedPool.filter(t => myEmail && (t.payerEmail || "").toLowerCase() === myEmail)
  ];

  // 計算 VALT 當月即時餘額 = 當月期初快照 + 截至基準日之當月明細淨變動（含共同帳本本人付款，與資產頁 100% 同步）
  const liveBalances = {};
  accList.forEach(a => { liveBalances[a.name] = Number(a.values?.[mIdx] || 0); });
  allRelevantTx.forEach(tx => {
    const d = normalizeIsoDate(tx.date || "");
    if (!ymPrefix || !d.startsWith(ymPrefix) || tx.type === "初始金額") return;
    if (cutoffIso && ymPrefix === cutoffYm && d > cutoffIso) return;
    const deltas = computeSingleTxAccountDeltas(tx, accCurMap, rates);
    Object.entries(deltas).forEach(([accName, delta]) => {
      liveBalances[accName] = round2((liveBalances[accName] || 0) + delta);
    });
  });

  const rows = buildMozeReconciliationReport(
    data.accBalances,
    liveBalances,
    { ...accCurMap, ...(data.currenciesByAcc || {}) },
    data.futureByAcc || {}
  );
  const mismatchCount = rows.filter(r => !r.ok).length;

  document.getElementById("moze-recon-modal")?.remove();
  const wrap = document.createElement("div");
  wrap.id = "moze-recon-modal";
  wrap.setAttribute("role", "dialog");
  wrap.setAttribute("aria-modal", "true");
  wrap.className = "fixed inset-0 bg-black/70 flex items-end sm:items-center justify-center p-0 sm:p-4";
  wrap.style.zIndex = "88";
  wrap.innerHTML = `
    <div class="modal-sheet w-full max-w-xl px-5 max-h-[90vh] text-xs">
      <div class="flex justify-between items-center border-b">
        <div>
          <h3 class="text-base font-bold ${mismatchCount === 0 ? "text-emerald-400" : "text-amber-400"}">MOZE CSV vs VALT 逐帳戶對帳表</h3>
          <p class="text-[11px] text-slate-400 mt-0.5">
            核對月份：${escHtml(mLabel || ymPrefix)}（截至 ${escHtml(cutoffIso)}）· ${mismatchCount === 0 ? "✓ 全部帳戶餘額 NT$ 0 誤差！" : `發現 ${mismatchCount} 個帳戶有差異，紅字標示供排查`}
            ${data.futureCount ? ` · 已自動區隔 ${data.futureCount} 筆未來分期` : ""}
          </p>
        </div>
        <button type="button" id="recon-close-x" class="text-slate-400 p-1">✕</button>
      </div>
      <div class="modal-scroll-body space-y-2">
        <div class="overflow-x-auto">
          <table class="w-full text-left border-collapse text-[11px]">
            <thead>
              <tr class="border-b border-slate-700/70 text-slate-400">
                <th class="py-1.5 pr-2">帳戶</th>
                <th class="py-1.5 px-2 text-right">MOZE 基準</th>
                <th class="py-1.5 px-2 text-right">VALT 即時</th>
                <th class="py-1.5 pl-2 text-right">差額</th>
              </tr>
            </thead>
            <tbody>
              ${rows.map(r => `
                <tr class="border-b border-slate-800/60 ${r.ok ? "" : "bg-rose-500/10"}">
                  <td class="py-1.5 pr-2">
                    <div class="font-bold text-slate-200">${escHtml(r.account)} <span class="text-[10px] text-slate-400">${escHtml(r.currency)}</span></div>
                    <div class="text-[10px] ${r.ok ? "text-emerald-400" : "text-rose-300"}">${escHtml(r.note)}</div>
                  </td>
                  <td class="py-1.5 px-2 text-right font-mono">${r.mozeBalance.toLocaleString()}</td>
                  <td class="py-1.5 px-2 text-right font-mono">${r.valtBalance.toLocaleString()}</td>
                  <td class="py-1.5 pl-2 text-right font-mono font-bold ${r.ok ? "text-emerald-400" : "text-rose-400"}">${r.diff > 0 ? "+" : ""}${r.diff.toLocaleString()}</td>
                </tr>`).join("")}
            </tbody>
          </table>
        </div>
      </div>
      <div class="modal-sticky-foot">
        <button type="button" id="recon-ok-btn" class="w-full py-2.5 rounded-xl btn-primary font-bold">完成檢視</button>
      </div>
    </div>
  `;
  document.body.appendChild(wrap);
  const close = () => wrap.remove();
  wrap.querySelector("#recon-close-x").onclick = close;
  wrap.querySelector("#recon-ok-btn").onclick = close;
  wrap.addEventListener("click", (e) => { if (e.target === wrap) close(); });
}

async function loadNotifyRules(uid) {
  try {
    const snap = await getDoc(doc(db, "users", uid, "settings", "preferences"));
    sparkQuota.recordRead(1);
    if (snap.exists() && Array.isArray(snap.data().notifyRules)) {
      notifyRules = snap.data().notifyRules;
    }
  } catch (e) {}
}

async function saveNotifyRules(uid) {
  await setDoc(doc(db, "users", uid, "settings", "preferences"), { notifyRules }, { merge: true });
  sparkQuota.recordWrite(1);
}

function syncDraftBadgesUI() {
  const badge = document.getElementById("more-draft-badge");
  const dot = document.getElementById("nav-draft-dot");
  const actionable = pendingDrafts.filter(d => !d._autoDup).length || pendingDrafts.length;
  if (badge) {
    badge.textContent = String(actionable);
    badge.classList.toggle("hidden", actionable === 0);
  }
  if (dot) dot.classList.toggle("hidden", actionable === 0);
}

async function fetchPendingDrafts(uid) {
  try {
    const q = query(collection(db, "users", uid, "drafts"), where("status", "==", "pending"));
    const snap = await getDocs(q);
    sparkQuota.recordRead(Math.max(1, snap.size));
    const raw = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
    pendingDrafts = annotateSimultaneousDraftDuplicates(raw, { windowMinutes: 5 });
    syncDraftBadgesUI();
  } catch (e) {}
}

function matchDraftRule(rawText) {
  let matchedRule = null;
  let matchedAccRule = null;
  for (const r of notifyRules) {
    if (!matchedRule && r.keyword && rawText.includes(r.keyword)) matchedRule = r;
    if (!matchedAccRule && r.accountMatch && rawText.includes(r.accountMatch)) matchedAccRule = r;
    if (matchedRule && matchedAccRule) break;
  }
  return {
    account: matchedAccRule?.targetAccount || matchedRule?.targetAccount || "現金",
    mainCat: matchedRule?.mainCat || "飲食",
    subCat: matchedRule?.subCat || "午餐",
    name: matchedRule?.name || matchedRule?.keyword || "",
    keyword: matchedRule?.keyword || "",
    accountMatch: matchedAccRule?.accountMatch || ""
  };
}

function renderDraftsModal() {
  const listEl = document.getElementById("drafts-list");
  const dupBanner = document.getElementById("drafts-dup-banner");
  document.getElementById("draft-editor-box").classList.add("hidden");

  const guideBtn = document.getElementById("btn-drafts-open-shortcut-guide");
  if (guideBtn && !guideBtn.dataset.bound) {
    guideBtn.dataset.bound = "1";
    guideBtn.addEventListener("click", () => {
      document.getElementById("drafts-modal")?.classList.add("hidden");
      openAppManualModal("shortcut");
    });
  }

  // 自動偵測同時間（5 分鐘內）來自銀行 App／行動支付／LINE 刷卡通知之同金額重複草稿
  const annotated = annotateSimultaneousDraftDuplicates(pendingDrafts, { windowMinutes: 5 });
  pendingDrafts = annotated;
  syncDraftBadgesUI();

  const autoDups = annotated.filter(d => d._autoDup);
  if (dupBanner) {
    if (autoDups.length > 0) {
      dupBanner.className = "p-2.5 rounded-xl bg-rose-500/10 border border-rose-500/35 flex items-center justify-between gap-2 text-xs";
      dupBanner.innerHTML = `
        <div class="min-w-0">
          <div class="font-bold text-rose-400">⚡ 自動偵測到 ${autoDups.length} 則同時間重複刷卡通知</div>
          <div class="text-[11px] text-slate-300 mt-0.5">銀行 App／行動支付／LINE 同筆消費已自動標為「重複」，確認主筆入帳時也會自動一併消除。</div>
        </div>
        <button type="button" id="btn-clear-auto-dup-drafts" class="shrink-0 px-2.5 py-1.5 rounded-lg btn-primary font-bold text-[11px]">一鍵清除重複</button>`;
      dupBanner.querySelector("#btn-clear-auto-dup-drafts")?.addEventListener("click", async (ev) => {
        const uid = auth.currentUser?.uid;
        if (!uid) return;
        const b = ev.currentTarget;
        b.disabled = true; b.textContent = "清除中...";
        try {
          const dupIds = new Set(autoDups.map(x => x.id));
          const batch = writeBatch(db);
          autoDups.forEach(x => {
            batch.update(doc(db, "users", uid, "drafts", x.id), {
              status: "duplicate",
              duplicateOf: x._dupOfId || "",
              duplicateReason: x._dupReason || "同時間重複通知"
            });
          });
          await batch.commit();
          sparkQuota.recordWrite(autoDups.length);
          pendingDrafts = pendingDrafts.filter(x => !dupIds.has(x.id));
          renderDraftsModal();
          window.showToast(`已自動清除 ${autoDups.length} 則重複通知草稿`);
        } catch (err) {
          b.disabled = false; b.textContent = "一鍵清除重複";
          window.showToast("清除重複通知失敗，請稍後再試", true);
        }
      });
    } else {
      dupBanner.className = "hidden";
      dupBanner.innerHTML = "";
    }
  }

  if (!annotated.length) {
    listEl.innerHTML = `<div class="text-center text-slate-400 py-5">目前沒有待處理的 iOS 捷徑通知草稿</div>`;
  } else {
    listEl.innerHTML = annotated.map(d => {
      const sug = matchDraftRule(d.rawText || "");
      const chBadge = `<span class="px-1.5 py-0.5 rounded bg-slate-700/70 text-[10px] font-bold text-slate-200">${escHtml(d._channel || "一般通知")}</span>`;
      const dupTag = d._autoDup
        ? `<span class="px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-300 text-[10px] font-bold">重複（自動標記）</span>`
        : (d._dupCount > 0 ? `<span class="px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 text-[10px] font-bold">主筆（含 ${d._dupCount} 則重複通知）</span>` : "");
      return `
        <div class="p-2.5 rounded-2xl ${d._autoDup ? "bg-rose-500/5 border border-rose-500/30 opacity-80" : "bg-slate-800/50 border"} space-y-1.5">
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <div class="flex items-center gap-1.5 flex-wrap">${chBadge}${dupTag}</div>
            <span class="font-extrabold ${d._autoDup ? "text-slate-400 line-through" : "text-amber-400"} shrink-0">NT$ ${Number(d.parsedAmount || 0).toLocaleString()}</span>
          </div>
          <div class="font-medium text-slate-200 leading-relaxed">${escHtml(d.rawText)}</div>
          ${d._autoDup && d._dupReason ? `<div class="text-[11px] text-rose-300">ℹ ${escHtml(d._dupReason)}</div>` : ""}
          <div class="text-xs text-slate-400 flex flex-wrap justify-between items-center gap-1">
            <span>${escHtml(d.parsedDate || "")} ${escHtml(d.parsedTime || "")} · 帶入：${escHtml(sug.account)} / ${escHtml(sug.mainCat)}-${escHtml(sug.subCat)}</span>
            <div class="flex gap-1.5">
              <button data-did="${escHtml(d.id)}" class="btn-edit-draft px-2.5 py-1 rounded ${d._autoDup ? "btn-secondary" : "btn-primary"} font-semibold">${d._autoDup ? "仍要入帳" : "標記/入帳"}</button>
              <button data-did="${escHtml(d.id)}" class="btn-del-draft px-2.5 py-1 rounded btn-secondary text-rose-400">${d._autoDup ? "標記重複移除" : "刪除"}</button>
            </div>
          </div>
        </div>`;
    }).join("");

    listEl.querySelectorAll(".btn-edit-draft").forEach(b => b.addEventListener("click", () => openDraftEditor(b.dataset.did)));
    listEl.querySelectorAll(".btn-del-draft").forEach(b => b.addEventListener("click", async () => {
      const did = b.dataset.did;
      const target = pendingDrafts.find(x => x.id === did);
      if (target?._autoDup) {
        await updateDoc(doc(db, "users", auth.currentUser.uid, "drafts", did), { status: "duplicate", duplicateOf: target._dupOfId || "" });
        sparkQuota.recordWrite(1);
      } else {
        await deleteDoc(doc(db, "users", auth.currentUser.uid, "drafts", did));
        sparkQuota.recordDelete(1);
      }
      pendingDrafts = pendingDrafts.filter(x => x.id !== did);
      renderDraftsModal();
      window.showToast(target?._autoDup ? "已標記為重複並移除" : "已刪除草稿");
    }));
  }

  document.getElementById("rule-count").textContent = String(notifyRules.length);
  const rList = document.getElementById("notify-rules-list");
  rList.innerHTML = notifyRules.map((r, idx) => `
    <div class="flex justify-between items-center py-1 px-2 rounded bg-slate-800/40 text-xs">
      <span>關鍵字: <b>${escHtml(r.keyword || "無")}</b> | 卡片字樣: <b>${escHtml(r.accountMatch || "無")}</b> → ${escHtml(r.targetAccount)} (${escHtml(r.mainCat)}/${escHtml(r.subCat)})</span>
      <button data-ridx="${idx}" class="btn-del-rule text-rose-400">移除</button>
    </div>`).join("") || `<div class="text-slate-400">尚無規則，點擊上方草稿「標記/入帳」後會自動記住。</div>`;

  rList.querySelectorAll(".btn-del-rule").forEach(b => b.addEventListener("click", async () => {
    notifyRules.splice(parseInt(b.dataset.ridx, 10), 1);
    await saveNotifyRules(auth.currentUser.uid); renderDraftsModal();
  }));
}

function getLatestSortedTxForDrafts(state) {
  // 草稿確認固定寫入個人帳本，故連結既有紀錄也僅列出個人帳本明細（避免跨帳本誤連）
  const raw = Array.isArray(state.personalTx) ? state.personalTx : [];
  return raw.slice().sort((a, b) => {
    const ta = typeof a.ts === "number" ? a.ts : (Date.parse(`${String(a.date || "").replace(/-/g, "/")} ${a.time || "00:00"}`) || 0);
    const tb = typeof b.ts === "number" ? b.ts : (Date.parse(`${String(b.date || "").replace(/-/g, "/")} ${b.time || "00:00"}`) || 0);
    return tb - ta;
  });
}

function openDraftEditor(draftId) {
  const draft = pendingDrafts.find(d => d.id === draftId);
  if (!draft) return;
  const state = window.__FINANCE_APP__?.getState?.() || {};
  const sug = matchDraftRule(draft.rawText || "");
  const accs = (state.globalData?.assets?.accounts || []).map(a => a.name);
  if (!accs.includes("現金")) accs.unshift("現金");
  const mains = Object.keys(state.categories || {});
  const candidates = getLatestSortedTxForDrafts(state).slice(0, 60);

  const box = document.getElementById("draft-editor-box");
  box.classList.remove("hidden");
  box.innerHTML = `
    <div class="font-bold text-cyan-400">標記通知文字並確認入帳</div>
    <div class="p-2 rounded-xl bg-slate-900/60 border text-slate-100 select-text leading-relaxed">${escHtml(draft.rawText)}</div>
    <div class="flex gap-1.5">
      <button id="btn-pick-kw" class="px-2.5 py-1.5 rounded-lg btn-secondary">反白設為「關鍵字」</button>
      <button id="btn-pick-acc" class="px-2.5 py-1.5 rounded-lg btn-secondary">反白設為「帳戶辨識」</button>
    </div>
    <div class="grid grid-cols-2 gap-2">
      <div><span class="text-slate-400">關鍵字</span><input type="text" id="ed-kw" value="${escHtml(sug.keyword)}" class="w-full p-1.5 mt-0.5"></div>
      <div><span class="text-slate-400">帳戶辨識字</span><input type="text" id="ed-acc-match" value="${escHtml(sug.accountMatch)}" class="w-full p-1.5 mt-0.5"></div>
    </div>
    <div class="grid grid-cols-3 gap-2">
      <div><span class="text-slate-400">金額</span><input type="number" inputmode="decimal" min="0.01" step="any" id="ed-amt" value="${draft.parsedAmount || 0}" class="w-full p-1.5 mt-0.5 font-bold"></div>
      <div><span class="text-slate-400">對應帳戶</span><select id="ed-acc" class="w-full p-1.5 mt-0.5">${accs.map(a => `<option value="${escHtml(a)}" ${a === sug.account ? "selected" : ""}>${escHtml(a)}</option>`).join("")}</select></div>
      <div><span class="text-slate-400">名稱</span><input type="text" id="ed-name" value="${escHtml(sug.name)}" class="w-full p-1.5 mt-0.5"></div>
    </div>
    <div class="grid grid-cols-2 gap-2">
      <div><span class="text-slate-400">主類別</span><select id="ed-main" class="w-full p-1.5 mt-0.5">${mains.map(m => `<option value="${escHtml(m)}" ${m === sug.mainCat ? "selected" : ""}>${escHtml(m)}</option>`).join("")}</select></div>
      <div><span class="text-slate-400">子類別</span><select id="ed-sub" class="w-full p-1.5 mt-0.5"></select></div>
    </div>
    <button id="btn-confirm-draft-tx" class="w-full py-2.5 rounded-xl btn-primary font-bold">確認新增記帳並記憶規則</button>
    <div class="pt-2 border-t space-y-1.5">
      <div class="text-slate-400">已手動記過？連結個人帳本既有紀錄消除草稿（最新 ${candidates.length} 筆）：</div>
      <div class="flex gap-1.5">
        <select id="ed-link-tx" class="flex-1 p-1.5">
          <option value="">選擇既有紀錄...</option>
          ${candidates.map(c => `<option value="${escHtml(c.id)}">${escHtml(c.date)} · ${escHtml(c.name || c.subCat)} · $${Math.abs(Number(c.amount || 0)).toLocaleString()} (${escHtml(c.account)})</option>`).join("")}
        </select>
        <button id="btn-link-draft-tx" class="px-3 py-1.5 rounded-xl btn-secondary font-semibold">連結消除</button>
      </div>
    </div>
  `;

  const mainSel = document.getElementById("ed-main");
  const subSel = document.getElementById("ed-sub");
  const syncSubs = () => {
    const list = (state.categories || {})[mainSel.value] || ["一般"];
    subSel.innerHTML = list.map(s => `<option value="${escHtml(s)}" ${s === sug.subCat ? "selected" : ""}>${escHtml(s)}</option>`).join("");
  };
  mainSel.onchange = syncSubs; syncSubs();

  const grabSelection = () => window.getSelection()?.toString()?.trim() || "";
  document.getElementById("btn-pick-kw").onclick = () => {
    const sel = grabSelection();
    if (!sel) return alert("請先反白選取通知裡的關鍵字");
    document.getElementById("ed-kw").value = sel;
    if (!document.getElementById("ed-name").value) document.getElementById("ed-name").value = sel;
  };
  document.getElementById("btn-pick-acc").onclick = () => {
    const sel = grabSelection();
    if (!sel) return alert("請先反白選取通知裡的銀行或卡號");
    document.getElementById("ed-acc-match").value = sel;
  };

  let draftBusy = false;
  document.getElementById("btn-confirm-draft-tx").onclick = async () => {
    if (draftBusy) return;
    const uid = auth.currentUser?.uid;
    if (!uid) return window.showToast("尚未登入", true);
    const kw = document.getElementById("ed-kw").value.trim();
    const accMatch = document.getElementById("ed-acc-match").value.trim();
    const targetAccount = document.getElementById("ed-acc").value;
    const mainCat = mainSel.value; const subCat = subSel.value;
    const name = document.getElementById("ed-name").value.trim() || kw || subCat;
    const amount = parseFloat(document.getElementById("ed-amt").value);
    if (isNaN(amount) || amount <= 0) return alert("金額必須大於 0");
    draftBusy = true;
    const confirmBtn = document.getElementById("btn-confirm-draft-tx");
    if (confirmBtn) confirmBtn.disabled = true;
    try {
      const now = new Date();
      const isoDate = fmtLocalIso(now);
      const txDate = normalizeIsoDate(draft.parsedDate || isoDate);
      const txTime = draft.parsedTime || `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
      const parsedTs = Date.parse(`${txDate.replace(/-/g, "/")} ${txTime}`);
      const cur = detectAccountCurrency(targetAccount);
      const txPayload = applyLockedFxToTx({
        type: "支出", account: targetAccount, currency: cur, amount: round2(amount), fee: 0, discount: 0,
        mainCat, subCat, name, merchant: kw,
        date: txDate,
        time: txTime,
        ts: !isNaN(parsedTs) ? parsedTs : Date.now(),
        payerEmail: auth.currentUser?.email || "",
        payerLabel: auth.currentUser?.email || "",
        note: "由 iOS 捷徑通知草稿轉入", updatedAt: now.toISOString()
      }, state.forexRates);
      const txRef = await addDoc(collection(db, "users", uid, "transactions"), txPayload);
      sparkQuota.recordWrite(1);
      const savedRec = { id: txRef.id, ...txPayload };
      window.__FINANCE_APP__?.upsertLocalTx?.(savedRec, "personal");

      const accCurMap = {};
      (state.globalData?.assets?.accounts || []).forEach(a => { if (a?.name) accCurMap[a.name] = a.currency || detectAccountCurrency(a.name); });
      const deltas = computeSingleTxAccountDeltas(savedRec, accCurMap, state.forexRates);
      await window.__FINANCE_APP__?.cascadePastMonthDelta?.(txDate, deltas);

      if (kw || accMatch) {
        notifyRules = notifyRules.filter(r => !(r.keyword === kw && r.accountMatch === accMatch));
        notifyRules.unshift({ keyword: kw, accountMatch: accMatch, targetAccount, mainCat, subCat, name });
        await saveNotifyRules(uid);
        sparkQuota.recordWrite(1);
      }
      const pairedDups = pendingDrafts.filter(x => x._dupOfId === draft.id && x.id !== draft.id);
      const dBatch = writeBatch(db);
      dBatch.update(doc(db, "users", uid, "drafts", draft.id), { status: "confirmed", linkedTxId: txRef.id });
      pairedDups.forEach(pd => {
        dBatch.update(doc(db, "users", uid, "drafts", pd.id), { status: "duplicate", duplicateOf: draft.id, linkedTxId: txRef.id });
      });
      await dBatch.commit();
      sparkQuota.recordWrite(1 + pairedDups.length);
      const removedIds = new Set([draft.id, ...pairedDups.map(x => x.id)]);
      pendingDrafts = pendingDrafts.filter(x => !removedIds.has(x.id));
      renderDraftsModal();
      window.showToast(pairedDups.length ? `已確認入帳並自動消除 ${pairedDups.length} 則重複通知` : "已確認入帳並記憶規則");
    } finally {
      draftBusy = false;
      if (confirmBtn) confirmBtn.disabled = false;
    }
  };

  document.getElementById("btn-link-draft-tx").onclick = async () => {
    if (draftBusy) return;
    const linkedId = document.getElementById("ed-link-tx").value;
    if (!linkedId) return alert("請先選擇要連結的既有紀錄");
    draftBusy = true;
    try {
      const uid = auth.currentUser.uid;
      const pairedDups = pendingDrafts.filter(x => x._dupOfId === draft.id && x.id !== draft.id);
      const dBatch = writeBatch(db);
      dBatch.update(doc(db, "users", uid, "drafts", draft.id), { status: "linked", linkedTxId: linkedId });
      pairedDups.forEach(pd => {
        dBatch.update(doc(db, "users", uid, "drafts", pd.id), { status: "duplicate", duplicateOf: draft.id, linkedTxId: linkedId });
      });
      await dBatch.commit();
      sparkQuota.recordWrite(1 + pairedDups.length);
      const removedIds = new Set([draft.id, ...pairedDups.map(x => x.id)]);
      pendingDrafts = pendingDrafts.filter(x => !removedIds.has(x.id));
      renderDraftsModal();
      window.showToast(pairedDups.length ? `已連結既有紀錄並同步消除 ${pairedDups.length} 則重複通知` : "已連結既有紀錄並消除草稿");
    } finally {
      draftBusy = false;
    }
  };
}

function openCsvExportChoice(blob, filename, noteText = "CSV 只包含文字資料，不含記帳照片（照片僅存在各自裝置本機）。", markBackup = true) {
  openExportChoice(blob, filename, {
    title: "匯出 CSV 檔案",
    note: noteText,
    mime: "text/csv",
    onDone: markBackup ? () => localStorage.setItem(BACKUP_META_KEY, new Date().toISOString()) : null
  });
}

function openExportChoice(blob, filename, opt = {}) {
  document.getElementById("csv-export-choice")?.remove();
  const markDone = () => { try { opt.onDone && opt.onDone(); } catch (e) {} };
  const downloadIt = () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  };
  const wrap = document.createElement("div");
  wrap.id = "csv-export-choice";
  wrap.setAttribute("role", "dialog");
  wrap.setAttribute("aria-modal", "true");
  wrap.className = "fixed inset-0 bg-black/60 flex items-end sm:items-center justify-center p-0 sm:p-4";
  wrap.style.zIndex = "80";
  wrap.innerHTML = `
    <div class="modal-sheet w-full max-w-md p-4 space-y-2.5 text-sm">
      <div class="font-bold text-base">${window.esc(opt.title || "匯出")}</div>
      <p class="text-xs text-slate-400">${window.esc(opt.note || "")}</p>
      <button id="csvx-save" class="w-full py-3 rounded-2xl btn-primary font-bold">儲存到本機（下載）</button>
      <button id="csvx-share" class="w-full py-3 rounded-2xl btn-secondary font-bold">分享／寄信（可選 Mail、檔案、雲端硬碟）</button>
      <button id="csvx-cancel" class="w-full py-2 text-slate-400 font-semibold">取消</button>
    </div>`;
  document.body.appendChild(wrap);
  const close = () => wrap.remove();
  wrap.addEventListener("click", (e) => { if (e.target === wrap) close(); });
  wrap.querySelector("#csvx-cancel").onclick = close;
  wrap.querySelector("#csvx-save").onclick = () => {
    downloadIt(); markDone(); close();
    window.showToast("已下載到本機");
  };
  wrap.querySelector("#csvx-share").onclick = async () => {
    const file = new File([blob], filename, { type: opt.mime || blob.type || "application/octet-stream" });
    try {
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: filename, text: opt.title || filename });
        markDone(); close(); window.showToast("已開啟分享選單");
      } else {
        downloadIt(); markDone(); close();
        window.location.href = `mailto:?subject=${encodeURIComponent("記帳備份 " + filename)}&body=${encodeURIComponent("請附上剛下載的檔案：" + filename)}`;
      }
    } catch (err) {
      if (err && err.name === "AbortError") return;
      window.showToast("分享失敗，請改用「儲存到本機」", true);
    }
  };
}

let parsedCsvRecords = [];
let parsedCsvMeta = null;
function bindCsvEvents() {
  document.getElementById("btn-open-last-recon")?.addEventListener("click", () => {
    showMozeReconciliationModal(null);
  });

  document.getElementById("btn-export-csv").addEventListener("click", async () => {
    await window.__FINANCE_APP__?.ensureAllTxLoaded?.(false);
    const state = window.__FINANCE_APP__.getState();
    const list = state.activeBookId === "personal" ? state.personalTx : state.sharedTx;
    const csvStr = buildMozeCsvString(list);
    const blob = new Blob([csvStr], { type: "text/csv;charset=utf-8;" });
    openCsvExportChoice(
      blob,
      `記帳備份_${fmtLocalIso()}.csv`,
      `共匯出 ${list.length} 筆（轉帳自動拆為 MOZE 原生轉出／轉入配對，支援跨幣別無損往返；不含本機照片）。`
    );
  });

  document.getElementById("btn-download-csv-template").addEventListener("click", () => {
    const todayStr = fmtLocalIso();
    const sampleRows = [
      CSV_HEADERS.join(","),
      toCsvLine(["現金", "TWD", "支出", "飲食", "午餐", -120, 0, 0, "排骨便當", "自助餐", todayStr, "12:15", "", "範例支出列", "#午餐", ""]),
      toCsvLine(["常用銀行帳戶", "TWD", "收入", "其他", "薪水", 45000, 0, 0, "本月薪資", "", todayStr, "09:00", "", "範例收入列", "", ""])
    ];
    const blob = new Blob(["\uFEFF" + sampleRows.join("\n")], { type: "text/csv;charset=utf-8;" });
    openCsvExportChoice(
      blob,
      "記帳匯入範本.csv",
      "內含 16 欄位表頭與 2 筆範例列（支出為負數、收入為正數），填妥後即可在下方「匯入歷史 CSV」上傳。",
      false
    );
  });

  document.getElementById("inp-moze-csv").addEventListener("change", async (e) => {
    const file = e.target.files[0]; if (!file) return;
    document.getElementById("csv-progress-wrap")?.classList.add("hidden");
    const buf = await file.arrayBuffer();
    const { text, encoding } = decodeCsvBuffer(buf);
    const stNow = window.__FINANCE_APP__?.getState?.();
    const asOfDate = fmtLocalIso();
    const parsed = parseMozeCsv(text, { asOfDate, rates: stNow?.forexRates });
    if (parsed.error) return alert(parsed.error);

    parsedCsvRecords = parsed.records;
    // 只配對一次並快取於 parsedCsvMeta.merged，避免匯入時重複執行第二次
    const { merged, pairedCount } = pairMozeTransfers(parsedCsvRecords);
    const existingAccs = stNow?.globalData?.assets?.accounts || [];
    const incomingAccNames = Object.keys(parsed.accBalances || {}).filter(n => n && !["股票代號", "股票名", "現值"].includes(n));
    const accSuggestions = suggestSimilarAccountMatches(incomingAccNames, existingAccs, parsed.currenciesByAcc || {});
    const similarAccCount = accSuggestions.filter(s => s.suggestedAction === "merge").length;

    parsedCsvMeta = {
      encoding,
      asOfDate,
      accBalances: parsed.accBalances,
      currenciesByAcc: parsed.currenciesByAcc,
      futureByAcc: parsed.futureByAcc || {},
      futureCount: parsed.futureCount || 0,
      skippedRows: parsed.skippedRows,
      dateRange: parsed.dateRange,
      pairedCount,
      merged,
      mergedCount: merged.length
    };

    const skippedHtml = parsed.skippedRows.length
      ? `<div class="mt-1 p-1.5 rounded-lg bg-amber-500/10 border border-amber-500/30 text-[11px] text-amber-300">略過 ${parsed.skippedRows.length} 列異常資料：${parsed.skippedRows.slice(0, 3).map(s => `第${s.row}列(${escHtml(s.reason)})`).join("、")}${parsed.skippedRows.length > 3 ? "…" : ""}</div>`
      : `<div class="text-[11px] text-emerald-400">✓ 全部資料列均完整解析，無遺漏列</div>`;
    const futureHtml = parsed.futureCount
      ? `<div class="text-[11px] text-cyan-300">ℹ 偵測到 ${parsed.futureCount} 筆未來分期／預約交易（>${escHtml(asOfDate)}），已自動區隔不提前扣帳</div>`
      : "";
    const simAccHtml = similarAccCount
      ? `<div class="mt-1 p-1.5 rounded-lg bg-amber-500/10 border border-amber-500/30 text-[11px] text-amber-300">⚡ 偵測到 ${similarAccCount} 個與既有帳戶／信用卡疑似相同，按下匯入後將開啟<b>一鍵批次對應視窗</b>（免逐筆手動改名）。</div>`
      : "";

    const rangeTxt = parsed.dateRange ? `${parsed.dateRange.min} ～ ${parsed.dateRange.max}` : "無日期";
    const box = document.getElementById("csv-preview-box");
    box.classList.remove("hidden");
    box.innerHTML = `
      <div class="font-bold">解析完成（${escHtml(encoding)}）：原始 ${parsedCsvRecords.length} 列 → 合併後 ${merged.length} 筆（含配對轉帳 ${pairedCount} 組）</div>
      <div class="text-[11px] text-slate-400">日期範圍：${escHtml(rangeTxt)} · 涵蓋 ${incomingAccNames.length} 個帳戶（截至 ${escHtml(asOfDate)}）</div>
      ${skippedHtml}
      ${futureHtml}
      ${simAccHtml}
      <div class="max-h-28 overflow-y-auto text-xs text-slate-400 space-y-0.5 pt-1">${Object.entries(parsed.accBalances).map(([k, v]) => `<div>• ${escHtml(k)}（${escHtml(parsed.currenciesByAcc[k] || "TWD")}）：截至今日累計 <b>${round2(v).toLocaleString()}</b>${parsed.futureByAcc?.[k] ? ` <span class="text-cyan-400">（未來分期 ${round2(parsed.futureByAcc[k]).toLocaleString()}）</span>` : ""}</div>`).join("")}</div>`;
    const btn = document.getElementById("btn-run-csv-import");
    btn.disabled = parsedCsvRecords.length === 0;
    btn.textContent = `開始無損匯入 (${merged.length} 筆)`;
    btn.dataset.balances = JSON.stringify(parsed.accBalances);
  });

  document.getElementById("btn-run-csv-import").addEventListener("click", async () => {
    if (!parsedCsvRecords.length) return;
    const uid = auth.currentUser?.uid;
    if (!uid) return window.showToast("請先連網登入後再執行匯入", true);

    const btn = document.getElementById("btn-run-csv-import");
    btn.disabled = true;
    btn.textContent = "準備匯入...";
    try {
      await setCsvProgress(3, "正在讀取雲端既有紀錄（資料量較大時約需數秒）...");
      await window.__FINANCE_APP__?.ensureAllPersonalTxLoaded?.(false);
      const state = window.__FINANCE_APP__.getState();
      const rawAccBalances = { ...(parsedCsvMeta?.accBalances || JSON.parse(btn.dataset.balances || "{}")) };
      const rawCurByAcc = { ...(parsedCsvMeta?.currenciesByAcc || {}) };
      const rawFutureByAcc = { ...(parsedCsvMeta?.futureByAcc || {}) };
      const importMode = document.querySelector('input[name="csv-import-mode"]:checked')?.value || "rebuild";

      // 步驟 A：批次相似帳戶／信用卡對應（只要偵測到疑似相同帳戶，或有多筆全新帳戶，提供一頁批次建議選擇）
      const existingAccs = state.globalData?.assets?.accounts || [];
      const incomingAccNames = Object.keys(rawAccBalances).filter(n => n && !["股票代號", "股票名", "現值"].includes(n));
      const accSuggestions = suggestSimilarAccountMatches(incomingAccNames, existingAccs, rawCurByAcc);
      const hasStrongMatch = accSuggestions.some(s => s.suggestedAction === "merge");
      let accountMap = {};
      if (existingAccs.length > 0 && (hasStrongMatch || accSuggestions.length >= 2)) {
        await setCsvProgress(8, `發現 ${accSuggestions.length} 個新／相似帳戶，等待批次確認...`);
        const chosenMap = await askBatchAccountMapping(accSuggestions, existingAccs);
        if (chosenMap === null) {
          await setCsvProgress(0, "已取消匯入");
          return window.showToast("已取消 CSV 匯入");
        }
        accountMap = chosenMap;
      }

      const skippedAccSet = new Set();
      const renameAcc = (name) => {
        if (!name) return "";
        const m = accountMap[name];
        if (!m) return name;
        if (m.action === "skip") return "__SKIP__";
        if (m.action === "merge" && m.target) return m.target;
        return name;
      };
      Object.entries(accountMap).forEach(([inc, m]) => { if (m.action === "skip") skippedAccSet.add(inc); });

      // P0-3 & P0-4：先完成帳戶重映射與略過，再統一用 recomputeBalancesFromRecords 重算帳戶基準餘額（避免跨幣別直接相加與略過轉帳污染）
      const fxRates = state.forexRates || { JPY: 0.21, KRW: 0.024, USD: 32.2 };
      const asOfDate = parsedCsvMeta?.asOfDate || fmtLocalIso();
      const curByAcc = {};
      (state.globalData?.assets?.accounts || []).forEach(a => {
        if (a?.name) curByAcc[a.name] = a.currency || detectAccountCurrency(a.name);
      });
      Object.entries(rawCurByAcc).forEach(([k, c]) => {
        const mapped = renameAcc(k);
        if (!mapped || mapped === "__SKIP__") return;
        if (!curByAcc[mapped]) curByAcc[mapped] = c || detectAccountCurrency(mapped);
      });

      const baseMerged = parsedCsvMeta?.merged || pairMozeTransfers(parsedCsvRecords).merged;
      const mappedMergedRecords = [];
      for (const r of baseMerged) {
        const a1 = renameAcc(r.account);
        const a2 = r.toAccount ? renameAcc(r.toAccount) : "";
        if (a1 === "__SKIP__" || a2 === "__SKIP__") continue;
        mappedMergedRecords.push({ ...r, account: a1, toAccount: a2 });
      }
      const recomputed = recomputeBalancesFromRecords(mappedMergedRecords, {
        asOfDate,
        rates: fxRates,
        currenciesByAcc: curByAcc
      });
      const accBalances = recomputed.accBalances;
      const futureByAcc = recomputed.futureByAcc;
      const initialAnchorsByAcc = recomputed.initialAnchorsByAcc || {};
      const recomputedFutureCount = recomputed.futureCount || 0;

      if (document.getElementById("chk-csv-auto-cat").checked) {
        await setCsvProgress(12, "正在同步主類別與子類別...");
        const cats = state.categories;
        mappedMergedRecords.forEach(r => {
          if (r.type === "初始金額" || r.type === "餘額調整") return;
          if (r.mainCat) {
            if (!cats[r.mainCat]) cats[r.mainCat] = [];
            if (r.subCat && !cats[r.mainCat].includes(r.subCat)) cats[r.mainCat].push(r.subCat);
          }
        });
        await setDoc(doc(db, "users", uid, "settings", "preferences"), { categories: cats }, { merge: true });
        sparkQuota.recordWrite(1);
      }

      let addedCount = 0, skippedCount = 0;
      const writtenTxs = [];
      if (document.getElementById("chk-csv-import-tx").checked) {
        await setCsvProgress(16, "正在執行 Multiset 智慧重複比對（保留同日合法多次消費）...");
        const nowIso = new Date().toISOString();
        const nonInitial = mappedMergedRecords
          .filter(r => r.type !== "初始金額")
          .map(r => applyLockedFxToTx({
            ...r,
            date: normalizeIsoDate(r.date),
            importKey: buildTxFingerprint(r),
            payerEmail: state.currentUser?.email || auth.currentUser?.email || "",
            payerLabel: state.currentUser?.email || auth.currentUser?.email || "",
            updatedAt: nowIso
          }, fxRates));

        const { clean, exactDups, suspectDups } = classifyCsvDuplicates(nonInitial, state.personalTx || []);
        const txToWrite = [...clean];
        skippedCount += exactDups.length;

        if (suspectDups.length > 0) {
          await setCsvProgress(24, `發現 ${suspectDups.length} 筆疑似重複明細，等待批次確認...`);
          const userApproved = await askConfirmSuspectDuplicates(suspectDups);
          if (userApproved === null) {
            await setCsvProgress(0, "已取消匯入");
            return window.showToast("已取消 CSV 匯入（尚未寫入任何明細）");
          }
          userApproved.forEach(item => txToWrite.push(item));
          skippedCount += (suspectDups.length - userApproved.length);
        }

        const total = txToWrite.length;
        if (total === 0) {
          await setCsvProgress(92, `比對完成：已略過全部 ${skippedCount} 筆重複紀錄`);
        } else {
          for (let i = 0; i < total; i += 400) {
            const chunk = txToWrite.slice(i, i + 400);
            const doneSoFar = Math.min(i + chunk.length, total);
            const pct = 25 + (doneSoFar / total) * 65;
            btn.textContent = `匯入中 (${doneSoFar} / ${total})...`;
            await setCsvProgress(pct, `正在批次寫入明細（${doneSoFar} / ${total} 筆，已略過 ${skippedCount} 筆）`);
            const batch = writeBatch(db);
            const staged = [];
            chunk.forEach(item => {
              const newDocRef = doc(collection(db, "users", uid, "transactions"));
              batch.set(newDocRef, item);
              staged.push({ id: newDocRef.id, ...item });
            });
            await batch.commit();
            sparkQuota.recordWrite(chunk.length);
            window.__FINANCE_APP__?.upsertLocalTxBatch?.(staged, "personal", false);
            staged.forEach(x => writtenTxs.push(x));
            addedCount += chunk.length;
          }
        }
      }

      const shouldRecalc = document.getElementById("chk-csv-recalc-bal").checked;
      let anchorProtectedAccs = [];
      if (state.globalData?.assets) {
        await setCsvProgress(94, shouldRecalc ? "正在建立遺失帳戶並精準回推期初快照..." : "正在建立遺失帳戶（增量模式保留既有快照）...");
        normalizeOverviewArrays(state.globalData);
        const months = state.globalData.assets.months || [];
        const monthsLen = months.length || 1;
        const selEl = document.getElementById("select-month");
        const asOfYm = asOfDate.slice(0, 7);
        // P0-3：rebuild 模式一律對齊「基準日所在月份（當月）」，絕不因使用者停在歷史月份而誤寫過去快照！
        let mIdx = months.findIndex(lbl => monthLabelToYmPrefix(lbl) === asOfYm);
        if (mIdx < 0) mIdx = parseInt(selEl?.value || "0", 10);
        const mLabel = months[mIdx] || selEl?.options?.[mIdx]?.text || "";
        const targetYm = monthLabelToYmPrefix(mLabel) || asOfYm;

        const newlyCreatedNames = new Set();
        let accCreated = 0;
        Object.keys(accBalances).forEach(accName => {
          if (!accName || ["股票代號", "股票名", "現值"].includes(accName)) return;
          const exists = state.globalData.assets.accounts.some(a => a.name === accName);
          if (!exists) {
            const cat = /悠遊卡|一卡通|icash|愛金卡/i.test(accName) ? "電子票證"
              : (/卡$|Unicard|CUBE|DaWAY|GOGO|賴點|秀泰|MY購/i.test(accName) ? "信用卡"
              : (/LINE\s?PAY|街口|全支付|台灣Pay|支付/i.test(accName) ? "電子支付"
              : (/證券|交割|Firstrade|複委託/i.test(accName) ? "證券"
              : (/房貸|基金|專戶/i.test(accName) ? "專戶"
              : (/現金/.test(accName) ? "現金" : "銀行")))));
            const cur = curByAcc[accName] || detectAccountCurrency(accName);
            state.globalData.assets.accounts.push({
              category: cat,
              name: accName,
              currency: cur,
              values: Array(monthsLen).fill(0)
            });
            newlyCreatedNames.add(accName);
            accCreated++;
          }
        });

        const freshState = window.__FINANCE_APP__.getState();
        const accCurMap = {};
        state.globalData.assets.accounts.forEach(a => { if (a?.name) accCurMap[a.name] = a.currency || detectAccountCurrency(a.name); });
        let overviewDirty = accCreated > 0;

        const cascadeWrittenForAccs = async (txList, accFilterSet = null) => {
          const cascadeFn = window.__FINANCE_APP__?.cascadePastMonthDelta;
          if (!cascadeFn || !txList.length) return false;
          const deltasByYm = new Map();
          for (const tx of txList) {
            const iso = normalizeIsoDate(tx.date || "");
            if (!iso || iso.length < 7) continue;
            const ym = iso.slice(0, 7);
            const deltas = computeSingleTxAccountDeltas(tx, accCurMap, freshState.forexRates || fxRates);
            Object.entries(deltas).forEach(([accName, d]) => {
              if (accFilterSet && !accFilterSet.has(accName)) return;
              if (Math.abs(d) < 0.005) return;
              if (!deltasByYm.has(ym)) deltasByYm.set(ym, {});
              deltasByYm.get(ym)[accName] = round2((deltasByYm.get(ym)[accName] || 0) + d);
            });
          }
          let anyChanged = false;
          for (const [ym, dMap] of deltasByYm.entries()) {
            const changed = await cascadeFn(`${ym}-01`, dMap, { skipCloudSave: true });
            if (changed) anyChanged = true;
          }
          return anyChanged;
        };

        if (shouldRecalc && importMode === "rebuild") {
          if (targetYm) {
            try { await window.__FINANCE_APP__?.ensureAllSharedBooksMonthLoaded?.(targetYm); } catch (e) {}
          }
          const latestState = window.__FINANCE_APP__.getState();
          const myEmail = (latestState.currentUser?.email || auth.currentUser?.email || "").toLowerCase();
          const sharedPool = Array.isArray(latestState.allSharedTx) ? latestState.allSharedTx : (latestState.sharedTx || []);
          const allRelevantTx = [
            ...(latestState.personalTx || []),
            ...sharedPool.filter(t => myEmail && (t.payerEmail || "").toLowerCase() === myEmail)
          ];
          const preMonthSnaps = computePreMonthSnapshots(
            accBalances,
            allRelevantTx,
            targetYm,
            accCurMap,
            freshState.forexRates || fxRates,
            asOfDate
          );
          const protectedSet = new Set();
          state.globalData.assets.accounts.forEach(acc => {
            if (preMonthSnaps[acc.name] === undefined) return;
            const isNew = newlyCreatedNames.has(acc.name);
            const hasAnchor = Object.prototype.hasOwnProperty.call(initialAnchorsByAcc, acc.name);
            const prevSnap = Number(acc.values?.[mIdx] || 0);
            // 保護既有帳戶：若 CSV 沒有「初始金額」錨點且該既有帳戶原本就有非 0 餘額，改採增量級聯避免部分匯入洗白舊資產
            if (!isNew && !hasAnchor && Math.abs(prevSnap) > 0.01) {
              protectedSet.add(acc.name);
              anchorProtectedAccs.push(acc.name);
              return;
            }
            const cur = acc.currency || "TWD";
            acc.values[mIdx] = cur === "USD" ? round2(preMonthSnaps[acc.name]) : Math.round(preMonthSnaps[acc.name]);
            overviewDirty = true;
          });
          if (protectedSet.size > 0 && writtenTxs.length > 0) {
            if (await cascadeWrittenForAccs(writtenTxs, protectedSet)) overviewDirty = true;
          }
        } else if (writtenTxs.length > 0) {
          // 增量模式：把新增的歷史月份明細變動自動級聯到後續月份期初快照
          if (await cascadeWrittenForAccs(writtenTxs, null)) overviewDirty = true;
        }

        if (overviewDirty) {
          await window.__FINANCE_APP__?.saveOverview?.();
        }
      }

      let monthsAdded = 0;
      try {
        await setCsvProgress(97, "正在依明細日期補齊月份清單...");
        monthsAdded = (await window.__FINANCE_APP__?.syncMonthsWithTransactions?.()) || 0;
      } catch (monthErr) { console.warn("補齊月份失敗", monthErr); }

      const reconSnapshot = {
        at: new Date().toISOString(),
        asOfDate,
        accBalances,
        currenciesByAcc: curByAcc,
        futureByAcc,
        futureCount: recomputedFutureCount
      };
      try { localStorage.setItem(LAST_MOZE_RECON_KEY, JSON.stringify(reconSnapshot)); } catch (e) {}

      const monthMsg = monthsAdded ? `，並補上 ${monthsAdded} 個月份` : "";
      const protMsg = anchorProtectedAccs.length ? `（已保護 ${anchorProtectedAccs.length} 個無初始金額既有帳戶快照）` : "";
      await setCsvProgress(100, `匯入完成：新增 ${addedCount} 筆，略過重複 ${skippedCount} 筆${monthMsg}${protMsg}`);
      window.__FINANCE_APP__.refreshView();
      setTimeout(() => {
        document.getElementById("csv-modal")?.classList.add("hidden");
        if (shouldRecalc && importMode === "rebuild") showMozeReconciliationModal(reconSnapshot);
      }, 450);
      window.showToast(`無損匯入完成：新增 ${addedCount} 筆，略過重複 ${skippedCount} 筆${monthMsg}${protMsg}`);
    } catch (err) {
      await setCsvProgress(0, "匯入發生錯誤：" + (err?.message || err));
      window.showToast("匯入失敗：" + (err?.message || "請檢查網路或額度後再試"), true);
    } finally {
      btn.disabled = false;
      btn.textContent = `開始無損匯入 (${parsedCsvMeta?.mergedCount || parsedCsvRecords.length} 筆)`;
    }
  });
}

/* =====================================================================
   每月薪資與資產確認精靈（支援下拉選擇現有帳戶＋結算後引導查看）
   ===================================================================== */
function openSettlementWizard() {
  const state = window.__FINANCE_APP__.getState();
  const sel = document.getElementById("select-month");
  const mIdx = parseInt(sel.value || "0", 10);
  const monthStr = sel.options[sel.selectedIndex]?.text || "當月";
  const s = state.globalData?.salary || {};
  const accs = (state.globalData?.assets?.accounts || []).filter(a => !(state.hiddenAccounts || []).includes(a.name));

  const allSelectableAccs = accs.map(a => a.name);
  if (!allSelectableAccs.includes("現金")) allSelectableAccs.unshift("現金");

  const bankAccs = accs.filter(a => a.category === "銀行" || a.category === "現金").map(a => a.name);
  const salList = bankAccs.length ? bankAccs : allSelectableAccs;
  const defaultSalAcc = salList.find(n => n.includes("薪轉")) || salList[0] || "現金";

  const mortTarget = accs.find(a => a.name === "彰化銀行(房貸)")?.name || accs.find(a => a.name.includes("房貸"))?.name || "";
  const fundTarget = accs.find(a => a.name === "國泰嚕哪基金")?.name || accs.find(a => a.name.includes("寵物") || a.name.includes("基金"))?.name || "";

  const totalSal = Math.round(s.totalSalary?.[mIdx] || 0);
  const mort = Math.round(s.mortgage?.[mIdx] || 0);
  const luna = Math.round(s.luna?.[mIdx] || 0);
  const inv = Math.round(s.investment?.[mIdx] || s.investCost?.[mIdx] || 0);

  const buildAccOpts = (list, selected, allowNone = false) => {
    const base = allowNone ? `<option value="">（不產生此筆轉帳）</option>` : "";
    return base + list.map(n => `<option value="${escHtml(n)}" ${n === selected ? "selected" : ""}>${escHtml(n)}</option>`).join("");
  };

  const marker = `[月結:${monthStr}]`;
  const alreadySettled = (state.personalTx || []).some(t => String(t.note || "").includes(marker));

  document.getElementById("wizard-body").innerHTML = `
    <div class="p-3 rounded-2xl bg-purple-500/10 border border-purple-500/20 space-y-2.5">
      <div class="flex items-center justify-between gap-2">
        <div class="font-bold text-purple-400">步驟 1：確認 ${escHtml(monthStr)} 薪資入帳與固定轉帳</div>
        ${alreadySettled ? `<span class="px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-400 text-[11px] font-bold">本月已月結</span>` : ""}
      </div>
      <div class="space-y-1 text-slate-300">
        <div>• 實發總薪資：<b>NT$ ${totalSal.toLocaleString()}</b></div>
        <div>• 房貸固定扣款：<b>NT$ ${mort.toLocaleString()}</b></div>
        <div>• 專用基金提撥：<b>NT$ ${luna.toLocaleString()}</b></div>
        <div>• 投資預算/成本：<b>NT$ ${inv.toLocaleString()}</b>（僅供參考，不自動扣款）</div>
      </div>

      <div class="space-y-2 pt-1 border-t">
        <div>
          <span class="text-slate-400 block mb-0.5">薪資入帳帳戶（現有帳戶）</span>
          <select id="wiz-sal-acc" class="w-full p-2 font-semibold">${buildAccOpts(salList, defaultSalAcc, false)}</select>
        </div>
        ${mort > 0 ? `
        <div>
          <span class="text-slate-400 block mb-0.5">房貸扣款轉入帳戶（NT$ ${mort.toLocaleString()}）</span>
          <select id="wiz-mort-acc" class="w-full p-2 font-semibold">${buildAccOpts(allSelectableAccs, mortTarget, true)}</select>
        </div>` : ""}
        ${luna > 0 ? `
        <div>
          <span class="text-slate-400 block mb-0.5">專用基金轉入帳戶（NT$ ${luna.toLocaleString()}）</span>
          <select id="wiz-fund-acc" class="w-full p-2 font-semibold">${buildAccOpts(allSelectableAccs, fundTarget, true)}</select>
        </div>` : ""}
        <label class="flex items-center gap-1.5 pt-1">
          <input type="checkbox" id="wiz-gen-tx" checked>
          <span>自動寫入本月「明細」流水（防重複，同步更新「資產」餘額）</span>
        </label>
      </div>
    </div>
    <button id="btn-run-wizard" class="w-full py-3 rounded-2xl btn-primary font-bold">確認完成 ${escHtml(monthStr)} 月結</button>
    <div id="wiz-done-box" class="hidden p-3 rounded-2xl bg-emerald-500/10 border border-emerald-500/30 space-y-2"></div>
  `;
  document.getElementById("wizard-modal").classList.remove("hidden");

  document.getElementById("btn-run-wizard").onclick = async () => {
    const uid = auth.currentUser?.uid;
    if (!uid) return window.showToast("目前為離線狀態，請連網登入後再執行月結", true);
    const salAcc = document.getElementById("wiz-sal-acc").value || defaultSalAcc;
    const chosenMortTarget = document.getElementById("wiz-mort-acc")?.value || "";
    const chosenFundTarget = document.getElementById("wiz-fund-acc")?.value || "";
    const genTx = document.getElementById("wiz-gen-tx").checked;
    const now = new Date();
    const targetYm = monthLabelToYmPrefix(monthStr);
    const curYm = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
    let todayStr = fmtLocalIso(now);
    if (targetYm && targetYm !== curYm) {
      const [ty, tm] = targetYm.split("-").map(Number);
      const lastDay = new Date(ty, tm, 0).getDate();
      todayStr = `${targetYm}-${String(lastDay).padStart(2, "0")}`;
    }

    let createdSummary = [];
    let skippedDup = false;

    if (genTx) {
      const exists = (state.personalTx || []).some(t => String(t.note || "").includes(marker));
      if (!exists) {
        const items = [];
        const fxRates = state.forexRates || { JPY: 0.21, KRW: 0.024, USD: 32.2 };
        const accCurMap = {};
        (state.globalData?.assets?.accounts || []).forEach(a => { if (a?.name) accCurMap[a.name] = a.currency || detectAccountCurrency(a.name); });
        if (totalSal > 0) {
          items.push(applyLockedFxToTx({ type: "收入", account: salAcc, currency: "TWD", amount: totalSal, fee: 0, discount: 0, mainCat: "其他", subCat: "薪水", name: `${monthStr} 實發薪資`, note: marker, date: todayStr, time: "09:00", ts: Date.now(), updatedAt: now.toISOString() }, fxRates));
          createdSummary.push(`收入：${salAcc} +NT$ ${totalSal.toLocaleString()}`);
        }
        if (mort > 0 && chosenMortTarget && chosenMortTarget !== salAcc) {
          items.push(applyLockedFxToTx({ type: "轉帳", account: salAcc, toAccount: chosenMortTarget, currency: "TWD", amount: mort, fee: 0, discount: 0, mainCat: "家居", subCat: "房租/房貸", name: `${monthStr} 房貸轉帳`, note: marker, date: todayStr, time: "09:05", ts: Date.now() + 1, updatedAt: now.toISOString() }, fxRates));
          createdSummary.push(`轉帳：${salAcc} → ${chosenMortTarget} NT$ ${mort.toLocaleString()}`);
        }
        if (luna > 0 && chosenFundTarget && chosenFundTarget !== salAcc) {
          const petCat = state.categories?.["貓咪"] ? "貓咪" : (state.categories?.["寵物"] ? "寵物" : "其他");
          const petSub = state.categories?.[petCat]?.[0] || "專用基金";
          items.push(applyLockedFxToTx({ type: "轉帳", account: salAcc, toAccount: chosenFundTarget, currency: "TWD", amount: luna, fee: 0, discount: 0, mainCat: petCat, subCat: petSub, name: `${monthStr} 專用基金`, note: marker, date: todayStr, time: "09:10", ts: Date.now() + 2, updatedAt: now.toISOString() }, fxRates));
          createdSummary.push(`轉帳：${salAcc} → ${chosenFundTarget} NT$ ${luna.toLocaleString()}`);
        }
        const netDeltas = {};
        for (const it of items) {
          const ref = await addDoc(collection(db, "users", uid, "transactions"), it);
          sparkQuota.recordWrite(1);
          const rec = { id: ref.id, ...it };
          window.__FINANCE_APP__?.upsertLocalTx?.(rec, "personal");
          const d = computeSingleTxAccountDeltas(rec, accCurMap, fxRates);
          Object.entries(d).forEach(([k, v]) => { netDeltas[k] = round2((netDeltas[k] || 0) + v); });
        }
        if (Object.keys(netDeltas).length) {
          await window.__FINANCE_APP__?.cascadePastMonthDelta?.(todayStr, netDeltas);
        }
      } else {
        skippedDup = true;
      }
    }
    window.__FINANCE_APP__.refreshView();
    if (state.userProfile?.gasUrl) document.getElementById("btn-sync-sheet")?.click();

    const doneBox = document.getElementById("wiz-done-box");
    doneBox.classList.remove("hidden");
    doneBox.innerHTML = `
      <div class="font-bold text-emerald-400">✓ ${escHtml(monthStr)} 月結已完成</div>
      <div class="text-slate-300 leading-relaxed">
        ${skippedDup
          ? `本月已產生過 ${escHtml(marker)} 流水，已自動略過重複寫入。`
          : (createdSummary.length
            ? `已寫入「明細（${escHtml(todayStr)}）」並同步更新「資產」餘額：<br>` + createdSummary.map(x => `• ${escHtml(x)}`).join("<br>")
            : `已完成確認（未產生流水項目）。`)}
      </div>
      <div class="grid grid-cols-2 gap-2 pt-1">
        <button type="button" id="wiz-goto-ledger" class="py-2 rounded-xl btn-primary font-bold">前往明細查看</button>
        <button type="button" id="wiz-close-done" class="py-2 rounded-xl btn-secondary font-bold">關閉</button>
      </div>
    `;
    document.getElementById("wiz-goto-ledger").onclick = () => {
      document.getElementById("wizard-modal").classList.add("hidden");
      if (window.__goHomeLedger) window.__goHomeLedger();
      else document.querySelector('nav .tabbar-item[data-tab="tab-ledger"]')?.click();
    };
    document.getElementById("wiz-close-done").onclick = () => {
      document.getElementById("wizard-modal").classList.add("hidden");
    };
    window.showToast(`${monthStr} 月結確認完成`);
  };
}

function escHtml(t) {
  return String(t ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/* =====================================================================
   照片備份／還原（換機用）— 純前端 zip（不壓縮），不經過任何雲端
   ===================================================================== */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(u8) { let c = 0xFFFFFFFF; for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }

function buildZip(files) {
  const enc = new TextEncoder();
  const parts = [], central = [];
  let offset = 0;
  files.forEach(f => {
    const nameB = enc.encode(f.name), crc = crc32(f.data), size = f.data.length;
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true);
    lh.setUint16(8, 0, true); lh.setUint16(10, 0, true); lh.setUint16(12, 0x21, true);
    lh.setUint32(14, crc, true); lh.setUint32(18, size, true); lh.setUint32(22, size, true);
    lh.setUint16(26, nameB.length, true); lh.setUint16(28, 0, true);
    parts.push(lh.buffer, nameB, f.data);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true);
    ch.setUint16(10, 0, true); ch.setUint16(12, 0, true); ch.setUint16(14, 0x21, true);
    ch.setUint32(16, crc, true); ch.setUint32(20, size, true); ch.setUint32(24, size, true);
    ch.setUint16(28, nameB.length, true); ch.setUint32(42, offset, true);
    central.push(ch.buffer, nameB);
    offset += 30 + nameB.length + size;
  });
  const cdSize = central.reduce((a, b) => a + b.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end.buffer], { type: "application/zip" });
}

async function inflateRawChunk(u8) {
  if (typeof DecompressionStream !== "function") {
    throw new Error("目前瀏覽器不支援 Deflate 壓縮格式，請改用未壓縮打包的 ZIP");
  }
  try {
    const stream = new Blob([u8]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch (err) {
    throw new Error("ZIP 內含損毀或不相容的 Deflate 資料，請重新打包後再試");
  }
}

async function readZip(file) {
  if (!file || file.size < 22) throw new Error("檔案太小或不是有效的 zip 檔");
  const buf = await file.arrayBuffer();
  const dv = new DataView(buf), u8 = new Uint8Array(buf), dec = new TextDecoder();
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("找不到 ZIP 檔尾紀錄，請確認是否為標準 .zip 檔");
  const count = dv.getUint16(eocd + 10, true);
  if (count === 0) throw new Error("這是一個空的 ZIP 壓縮檔，裡面沒有任何檔案");
  let p = dv.getUint32(eocd + 16, true);
  const out = [];
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.byteLength || dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
    const nlen = dv.getUint16(p + 28, true), elen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
    const lho = dv.getUint32(p + 42, true);
    const name = dec.decode(u8.subarray(p + 46, p + 46 + nlen));
    p += 46 + nlen + elen + clen;
    if (name.endsWith("/")) continue;
    const dStart = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
    if (dStart + csize > buf.byteLength) continue;
    let data = u8.slice(dStart, dStart + csize);
    if (method === 8) {
      data = await inflateRawChunk(data);
    } else if (method !== 0) {
      continue;
    }
    out.push({ name, data });
  }
  if (!out.length) throw new Error("ZIP 內沒有可解壓縮的支援檔案");
  return out;
}

function extractPhotoKeyFromZipEntryName(entryName) {
  const baseName = String(entryName || "").split(/[/\\]/).pop() || "";
  const lastDot = baseName.lastIndexOf(".");
  const stem = lastDot > 0 ? baseName.slice(0, lastDot) : baseName;
  return stem.trim();
}

function ensureModal(id, html) {
  if (document.getElementById(id)) return document.getElementById(id);
  const wrap = document.createElement("div");
  wrap.id = id;
  wrap.setAttribute("role", "dialog");
  wrap.setAttribute("aria-modal", "true");
  wrap.className = "hidden fixed inset-0 z-50 bg-black/60 flex items-end sm:items-center justify-center p-0 sm:p-4";
  wrap.innerHTML = `<div class="modal-sheet w-full max-w-lg p-4 space-y-3 max-h-[92vh] overflow-y-auto text-xs">${html}</div>`;
  wrap.addEventListener("click", (e) => { if (e.target === wrap) wrap.classList.add("hidden"); });
  document.body.appendChild(wrap);
  wrap.querySelectorAll("[data-close]").forEach(b => b.addEventListener("click", () => wrap.classList.add("hidden")));
  return wrap;
}

async function openPhotoModal() {
  const photoDb = ensurePhotoDbHandle();
  const m = ensureModal("photo-modal", `
    <div class="flex justify-between items-center border-b pb-2.5">
      <h3 class="text-base font-bold flex items-center gap-1.5"><i data-lucide="images" class="w-4 h-4 text-pink-400"></i> 照片備份／還原</h3>
      <button data-close aria-label="關閉視窗" class="text-slate-400 p-1"><i data-lucide="x" class="w-5 h-5"></i></button>
    </div>
    <p class="text-slate-400">記帳照片只存在各自的手機裡。換機前在舊手機匯出，新手機匯入後，照片會自動回到原本的記帳上（記帳資料本身已由雲端同步）。</p>
    <div id="photo-count" class="font-bold text-pink-400">讀取中…</div>
    <button id="btn-photo-export" class="w-full py-2.5 rounded-xl btn-primary font-bold">匯出本機照片（.zip）</button>
    <div class="pt-1 border-t space-y-2">
      <div class="font-bold">匯入照片備份</div>
      <input type="file" id="inp-photo-zip" accept=".zip,application/zip" class="w-full p-2">
      <div id="photo-import-msg" class="text-slate-400"></div>
    </div>`);
  if (window.lucide) window.lucide.createIcons();
  m.classList.remove("hidden");
  const countEl = m.querySelector("#photo-count");
  const refreshCount = async () => {
    try { const all = await photoDb.all(); countEl.textContent = `這台裝置目前有 ${all.length} 張照片`; return all; }
    catch (e) { countEl.textContent = "無法讀取本機照片（瀏覽器不支援或被封鎖）"; return []; }
  };
  await refreshCount();

  m.querySelector("#btn-photo-export").onclick = async () => {
    const expBtn = m.querySelector("#btn-photo-export");
    const all = await refreshCount();
    if (!all.length) return window.showToast("這台裝置沒有照片可匯出", true);
    expBtn.disabled = true;
    try {
      const files = [];
      for (let i = 0; i < all.length; i++) {
        const [key, blob] = all[i];
        if (i % 10 === 0) {
          expBtn.textContent = `打包照片中 (${i + 1} / ${all.length})…`;
          await yieldUI();
        }
        const ab = await blob.arrayBuffer();
        files.push({ name: `${key}.jpg`, data: new Uint8Array(ab) });
      }
      expBtn.textContent = "正在產生 ZIP 檔案…";
      await yieldUI();
      const zipBlob = buildZip(files);
      files.length = 0;
      openExportChoice(zipBlob, `記帳照片備份_${fmtLocalIso()}.zip`, {
        title: "匯出照片備份",
        note: `共 ${all.length} 張照片，檔案不含任何記帳文字資料（100% 本機打包，不耗用任何雲端流量或費用）。`,
        mime: "application/zip"
      });
    } finally {
      expBtn.disabled = false;
      expBtn.textContent = "匯出本機照片（.zip）";
    }
  };
  m.querySelector("#inp-photo-zip").onchange = async (e) => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    const msg = m.querySelector("#photo-import-msg");
    msg.textContent = "匯入中…";
    try {
      const dbHandle = ensurePhotoDbHandle();
      const entries = await readZip(f);
      let n = 0;
      for (const en of entries) {
        if (!/\.(jpe?g|png|webp)$/i.test(en.name)) continue;
        const key = extractPhotoKeyFromZipEntryName(en.name);
        if (!key) continue;
        const mime = /\.png$/i.test(en.name) ? "image/png" : (/\.webp$/i.test(en.name) ? "image/webp" : "image/jpeg");
        await dbHandle.put(key, new Blob([en.data], { type: mime }));
        n++;
        if (n % 15 === 0) { msg.textContent = `還原中 (${n})…`; await yieldUI(); }
      }
      if (!n) {
        msg.textContent = "ZIP 內找不到支援的照片檔（.jpg / .jpeg / .png / .webp）";
        return;
      }
      msg.textContent = `已匯入 ${n} 張照片`;
      window.showToast(`已還原 ${n} 張照片`);
      await refreshCount();
      window.__FINANCE_APP__?.refreshView?.();
    } catch (err) {
      msg.textContent = "匯入失敗：" + (err.message || err);
    }
    e.target.value = "";
  };
}

/* =====================================================================
   雲端發票對帳（支援一對多綁定＋解除重新綁定）
   ===================================================================== */
function splitRow(line) {
  const cells = []; let cur = "", q = false;
  const delim = line.includes("\t") ? "\t" : ",";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; }
    else if (ch === delim && !q) { cells.push(cur.trim()); cur = ""; }
    else cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}
function toIso(y, m, d) {
  y = Number(y); if (y < 1911) y += 1911;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}
const DATE_RE = /(?:^|[^\d])(\d{2,4})\s*[/\-.年]\s*(\d{1,2})\s*[/\-.月]\s*(\d{1,2})(?!\d)/;
const DATE8_RE = /(?:^|[^\d])((?:19|20)\d{2})(\d{2})(\d{2})(?!\d)/;
const INV_RE = /(?:^|[^A-Za-z])([A-Za-z]{2})[- ]?(\d{8})(?!\d)/;

function parseInvoices(text) {
  const lines = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (!lines.length) return [];
  let map = null, start = 0;
  const first = splitRow(lines[0]);
  if (first.some(c => /日期|時間/.test(c)) && first.some(c => /金額|總計|合計|小計/.test(c))) {
    const idx = (re, ex) => first.findIndex(c => re.test(c) && !(ex && ex.test(c)));
    const totalCol = idx(/總計|合計|發票金額/, /稅|單價|小計/);
    const amtCol = totalCol >= 0 ? totalCol : idx(/金額/, /稅|單價|小計/);
    map = {
      date: idx(/日期|消費時間|時間/),
      amt: amtCol,
      hasTotalCol: totalCol >= 0,
      sub: idx(/小計/),
      no: idx(/發票號碼|發票編號/),
      store: idx(/店家|商店|商家|營業人|賣方名稱|賣方/, /統編|統一編號/)
    };
    start = 1;
  }
  const out = [];
  if (map && map.date >= 0 && (map.amt >= 0 || map.sub >= 0)) {
    const groups = new Map();
    for (let i = start; i < lines.length; i++) {
      const cells = splitRow(lines[i]);
      const dc = cells[map.date] || "";
      const dm = dc.match(DATE_RE) || dc.match(DATE8_RE);
      const no = map.no >= 0 ? (cells[map.no] || "").replace(/[- ]/g, "").toUpperCase() : "";
      const tm = dc.match(/(\d{1,2}):(\d{2})/);
      const amtRaw = map.amt >= 0 ? String(cells[map.amt] || "").replace(/[^\d.\-]/g, "") : "";
      const amt = amtRaw === "" ? NaN : parseFloat(amtRaw);
      const subRaw = map.sub >= 0 ? String(cells[map.sub] || "").replace(/[^\d.\-]/g, "") : "";
      const sub = subRaw === "" ? 0 : (parseFloat(subRaw) || 0);
      const store = map.store >= 0 ? (cells[map.store] || "") : "";
      const key = no || ("row" + i);
      let g = groups.get(key);
      if (!g) { g = { date: "", time: "", amount: NaN, amtSum: 0, subSum: 0, lineCount: 0, no, store: "" }; groups.set(key, g); }
      if (!g.time && tm) g.time = `${tm[1].padStart(2, "0")}:${tm[2]}`;
      if (!g.date && dm) g.date = toIso(dm[1], dm[2], dm[3]);
      if (!g.store && store) g.store = store;
      if (!isNaN(amt)) {
        if (isNaN(g.amount)) g.amount = amt;
        g.amtSum += amt;
        g.lineCount++;
      }
      g.subSum += sub;
    }
    groups.forEach(g => {
      // 若為財政部多行品項明細表（無「總計」欄且有多筆明細小計/金額），加總所有品項金額
      let amount = g.amount;
      if (g.subSum > 0 && (isNaN(amount) || (!map.hasTotalCol && g.lineCount > 1))) {
        amount = g.subSum;
      } else if (!map.hasTotalCol && g.lineCount > 1 && g.amtSum > amount) {
        amount = g.amtSum;
      }
      amount = round2(Number(amount));
      if (!g.date || isNaN(amount) || amount <= 0) return;
      out.push({ date: g.date, time: g.time, amount, no: g.no, store: g.store });
    });
    return out;
  }
  for (let i = start; i < lines.length; i++) {
    let date = "", amount = NaN, no = "", store = "";
    let rest = lines[i];
    const im = rest.match(INV_RE);
    if (im) {
      no = (im[1] + im[2]).toUpperCase();
      rest = rest.replace(im[0], " ");
    }
    const dm = rest.match(DATE_RE) || rest.match(DATE8_RE);
    if (dm) {
      date = toIso(dm[1], dm[2], dm[3]);
      rest = rest.replace(dm[0], " ");
    }
    const nums = rest.match(/\d[\d,]*(?:\.\d+)?/g) || [];
    if (nums.length) {
      amount = parseFloat(nums[nums.length - 1].replace(/,/g, ""));
      rest = rest.replace(nums[nums.length - 1], " ");
    }
    store = rest.split(/[,\t|]+/).map(x => x.trim()).filter(x => x && !/^[\d:\s]+$/.test(x)).sort((a, b) => b.length - a.length)[0] || "";
    if (!date || isNaN(amount) || amount <= 0) continue;
    out.push({ date, amount, no, store });
  }
  return out;
}

const INV_CAT_RULES = [
  [/蝦皮|momo|PChome|博客來|Coupang|酷澎|淘寶/i, "購物", "網購"],
  [/優步|Uber(?!\s?Eats)|計程車|台灣大車隊|LINE\s?TAXI/i, "交通", "計程車/Uber"],
  [/影城|威秀|秀泰|電影|KTV|錢櫃|好樂迪/, "娛樂", "電影/影音"],
  [/百貨|新光三越|遠百|SOGO|太平洋|Uniqlo|UNIQLO|ZARA|H&M/i, "購物", "服飾配件"],
  [/Apple|Google|Netflix|Spotify|YouTube|Steam|Microsoft|OpenAI|Anthropic|訂閱/i, "娛樂", "遊戲/訂閱"],
  [/天然氣|瓦斯|台電|電力|自來水|水費/, "家居", "水電瓦斯"],
  [/電信|遠傳|台灣大哥大|台灣之星|網路/, "家居", "網路/電信"],
  [/中油|台塑石油|加油|停車/, "交通", "加油/停車"],
  [/捷運|高鐵|台鐵|鐵路|公車|客運|悠遊卡/, "交通", "捷運/公車"],
  [/藥局|藥妝|診所|醫院|牙醫|屈臣氏|康是美/, "醫療", "門診/藥局"],
  [/全家|7-?ELEVEN|統一超商|萊爾富|超商|超市|全聯|楓康|家樂福|美廉社|大潤發|頂好/i, "生活", "超商/超市"],
  [/餐|鍋|堡|早午餐|麵|飯|食|咖啡|茶|飲|麥當勞|便當|小吃|燒|屋|坊|館|壽司|拉麵|火鍋|漢堡|披薩|富胖達|foodpanda|Uber\s?Eats|星巴克|路易莎|吃到飽/i, "飲食", "__MEAL__"]
];
function guessInvoiceCategory(inv, categories) {
  const cats = categories || {};
  let main = "", sub = "";
  for (const [re, m, s] of INV_CAT_RULES) {
    if (!re.test(inv.store || "")) continue;
    main = m; sub = s;
    if (s === "__MEAL__") {
      const h = parseInt(String(inv.time || "12:00").split(":")[0], 10);
      sub = h < 10 ? "早餐" : (h < 15 ? "午餐" : "晚餐");
    }
    break;
  }
  if (main && Array.isArray(cats[main])) return { mainCat: main, subCat: cats[main].includes(sub) ? sub : (cats[main][0] || "") };
  if (Array.isArray(cats["其他"])) return { mainCat: "其他", subCat: cats["其他"].includes("未分類") ? "未分類" : (cats["其他"][0] || "") };
  return { mainCat: main || "其他", subCat: sub || "未分類" };
}

function dayDiff(a, b) { return Math.abs(getDayDiffLocal(a, b)); }

function matchInvoices(invoices, txList) {
  // 僅限台幣（TWD）支出／應付款項參與台灣電子發票比對，並使用實付淨額（扣除折扣）比對
  const cand = (txList || []).filter(t =>
    (t.type === "支出" || t.type === "應付款項") && (!t.currency || t.currency === "TWD")
  );
  const used = new Set(), matched = [], unmatched = [];
  const rest = [];

  invoices.forEach(inv => {
    if (inv.no) {
      const boundList = cand.filter(x => x.invoiceNo === inv.no && !used.has(x.id));
      if (boundList.length) {
        boundList.forEach(x => used.add(x.id));
        const boundSum = boundList.reduce((s, x) => s + getNetTxAmount(x), 0);
        matched.push({ inv, txs: boundList, tx: boundList[0], boundSum, how: boundList.length > 1 ? `已綁定 ${boundList.length} 筆` : "已綁定發票" });
        return;
      }
    }
    rest.push(inv);
  });

  rest.sort((a, b) => a.date.localeCompare(b.date)).forEach(inv => {
    const best = cand.find(t => !used.has(t.id) && !t.invoiceNo
      && Math.abs(getNetTxAmount(t) - inv.amount) <= 0.5
      && dayDiff(normalizeIsoDate(t.date), inv.date) === 0);
    if (best) {
      used.add(best.id);
      matched.push({ inv, txs: [best], tx: best, boundSum: getNetTxAmount(best), how: "金額＋日期相符" });
    } else {
      unmatched.push(inv);
    }
  });
  return { matched, unmatched };
}

function findInvoiceCandidates(inv, txList, usedIds) {
  const out = [];
  (txList || []).forEach(t => {
    if ((t.type !== "支出" && t.type !== "應付款項") || (t.currency && t.currency !== "TWD") || t.invoiceNo || usedIds.has(t.id)) return;
    const d = dayDiff(normalizeIsoDate(t.date), inv.date);
    const amt = getNetTxAmount(t);
    const sameAmt = Math.abs(amt - inv.amount) <= 0.5;
    if (d === 0) out.push({ tx: t, rank: sameAmt ? 0 : 1 + Math.min(Math.abs(amt - inv.amount) / Math.max(inv.amount, 1), 9) });
    else if (d <= 1 && sameAmt) out.push({ tx: t, rank: 20 });
  });
  return out.sort((a, b) => a.rank - b.rank).slice(0, 12).map(x => x.tx);
}

const invSessionExcludedIds = new Set();

function openInvoiceModal() {
  invSessionExcludedIds.clear();
  const m = ensureModal("invoice-modal", `
    <div class="flex justify-between items-center border-b pb-2.5">
      <h3 class="text-base font-bold flex items-center gap-1.5"><i data-lucide="receipt" class="w-4 h-4 text-amber-400"></i> 雲端發票對帳</h3>
      <button data-close aria-label="關閉視窗" class="text-slate-400 p-1"><i data-lucide="x" class="w-5 h-5"></i></button>
    </div>
    <p class="text-slate-400">貼上或選擇發票明細，可把<b>多筆不同類別記帳</b>勾選綁定到同一張發票，也可隨時<b>解除綁定</b>重新配對。</p>
    <textarea id="inv-text" rows="5" class="w-full p-2" placeholder="例：115/12/02,7-ELEVEN,250,AB12345678"></textarea>
    <input type="file" id="inv-file" accept=".csv,.txt,text/csv,text/plain" class="w-full p-2">
    <button id="inv-run" class="w-full py-2.5 rounded-xl btn-primary font-bold">解析並對帳</button>
    <div id="inv-result" class="space-y-2"></div>`);
  if (window.lucide) window.lucide.createIcons();
  m.classList.remove("hidden");
  const textEl = m.querySelector("#inv-text"), resEl = m.querySelector("#inv-result");

  const runComparison = async () => {
    const invoices = parseInvoices(textEl.value);
    if (!invoices.length) {
      resEl.innerHTML = `<div class="text-rose-400">解析不到任何發票，請確認每筆有日期與金額。</div>`;
      return;
    }
    const ymSet = new Set(invoices.map(inv => String(inv.date || "").slice(0, 7)).filter(Boolean));
    for (const ym of ymSet) {
      await window.__FINANCE_APP__?.ensureMonthLoaded?.(ym, false);
    }

    const state = window.__FINANCE_APP__.getState();
    const isShared = state.activeBookId !== "personal";
    const list = isShared ? state.sharedTx : state.personalTx;
    const filteredForAuto = (list || []).filter(t => t.invoiceNo || !invSessionExcludedIds.has(t.id));
    const { matched, unmatched } = matchInvoices(invoices, filteredForAuto);
    const e = window.esc, fmt = (n) => Math.round(n).toLocaleString();
    const usedIds = new Set(matched.flatMap(x => x.txs.map(t => t.id)));
    unmatched.forEach(inv => { inv.cands = findInvoiceCandidates(inv, list || [], usedIds); });
    const noCand = unmatched.filter(inv => !inv.cands.length);

    const bindMultipleTxs = async (inv, txs) => {
      const uid = auth.currentUser?.uid;
      if (!uid || !inv?.no || !txs?.length) return window.showToast(inv?.no ? "請先勾選至少一筆記帳" : "這張發票沒有號碼，無法綁定", true);
      try {
        for (const tx of txs) {
          const ref = isShared ? doc(db, "sharedBooks", state.activeBookId, "transactions", tx.id) : doc(db, "users", uid, "transactions", tx.id);
          await updateDoc(ref, { invoiceNo: inv.no });
          sparkQuota.recordWrite(1);
          tx.invoiceNo = inv.no;
          invSessionExcludedIds.delete(tx.id);
        }
        window.__FINANCE_APP__?.refreshView?.();
        window.showToast(`已將 ${txs.length} 筆記帳綁定至發票 ${inv.no}`);
        runComparison();
      } catch (err) { window.showToast("綁定失敗，請稍後再試", true); }
    };

    const unbindTx = async (tx, invNo) => {
      const uid = auth.currentUser?.uid;
      if (!uid || !tx?.id) return;
      try {
        if (tx.invoiceNo) {
          const ref = isShared ? doc(db, "sharedBooks", state.activeBookId, "transactions", tx.id) : doc(db, "users", uid, "transactions", tx.id);
          await updateDoc(ref, { invoiceNo: "" });
          sparkQuota.recordWrite(1);
          tx.invoiceNo = "";
        }
        invSessionExcludedIds.add(tx.id);
        window.__FINANCE_APP__?.refreshView?.();
        window.showToast(`已解除 ${invNo || ""} 的綁定，可重新選擇配對`);
        runComparison();
      } catch (err) {
        window.showToast("解除綁定失敗，請稍後再試", true);
      }
    };

    const bindSingleInvoice = async (item) => {
      if (!item?.inv?.no || !item?.txs?.length) return;
      await bindMultipleTxs(item.inv, item.txs);
    };

    const bulkAccs = (state.globalData?.assets?.accounts || []).filter(a =>
      !(state.hiddenAccounts || []).includes(a.name) && !["證券", "專戶"].includes(a.category) && !/日幣|韓幣|美金|美元|JPY|KRW|USD|\.TW/.test(a.name));
    bulkAccs.sort((a, b) => (a.category === "現金" ? 0 : 1) - (b.category === "現金" ? 0 : 1));

    resEl.innerHTML = `
      <div class="text-slate-400">解析到 ${invoices.length} 張發票，合計 NT$ ${fmt(invoices.reduce((s, x) => s + x.amount, 0))}</div>
      <div class="p-2.5 rounded-xl bg-rose-500/10 border border-rose-500/30 space-y-2">
        <div class="font-bold text-rose-400">有發票、沒記帳 / 待配對（${unmatched.length}）</div>
        ${unmatched.length ? `<div class="flex items-center gap-2 pb-1.5 border-b">
          <span class="text-slate-400 shrink-0">補記到</span>
          <select id="inv-bulk-acc" class="p-1 text-xs font-semibold min-w-0 flex-1">${bulkAccs.map(a => `<option value="${e(a.name)}">${e(a.name)}</option>`).join("")}</select>
          ${noCand.length ? `<button id="inv-bulk-add" class="shrink-0 px-2.5 py-1 rounded-lg btn-primary font-bold">漏記的全部新增（${noCand.length}）</button>` : `<span class="text-slate-500 shrink-0">請逐筆選擇</span>`}
        </div>` : ""}
        ${unmatched.map((inv, i) => `
          <div class="py-1.5 border-b last:border-0 space-y-1.5" data-inv-box="${i}">
            <div class="flex items-center justify-between gap-2">
              <div class="min-w-0"><div class="font-semibold truncate">${e(inv.store || "（無店家）")} · NT$ ${fmt(inv.amount)}</div><div class="text-slate-400">${e(inv.date)}${inv.time ? " " + e(inv.time) : ""} ${e(inv.no)}</div></div>
              <button data-fill="${i}" class="shrink-0 px-2.5 py-1 rounded-lg btn-primary font-bold">新增</button>
            </div>
            ${inv.cands.length ? `
              <div class="pl-2 space-y-1">
                <div class="text-slate-400">可複選同日不同類別記帳一起綁定（勾選後按下方綁定）：</div>
                ${inv.cands.map((tx, j) => {
                  const amt = Math.abs(Number(tx.amount || 0));
                  const catLabel = [tx.mainCat, tx.subCat].filter(Boolean).join("-");
                  return `
                    <label class="w-full px-2 py-1.5 rounded-lg btn-secondary flex items-center justify-between gap-2 cursor-pointer">
                      <span class="flex items-center gap-2 min-w-0">
                        <input type="checkbox" class="inv-cand-chk" data-inv="${i}" data-cand="${j}" data-amt="${amt}">
                        <span class="truncate">${e(tx.name || tx.subCat || tx.mainCat || "")}${catLabel ? ` <span class="text-slate-400">(${e(catLabel)})</span>` : ""} · ${e(String(tx.date))}</span>
                      </span>
                      <span class="shrink-0 font-bold ${Math.abs(amt - inv.amount) <= 0.5 ? "text-emerald-400" : ""}">NT$ ${fmt(amt)}</span>
                    </label>`;
                }).join("")}
                <div class="flex items-center justify-between gap-2 pt-1">
                  <span id="inv-sel-sum-${i}" class="text-[11px] text-slate-400">已選 0 筆（目標 NT$ ${fmt(inv.amount)}）</span>
                  <button type="button" data-bind-multi="${i}" disabled class="px-2.5 py-1 rounded-lg btn-primary font-bold disabled:opacity-40">綁定勾選項目</button>
                </div>
              </div>
            ` : `<div class="pl-2 text-slate-500">找不到可能對應的記帳，應該是漏記</div>`}
          </div>`).join("") || `<div class="text-emerald-400">全部發票都有對應的記帳 🎉</div>`}
      </div>
      <div class="p-2.5 rounded-xl bg-emerald-500/10 border border-emerald-500/30 space-y-1.5">
        <div class="flex items-center justify-between gap-2">
          <div class="font-bold text-emerald-400">已對上記帳（${matched.length}）</div>
          ${matched.some(x => x.inv.no && x.txs.some(t => t.invoiceNo !== x.inv.no)) ? `<button id="inv-bind-all" class="px-2.5 py-1 rounded-lg btn-secondary font-bold">全部綁定發票號碼</button>` : ""}
        </div>
        ${matched.map((x, idx) => {
          const canBind = !!(x.inv.no && x.txs.some(t => t.invoiceNo !== x.inv.no));
          const diffAmt = Math.round(x.boundSum - x.inv.amount);
          const extraCands = x.inv.no ? findInvoiceCandidates(x.inv, list || [], usedIds) : [];
          return `
            <div class="py-1.5 border-b last:border-0 space-y-1">
              <div class="flex items-center justify-between gap-2">
                <div class="min-w-0">
                  <div class="font-semibold truncate">${e(x.inv.store || x.tx.name || "發票")} · 發票 NT$ ${fmt(x.inv.amount)}</div>
                  <div class="text-slate-400">${e(x.inv.date)} ${e(x.inv.no)} · <span class="text-emerald-400 font-semibold">${e(x.how)}</span>${Math.abs(diffAmt) > 0.5 ? ` <span class="text-amber-400">（已對上 NT$ ${fmt(x.boundSum)}，差 ${diffAmt > 0 ? "+" : ""}${fmt(diffAmt)}）</span>` : ""}</div>
                </div>
                <div class="flex items-center gap-1 shrink-0">
                  ${canBind ? `<button data-bind-one="${idx}" class="px-2 py-1 rounded-lg btn-secondary font-bold">綁定</button>` : ""}
                </div>
              </div>
              <div class="pl-2 space-y-1">
                ${x.txs.map(t => {
                  const catLabel = [t.mainCat, t.subCat].filter(Boolean).join("-");
                  return `
                    <div class="flex items-center justify-between gap-2 text-[11px] py-0.5 px-2 rounded bg-slate-900/30">
                      <span class="truncate">• ${e(t.name || t.subCat || t.mainCat || "")}${catLabel ? `（${e(catLabel)}）` : ""} · NT$ ${fmt(Math.abs(Number(t.amount || 0)))}</span>
                      <button type="button" data-unbind-tx="${e(t.id)}" data-unbind-no="${e(x.inv.no)}" class="shrink-0 text-rose-400 font-bold px-1.5 py-0.5">解除綁定</button>
                    </div>`;
                }).join("")}
                ${extraCands.length ? `
                  <details class="pt-0.5">
                    <summary class="text-[11px] text-cyan-400 cursor-pointer font-semibold">＋ 追加綁定同日其他筆記帳（${extraCands.length} 筆可選）</summary>
                    <div class="space-y-1 pt-1">
                      ${extraCands.map(et => {
                        const catLabel = [et.mainCat, et.subCat].filter(Boolean).join("-");
                        return `<button type="button" data-append-match="${idx}" data-append-tx="${e(et.id)}" class="w-full text-left px-2 py-1 rounded-lg btn-secondary flex items-center justify-between gap-2 text-[11px]">
                          <span class="truncate">+ ${e(et.name || et.subCat || et.mainCat || "")}${catLabel ? `（${e(catLabel)}）` : ""}</span>
                          <span class="shrink-0 font-bold">NT$ ${fmt(Math.abs(Number(et.amount || 0)))}</span>
                        </button>`;
                      }).join("")}
                    </div>
                  </details>
                ` : ""}
              </div>
            </div>`;
        }).join("") || `<div class="text-slate-400">沒有對上的項目</div>`}
      </div>`;

    resEl.querySelectorAll(".inv-cand-chk").forEach(chk => {
      chk.addEventListener("change", () => {
        const invIdx = parseInt(chk.dataset.inv, 10);
        const inv = unmatched[invIdx];
        const checked = Array.from(resEl.querySelectorAll(`.inv-cand-chk[data-inv="${invIdx}"]:checked`));
        const sum = checked.reduce((s, el) => s + (parseFloat(el.dataset.amt) || 0), 0);
        const diff = Math.round(sum - inv.amount);
        const sumEl = resEl.querySelector(`#inv-sel-sum-${invIdx}`);
        const btn = resEl.querySelector(`[data-bind-multi="${invIdx}"]`);
        if (sumEl) {
          if (!checked.length) {
            sumEl.className = "text-[11px] text-slate-400";
            sumEl.textContent = `已選 0 筆（目標 NT$ ${fmt(inv.amount)}）`;
          } else if (Math.abs(diff) <= 0.5) {
            sumEl.className = "text-[11px] text-emerald-400 font-bold";
            sumEl.textContent = `已選 ${checked.length} 筆 · 合計 NT$ ${fmt(sum)}（金額相符 ✓）`;
          } else {
            sumEl.className = "text-[11px] text-amber-400 font-bold";
            sumEl.textContent = `已選 ${checked.length} 筆 · 合計 NT$ ${fmt(sum)}（差 ${diff > 0 ? "+" : ""}${fmt(diff)}）`;
          }
        }
        if (btn) btn.disabled = checked.length === 0;
      });
    });

    resEl.querySelectorAll("[data-bind-multi]").forEach(btn => {
      btn.onclick = () => {
        const invIdx = parseInt(btn.dataset.bindMulti, 10);
        const inv = unmatched[invIdx];
        const chosen = Array.from(resEl.querySelectorAll(`.inv-cand-chk[data-inv="${invIdx}"]:checked`))
          .map(el => inv.cands[parseInt(el.dataset.cand, 10)])
          .filter(Boolean);
        bindMultipleTxs(inv, chosen);
      };
    });

    resEl.querySelectorAll("[data-unbind-tx]").forEach(btn => {
      btn.onclick = () => {
        const tx = (list || []).find(t => t.id === btn.dataset.unbindTx);
        if (tx) unbindTx(tx, btn.dataset.unbindNo);
      };
    });

    resEl.querySelectorAll("[data-append-match]").forEach(btn => {
      btn.onclick = () => {
        const mItem = matched[parseInt(btn.dataset.appendMatch, 10)];
        const tx = (list || []).find(t => t.id === btn.dataset.appendTx);
        if (mItem && tx) bindMultipleTxs(mItem.inv, [tx]);
      };
    });

    resEl.querySelectorAll("[data-fill]").forEach(btn => {
      btn.onclick = () => {
        const inv = unmatched[parseInt(btn.dataset.fill, 10)];
        m.classList.add("hidden");
        window.__openQuickSheet?.(null, { type: "支出", amount: inv.amount, name: inv.store || "", date: inv.date, invoiceNo: inv.no });
      };
    });

    const bulkBtn = resEl.querySelector("#inv-bulk-add");
    if (bulkBtn) bulkBtn.onclick = async () => {
      const uid = auth.currentUser?.uid;
      if (!uid) return window.showToast("尚未登入，無法補記", true);
      const acc = resEl.querySelector("#inv-bulk-acc")?.value;
      if (!acc) return window.showToast("請先建立一個帳戶再補記", true);
      const total = noCand.reduce((s, x) => s + x.amount, 0);
      if (!confirm(`將 ${noCand.length} 筆發票（合計 NT$ ${fmt(total)}）補記為「支出」，帳戶：${acc}。\n分類會依店家自動判斷，補記後可逐筆修改。確定嗎？`)) return;
      bulkBtn.disabled = true;
      let ok = 0, fail = 0;
      const targetBook = isShared ? state.activeBookId : "personal";
      const targetCol = isShared
        ? collection(db, "sharedBooks", state.activeBookId, "transactions")
        : collection(db, "users", uid, "transactions");
      const todo = noCand.slice();
      const stagedAll = [];
      for (let i = 0; i < todo.length; i += 400) {
        const chunk = todo.slice(i, i + 400);
        try {
          const batch = writeBatch(db);
          const staged = [];
          chunk.forEach(inv => {
            const timeStr = inv.time || "12:00";
            const ts = Date.parse(`${inv.date.replace(/-/g, "/")} ${timeStr}`);
            const cat = guessInvoiceCategory(inv, state.categories);
            const payload = applyLockedFxToTx({
              type: "支出", account: acc, toAccount: "", currency: "TWD", amount: inv.amount, fee: 0, discount: 0,
              mainCat: cat.mainCat, subCat: cat.subCat, name: inv.store || "發票", merchant: inv.store || "",
              date: normalizeIsoDate(inv.date), time: timeStr, ts: isNaN(ts) ? Date.now() : ts, project: "", tags: "",
              payerEmail: auth.currentUser?.email || "", payerLabel: auth.currentUser?.email || "",
              hasPhoto: false, invoiceNo: inv.no || "", updatedAt: new Date().toISOString()
            }, state.forexRates);
            const ref = doc(targetCol);
            batch.set(ref, payload);
            staged.push({ id: ref.id, ...payload });
          });
          await batch.commit();
          sparkQuota.recordWrite(chunk.length);
          window.__FINANCE_APP__?.upsertLocalTxBatch?.(staged, targetBook, false);
          staged.forEach(x => stagedAll.push(x));
          ok += chunk.length;
        } catch (err) { fail += chunk.length; }
      }
      // P1-5：發票補記若落於過去月份，同步級聯後續月份期初快照（只寫 1 次 overview）
      if (stagedAll.length && window.__FINANCE_APP__?.cascadePastMonthDelta) {
        const accCurMap = {};
        (state.globalData?.assets?.accounts || []).forEach(a => { if (a?.name) accCurMap[a.name] = a.currency || detectAccountCurrency(a.name); });
        const fxRates = state.forexRates || { JPY: 0.21, KRW: 0.024, USD: 32.2 };
        const deltasByYm = new Map();
        stagedAll.forEach(tx => {
          const ym = normalizeIsoDate(tx.date || "").slice(0, 7);
          if (!ym) return;
          const d = computeSingleTxAccountDeltas(tx, accCurMap, fxRates);
          if (!deltasByYm.has(ym)) deltasByYm.set(ym, {});
          Object.entries(d).forEach(([k, v]) => {
            deltasByYm.get(ym)[k] = round2((deltasByYm.get(ym)[k] || 0) + v);
          });
        });
        let cascaded = false;
        for (const [ym, dMap] of deltasByYm.entries()) {
          if (await window.__FINANCE_APP__.cascadePastMonthDelta(`${ym}-01`, dMap, { skipCloudSave: true })) {
            cascaded = true;
          }
        }
        if (cascaded) await window.__FINANCE_APP__?.saveOverview?.();
      }
      window.__FINANCE_APP__?.refreshView?.();
      window.showToast(fail ? `已補記 ${ok} 筆，${fail} 筆失敗` : `已補記 ${ok} 筆`, !!fail);
      runComparison();
    };

    resEl.querySelectorAll("[data-bind-one]").forEach(btn => {
      btn.onclick = () => bindSingleInvoice(matched[parseInt(btn.dataset.bindOne, 10)]);
    });

    const bindAll = resEl.querySelector("#inv-bind-all");
    if (bindAll) bindAll.onclick = async () => {
      const uid = auth.currentUser?.uid;
      if (!uid) return;
      const updates = [];
      for (const x of matched) {
        if (!x.inv.no) continue;
        for (const t of x.txs) {
          if (t.invoiceNo === x.inv.no) continue;
          updates.push({ tx: t, invNo: x.inv.no });
        }
      }
      let n = 0;
      for (let i = 0; i < updates.length; i += 400) {
        const chunk = updates.slice(i, i + 400);
        const batch = writeBatch(db);
        chunk.forEach(({ tx, invNo }) => {
          const ref = isShared ? doc(db, "sharedBooks", state.activeBookId, "transactions", tx.id) : doc(db, "users", uid, "transactions", tx.id);
          batch.update(ref, { invoiceNo: invNo });
          tx.invoiceNo = invNo;
        });
        await batch.commit();
        sparkQuota.recordWrite(chunk.length);
        n += chunk.length;
      }
      window.__FINANCE_APP__?.refreshView?.();
      window.showToast(`已批次綁定 ${n} 筆發票號碼`);
      runComparison();
    };
  };

  m.querySelector("#inv-file").onchange = async (e) => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    const buf = await f.arrayBuffer();
    let txt = new TextDecoder("utf-8").decode(buf);
    if (!/日期|金額|發票|商店|賣方/.test(txt)) {
      try {
        const b5 = new TextDecoder("big5").decode(buf);
        if (/日期|金額|發票|商店|賣方/.test(b5)) txt = b5;
      } catch {}
    }
    textEl.value = txt;
    runComparison();
  };

  m.querySelector("#inv-run").onclick = runComparison;
}

/* =====================================================================
   資料完整性健檢與無痛轉移診斷（從 MOZE / 舊版轉移專用）
   ===================================================================== */
async function openHealthCheckModal(opts = {}) {
  const deepScan = !!(opts && opts.deepScan === true);
  let m = document.getElementById("health-check-modal");
  if (!m) {
    m = document.createElement("div");
    m.id = "health-check-modal";
    m.setAttribute("role", "dialog");
    m.setAttribute("aria-modal", "true");
    m.className = "hidden fixed inset-0 z-50 bg-black/65 flex items-end sm:items-center justify-center p-0 sm:p-4";
    m.innerHTML = `
      <div class="modal-sheet w-full max-w-lg px-5 max-h-[90vh]">
        <div class="flex justify-between items-center border-b">
          <h3 class="text-base font-bold text-emerald-400">資料完整性健檢與免費額度診斷</h3>
          <button type="button" id="hc-close" aria-label="關閉視窗" class="text-slate-400 p-1">✕</button>
        </div>
        <div id="hc-body" class="modal-scroll-body space-y-3 text-xs">
          <div class="text-slate-400 text-center py-6">正在掃描資料健康度與免費額度狀態...</div>
        </div>
      </div>`;
    document.body.appendChild(m);
    m.querySelector("#hc-close").onclick = () => m.classList.add("hidden");
    m.addEventListener("click", (e) => { if (e.target === m) m.classList.add("hidden"); });
  }
  m.classList.remove("hidden");
  const body = m.querySelector("#hc-body");
  body.innerHTML = `<div class="text-slate-400 text-center py-6">${deepScan ? "正在讀取雲端全部歷史明細並進行深度健檢..." : "正在以零額外讀取模式診斷已載入帳務與免費額度..."}</div>`;

  const uid = auth.currentUser?.uid;
  if (!uid) {
    body.innerHTML = `<div class="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-300">目前為離線模式，請連網登入後執行雲端完整性健檢。</div>`;
    return;
  }

  try {
    // P1-1 Spark 免費額度防護：預設僅掃描記憶體已載入資料（0 額外雲端讀取）；僅在用戶主動點「深度掃描全歷史」時才全庫讀取並快取
    if (deepScan) {
      await window.__FINANCE_APP__?.ensureAllPersonalTxLoaded?.(false);
    }
    const state = window.__FINANCE_APP__.getState();
    const isFullLoaded = !!state.allPersonalFetched;
    const txs = state.personalTx || [];
    const gd = state.globalData || { assets: { months: [], accounts: [] }, salary: {} };
    const months = gd.assets?.months || [];
    const accounts = gd.assets?.accounts || [];
    const accNames = new Set(accounts.map(a => a.name));

    // 1. 檢查非標準 YYYY-MM-DD 日期（會被 Firestore 字串區間查詢漏抓）
    const badDateTxs = txs.filter(t => {
      const raw = String(t.date || "").trim();
      if (!raw) return false;
      const norm = normalizeIsoDate(raw);
      return norm !== raw && /^\d{4}-\d{2}-\d{2}$/.test(norm);
    });

    // 2. 檢查平行陣列長度錯位
    const driftItems = [];
    accounts.forEach(a => {
      if (!Array.isArray(a.values) || a.values.length !== months.length) {
        driftItems.push(`帳戶「${a.name}」(${a.values?.length ?? 0} ≠ ${months.length})`);
      }
    });
    Object.entries(gd.salary || {}).forEach(([k, v]) => {
      if (Array.isArray(v) && v.length !== months.length) {
        driftItems.push(`薪資「${k}」(${v.length} ≠ ${months.length})`);
      }
    });

    // 3. 檢查舊版外洩的 _book 欄位
    const leakedBookTxs = txs.filter(t => Object.prototype.hasOwnProperty.call(t, "_book"));

    // 4. 檢查孤兒帳戶（修正：新用戶尚無任何帳戶時，不將快速記帳預設「現金」誤報為異常）
    const orphanCounts = new Map();
    txs.forEach(t => {
      [t.account, t.toAccount].forEach(n => {
        const s = String(n || "").trim();
        if (!s || accNames.has(s) || (state.hiddenAccounts || []).includes(s)) return;
        if (accounts.length === 0 && s === "現金") return;
        orphanCounts.set(s, (orphanCounts.get(s) || 0) + 1);
      });
    });
    const orphanList = Array.from(orphanCounts.entries()).sort((a, b) => b[1] - a[1]);

    // 5. 檢查潛在重複筆數
    const dupMap = new Map();
    let suspectDupCount = 0;
    txs.forEach(t => {
      const key = `${normalizeIsoDate(t.date)}|${t.account || ""}|${t.type || ""}|${Math.round(Math.abs(Number(t.amount || 0)) * 100)}`;
      if (dupMap.has(key)) suspectDupCount++;
      else dupMap.set(key, 1);
    });

    // 6. Firebase Spark 免費方案即時額度統計
    const qStats = sparkQuota.getStats();
    let hasLastRecon = false;
    try { hasLastRecon = !!localStorage.getItem(LAST_MOZE_RECON_KEY); } catch (e) {}

    const totalIssues = (badDateTxs.length ? 1 : 0) + (driftItems.length ? 1 : 0) + (leakedBookTxs.length ? 1 : 0) + (orphanList.length ? 1 : 0);

    body.innerHTML = `
      <div class="p-3 rounded-2xl ${totalIssues === 0 ? "bg-emerald-500/10 border border-emerald-500/30" : "bg-amber-500/10 border border-amber-500/30"} space-y-1">
        <div class="flex items-center justify-between gap-2">
          <div class="font-bold text-sm ${totalIssues === 0 ? "text-emerald-400" : "text-amber-400"}">${totalIssues === 0 ? "✓ 帳務結構完整健康" : `偵測到 ${totalIssues} 項可自動修復的相容性問題`}</div>
          <span class="shrink-0 text-[10px] font-bold px-2 py-0.5 rounded-full ${isFullLoaded ? "bg-emerald-500/20 text-emerald-300" : "bg-cyan-500/20 text-cyan-300"}">${isFullLoaded ? "全歷史已載入" : "快速模式（0 額外讀取）"}</span>
        </div>
        <div class="text-[11px] text-slate-300">已掃描 ${txs.length.toLocaleString()} 筆${isFullLoaded ? "完整歷史" : "已載入"}個人明細、${accounts.length} 個帳戶、${months.length} 個月份、${(state.subscriptions || []).length} 項訂閱、${(state.loans || []).length} 筆貸款。</div>
        ${!isFullLoaded ? `<div class="pt-1 flex items-center justify-between gap-2">
          <span class="text-[10px] text-slate-400">為節省 Firebase 每日 5 萬次免費讀取額度，預設只檢查目前載入的月份。</span>
          <button type="button" id="hc-deep-scan" class="shrink-0 px-2.5 py-1 rounded-lg btn-secondary font-bold text-cyan-300">深度掃描全歷史</button>
        </div>` : ""}
      </div>

      <div class="p-3 rounded-2xl bg-cyan-500/10 border border-cyan-500/30 space-y-1.5">
        <div class="flex justify-between items-center">
          <span class="font-bold text-cyan-300">Firebase Spark 免費方案額度狀態（本次工作階段）</span>
          <span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300">100% 免費架構</span>
        </div>
        <div class="grid grid-cols-3 gap-1.5 text-[11px] pt-0.5">
          <div class="p-2 rounded-xl bg-slate-900/50">
            <div class="text-slate-400">讀取（上限 5萬/日）</div>
            <div class="font-extrabold text-slate-100 mt-0.5">${qStats.reads.toLocaleString()} <span class="text-[10px] text-emerald-400">(${qStats.readPct}%)</span></div>
          </div>
          <div class="p-2 rounded-xl bg-slate-900/50">
            <div class="text-slate-400">寫入（上限 2萬/日）</div>
            <div class="font-extrabold text-slate-100 mt-0.5">${qStats.writes.toLocaleString()} <span class="text-[10px] text-emerald-400">(${qStats.writePct}%)</span></div>
          </div>
          <div class="p-2 rounded-xl bg-slate-900/50">
            <div class="text-slate-400">刪除（上限 2萬/日）</div>
            <div class="font-extrabold text-slate-100 mt-0.5">${qStats.deletes.toLocaleString()} <span class="text-[10px] text-emerald-400">(${qStats.deletePct}%)</span></div>
          </div>
        </div>
        <div class="text-[10px] text-slate-300 leading-relaxed">
          ✓ 採用單月區間查詢、多帳本記憶體快取與 400 筆批次寫入；照片／類別圖示／頭像全存本機 IndexedDB，零 Cloud Functions 與 Cloud Storage 費用。
        </div>
      </div>

      <div class="p-3 rounded-xl bg-slate-800/40 border space-y-1.5">
        <div class="flex justify-between items-center">
          <span class="font-bold">1. 日期格式標準化（防查詢漏抓）</span>
          <span class="${badDateTxs.length ? "text-amber-400 font-bold" : "text-emerald-400 font-bold"}">${badDateTxs.length ? `${badDateTxs.length} 筆需修正` : "正常"}</span>
        </div>
        <div class="text-[11px] text-slate-400">確保所有明細日期皆為 YYYY-MM-DD（修正民國年或單數月日格式）。</div>
        ${badDateTxs.length ? `<button type="button" id="hc-fix-dates" class="px-3 py-1.5 rounded-lg btn-primary font-bold">一鍵修正 ${badDateTxs.length} 筆日期</button>` : ""}
      </div>

      <div class="p-3 rounded-xl bg-slate-800/40 border space-y-1.5">
        <div class="flex justify-between items-center">
          <span class="font-bold">2. 月份平行陣列對齊（防歷史資料位移）</span>
          <span class="${driftItems.length ? "text-amber-400 font-bold" : "text-emerald-400 font-bold"}">${driftItems.length ? `${driftItems.length} 項需對齊` : "正常"}</span>
        </div>
        ${driftItems.length ? `<div class="text-[11px] text-slate-400">${escHtml(driftItems.slice(0, 5).join("、"))}</div><button type="button" id="hc-fix-arrays" class="px-3 py-1.5 rounded-lg btn-primary font-bold">一鍵對齊並儲存雲端</button>` : `<div class="text-[11px] text-slate-400">所有帳戶與薪資陣列長度皆與月份清單一致。</div>`}
      </div>

      <div class="p-3 rounded-xl bg-slate-800/40 border space-y-1.5">
        <div class="flex justify-between items-center">
          <span class="font-bold">3. 清除異常內部欄位（_book）</span>
          <span class="${leakedBookTxs.length ? "text-amber-400 font-bold" : "text-emerald-400 font-bold"}">${leakedBookTxs.length ? `${leakedBookTxs.length} 筆需清理` : "正常"}</span>
        </div>
        ${leakedBookTxs.length ? `<button type="button" id="hc-fix-book" class="px-3 py-1.5 rounded-lg btn-primary font-bold">一鍵清理 ${leakedBookTxs.length} 筆</button>` : `<div class="text-[11px] text-slate-400">無異常欄位殘留。</div>`}
      </div>

      <div class="p-3 rounded-xl bg-slate-800/40 border space-y-1.5">
        <div class="flex justify-between items-center">
          <span class="font-bold">4. 孤兒帳戶偵測（有明細但不在總覽）</span>
          <span class="${orphanList.length ? "text-amber-400 font-bold" : "text-emerald-400 font-bold"}">${orphanList.length ? `${orphanList.length} 個帳戶` : "正常"}</span>
        </div>
        ${orphanList.length
          ? `<div class="text-[11px] text-slate-300 space-y-0.5">${orphanList.slice(0, 6).map(([n, c]) => `<div>• ${escHtml(n)}（${c} 筆明細）</div>`).join("")}</div>
             <button type="button" id="hc-fix-orphans" class="px-3 py-1.5 rounded-lg btn-primary font-bold">一鍵建立遺漏帳戶（餘額預設 0）</button>`
          : `<div class="text-[11px] text-slate-400">所有交易引用的帳戶皆存在於資產總覽中。</div>`}
      </div>

      <div class="p-3 rounded-xl bg-slate-800/40 border space-y-1.5">
        <div class="flex justify-between items-center">
          <span class="font-bold">5. 潛在重複明細快篩</span>
          <span class="${suspectDupCount ? "text-cyan-400 font-bold" : "text-emerald-400 font-bold"}">${suspectDupCount ? `發現 ${suspectDupCount} 筆相似紀錄` : "無明顯重複"}</span>
        </div>
        <div class="text-[11px] text-slate-400">若從 MOZE 多次匯入，可至「明細頁 → 檢查重複」批次清理；若帳戶重複可至「更多 → 合併重複帳戶」使用系統一鍵批次建議。</div>
      </div>

      <div class="pt-1 flex flex-wrap gap-2">
        ${hasLastRecon ? `<button type="button" id="hc-open-recon" class="flex-1 py-2.5 rounded-xl btn-primary font-bold">檢視 MOZE 對帳表</button>` : ""}
        <button type="button" id="hc-export-json" class="flex-1 py-2.5 rounded-xl btn-secondary font-bold">匯出 v2 完整 JSON</button>
        <button type="button" id="hc-rescan" class="px-4 py-2.5 rounded-xl btn-secondary font-bold">重新掃描</button>
      </div>
    `;

    body.querySelector("#hc-deep-scan")?.addEventListener("click", () => {
      if (!confirm("深度掃描將一次讀取雲端全部個人歷史明細並快取於本機記憶體（若歷史有 10,000 筆會消耗約 10,000 次 Spark 讀取額度）。確定執行嗎？")) return;
      openHealthCheckModal({ deepScan: true });
    });
    body.querySelector("#hc-open-recon")?.addEventListener("click", () => showMozeReconciliationModal(null));
    body.querySelector("#hc-export-json")?.addEventListener("click", () => {
      document.getElementById("btn-export-full-json")?.click();
    });
    body.querySelector("#hc-rescan")?.addEventListener("click", () => openHealthCheckModal({ deepScan: false }));

    body.querySelector("#hc-fix-dates")?.addEventListener("click", async (ev) => {
      const b = ev.currentTarget; b.disabled = true; b.textContent = "修正中...";
      for (let i = 0; i < badDateTxs.length; i += 400) {
        const chunk = badDateTxs.slice(i, i + 400);
        const batch = writeBatch(db);
        chunk.forEach(t => {
          const norm = normalizeIsoDate(t.date);
          batch.update(doc(db, "users", uid, "transactions", t.id), { date: norm });
          t.date = norm;
        });
        await batch.commit();
        sparkQuota.recordWrite(chunk.length);
      }
      window.__FINANCE_APP__?.refreshView?.();
      window.showToast(`已標準化 ${badDateTxs.length} 筆明細日期`);
      openHealthCheckModal({ deepScan: false });
    });

    body.querySelector("#hc-fix-arrays")?.addEventListener("click", async (ev) => {
      const b = ev.currentTarget; b.disabled = true; b.textContent = "對齊中...";
      normalizeOverviewArrays(gd);
      await window.__FINANCE_APP__?.saveOverview?.();
      window.__FINANCE_APP__?.refreshView?.();
      window.showToast("已完成月份平行陣列對齊並儲存");
      openHealthCheckModal({ deepScan: false });
    });

    body.querySelector("#hc-fix-book")?.addEventListener("click", async (ev) => {
      const b = ev.currentTarget; b.disabled = true; b.textContent = "清理中...";
      for (let i = 0; i < leakedBookTxs.length; i += 400) {
        const chunk = leakedBookTxs.slice(i, i + 400);
        const batch = writeBatch(db);
        chunk.forEach(t => {
          batch.update(doc(db, "users", uid, "transactions", t.id), { _book: deleteField() });
          delete t._book;
        });
        await batch.commit();
        sparkQuota.recordWrite(chunk.length);
      }
      window.showToast(`已清理 ${leakedBookTxs.length} 筆異常欄位`);
      openHealthCheckModal({ deepScan: false });
    });

    body.querySelector("#hc-fix-orphans")?.addEventListener("click", async (ev) => {
      const b = ev.currentTarget; b.disabled = true; b.textContent = "建立中...";
      normalizeOverviewArrays(gd);
      const len = gd.assets.months.length || 1;
      orphanList.forEach(([accName]) => {
        if (gd.assets.accounts.some(a => a.name === accName)) return;
        const cat = /悠遊卡|一卡通|icash|愛金卡/i.test(accName) ? "電子票證"
          : (/卡$/.test(accName) ? "信用卡"
          : (/LINE\s?PAY|街口|全支付|支付/i.test(accName) ? "電子支付"
          : (/證券|交割/i.test(accName) ? "證券"
          : (/現金/.test(accName) ? "現金" : "銀行"))));
        const cur = detectAccountCurrency(accName);
        gd.assets.accounts.push({ category: cat, name: accName, currency: cur, values: Array(len).fill(0) });
      });
      await window.__FINANCE_APP__?.saveOverview?.();
      window.__FINANCE_APP__?.refreshView?.();
      window.showToast(`已救回 ${orphanList.length} 個遺漏帳戶`);
      openHealthCheckModal({ deepScan: false });
    });
  } catch (err) {
    body.innerHTML = `<div class="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300">診斷失敗：${escHtml(err?.message || err)}</div>`;
  }
}

/* =====================================================================
   App 內建完整使用說明書（全新手／他牌轉移／iPhone捷徑自動化／免費額度FAQ）
   ===================================================================== */
function openAppManualModal(initialTab = "beginner") {
  let activeTab = ["beginner", "migration", "shortcut", "faq"].includes(initialTab) ? initialTab : "beginner";
  let m = document.getElementById("app-manual-modal");
  if (!m) {
    m = document.createElement("div");
    m.id = "app-manual-modal";
    m.setAttribute("role", "dialog");
    m.setAttribute("aria-modal", "true");
    m.className = "hidden fixed inset-0 z-[70] bg-black/65 flex items-end sm:items-center justify-center p-0 sm:p-4";
    m.innerHTML = `
      <div class="modal-sheet w-full max-w-2xl px-5 max-h-[90vh] text-xs">
        <div class="flex justify-between items-center border-b">
          <div>
            <h3 class="text-base font-bold text-cyan-400">VALT v2 使用說明書與無痛轉移指南</h3>
            <div class="text-[11px] text-slate-400 mt-0.5">全新手上手 · MOZE／其他 App 轉移 · iPhone 捷徑自動化 · 免費額度守則</div>
          </div>
          <button type="button" id="manual-close-btn" aria-label="關閉視窗" class="text-slate-400 p-1">✕</button>
        </div>
        <div id="manual-tab-bar" class="flex gap-1.5 py-2 border-b overflow-x-auto shrink-0">
          <button type="button" data-mtab="beginner" class="manual-tab-btn shrink-0 px-3 py-1.5 rounded-xl font-bold">全新手上手</button>
          <button type="button" data-mtab="migration" class="manual-tab-btn shrink-0 px-3 py-1.5 rounded-xl font-bold">MOZE／他牌轉移</button>
          <button type="button" data-mtab="shortcut" class="manual-tab-btn shrink-0 px-3 py-1.5 rounded-xl font-bold">iPhone 捷徑自動化</button>
          <button type="button" data-mtab="faq" class="manual-tab-btn shrink-0 px-3 py-1.5 rounded-xl font-bold">免費額度與 FAQ</button>
        </div>
        <div id="manual-body" class="modal-scroll-body space-y-3 leading-relaxed"></div>
      </div>`;
    document.body.appendChild(m);
    m.querySelector("#manual-close-btn").onclick = () => m.classList.add("hidden");
    m.addEventListener("click", (e) => { if (e.target === m) m.classList.add("hidden"); });
  }

  const renderTab = () => {
    m.querySelectorAll(".manual-tab-btn").forEach(b => {
      const on = b.dataset.mtab === activeTab;
      b.className = `manual-tab-btn shrink-0 px-3 py-1.5 rounded-xl font-bold ${on ? "btn-primary" : "btn-secondary"}`;
    });
    const body = m.querySelector("#manual-body");
    if (activeTab === "beginner") {
      body.innerHTML = `
        <div class="p-3 rounded-2xl bg-cyan-500/10 border border-cyan-500/25 space-y-1.5">
          <div class="font-bold text-sm text-cyan-400">1. 安裝成手機／電腦原生感 App（PWA）</div>
          <div class="text-slate-300 space-y-1">
            <div>• <b>iPhone / iPad（Safari）</b>：點底部「分享」→「<b>加入主畫面</b>」即可全螢幕開啟。</div>
            <div>• <b>Android（Chrome）</b>：點右上角「⋮」→「<b>安裝應用程式 / 加到主畫面</b>」。</div>
            <div>• <b>電腦（Chrome / Edge）</b>：點網址列右側「安裝」圖示，享有 4K 一頁式獨立視窗工作台。</div>
          </div>
        </div>

        <div class="p-3 rounded-2xl bg-slate-800/40 border space-y-1.5">
          <div class="font-bold text-sm">2. 電腦一頁式 vs 手機單手雙介面</div>
          <div class="text-slate-300 space-y-1">
            <div>• <b>手機版</b>：底部 4 分頁 + 中央大「＋」快速記帳，明細<b>左滑刪除、右滑編輯</b>。</div>
            <div>• <b>電腦版</b>：左側 252px 固定工作台，4 分頁皆一頁式呈現；支援快捷鍵 <b>N</b> 記帳、<b>/</b> 搜尋、<b>1–4</b> 切分頁、<b>[ ]</b> 切月、<b>Esc</b> 關閉視窗。</div>
            <div>• 可隨時在「更多 → 介面模式」或側邊欄底部手動切換「自動 / 電腦 / 手機」。</div>
          </div>
        </div>

        <div class="p-3 rounded-2xl bg-slate-800/40 border space-y-1.5">
          <div class="font-bold text-sm">3. 5 分鐘開帳與第一筆記帳</div>
          <div class="text-slate-300 space-y-1">
            <div><b>Step 1 建立帳戶</b>：前往「資產 → + 新增帳戶」，依序建立現金、常用銀行與信用卡（信用卡未繳欠款請填<b>負數</b>，並填入<b>結帳日／繳款日／扣款銀行</b>，系統會自動追蹤已出帳帳單與卡費補水）。</div>
            <div><b>Step 2 快速記帳</b>：點「＋」（或按 <b>N</b>），支援直接輸入算式（如 <code>120+45*2</code> 按 <code>=</code>）、跨幣別轉帳（TWD/JPY/USD/KRW）與「存為常用組合」。</div>
            <div><b>Step 3 隱私保護</b>：到「更多 → 安全、通知與工具 → App 鎖」設定 PIN / Face ID，開啟前自動遮蔽餘額不閃現。</div>
          </div>
        </div>`;
    } else if (activeTab === "migration") {
      body.innerHTML = `
        <div class="p-3 rounded-2xl bg-emerald-500/10 border border-emerald-500/30 space-y-1.5">
          <div class="font-bold text-sm text-emerald-400">從 MOZE 無痛轉移（零資料缺失 5 步驟）</div>
          <ol class="list-decimal pl-4 space-y-1.5 text-slate-300">
            <li><b>MOZE 匯出全歷史 CSV</b>：MOZE「設定 → 匯出資料（CSV）」→ 範圍選<b>全部時間</b>（務必包含各帳戶「初始金額」列，UTF-8/Big5 皆自動辨識）。</li>
            <li><b>選擇匯入模式</b>：於 VALT「更多 → CSV 匯入」上傳檔案。首次轉移選<b>「全量重建模式」</b>；日後補匯某段期間選<b>「增量匯入模式」</b>。</li>
            <li><b>一鍵批次處理相似帳戶／信用卡</b>：若與既有帳戶名稱相似，系統會彈出批次對應視窗（嚴格隔離<b>銀行 vs 信用卡</b>絕不誤合併），點一下「套用全部系統建議」即可繼續。</li>
            <li><b>智慧 Multiset 去重</b>：同日合法多次消費（如搭兩次捷運）自動保留；與雲端重疊者自動略過或一鍵批次確認。</li>
            <li><b>檢視逐帳戶對帳表</b>：匯入完成自動顯示《MOZE CSV vs VALT 逐帳戶對帳表》，未來分期自動區隔不提前扣帳，確保每一筆餘額 0 誤差。</li>
          </ol>
          <div class="pt-1 flex gap-2">
            <button type="button" id="manual-goto-csv" class="px-3 py-1.5 rounded-xl btn-primary font-bold">立即開啟 CSV 匯入</button>
            <button type="button" id="manual-goto-recon" class="px-3 py-1.5 rounded-xl btn-secondary font-bold">檢視上次對帳表</button>
          </div>
        </div>

        <div class="p-3 rounded-2xl bg-slate-800/40 border space-y-1.5">
          <div class="font-bold text-sm">從其他記帳 App 轉移（記帳城市／CWMoney／Moneybook／Excel）</div>
          <div class="text-slate-300 space-y-1">
            <div>1. 點「更多 → CSV 匯入 → <b>下載 CSV 範本</b>」，用 Excel 或 Google 試算表開啟標準 16 欄位格式。</div>
            <div>2. 只需填入關鍵欄位：<b>帳戶、幣種、記錄類型</b>（支出/收入/轉出/轉入/初始金額）、<b>主類別、子類別、金額</b>（支出填負數、收入填正數）、<b>日期</b>（支援西元或民國年）。</div>
            <div>3. <b>省時技巧</b>：若不想整理數年前舊帳，只需整理最近 1–3 個月明細，並在最前面為每個帳戶加一列 <code>記錄類型 = 初始金額</code> 填入期初餘額即可立刻準確！</div>
          </div>
        </div>`;
      body.querySelector("#manual-goto-csv")?.addEventListener("click", () => {
        m.classList.add("hidden");
        document.getElementById("more-open-csv")?.click();
      });
      body.querySelector("#manual-goto-recon")?.addEventListener("click", () => {
        m.classList.add("hidden");
        showMozeReconciliationModal(null);
      });
    } else if (activeTab === "shortcut") {
      const st = window.__FINANCE_APP__?.getState?.() || {};
      const myUid = auth.currentUser?.uid || (st.currentUser?.uid && st.currentUser.uid !== "offline-cache" ? st.currentUser.uid : "");
      const myToken = st.userProfile?.shortcutToken || document.getElementById("cfg-shortcut-token")?.value || "";
      const myGasUrl = st.userProfile?.gasUrl || document.getElementById("cfg-gas-url")?.value || "";
      const appUrl = (typeof location !== "undefined" && location.origin && location.pathname)
        ? `${location.origin}${location.pathname}`
        : "";
      const copyText = async (val, label) => {
        if (!val) return window.showToast(`尚未取得 ${label}，請先登入後再試`, true);
        try {
          await navigator.clipboard.writeText(val);
          window.showToast(`已複製 ${label}`);
        } catch {
          const ta = document.createElement("textarea");
          ta.value = val;
          ta.style.position = "fixed";
          ta.style.opacity = "0";
          document.body.appendChild(ta);
          ta.select();
          try { document.execCommand("copy"); window.showToast(`已複製 ${label}`); } catch { window.showToast("複製失敗，請手動選取複製", true); }
          ta.remove();
        }
      };

      const VALT_SHORTCUT_ICLOUD_URL = "https://www.icloud.com/shortcuts/946fa9eb2b454733b5e7d8a22fabda42";
      body.innerHTML = `
        <div class="p-3 rounded-2xl bg-amber-500/10 border border-amber-500/30 space-y-2">
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <div class="font-bold text-sm text-amber-400">VALT iPhone 捷徑自動化：刷卡通知提醒記帳＋自動防重複</div>
            <a href="${VALT_SHORTCUT_ICLOUD_URL}" target="_blank" rel="noopener noreferrer" class="px-3.5 py-1.5 rounded-xl btn-primary font-bold text-xs inline-flex items-center gap-1">⚡ 一鍵安裝 VALT 捷徑 ↗</a>
          </div>
          <p class="text-slate-300">
            點擊上方按鈕即可在 iPhone 一鍵匯入 <b>VALT 記帳提醒捷徑</b>！支援在收到<b>銀行 App、行動支付（Apple Pay／LINE Pay／街口／全支付）或 LINE 刷卡通知</b>時，於<b>通知欄即時提醒記帳</b>並送入 VALT 草稿箱；同一筆消費若同時跳出多個通知，系統會<b>自動標記為重複</b>！
          </p>
        </div>

        <div class="p-3 rounded-2xl bg-cyan-500/10 border border-cyan-500/25 space-y-2">
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <div class="font-bold text-sm text-cyan-400">步驟一：一鍵複製「目前登入帳號」專屬設定</div>
            <span class="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 font-bold">各帳號獨立隔離・不外洩</span>
          </div>
          <div class="text-[11px] text-slate-300">每位親友登入自己帳號後，系統都會自動產生獨立的 <b>UID</b> 與 <b>iOS 捷徑專屬 Token</b>，草稿箱與帳務完全互不干擾。</div>
          <div class="space-y-1.5">
            <div class="flex items-center gap-1.5">
              <span class="text-[11px] text-slate-400 w-14 shrink-0">UID</span>
              <input type="text" readonly value="${escHtml(myUid || "請先登入帳號")}" class="flex-1 min-w-0 px-2 py-1 rounded-lg font-mono text-[11px]">
              <button type="button" id="manual-copy-uid" class="px-2.5 py-1 rounded-lg btn-secondary font-bold text-[11px] shrink-0">複製</button>
            </div>
            <div class="flex items-center gap-1.5">
              <span class="text-[11px] text-slate-400 w-14 shrink-0">Token</span>
              <input type="text" readonly value="${escHtml(myToken || "登入連網後自動產生")}" class="flex-1 min-w-0 px-2 py-1 rounded-lg font-mono text-[11px]">
              <button type="button" id="manual-copy-token" class="px-2.5 py-1 rounded-lg btn-secondary font-bold text-[11px] shrink-0">複製</button>
            </div>
            <div class="flex items-center gap-1.5">
              <span class="text-[11px] text-slate-400 w-14 shrink-0">VALT 網址</span>
              <input type="text" readonly value="${escHtml(appUrl)}" class="flex-1 min-w-0 px-2 py-1 rounded-lg font-mono text-[11px]">
              <button type="button" id="manual-copy-url" class="px-2.5 py-1 rounded-lg btn-secondary font-bold text-[11px] shrink-0">複製</button>
            </div>
          </div>
          <div class="pt-1 flex flex-wrap gap-2">
            <button type="button" id="manual-copy-json" class="px-3 py-1.5 rounded-xl btn-primary font-bold text-[11px]">一鍵複製捷徑參數 JSON</button>
            <button type="button" id="manual-goto-token" class="px-3 py-1.5 rounded-xl btn-secondary font-bold text-cyan-400 text-[11px]">進階設定／重設 Token</button>
            <button type="button" id="manual-goto-drafts" class="px-3 py-1.5 rounded-xl btn-secondary font-bold text-amber-400 text-[11px]">開啟通知草稿箱</button>
          </div>
        </div>

        <div class="p-3 rounded-2xl bg-slate-800/40 border space-y-2">
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <div class="font-bold text-sm text-cyan-400">步驟二：快速佈置「VALT 記帳提醒」捷徑（兩種方式擇一）</div>
          </div>

          <div class="p-2.5 rounded-xl bg-indigo-500/10 border border-indigo-500/25 space-y-1.5">
            <div class="font-bold text-indigo-300 text-xs">方式 A｜下載去識別化捷徑範本（有 Mac 者 10 秒產出親友一鍵連結）</div>
            <div class="text-[11px] text-slate-300">已內建 <b>4 題匯入問答精靈</b>（親友匯入時自動引導貼上自己的 UID／Token），零第三方字樣。因 iOS 15+ 規定 <code>.shortcut</code> 須經 Apple 簽署，下載後在 Mac 雙擊開啟並「分享 → 拷貝 iCloud 連結」即可分給親友一鍵安裝。</div>
            <div class="flex flex-wrap gap-2 pt-0.5">
              <a href="./shortcuts/VALT-Quick-Record.shortcut" download="VALT-Quick-Record.shortcut" class="px-3 py-1.5 rounded-xl btn-primary font-bold text-[11px] inline-flex items-center gap-1">⬇ 下載 VALT 捷徑範本 (.shortcut)</a>
              <button type="button" id="manual-copy-sign-cmd" class="px-3 py-1.5 rounded-xl btn-secondary font-bold text-[11px]">複製 Mac 簽署指令</button>
            </div>
          </div>

          <div class="p-2.5 rounded-xl bg-slate-900/45 border space-y-1.5">
            <div class="flex items-center justify-between gap-2 flex-wrap">
              <div class="font-bold text-emerald-300 text-xs">方式 B｜iPhone 直接照著點 4 格積木（無需電腦，60 秒完成）</div>
              <a href="shortcuts://create-shortcut" class="px-2.5 py-1 rounded-lg btn-secondary font-bold text-[11px] text-cyan-400">開啟 iPhone 捷徑編輯器 ↗</a>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[11px]">
              <div class="p-2 rounded-lg bg-slate-800/70 border border-slate-700/60">
                <div class="font-bold text-cyan-300">積木 1｜顯示通知</div>
                <div class="text-slate-300 mt-0.5">標題填 <code>VALT 記帳提醒</code>，內容點選「捷徑輸入」（收到刷卡立刻在通知欄跳出）。</div>
              </div>
              <div class="p-2 rounded-lg bg-slate-800/70 border border-slate-700/60">
                <div class="font-bold text-cyan-300">積木 2｜URL</div>
                <div class="text-slate-300 mt-0.5">貼上步驟一複製的 <b>VALT 網址</b>。</div>
              </div>
              <div class="p-2 rounded-lg bg-slate-800/70 border border-slate-700/60">
                <div class="font-bold text-cyan-300">積木 3｜打開 URL</div>
                <div class="text-slate-300 mt-0.5">自動承接積木 2 的 URL，點通知直接開啟 VALT 記帳。</div>
              </div>
              <div class="p-2 rounded-lg bg-slate-800/70 border border-slate-700/60">
                <div class="font-bold text-amber-300">積木 4｜取得 URL 內容（選配草稿箱）</div>
                <div class="text-slate-300 mt-0.5">有設 GAS 時加入：方法 <code>POST</code>、主體 <code>JSON</code>，填入步驟一的 <code>uid</code>、<code>token</code>、<code>rawText</code>。</div>
              </div>
            </div>
            <div class="text-[11px] text-slate-400">💡 做好後點捷徑右上角「分享 → 拷貝 iCloud 連結」，即可直接傳給 10 位親友一鍵匯入！</div>
          </div>
        </div>

        <div class="p-3 rounded-2xl bg-slate-800/40 border space-y-1.5">
          <div class="font-bold text-sm text-cyan-400">步驟三：設定 iPhone 個人自動化（刷卡自動觸發）</div>
          <ol class="list-decimal pl-4 space-y-1 text-slate-300">
            <li>切到「捷徑」底部「<b>自動化</b>」分頁 → 點右上角「<b>＋</b>」建立個人自動化（可同時建立多組）：
              <div class="pl-2 mt-1 space-y-0.5 text-[11px] text-slate-300">
                <div>• <b>Apple Pay 感應刷卡</b>：選「<b>交易</b>」→ 勾選所有常用卡片 → 選「<b>立即執行</b>」。</div>
                <div>• <b>LINE Pay／街口／全支付／銀行 App 付款</b>：選「<b>App</b>」→ 勾選常用支付與銀行 App → 選「<b>已關閉</b>」並選「<b>立即執行</b>」。</div>
                <div>• <b>銀行刷卡簡訊／Email 通知</b>：選「<b>訊息</b>」或「<b>電子郵件</b>」→ 包含文字填「消費／刷卡／NT$」→ 選「<b>立即執行</b>」。</div>
              </div>
            </li>
            <li>動作選擇「<b>執行捷徑</b>」→ 選 <code>VALT 記帳提醒</code>，確認已開啟「通知」權限即完成！</li>
          </ol>
        </div>

        <div class="p-3 rounded-2xl bg-emerald-500/10 border border-emerald-500/25 space-y-1.5">
          <div class="font-bold text-sm text-emerald-400">步驟四：銀行 App＋行動支付＋LINE 同時通知自動防重複</div>
          <div class="text-slate-300 space-y-1">
            <div>• 刷卡時常見 <b>Apple Pay／LINE Pay</b>、<b>銀行 App</b> 與 <b>LINE 銀行官方帳號</b>在幾秒內同時推播同一筆消費。</div>
            <div>• VALT 草稿箱內建<b> 5 分鐘同金額多重通知去重引擎</b>：自動辨識來源通道（<code>行動支付</code>／<code>銀行App</code>／<code>LINE通知</code>），保留資訊最完整的一筆為<b>主筆</b>，其餘自動標記為<b>「重複（自動標記）」</b>。</div>
            <div>• 點擊主筆「<b>標記/入帳</b>」會自動把該筆的重複通知一併消除；也可點上方「<b>一鍵清除重複</b>」批次整理！</div>
          </div>
        </div>`;
      body.querySelector("#manual-copy-uid")?.addEventListener("click", () => copyText(myUid, "UID"));
      body.querySelector("#manual-copy-token")?.addEventListener("click", () => copyText(myToken, "iOS 捷徑專屬 Token"));
      body.querySelector("#manual-copy-url")?.addEventListener("click", () => copyText(appUrl, "VALT 網址"));
      body.querySelector("#manual-copy-sign-cmd")?.addEventListener("click", () => copyText("shortcuts sign --mode anyone --input VALT-Quick-Record.shortcut --output VALT-Quick-Record-signed.shortcut", "Mac 簽署指令"));
      body.querySelector("#manual-copy-json")?.addEventListener("click", () => {
        const cfg = JSON.stringify({
          uid: myUid,
          token: myToken,
          appUrl,
          gasUrl: myGasUrl || "",
          action: "addDraft"
        }, null, 2);
        copyText(cfg, "捷徑參數 JSON");
      });
      body.querySelector("#manual-goto-token")?.addEventListener("click", () => {
        m.classList.add("hidden");
        document.getElementById("btn-open-manage")?.click();
        setTimeout(() => {
          const advBody = document.getElementById("adv-cfg-body");
          if (advBody?.classList.contains("hidden")) document.getElementById("btn-toggle-adv-cfg")?.click();
          document.getElementById("cfg-shortcut-token")?.scrollIntoView({ behavior: "smooth", block: "center" });
        }, 120);
      });
      body.querySelector("#manual-goto-drafts")?.addEventListener("click", () => {
        m.classList.add("hidden");
        document.getElementById("more-open-drafts")?.click();
      });
    } else {
      body.innerHTML = `
        <div class="p-3 rounded-2xl bg-cyan-500/10 border border-cyan-500/25 space-y-1.5">
          <div class="font-bold text-sm text-cyan-400">Firebase Spark 100% 免費額度守則</div>
          <div class="text-slate-300 space-y-1">
            <div>• 每日免費上限：<b>50,000 次讀取 / 20,000 次寫入 / 20,000 次刪除</b>；日常記帳單日僅耗約 1%–3%。</div>
            <div>• 「資料健檢」預設 <b>0 額外讀取</b>（只掃已載入月份），需要全歷史掃描時才需主動點「深度掃描」。</div>
            <div>• 若單次匯入 CSV 或還原 JSON 超過 <b>20,000 筆</b>，建議依年份拆成兩份分兩天匯入（JSON 以原 ID 覆寫，隔日續傳絕不重複）。</div>
            <div>• 收據照片、頭像與自訂類別圖示全存於本機 IndexedDB，零雲端檔案費；換手機前請至「照片備份／還原」打包帶走。</div>
          </div>
        </div>

        <div class="p-3 rounded-2xl bg-slate-800/40 border space-y-2">
          <div class="font-bold text-sm">常見問題（FAQ）</div>
          <div class="space-y-1.5 text-slate-300">
            <div><b>Q：匯入 MOZE 後總資產跟 MOZE 差一點？</b><br>A：點「更多 → 資料完整性健檢 → 檢視 MOZE 對帳表」，通常因缺少最早的「初始金額」列、帳戶設為不計入總額（專戶），或含有未來日期分期（VALT 不提前扣未來分期）。</div>
            <div><b>Q：忘記 App 鎖的 PIN 碼怎麼辦？</b><br>A：在解鎖頁最下方點「忘記 PIN？登出並重設本機鎖」，重新登入即可，雲端帳務資料完全不受影響。</div>
            <div><b>Q：離線（搭飛機／地下室）可以記帳嗎？</b><br>A：可以！離線記帳會先排入本機佇列，恢復網路後自動同步到雲端。</div>
            <div><b>Q：改版後怎麼確認已更新到最新版？</b><br>A：連網狀態下重新整理頁面（或重開 PWA 一次），Service Worker 會自動切換最新版本。</div>
          </div>
        </div>`;
    }
    refreshIcons(m);
  };

  m.querySelectorAll(".manual-tab-btn").forEach(b => {
    b.onclick = () => {
      activeTab = b.dataset.mtab;
      renderTab();
    };
  });

  m.classList.remove("hidden");
  renderTab();
}

window.__openAppManual = openAppManualModal;

