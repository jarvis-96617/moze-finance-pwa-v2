/**
 * js/utils.js — VALT v2 核心共用工具、精準財務運算、MOZE CSV 解析與本機照片庫
 * 設計目標：單一真相來源（Single Source of Truth）、純函式可單元測試、100% 向下相容原版資料格式
 */

export const DEFAULT_FOREX_RATES = Object.freeze({ JPY: 0.21, KRW: 0.024, USD: 32.2 });
export const FOREX_CACHE_KEY = "valtForexCacheV1";
export const CSV_HEADERS = [
  "帳戶", "幣種", "記錄類型", "主類別", "子類別", "金額",
  "手續費", "折扣", "名稱", "商家", "日期", "時間",
  "專案", "描述", "標籤", "對象"
];

/* ==================== 1. 安全跳脫與驗證 ==================== */

export function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function isValidGasUrl(url) {
  if (!url || typeof url !== "string") return false;
  try {
    const u = new URL(url.trim());
    return u.protocol === "https:" && u.hostname === "script.google.com" && u.pathname.startsWith("/macros/");
  } catch {
    return false;
  }
}

/* ==================== 2. 數值與安全四則運算 ==================== */

export function round2(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.round((v + Number.EPSILON) * 100) / 100;
}

export function roundInt(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.round(v);
}

/**
 * 安全解析簡易四則運算（支援 +, -, *, /, ×, ÷ 與括號），不使用 eval/Function
 */
export function evaluateSafeMath(raw) {
  const cleaned = String(raw ?? "")
    .replace(/×/g, "*")
    .replace(/÷/g, "/")
    .replace(/,/g, "")
    .replace(/\s+/g, "");
  if (!cleaned) return NaN;
  if (!/^[0-9.+\-*/()]+$/.test(cleaned)) return NaN;

  const tokens = [];
  let i = 0;
  while (i < cleaned.length) {
    const ch = cleaned[i];
    const prev = tokens[tokens.length - 1];
    const isUnary = (ch === "+" || ch === "-") && (tokens.length === 0 || prev === "(" || ["+", "-", "*", "/"].includes(prev));
    if ((ch >= "0" && ch <= "9") || ch === "." || isUnary) {
      let numStr = ch;
      i++;
      while (i < cleaned.length && ((cleaned[i] >= "0" && cleaned[i] <= "9") || cleaned[i] === ".")) {
        numStr += cleaned[i++];
      }
      const num = Number(numStr);
      if (!Number.isFinite(num)) return NaN;
      tokens.push(num);
    } else if ("+-*/()".includes(ch)) {
      tokens.push(ch);
      i++;
    } else {
      return NaN;
    }
  }

  let pos = 0;
  function parseExpr() {
    let val = parseTerm();
    while (pos < tokens.length && (tokens[pos] === "+" || tokens[pos] === "-")) {
      const op = tokens[pos++];
      const rhs = parseTerm();
      val = op === "+" ? val + rhs : val - rhs;
    }
    return val;
  }
  function parseTerm() {
    let val = parseFactor();
    while (pos < tokens.length && (tokens[pos] === "*" || tokens[pos] === "/")) {
      const op = tokens[pos++];
      const rhs = parseFactor();
      if (op === "/") {
        if (rhs === 0) return NaN;
        val = val / rhs;
      } else {
        val = val * rhs;
      }
    }
    return val;
  }
  function parseFactor() {
    const tok = tokens[pos++];
    if (typeof tok === "number") return tok;
    if (tok === "(") {
      const val = parseExpr();
      if (tokens[pos++] !== ")") return NaN;
      return val;
    }
    return NaN;
  }

  const res = parseExpr();
  if (pos !== tokens.length || !Number.isFinite(res)) return NaN;
  return round2(res);
}

/* ==================== 3. 日期、民國年與跨月提醒 ==================== */

export function fmtLocalIso(d = new Date()) {
  const dt = d instanceof Date ? d : new Date(d);
  if (isNaN(dt.getTime())) return "";
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
}

/**
 * 將各種日期格式（114/5/1, 2025/5/1, 2025-5-1, 2025.05.01）統一標準化為 YYYY-MM-DD
 * 確保 Firestore 的字串區間查詢不會漏抓任何一筆交易
 */
export function normalizeIsoDate(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  // 處理可能夾帶時間的字串 e.g. "2025/5/1 12:30"
  const datePart = s.split(/[\sT]/)[0].replace(/[./年]/g, "-").replace(/[月]/g, "-").replace(/[日號]/g, "");
  const m = /^(\d{2,4})-(\d{1,2})-(\d{1,2})$/.exec(datePart);
  if (!m) return s;
  let y = parseInt(m[1], 10);
  const mo = parseInt(m[2], 10);
  const da = parseInt(m[3], 10);
  if (y < 1911) y += 1911;
  if (mo < 1 || mo > 12 || da < 1 || da > 31) return s;
  return `${y}-${String(mo).padStart(2, "0")}-${String(da).padStart(2, "0")}`;
}

export function getCurrentRocMonthLabel(d = new Date()) {
  const rocY = d.getFullYear() - 1911;
  const m = String(d.getMonth() + 1).padStart(2, "0");
  return `${rocY}/${m}`;
}

export function monthLabelToKey(label) {
  const p = String(label ?? "").trim().replace(/[年-]/g, "/").replace(/月$/, "").split("/");
  if (p.length < 2) return null;
  let y = parseInt(p[0], 10);
  const m = parseInt(p[1], 10);
  if (isNaN(y) || isNaN(m) || m < 1 || m > 12) return null;
  if (y < 1911) y += 1911;
  return y * 100 + m;
}

export function monthLabelToYmPrefix(label) {
  const k = monthLabelToKey(label);
  if (!k) return "";
  const y = Math.floor(k / 100);
  const m = k % 100;
  return `${y}-${String(m).padStart(2, "0")}`;
}

export function ymKeyToLabel(k, useRoc = true) {
  const y = Math.floor(k / 100);
  const m = k % 100;
  return `${useRoc ? y - 1911 : y}/${String(m).padStart(2, "0")}`;
}

/**
 * 以本地午夜計算兩個日期相差天數（修正 Date.parse UTC vs Local 偏移 8 小時造成 dayDiff=0.333 的 Bug）
 */
export function getDayDiffLocal(dateA, dateB) {
  const a = normalizeIsoDate(dateA);
  const b = normalizeIsoDate(dateB);
  const pa = a.split("-").map(Number);
  const pb = b.split("-").map(Number);
  if (pa.length !== 3 || pb.length !== 3 || pa.some(isNaN) || pb.some(isNaN)) return NaN;
  const tA = new Date(pa[0], pa[1] - 1, pa[2]).getTime();
  const tB = new Date(pb[0], pb[1] - 1, pb[2]).getTime();
  return Math.round((tA - tB) / 86400000);
}

/**
 * 判斷指定每月提醒日是否落在距今 ±windowDays 天內（修正跨月邊界：如 12/31 提醒 1 號）
 */
export function isNearMonthDay(remindDay, nowDate = new Date(), windowDays = 3) {
  const rDay = parseInt(remindDay || "0", 10);
  if (!rDay) return true;
  const y = nowDate.getFullYear();
  const m = nowDate.getMonth();
  const todayMid = new Date(y, m, nowDate.getDate()).getTime();
  const candidates = [-1, 0, 1].map((delta) => {
    const daysInM = new Date(y, m + delta + 1, 0).getDate();
    return new Date(y, m + delta, Math.min(rDay, daysInM)).getTime();
  });
  return candidates.some((ts) => Math.abs(Math.round((ts - todayMid) / 86400000)) <= windowDays);
}

/* ==================== 4. 多幣別與匯率換算 ==================== */

export function loadCachedForexRates() {
  try {
    const raw = localStorage.getItem(FOREX_CACHE_KEY);
    if (!raw) return { ...DEFAULT_FOREX_RATES };
    const parsed = JSON.parse(raw);
    return {
      JPY: Number(parsed?.JPY) > 0 ? Number(parsed.JPY) : DEFAULT_FOREX_RATES.JPY,
      KRW: Number(parsed?.KRW) > 0 ? Number(parsed.KRW) : DEFAULT_FOREX_RATES.KRW,
      USD: Number(parsed?.USD) > 0 ? Number(parsed.USD) : DEFAULT_FOREX_RATES.USD
    };
  } catch {
    return { ...DEFAULT_FOREX_RATES };
  }
}

export function saveCachedForexRates(rates) {
  try {
    localStorage.setItem(FOREX_CACHE_KEY, JSON.stringify({
      JPY: Number(rates?.JPY) || DEFAULT_FOREX_RATES.JPY,
      KRW: Number(rates?.KRW) || DEFAULT_FOREX_RATES.KRW,
      USD: Number(rates?.USD) || DEFAULT_FOREX_RATES.USD,
      updatedAt: new Date().toISOString()
    }));
  } catch {}
}

export function detectAccountCurrency(accOrName) {
  if (accOrName && typeof accOrName === "object" && accOrName.currency) {
    return String(accOrName.currency).toUpperCase();
  }
  const n = String(typeof accOrName === "object" ? (accOrName?.name || "") : (accOrName || ""));
  if (/日幣|日圓|JPY/i.test(n)) return "JPY";
  if (/韓幣|韓元|KRW/i.test(n)) return "KRW";
  if (/美金|美元|USD|Firstrade|複委託/i.test(n)) return "USD";
  return "TWD";
}

export function toTwd(amount, currency = "TWD", rates = DEFAULT_FOREX_RATES) {
  const val = Number(amount) || 0;
  const cur = String(currency || "TWD").toUpperCase();
  if (cur === "TWD" || cur === "NTD") return val;
  const rate = Number(rates?.[cur]) || Number(DEFAULT_FOREX_RATES[cur]) || 1;
  return val * rate;
}

export function convertCurrency(amount, fromCur = "TWD", toCur = "TWD", rates = DEFAULT_FOREX_RATES) {
  const f = String(fromCur || "TWD").toUpperCase();
  const t = String(toCur || "TWD").toUpperCase();
  if (f === t) return Number(amount) || 0;
  const twd = toTwd(amount, f, rates);
  if (t === "TWD" || t === "NTD") return round2(twd);
  const toRate = Number(rates?.[t]) || Number(DEFAULT_FOREX_RATES[t]) || 1;
  return round2(twd / toRate);
}

/**
 * 單一真相來源：判斷一筆交易是否屬於「轉帳／餘額調整／代付／還款」
 * 供月度收支總覽、日明細統計、以及統計圖表（圓餅圖、六個月長條圖）一致使用
 */
export function isTransferOrAdvance(tx) {
  if (!tx) return false;
  const type = String(tx.type || "");
  if (type === "轉帳" || type === "轉出" || type === "轉入" || type === "餘額調整" || type === "初始金額") return true;
  if (tx.proxyId || tx.proxyFor) return true;
  const sub = String(tx.subCat || "");
  const main = String(tx.mainCat || "");
  if (sub === "轉帳/調整" || sub === "餘額調整" || sub === "代付" || main === "代付") return true;
  const tags = String(tx.tags || "");
  const name = String(tx.name || "");
  if (/#代付|#代墊|#還款/.test(tags) || /^代付[：:\s]/.test(name)) return true;
  return false;
}

/**
 * 取得交易的淨影響金額（含手續費與折扣）
 * - 支出：abs(amount) + abs(fee) - abs(discount)（最低不低於 0 若折扣超過金額則依實際淨額）
 * - 收入/退款：abs(amount) - abs(fee) + abs(discount)
 */
export function getNetTxAmount(tx) {
  const amt = Math.abs(Number(tx?.amount || 0));
  const fee = Math.abs(Number(tx?.fee || 0));
  const disc = Math.abs(Number(tx?.discount || 0));
  const type = String(tx?.type || "支出");
  if (type === "支出" || type === "應付款項") {
    return round2(amt + fee - disc);
  }
  if (type === "收入" || type === "退款" || type === "應收款項") {
    return round2(amt - fee + disc);
  }
  return round2(amt);
}

/* ==================== 5. 平行陣列對齊保護（防索引錯位） ==================== */

/**
 * 確保 globalData.assets.accounts[*].values 與 globalData.salary[*] 的長度
 * 嚴格等於 globalData.assets.months.length，並填補空洞為 0
 */
export function normalizeOverviewArrays(globalData) {
  if (!globalData || typeof globalData !== "object") return globalData;
  if (!globalData.assets) globalData.assets = { months: [getCurrentRocMonthLabel()], accounts: [] };
  if (!Array.isArray(globalData.assets.months) || !globalData.assets.months.length) {
    globalData.assets.months = [getCurrentRocMonthLabel()];
  }
  if (!Array.isArray(globalData.assets.accounts)) globalData.assets.accounts = [];
  if (!globalData.salary || typeof globalData.salary !== "object") globalData.salary = {};

  const len = globalData.assets.months.length;
  const fixArr = (arr) => {
    const out = Array.isArray(arr) ? arr.slice(0, len) : [];
    for (let i = 0; i < len; i++) {
      const v = Number(out[i]);
      out[i] = Number.isFinite(v) ? v : 0;
    }
    return out;
  };

  globalData.assets.accounts.forEach((acc) => {
    acc.values = fixArr(acc.values);
  });

  Object.keys(globalData.salary).forEach((k) => {
    if (Array.isArray(globalData.salary[k])) {
      globalData.salary[k] = fixArr(globalData.salary[k]);
    }
  });

  return globalData;
}

/**
 * 安全在指定索引插入一個月份，同步對齊所有帳戶與薪資陣列
 */
export function insertMonthAligned(globalData, idx, label, fillVal = 0) {
  normalizeOverviewArrays(globalData);
  const months = globalData.assets.months;
  const pos = Math.max(0, Math.min(idx, months.length));
  months.splice(pos, 0, label);
  globalData.assets.accounts.forEach((a) => {
    a.values.splice(pos, 0, fillVal);
  });
  Object.keys(globalData.salary).forEach((k) => {
    if (Array.isArray(globalData.salary[k])) {
      globalData.salary[k].splice(pos, 0, 0);
    }
  });
  return pos;
}

/* ==================== 6. MOZE CSV 解析、轉帳配對與無損匯出 ==================== */

export function parseCsvRows(text) {
  const clean = String(text || "").replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if (inQuotes) {
      if (c === '"') {
        if (clean[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ",") {
      row.push(cur);
      cur = "";
    } else if (c === "\n") {
      row.push(cur);
      rows.push(row);
      row = [];
      cur = "";
    } else if (c !== "\r") {
      cur += c;
    }
  }
  if (cur.length || row.length) {
    row.push(cur);
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => String(cell).trim() !== ""));
}

export function decodeCsvBuffer(buf) {
  let text = new TextDecoder("utf-8").decode(buf);
  let encoding = "UTF-8";
  if (!text.includes("帳戶") && !text.includes("金額") && !text.includes("日期")) {
    try {
      const big5 = new TextDecoder("big5").decode(buf);
      if (big5.includes("帳戶") || big5.includes("金額") || big5.includes("日期")) {
        text = big5;
        encoding = "Big5";
      }
    } catch {}
  }
  return { text, encoding };
}

export function toCsvLine(cols) {
  return cols.map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`).join(",");
}

/**
 * 解析 MOZE 16 欄位（含相容別名）CSV 文字
 * 回傳：{ records, accBalances, skippedRows, currenciesByAcc, dateRange }
 */
export function parseMozeCsv(text) {
  const rows = parseCsvRows(text);
  if (!rows.length) {
    return { error: "CSV 檔案為空", records: [], accBalances: {}, skippedRows: [], currenciesByAcc: {} };
  }
  const h = rows[0].map((c) => String(c || "").trim());
  const findCol = (...names) => {
    for (const n of names) {
      const i = h.indexOf(n);
      if (i >= 0) return i;
    }
    return -1;
  };
  const idx = {
    acc: findCol("帳戶", "賬戶"),
    cur: findCol("幣種", "幣別", "貨幣"),
    type: findCol("記錄類型", "類型", "紀錄類型"),
    main: findCol("主類別", "分類"),
    sub: findCol("子類別", "次分類"),
    amt: findCol("金額"),
    fee: findCol("手續費"),
    disc: findCol("折扣", "優惠"),
    name: findCol("名稱", "品項"),
    merch: findCol("商家", "商店"),
    date: findCol("日期"),
    time: findCol("時間"),
    proj: findCol("專案", "計畫"),
    note: findCol("描述", "備註"),
    tags: findCol("標籤"),
    obj: findCol("對象"),
    toAcc: findCol("轉入帳戶"),
    toAmt: findCol("轉入金額"),
    toCur: findCol("轉入幣種"),
    inv: findCol("發票號碼", "發票")
  };

  if (idx.acc < 0 || idx.amt < 0) {
    return {
      error: "找不到 CSV 的「帳戶」或「金額」欄位，請確認為 MOZE 匯出格式或下載範本參考",
      records: [],
      accBalances: {},
      skippedRows: [],
      currenciesByAcc: {}
    };
  }

  const records = [];
  const accBalances = {};
  const currenciesByAcc = {};
  const skippedRows = [];

  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const accName = String(r[idx.acc] || "").trim();
    if (!accName) {
      skippedRows.push({ row: i + 1, reason: "缺少帳戶名稱" });
      continue;
    }

    const rawAmtStr = String(r[idx.amt] || "").replace(/,/g, "").trim();
    const rawAmt = parseFloat(rawAmtStr);
    if (!Number.isFinite(rawAmt)) {
      skippedRows.push({ row: i + 1, reason: `無法解析金額「${r[idx.amt]}」` });
      continue;
    }

    const rawFee = idx.fee >= 0 ? (parseFloat(String(r[idx.fee] || "").replace(/,/g, "")) || 0) : 0;
    const rawDisc = idx.disc >= 0 ? (parseFloat(String(r[idx.disc] || "").replace(/,/g, "")) || 0) : 0;
    const type = (idx.type >= 0 && r[idx.type]) ? String(r[idx.type]).trim() : (rawAmt < 0 ? "支出" : "收入");
    const cur = (idx.cur >= 0 && r[idx.cur]) ? String(r[idx.cur]).trim().toUpperCase() : detectAccountCurrency(accName);
    const rawDate = idx.date >= 0 ? String(r[idx.date] || "").trim() : "";
    const dateStr = normalizeIsoDate(rawDate);
    const timeStr = (idx.time >= 0 && r[idx.time]) ? String(r[idx.time]).trim() : "09:00";
    const parsedTs = Date.parse(`${dateStr.replace(/-/g, "/")} ${timeStr}`) || Date.now();

    const absAmt = Math.abs(rawAmt);
    const absFee = Math.abs(rawFee);
    const absDisc = Math.abs(rawDisc);

    // 計算此列對帳戶餘額的實際影響（修正原版重匯自家 CSV 時正手續費被當加項的 Bug）
    // - MOZE 原生 CSV 支出金額為負、手續費為負、折扣為正
    // - VALT 匯出 CSV 支出金額為負、手續費為正、折扣為正
    // 統一用「手續費必扣款 (-absFee)、折扣必回補 (+absDisc)」的明確帳務語意！
    let signedBase = rawAmt;
    if (signedBase === 0) {
      signedBase = 0;
    } else if (type === "支出" || type === "轉出" || type === "應付款項") {
      signedBase = -absAmt;
    } else if (type === "收入" || type === "轉入" || type === "退款" || type === "應收款項") {
      signedBase = absAmt;
    }
    const rowBalanceDelta = round2(signedBase - absFee + absDisc);
    accBalances[accName] = round2((accBalances[accName] || 0) + rowBalanceDelta);
    if (cur) currenciesByAcc[accName] = cur;

    const toAccount = idx.toAcc >= 0 ? String(r[idx.toAcc] || "").trim() : "";
    const toAmtVal = idx.toAmt >= 0 ? parseFloat(String(r[idx.toAmt] || "").replace(/,/g, "")) : NaN;
    const toCurVal = idx.toCur >= 0 ? String(r[idx.toCur] || "").trim().toUpperCase() : "";
    if (type === "轉帳" && toAccount) {
      const creditAmt = Number.isFinite(toAmtVal) && toAmtVal > 0 ? toAmtVal : absAmt;
      accBalances[toAccount] = round2((accBalances[toAccount] || 0) + creditAmt);
      if (toCurVal) currenciesByAcc[toAccount] = toCurVal;
    }

    const rec = {
      account: accName,
      currency: cur || "TWD",
      type,
      mainCat: idx.main >= 0 ? String(r[idx.main] || "").trim() : "其他",
      subCat: idx.sub >= 0 ? String(r[idx.sub] || "").trim() : "一般",
      amount: absAmt,
      fee: absFee,
      discount: absDisc,
      name: idx.name >= 0 ? String(r[idx.name] || "").trim() : "",
      merchant: idx.merch >= 0 ? String(r[idx.merch] || "").trim() : "",
      date: dateStr,
      time: timeStr,
      ts: parsedTs,
      project: idx.proj >= 0 ? String(r[idx.proj] || "").trim() : "",
      note: idx.note >= 0 ? String(r[idx.note] || "").trim() : "",
      tags: idx.tags >= 0 ? String(r[idx.tags] || "").trim() : "",
      counterparty: idx.obj >= 0 ? String(r[idx.obj] || "").trim() : ""
    };
    if (toAccount) rec.toAccount = toAccount;
    if (Number.isFinite(toAmtVal) && toAmtVal > 0) rec.toAmount = toAmtVal;
    if (toCurVal) rec.toCurrency = toCurVal;
    if (idx.inv >= 0 && r[idx.inv]) rec.invoiceNo = String(r[idx.inv]).trim();
    records.push(rec);
  }

  const validDates = records.map((r) => r.date).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  return {
    error: null,
    records,
    accBalances,
    currenciesByAcc,
    skippedRows,
    dateRange: validDates.length ? { min: validDates[0], max: validDates[validDates.length - 1] } : null
  };
}

/**
 * 將 MOZE CSV 內的「轉出 + 轉入」配對合併為單筆「轉帳」
 * 支援：
 * 1. 同幣別同金額（優先配對同時間）
 * 2. 跨幣別同日同時間（如 TWD 轉出 → JPY 轉入，保留 toAmount / toCurrency，不遺失外幣入帳金額！）
 */
export function pairMozeTransfers(records) {
  const merged = [];
  const used = new Set();
  let pairedCount = 0;

  for (let i = 0; i < records.length; i++) {
    if (used.has(i)) continue;
    const r = records[i];
    if (r.type !== "轉出" && r.type !== "轉入") {
      merged.push(r);
      continue;
    }
    const wantType = r.type === "轉出" ? "轉入" : "轉出";
    let bestIdx = -1;
    let bestScore = -1;

    for (let j = i + 1; j < records.length; j++) {
      if (used.has(j)) continue;
      const o = records[j];
      if (o.type !== wantType) continue;
      if (o.account === r.account) continue;
      if (normalizeIsoDate(o.date) !== normalizeIsoDate(r.date)) continue;

      const sameCur = (r.currency || "TWD") === (o.currency || "TWD");
      const sameAmt = Math.abs(Number(r.amount || 0) - Number(o.amount || 0)) < 0.01;
      const sameTime = (r.time || "") === (o.time || "");
      const sameName = !!(r.name && o.name && r.name === o.name);

      // 同幣別必須同金額；跨幣別必須同時間（避免把同一天不同筆轉帳誤配）
      if (sameCur && sameAmt) {
        const score = 100 + (sameTime ? 20 : 0) + (sameName ? 10 : 0);
        if (score > bestScore) { bestScore = score; bestIdx = j; }
      } else if (!sameCur && sameTime) {
        const score = 60 + (sameName ? 10 : 0);
        if (score > bestScore) { bestScore = score; bestIdx = j; }
      }
    }

    if (bestIdx >= 0) {
      used.add(bestIdx);
      pairedCount++;
      const outRec = r.type === "轉出" ? r : records[bestIdx];
      const inRec = r.type === "轉入" ? r : records[bestIdx];
      const isCrossCur = (outRec.currency || "TWD") !== (inRec.currency || "TWD");
      const mergedRec = {
        ...outRec,
        type: "轉帳",
        account: outRec.account,
        toAccount: inRec.account,
        fee: round2((Number(outRec.fee) || 0) + (Number(inRec.fee) || 0)),
        discount: round2((Number(outRec.discount) || 0) + (Number(inRec.discount) || 0)),
        name: outRec.name || inRec.name || `${outRec.account}→${inRec.account}`,
        note: outRec.note || inRec.note || ""
      };
      if (isCrossCur || Math.abs(Number(outRec.amount) - Number(inRec.amount)) >= 0.01) {
        mergedRec.toAmount = Number(inRec.amount) || 0;
        mergedRec.toCurrency = inRec.currency || "TWD";
      }
      merged.push(mergedRec);
    } else {
      merged.push(r);
    }
  }

  return { merged, pairedCount };
}

/**
 * 匯出 MOZE 相容 16 欄位 CSV：
 * - 為了 100% 無損往返且原生相容 MOZE App，將「轉帳」拆為同時間的「轉出 + 轉入」兩列！
 *   （支援跨幣別 toAmount / toCurrency）
 */
export function buildMozeCsvString(txList) {
  const rows = [CSV_HEADERS.join(",")];
  (txList || []).forEach((tx) => {
    const type = tx.type || "支出";
    const date = normalizeIsoDate(tx.date || "");
    const time = tx.time || "09:00";
    if (type === "轉帳" && tx.toAccount) {
      const outAmt = -Math.abs(Number(tx.amount || 0));
      const inAmt = Math.abs(Number(tx.toAmount > 0 ? tx.toAmount : tx.amount || 0));
      rows.push(toCsvLine([
        tx.account || "", tx.currency || "TWD", "轉出", tx.mainCat || "其他", tx.subCat || "轉帳/調整",
        outAmt, tx.fee ? -Math.abs(Number(tx.fee)) : 0, tx.discount || 0,
        tx.name || `${tx.account}→${tx.toAccount}`, tx.merchant || "", date, time,
        tx.project || "", tx.note || "", tx.tags || "", tx.counterparty || ""
      ]));
      rows.push(toCsvLine([
        tx.toAccount, tx.toCurrency || detectAccountCurrency(tx.toAccount) || tx.currency || "TWD", "轉入",
        tx.mainCat || "其他", tx.subCat || "轉帳/調整",
        inAmt, 0, 0,
        tx.name || `${tx.account}→${tx.toAccount}`, tx.merchant || "", date, time,
        tx.project || "", tx.note || "", tx.tags || "", tx.counterparty || ""
      ]));
    } else {
      const isNeg = type === "支出" || type === "轉出" || type === "應付款項";
      const signedAmt = isNeg ? -Math.abs(Number(tx.amount || 0)) : Math.abs(Number(tx.amount || 0));
      const signedFee = tx.fee ? -Math.abs(Number(tx.fee)) : 0;
      rows.push(toCsvLine([
        tx.account || "", tx.currency || "TWD", type, tx.mainCat || "", tx.subCat || "",
        signedAmt, signedFee, tx.discount || 0, tx.name || "", tx.merchant || "",
        date, time, tx.project || "", tx.note || "", tx.tags || "", tx.counterparty || ""
      ]));
    }
  });
  return "\uFEFF" + rows.join("\n");
}

/**
 * 計算匯入 CSV 後，指定目標月份的「期初快照」應設為多少
 * 修正原版 Bug：liveBalance = snapshot + monthDelta，因此 snapshot = cumulativeBalance - monthDelta，
 * 避免當月明細被重複計算兩次！
 */
export function computePreMonthSnapshots(cumulativeBalances, allMonthTx, targetYmPrefix) {
  const monthDelta = {};
  const addDelta = (acc, delta) => {
    if (!acc) return;
    monthDelta[acc] = round2((monthDelta[acc] || 0) + delta);
  };

  (allMonthTx || []).forEach((tx) => {
    const d = normalizeIsoDate(tx.date || "");
    if (!targetYmPrefix || !d.startsWith(targetYmPrefix)) return;
    if (tx.type === "初始金額") return;
    const amt = Math.abs(Number(tx.amount || 0));
    const fee = Math.abs(Number(tx.fee || 0));
    const disc = Math.abs(Number(tx.discount || 0));
    if (tx.type === "支出" || tx.type === "應付款項") {
      addDelta(tx.account, -(amt + fee - disc));
    } else if (tx.type === "收入" || tx.type === "退款" || tx.type === "應收款項") {
      addDelta(tx.account, amt - fee + disc);
    } else if (tx.type === "轉出") {
      addDelta(tx.account, -(amt + fee - disc));
    } else if (tx.type === "轉入") {
      addDelta(tx.account, amt - fee + disc);
    } else if (tx.type === "轉帳") {
      addDelta(tx.account, -(amt + fee - disc));
      const inAmt = Number(tx.toAmount) > 0 ? Number(tx.toAmount) : amt;
      if (tx.toAccount) addDelta(tx.toAccount, inAmt);
    }
  });

  const snapshots = {};
  Object.entries(cumulativeBalances || {}).forEach(([acc, cumBal]) => {
    snapshots[acc] = round2((Number(cumBal) || 0) - (monthDelta[acc] || 0));
  });
  return snapshots;
}

/* ==================== 7. 貸款攤還與本息拆算 ==================== */

export function getLoanRateForMonth(loan, monthNumber) {
  const tiers = Array.isArray(loan?.rateTiers) ? loan.rateTiers : [];
  for (const t of tiers) {
    const s = parseInt(t.startMonth || "1", 10);
    const e = t.endMonth === "" || t.endMonth == null ? Infinity : parseInt(t.endMonth, 10);
    if (monthNumber >= s && monthNumber <= e) {
      const r = Number(t.rate);
      if (Number.isFinite(r) && r >= 0) return r;
    }
  }
  return Math.max(0, Number(loan?.rate || 0));
}

export function calcSteppedMonthlyPayment(loan) {
  const total = Math.max(0, Number(loan?.total || 0));
  const paidAmt = Math.max(0, Number(loan?.paidAmount || 0));
  const remainPrincipal = Math.max(0, total - paidAmt);
  const totalMonths = Math.max(1, parseInt(loan?.months || "1", 10));
  const paidMonths = Math.max(0, parseInt(loan?.paidMonths || "0", 10));
  const remMonths = Math.max(1, totalMonths - paidMonths);
  if (remainPrincipal <= 0) return 0;

  const annualRate = getLoanRateForMonth(loan, paidMonths + 1);
  const r = annualRate / 100 / 12;
  if (r <= 0) return Math.round(remainPrincipal / remMonths);
  const factor = Math.pow(1 + r, remMonths);
  return Math.round((remainPrincipal * r * factor) / (factor - 1));
}

/**
 * 將當期繳款金額精準拆分為「利息」與「實還本金」，避免將利息誤計入已還本金
 */
export function estimateLoanPaymentSplit(loan, paymentAmount) {
  const total = Math.max(0, Number(loan?.total || 0));
  const paidAmt = Math.max(0, Number(loan?.paidAmount || 0));
  const remainPrincipal = Math.max(0, total - paidAmt);
  const paidMonths = Math.max(0, parseInt(loan?.paidMonths || "0", 10));
  const annualRate = getLoanRateForMonth(loan, paidMonths + 1);
  const monthlyRate = annualRate / 100 / 12;
  const interest = Math.round(remainPrincipal * monthlyRate);
  const pay = Math.max(0, Number(paymentAmount || 0));
  const principal = Math.min(remainPrincipal, Math.max(0, Math.round(pay - interest)));
  return { interest, principal, remainAfter: Math.max(0, remainPrincipal - principal) };
}

/* ==================== 8. 共用本機照片 IndexedDB（保留原 DB 名稱與相容性） ==================== */

const PHOTO_DB_NAME = "financePhotosV1";
const PHOTO_STORE = "photos";

function openPhotoDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") return reject(new Error("IndexedDB unavailable"));
    const req = indexedDB.open(PHOTO_DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(PHOTO_STORE)) {
        req.result.createObjectStore(PHOTO_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export const PhotoDB = {
  async put(id, blob) {
    const db = await openPhotoDb();
    try {
      return await new Promise((res, rej) => {
        const tx = db.transaction(PHOTO_STORE, "readwrite");
        tx.objectStore(PHOTO_STORE).put(blob, String(id));
        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
      });
    } finally {
      db.close();
    }
  },
  async get(id) {
    const db = await openPhotoDb();
    try {
      return await new Promise((res, rej) => {
        const tx = db.transaction(PHOTO_STORE, "readonly");
        const r = tx.objectStore(PHOTO_STORE).get(String(id));
        r.onsuccess = () => res(r.result || null);
        r.onerror = () => rej(r.error);
      });
    } finally {
      db.close();
    }
  },
  async del(id) {
    const db = await openPhotoDb();
    try {
      return await new Promise((res, rej) => {
        const tx = db.transaction(PHOTO_STORE, "readwrite");
        tx.objectStore(PHOTO_STORE).delete(String(id));
        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
      });
    } finally {
      db.close();
    }
  },
  async all() {
    const db = await openPhotoDb();
    try {
      return await new Promise((res, rej) => {
        const tx = db.transaction(PHOTO_STORE, "readonly");
        const store = tx.objectStore(PHOTO_STORE);
        const out = [];
        const c = store.openCursor();
        c.onsuccess = (e) => {
          const cur = e.target.result;
          if (cur) {
            out.push([cur.key, cur.value]);
            cur.continue();
          } else {
            res(out);
          }
        };
        c.onerror = () => rej(c.error);
      });
    } finally {
      db.close();
    }
  }
};

/* ==================== 9. 效能優化：節流 Lucide 圖示渲染 ==================== */

let iconRafId = 0;
export function refreshIcons(root) {
  if (typeof window === "undefined" || !window.lucide) return;
  if (root && typeof window.lucide.createIcons === "function") {
    try {
      window.lucide.createIcons({ root });
      return;
    } catch {}
  }
  if (iconRafId) return;
  iconRafId = requestAnimationFrame(() => {
    iconRafId = 0;
    try { window.lucide?.createIcons?.(); } catch {}
  });
}
