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
 * 回傳：{ error, records, accBalances, currenciesByAcc, initialAnchorsByAcc, futureByAcc, futureCount, skippedRows, dateRange }
 */
export function parseMozeCsv(text, opts = {}) {
  const rows = parseCsvRows(text);
  if (!rows.length) {
    return { error: "CSV 檔案為空", records: [], accBalances: {}, currenciesByAcc: {}, initialAnchorsByAcc: {}, futureByAcc: {}, futureCount: 0, skippedRows: [] };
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
    toCur: findCol("轉入幣種", "轉入幣別"),
    toFee: findCol("轉入手續費"),
    inv: findCol("發票號碼", "發票")
  };

  if (idx.acc < 0 || idx.amt < 0) {
    return {
      error: "找不到 CSV 的「帳戶」或「金額」欄位，請確認為 MOZE 匯出格式或下載範本參考",
      records: [],
      accBalances: {},
      currenciesByAcc: {},
      initialAnchorsByAcc: {},
      futureByAcc: {},
      futureCount: 0,
      skippedRows: []
    };
  }

  const rates = opts.rates || DEFAULT_FOREX_RATES;
  const nowIso = fmtLocalIso();
  const defaultCutoff = `${nowIso.slice(0, 7)}-31`;
  const asOfDate = opts.asOfDate === null ? null : (opts.asOfDate || defaultCutoff);

  const records = [];
  const skippedRows = [];
  const curCounts = {};
  const anchorCur = {};
  const initialAnchorsByAcc = {};

  const recordCurVote = (acc, cur, weight = 1) => {
    if (!acc || !cur) return;
    if (!curCounts[acc]) curCounts[acc] = {};
    curCounts[acc][cur] = (curCounts[acc][cur] || 0) + weight;
  };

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
    const dateStr = rawDate ? normalizeIsoDate(rawDate) : (type === "初始金額" ? "1970-01-01" : "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      skippedRows.push({ row: i + 1, reason: `無效日期格式「${rawDate}」` });
      continue;
    }
    const rawTimeStr = idx.time >= 0 ? String(r[idx.time] || "").trim() : "";
    const hasExplicitTime = /^\d{1,2}:\d{2}/.test(rawTimeStr);
    const timeStr = hasExplicitTime
      ? rawTimeStr.replace(/^(\d):/, "0$1:")
      : (rawTimeStr || "09:00");
    const parsedTs = Date.parse(`${dateStr.replace(/-/g, "/")} ${timeStr}`) || Date.now();

    const absAmt = Math.abs(rawAmt);
    const absFee = Math.abs(rawFee);
    const absDisc = Math.abs(rawDisc);

    const toAccount = idx.toAcc >= 0 ? String(r[idx.toAcc] || "").trim() : "";
    const toAmtVal = idx.toAmt >= 0 ? parseFloat(String(r[idx.toAmt] || "").replace(/,/g, "")) : NaN;
    const toCurVal = idx.toCur >= 0 ? String(r[idx.toCur] || "").trim().toUpperCase() : "";
    const rawToFee = idx.toFee >= 0 ? (parseFloat(String(r[idx.toFee] || "").replace(/,/g, "")) || 0) : 0;
    const absToFee = Math.abs(rawToFee);

    if (type === "初始金額") {
      if (cur) anchorCur[accName] = cur;
      initialAnchorsByAcc[accName] = round2((initialAnchorsByAcc[accName] || 0) + rawAmt);
      recordCurVote(accName, cur, 100);
    } else {
      recordCurVote(accName, cur, 1);
    }
    if (toAccount && toCurVal) recordCurVote(toAccount, toCurVal, 1);

    const fxRate = cur === "TWD" ? 1 : (Number(rates[cur]) || 1);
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
      _hasExplicitTime: hasExplicitTime,
      ts: parsedTs,
      project: idx.proj >= 0 ? String(r[idx.proj] || "").trim() : "",
      note: idx.note >= 0 ? String(r[idx.note] || "").trim() : "",
      tags: idx.tags >= 0 ? String(r[idx.tags] || "").trim() : "",
      counterparty: idx.obj >= 0 ? String(r[idx.obj] || "").trim() : "",
      fxRate,
      twdAmount: round2(Math.max(0, absAmt + absFee - absDisc) * fxRate)
    };
    if (type === "餘額調整" || type === "初始金額") {
      rec.signedAmount = rawAmt;
    }
    if (toAccount) rec.toAccount = toAccount;
    if (Number.isFinite(toAmtVal) && toAmtVal > 0) rec.toAmount = toAmtVal;
    if (toCurVal) rec.toCurrency = toCurVal;
    if (absToFee > 0) rec.toFee = absToFee;
    if (idx.inv >= 0 && r[idx.inv]) rec.invoiceNo = String(r[idx.inv]).trim();
    records.push(rec);
  }

  // Pass 2: 決定每個帳戶的主要幣別（初始金額優先，其次為最常出現幣別，不被單筆海外刷卡覆寫）
  const currenciesByAcc = {};
  Object.keys(curCounts).forEach((acc) => {
    if (anchorCur[acc]) {
      currenciesByAcc[acc] = anchorCur[acc];
      return;
    }
    const entries = Object.entries(curCounts[acc]).sort((a, b) => b[1] - a[1]);
    currenciesByAcc[acc] = (entries[0] && entries[0][0]) || detectAccountCurrency(acc) || "TWD";
  });

  // Pass 3: 依帳戶主幣別精算截至 asOfDate 的累積餘額，並把未來分期分離至 futureByAcc
  const { accBalances, futureByAcc, futureCount } = recomputeBalancesFromRecords(records, {
    asOfDate,
    rates,
    currenciesByAcc
  });

  const validDates = records.map((r) => r.date).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  return {
    error: null,
    records,
    accBalances,
    currenciesByAcc,
    initialAnchorsByAcc,
    futureByAcc,
    futureCount,
    skippedRows,
    dateRange: validDates.length ? { min: validDates[0], max: validDates[validDates.length - 1] } : null
  };
}

/**
 * 依交易紀錄清單重算各帳戶截至 asOfDate 之累計餘額與未來分期（供 parseMozeCsv 與帳戶映射後重算共用）
 */
export function recomputeBalancesFromRecords(records, opts = {}) {
  const rates = opts.rates || DEFAULT_FOREX_RATES;
  const asOfDate = opts.asOfDate ? normalizeIsoDate(opts.asOfDate) : "";
  const currenciesByAcc = opts.currenciesByAcc || {};
  const accBalances = {};
  const futureByAcc = {};
  const initialAnchorsByAcc = {};
  let futureCount = 0;

  for (const rec of (records || [])) {
    if (!rec || !rec.account) continue;
    const accName = rec.account;
    const accPrimaryCur = currenciesByAcc[accName] || rec.currency || detectAccountCurrency(accName) || "TWD";
    const recDate = normalizeIsoDate(rec.date || "");
    const isFuture = !!(asOfDate && recDate && recDate > asOfDate && rec.type !== "初始金額");

    let signedBase = 0;
    if (rec.type === "支出" || rec.type === "轉出" || rec.type === "應付款項" || (rec.type === "轉帳" && rec.toAccount)) {
      signedBase = -Math.abs(Number(rec.amount || 0));
    } else if (rec.type === "收入" || rec.type === "轉入" || rec.type === "退款" || rec.type === "應收款項") {
      signedBase = Math.abs(Number(rec.amount || 0));
    } else if (rec.type === "餘額調整" || rec.type === "初始金額") {
      signedBase = Number.isFinite(Number(rec.signedAmount)) ? Number(rec.signedAmount) : Math.abs(Number(rec.amount || 0));
    } else {
      signedBase = Math.abs(Number(rec.amount || 0));
    }

    const rawDelta = round2(signedBase - Math.abs(Number(rec.fee || 0)) + Math.abs(Number(rec.discount || 0)));
    const convertedDelta = (rec.currency || accPrimaryCur) === accPrimaryCur
      ? rawDelta
      : round2(convertCurrency(rawDelta, rec.currency || accPrimaryCur, accPrimaryCur, rates));

    if (rec.type === "初始金額") {
      initialAnchorsByAcc[accName] = round2((initialAnchorsByAcc[accName] || 0) + convertedDelta);
    }

    if (isFuture) {
      futureCount++;
      if (accBalances[accName] === undefined) accBalances[accName] = 0;
      futureByAcc[accName] = round2((futureByAcc[accName] || 0) + convertedDelta);
      if (rec.type === "轉帳" && rec.toAccount) {
        if (accBalances[rec.toAccount] === undefined) accBalances[rec.toAccount] = 0;
        const toPrimaryCur = currenciesByAcc[rec.toAccount] || rec.toCurrency || detectAccountCurrency(rec.toAccount) || "TWD";
        const inAmt = Number(rec.toAmount) > 0 ? Number(rec.toAmount) : Math.abs(Number(rec.amount || 0));
        const inCur = rec.toCurrency || rec.currency || toPrimaryCur;
        const inNet = round2(inAmt - Math.abs(Number(rec.toFee || 0)));
        const convertedIn = inCur === toPrimaryCur ? inNet : round2(convertCurrency(inNet, inCur, toPrimaryCur, rates));
        futureByAcc[rec.toAccount] = round2((futureByAcc[rec.toAccount] || 0) + convertedIn);
      }
      continue;
    }

    accBalances[accName] = round2((accBalances[accName] || 0) + convertedDelta);

    if (rec.type === "轉帳" && rec.toAccount) {
      const toPrimaryCur = currenciesByAcc[rec.toAccount] || rec.toCurrency || detectAccountCurrency(rec.toAccount) || "TWD";
      const inAmt = Number(rec.toAmount) > 0 ? Number(rec.toAmount) : Math.abs(Number(rec.amount || 0));
      const inCur = rec.toCurrency || rec.currency || toPrimaryCur;
      const inNet = round2(inAmt - Math.abs(Number(rec.toFee || 0)));
      const convertedIn = inCur === toPrimaryCur
        ? inNet
        : round2(convertCurrency(inNet, inCur, toPrimaryCur, rates));
      accBalances[rec.toAccount] = round2((accBalances[rec.toAccount] || 0) + convertedIn);
    }
  }

  return { accBalances, futureByAcc, futureCount, initialAnchorsByAcc };
}

/**
 * 將 MOZE CSV 內的「轉出 + 轉入」配對合併為單筆「轉帳」（O(N) 依日期分桶）
 * 支援：
 * 1. 同幣別同金額（優先配對同時間，入帳端手續費獨立保存於 toFee 不移轉至轉出端）
 * 2. 跨幣別同日同明確時間或同名（避免缺時間預設 09:00 造成不相關跨幣轉帳誤配）
 */
export function pairMozeTransfers(records) {
  const merged = [];
  const used = new Set();
  let pairedCount = 0;

  // 依「日期 + 類型」建桶，將原本 O(N^2) 壓至近 O(N)
  const byDateType = new Map();
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    if (r.type !== "轉出" && r.type !== "轉入") continue;
    const key = `${normalizeIsoDate(r.date)}|${r.type}`;
    if (!byDateType.has(key)) byDateType.set(key, []);
    byDateType.get(key).push(i);
  }

  for (let i = 0; i < records.length; i++) {
    if (used.has(i)) continue;
    const r = records[i];
    if (r.type !== "轉出" && r.type !== "轉入") {
      const cleanRec = { ...r };
      delete cleanRec._hasExplicitTime;
      merged.push(cleanRec);
      continue;
    }
    const wantType = r.type === "轉出" ? "轉入" : "轉出";
    const candidates = byDateType.get(`${normalizeIsoDate(r.date)}|${wantType}`) || [];
    let bestIdx = -1;
    let bestScore = -1;

    for (const j of candidates) {
      if (j <= i || used.has(j)) continue;
      const o = records[j];
      if (o.account === r.account) continue;

      const sameCur = (r.currency || "TWD") === (o.currency || "TWD");
      const sameAmt = Math.abs(Number(r.amount || 0) - Number(o.amount || 0)) < 0.01;
      const sameTime = (r.time || "") === (o.time || "");
      const bothExplicitTime = r._hasExplicitTime !== false && o._hasExplicitTime !== false;
      const sameName = !!(r.name && o.name && r.name === o.name);

      if (sameCur && sameAmt) {
        const score = 100 + (sameTime ? 20 : 0) + (sameName ? 10 : 0);
        if (score > bestScore) { bestScore = score; bestIdx = j; }
      } else if (!sameCur && ((sameTime && bothExplicitTime) || sameName)) {
        const score = 60 + (sameTime && bothExplicitTime ? 15 : 0) + (sameName ? 20 : 0);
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
        fee: round2(Number(outRec.fee) || 0),
        discount: round2((Number(outRec.discount) || 0) + (Number(inRec.discount) || 0)),
        name: outRec.name || inRec.name || `${outRec.account}→${inRec.account}`,
        note: outRec.note || inRec.note || ""
      };
      delete mergedRec._hasExplicitTime;
      if (isCrossCur || Math.abs(Number(outRec.amount) - Number(inRec.amount)) >= 0.01) {
        mergedRec.toAmount = Number(inRec.amount) || 0;
        mergedRec.toCurrency = inRec.currency || "TWD";
      }
      if (Number(inRec.fee) > 0) {
        mergedRec.toFee = round2(Number(inRec.fee));
      }
      merged.push(mergedRec);
    } else {
      const cleanRec = { ...r };
      delete cleanRec._hasExplicitTime;
      merged.push(cleanRec);
    }
  }

  return { merged, pairedCount };
}

/**
 * 匯出 MOZE 相容 16 欄位 CSV：
 * - 100% 無損往返：轉帳拆為「轉出 + 轉入」（含跨幣別 toAmount / toFee），負數餘額調整保留正負號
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
      const inFee = tx.toFee ? -Math.abs(Number(tx.toFee)) : 0;
      rows.push(toCsvLine([
        tx.account || "", tx.currency || "TWD", "轉出", tx.mainCat || "其他", tx.subCat || "轉帳/調整",
        outAmt, tx.fee ? -Math.abs(Number(tx.fee)) : 0, tx.discount || 0,
        tx.name || `${tx.account}→${tx.toAccount}`, tx.merchant || "", date, time,
        tx.project || "", tx.note || "", tx.tags || "", tx.counterparty || ""
      ]));
      rows.push(toCsvLine([
        tx.toAccount, tx.toCurrency || detectAccountCurrency(tx.toAccount) || tx.currency || "TWD", "轉入",
        tx.mainCat || "其他", tx.subCat || "轉帳/調整",
        inAmt, inFee, 0,
        tx.name || `${tx.account}→${tx.toAccount}`, tx.merchant || "", date, time,
        tx.project || "", tx.note || "", tx.tags || "", tx.counterparty || ""
      ]));
    } else {
      let signedAmt;
      if ((type === "餘額調整" || type === "初始金額") && Number.isFinite(Number(tx.signedAmount))) {
        signedAmt = Number(tx.signedAmount);
      } else {
        const isNeg = type === "支出" || type === "轉出" || type === "應付款項";
        signedAmt = isNeg ? -Math.abs(Number(tx.amount || 0)) : Math.abs(Number(tx.amount || 0));
      }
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
 * liveBalance(<= asOfDate) = snapshot + monthDelta(<= asOfDate) => snapshot = cumulativeBalance - monthDelta
 * 注意：傳入 asOfDate 時會排除同月未來分期（d > asOfDate），杜絕當月 1 號憑空冒出假餘額！
 */
export function computePreMonthSnapshots(cumulativeBalances, allMonthTx, targetYmPrefix, accCurMap = {}, rates = DEFAULT_FOREX_RATES, asOfDate = "") {
  const monthDelta = {};
  const cutoff = asOfDate ? normalizeIsoDate(asOfDate) : "";

  (allMonthTx || []).forEach((tx) => {
    const d = normalizeIsoDate(tx.date || "");
    if (!targetYmPrefix || !d.startsWith(targetYmPrefix)) return;
    if (cutoff && d > cutoff) return;
    if (tx.type === "初始金額") return;
    const deltas = computeSingleTxAccountDeltas(tx, accCurMap, rates);
    Object.entries(deltas).forEach(([acc, delta]) => {
      monthDelta[acc] = round2((monthDelta[acc] || 0) + delta);
    });
  });

  const snapshots = {};
  Object.entries(cumulativeBalances || {}).forEach(([acc, cumBal]) => {
    snapshots[acc] = round2((Number(cumBal) || 0) - (monthDelta[acc] || 0));
  });
  return snapshots;
}

/* ==================== 6.5 多幣別鎖定匯率、卡費週期、補水合併、批次模糊比對與免費額度追蹤 ==================== */

/**
 * 帳務準則 #3：交易入帳時鎖定當時匯率（fxRate / twdAmount），歷史月度損益表不隨後續匯率飄移
 */
export function applyLockedFxToTx(tx, rates = DEFAULT_FOREX_RATES) {
  if (!tx) return tx;
  const cur = String(tx.currency || "TWD").toUpperCase();
  const existingFx = Number(tx.fxRate);
  const fxRate = cur === "TWD"
    ? 1
    : (Number.isFinite(existingFx) && existingFx > 0 ? existingFx : (Number(rates[cur]) || 1));
  const net = getNetTxAmount(tx);
  return {
    ...tx,
    currency: cur,
    fxRate: round2(fxRate * 10000) / 10000,
    twdAmount: round2(net * fxRate)
  };
}

export function txToTwdLocked(tx, rates = DEFAULT_FOREX_RATES) {
  if (!tx) return 0;
  const cur = String(tx.currency || "TWD").toUpperCase();
  const net = getNetTxAmount(tx);
  if (cur === "TWD") return net;
  if (Number.isFinite(Number(tx.twdAmount)) && Number(tx.twdAmount) > 0 && Number.isFinite(Number(tx.fxRate)) && Number(tx.fxRate) > 0) {
    return Number(tx.twdAmount);
  }
  if (Number.isFinite(Number(tx.fxRate)) && Number(tx.fxRate) > 0) {
    return round2(net * Number(tx.fxRate));
  }
  return round2(toTwd(net, cur, rates));
}

/**
 * 單筆交易對各帳戶的餘額增減（回傳 { [accName]: deltaInAccPrimaryCurrency }）
 * 供跨月結轉與回修過去月份自動遞延差額使用
 */
export function computeSingleTxAccountDeltas(tx, accCurMap = {}, rates = DEFAULT_FOREX_RATES) {
  const deltas = {};
  if (!tx || tx.type === "初始金額") return deltas;
  const add = (acc, rawDelta, rawCur) => {
    if (!acc) return;
    const accCur = accCurMap[acc] || detectAccountCurrency(acc) || "TWD";
    const cur = rawCur || accCur;
    const conv = cur === accCur ? rawDelta : round2(convertCurrency(rawDelta, cur, accCur, rates));
    deltas[acc] = round2((deltas[acc] || 0) + conv);
  };
  const amt = Math.abs(Number(tx.amount || 0));
  const fee = Math.abs(Number(tx.fee || 0));
  const disc = Math.abs(Number(tx.discount || 0));
  const cur = tx.currency || "TWD";
  if (tx.type === "支出" || tx.type === "應付款項" || tx.type === "轉出") {
    add(tx.account, -(amt + fee - disc), cur);
  } else if (tx.type === "收入" || tx.type === "退款" || tx.type === "應收款項" || tx.type === "轉入") {
    add(tx.account, amt - fee + disc, cur);
  } else if (tx.type === "餘額調整") {
    const signed = Number.isFinite(Number(tx.signedAmount)) ? Number(tx.signedAmount) : amt;
    add(tx.account, signed - fee + disc, cur);
  } else if (tx.type === "轉帳") {
    add(tx.account, -(amt + fee - disc), cur);
    if (tx.toAccount) {
      const inAmt = Number(tx.toAmount) > 0 ? Number(tx.toAmount) : amt;
      const inCur = tx.toCurrency || cur;
      const inFee = Math.abs(Number(tx.toFee || 0));
      add(tx.toAccount, inAmt - inFee, inCur);
    }
  }
  return deltas;
}

/**
 * 帳務準則（Bug D2 修復）：精準計算信用卡已出帳應繳、已繳與未出帳金額
 * 關鍵規則：僅「date > lastClosing (L)」的繳款才算抵扣本期已出帳帳單，
 * 絕不將落在 (P, L] 的「繳上期卡費」誤算為已繳本期！
 */
export function computeCardStatementStatus(cardAcc, allTxs, nowDate = new Date(), rates = DEFAULT_FOREX_RATES) {
  const name = typeof cardAcc === "string" ? cardAcc : cardAcc?.name;
  const cfg = (typeof cardAcc === "object" && cardAcc?.card) ? cardAcc.card : (typeof cardAcc === "object" && cardAcc ? cardAcc : {});
  const closingDay = Math.min(31, Math.max(1, parseInt(cfg.closingDay || cardAcc?.closingDay || "0", 10) || 0));
  const dueDay = Math.min(31, Math.max(1, parseInt(cfg.dueDay || cardAcc?.dueDay || "0", 10) || 0));
  if (!name || !closingDay) return null;

  const clampDay = (y, m0, d) => {
    const last = new Date(y, m0 + 1, 0).getDate();
    return new Date(y, m0, Math.min(d, last));
  };
  const y = nowDate.getFullYear(), m = nowDate.getMonth(), day = nowDate.getDate();
  const today0Date = new Date(y, m, day);
  // 修正 2/28、4/30 等小月遇結帳日 29-31 號：先以本月實際夾緊日期判斷是否已達結帳日
  const thisMonthClose = clampDay(y, m, closingDay);
  const lastCloseDate = today0Date >= thisMonthClose ? thisMonthClose : clampDay(y, m - 1, closingDay);
  const prevCloseDate = clampDay(lastCloseDate.getFullYear(), lastCloseDate.getMonth() - 1, closingDay);
  const nextCloseDate = clampDay(lastCloseDate.getFullYear(), lastCloseDate.getMonth() + 1, closingDay);

  let dueDate = null;
  if (dueDay) {
    dueDate = dueDay > closingDay
      ? clampDay(lastCloseDate.getFullYear(), lastCloseDate.getMonth(), dueDay)
      : clampDay(lastCloseDate.getFullYear(), lastCloseDate.getMonth() + 1, dueDay);
  }

  const P = fmtLocalIso(prevCloseDate);
  const L = fmtLocalIso(lastCloseDate);
  const todayIso = fmtLocalIso(today0Date);
  const accCur = (typeof cardAcc === "object" && cardAcc?.currency) || detectAccountCurrency(name) || "TWD";

  const toCardCur = (amt, cur) => {
    const c = (cur || "TWD").toUpperCase();
    if (c === accCur) return amt;
    return round2(convertCurrency(amt, c, accCur, rates));
  };

  let billed = 0;      // (P, L] 淨刷卡消費（含代付轉出）
  let unbilled = 0;    // (L, today] 淨未出帳消費
  let paidAfter = 0;   // (L, today] 還款入該卡（真正繳本期已出帳帳單，不含未來預排繳款）

  (allTxs || []).forEach((tx) => {
    const d = normalizeIsoDate(tx.postDate || tx.date || "");
    if (!d || d <= P) return;
    const isThisCard = tx.account === name;
    const isPayToCard = tx.toAccount === name && (tx.type === "轉帳" || tx.type === "轉入");
    const isDirectPay = isThisCard && tx.type === "轉入";

    if (isPayToCard || isDirectPay) {
      // 只有「結帳日 L 之後且 <= 今日」的繳款，才算抵扣本期 (P, L] 帳單！
      if (d > L && d <= todayIso) {
        const rawPay = isPayToCard
          ? (Number(tx.toAmount) > 0 ? Number(tx.toAmount) : Math.abs(Number(tx.amount || 0))) - Math.abs(Number(tx.toFee || 0))
          : Math.abs(Number(tx.amount || 0)) - Math.abs(Number(tx.fee || 0));
        const payAmt = toCardCur(Math.max(0, rawPay), isPayToCard ? (tx.toCurrency || tx.currency) : tx.currency);
        paidAfter = round2(paidAfter + payAmt);
      }
      return;
    }

    if (!isThisCard) return;
    const net = getNetTxAmount(tx);
    const val = toCardCur(net, tx.currency);

    if (tx.type === "支出" || tx.type === "應付款項" || tx.type === "轉出" || tx.type === "轉帳") {
      if (d <= L) billed = round2(billed + val);
      else if (d <= todayIso) unbilled = round2(unbilled + val);
    } else if (tx.type === "退款" || tx.type === "收入" || tx.type === "應收款項") {
      if (d <= L) billed = round2(billed - val);
      else if (d <= todayIso) unbilled = round2(unbilled - val);
    }
  });

  billed = Math.max(0, round2(billed));
  unbilled = Math.max(0, round2(unbilled));
  const owe = Math.max(0, round2(billed - paidAfter));
  const daysToDue = dueDate ? Math.round((dueDate - today0Date) / 86400000) : null;

  return {
    cardName: name,
    currency: accCur,
    prevClose: P,
    lastClose: L,
    nextClose: fmtLocalIso(nextCloseDate),
    dueDate: dueDate ? fmtLocalIso(dueDate) : "",
    daysToDue,
    billed,
    paidAfter,
    owe,
    unbilled,
    payAccount: cfg.payAccount || ""
  };
}

/**
 * 多卡共用同一扣款銀行「合併補水」試算（修正 Bug D4：不再逐卡獨立檢查而隱藏合計透支）
 */
export function computeAggregatedCardGaps(cardAccounts, liveMap, cardStatusesMap = {}) {
  const byPayBank = new Map();
  (cardAccounts || []).forEach((c) => {
    const bankName = c?.card?.payAccount || "未指定扣款帳戶";
    const status = cardStatusesMap[c.name];
    const billDue = status ? status.owe : Math.max(0, -(Number(liveMap[c.name]) || 0));
    if (!byPayBank.has(bankName)) {
      byPayBank.set(bankName, {
        payAccount: bankName,
        bankBalance: bankName === "未指定扣款帳戶" ? 0 : (Number(liveMap[bankName]) || 0),
        totalDue: 0,
        shortfall: 0,
        cards: []
      });
    }
    const g = byPayBank.get(bankName);
    g.cards.push({ name: c.name, due: round2(billDue), dueDate: status?.dueDate || "", unbilled: status?.unbilled || 0 });
    g.totalDue = round2(g.totalDue + billDue);
  });

  const groups = [];
  byPayBank.forEach((g) => {
    g.shortfall = g.payAccount === "未指定扣款帳戶" ? g.totalDue : Math.max(0, round2(g.totalDue - g.bankBalance));
    groups.push(g);
  });
  return groups;
}

/**
 * 共同帳本 50/50 淨額結算（計算「誰應轉給誰 NT$ X」）
 */
export function computeSharedBookSettlement(txs, myEmail, rates = DEFAULT_FOREX_RATES) {
  const me = String(myEmail || "").trim().toLowerCase();
  const byPayer = new Map();
  let totalShared = 0;

  (txs || []).forEach((tx) => {
    if (isTransferOrAdvance(tx)) return;
    if (tx.type !== "支出" && tx.type !== "應付款項") return;
    const twd = txToTwdLocked(tx, rates);
    const payer = String(tx.payerEmail || tx.createdByEmail || "未知成員").trim().toLowerCase();
    byPayer.set(payer, round2((byPayer.get(payer) || 0) + twd));
    totalShared = round2(totalShared + twd);
  });

  const myPaid = me ? (byPayer.get(me) || 0) : 0;
  const othersPaid = round2(totalShared - myPaid);
  const memberCount = Math.max(2, byPayer.size);
  const perPersonShare = round2(totalShared / memberCount);
  const netDelta = round2(myPaid - perPersonShare); // >0: 對方應轉給我；<0: 我應轉給對方

  let summaryText = "本月共同支出 NT$ 0";
  if (totalShared > 0) {
    if (Math.abs(netDelta) < 1) {
      summaryText = `本月共同 NT$ ${Math.round(totalShared).toLocaleString()} · 雙方已打平`;
    } else if (netDelta > 0) {
      summaryText = `我付 NT$ ${Math.round(myPaid).toLocaleString()} / 對方付 NT$ ${Math.round(othersPaid).toLocaleString()} · 對方應轉給您 NT$ ${Math.round(netDelta).toLocaleString()}`;
    } else {
      summaryText = `我付 NT$ ${Math.round(myPaid).toLocaleString()} / 對方付 NT$ ${Math.round(othersPaid).toLocaleString()} · 您應轉給對方 NT$ ${Math.round(Math.abs(netDelta)).toLocaleString()}`;
    }
  }

  return { totalShared, myPaid, othersPaid, perPersonShare, netDelta, memberCount, summaryText };
}

/**
 * 推斷帳戶／信用卡所屬類別（嚴格隔離銀行活存、信用卡、證券、電子票證等，杜絕銀行誤合併進信用卡）
 */
export function inferAccountCategory(accOrName) {
  if (accOrName && typeof accOrName === "object" && accOrName.category) {
    return String(accOrName.category).trim();
  }
  const s = String(typeof accOrName === "object" ? (accOrName?.name || "") : (accOrName || "")).trim();
  if (!s) return "";
  if (/悠遊卡|一卡通|icash|愛金卡|交通卡|Suica|ICOCA|PASMO/i.test(s)) return "電子票證";
  if (/信用卡|簽帳卡|金融卡|聯名卡|御璽|鈦金|無限卡|世界卡|Unicard|CUBE|DaWAY|GoGo|FlyGo|賴點|玫瑰|秀泰|MY購|J卡|黑狗|白狗|VISA|Mastercard|JCB|卡[\s)）】]*$/i.test(s)) return "信用卡";
  if (/LINE\s?PAY|街口|全支付|台灣Pay|悠遊付|橘子支付|Apple\s?Pay|支付/i.test(s)) return "電子支付";
  if (/證券|交割|Firstrade|IBKR|複委託|股票|存股/i.test(s)) return "證券";
  if (/房貸|基金|專戶|定存|保單/i.test(s)) return "專戶";
  if (/現金|錢包|皮夾|零用/i.test(s)) return "現金";
  if (/銀行|商銀|活存|薪轉|網銀|Richart|KOKO|將來|樂天|郵局|農會|合庫/i.test(s)) return "銀行";
  return "";
}

/**
 * 智慧模糊比對帳戶／信用卡名稱（供 CSV 匯入批次對應與既有帳戶批次合併使用）
 */
function normalizeAccToken(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/[\s\-_()（）【】\[\]·•・]/g, "")
    .replace(/(商業銀行|銀行|商銀|信用卡|金融卡|簽帳卡|現金帳戶|活存|帳戶|錢包|卡)$/g, "")
    .trim();
}

function diceSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return a.includes(b) || b.includes(a) ? 0.75 : 0;
  const bigrams = (s) => {
    const map = new Map();
    for (let i = 0; i < s.length - 1; i++) {
      const bg = s.slice(i, i + 2);
      map.set(bg, (map.get(bg) || 0) + 1);
    }
    return map;
  };
  const mA = bigrams(a), mB = bigrams(b);
  let overlap = 0;
  mA.forEach((cnt, bg) => {
    if (mB.has(bg)) overlap += Math.min(cnt, mB.get(bg));
  });
  return (2 * overlap) / ((a.length - 1) + (b.length - 1));
}

export function computeAccountSimilarity(nameA, nameB, catA = "", catB = "") {
  const rawA = String(nameA || "").trim().toLowerCase();
  const rawB = String(nameB || "").trim().toLowerCase();
  if (!rawA || !rawB) return 0;
  if (rawA === rawB) return 1;

  // 嚴格類別隔離：不同屬性帳戶（如 銀行 vs 信用卡、銀行 vs 證券）絕不建議合併！
  const cA = catA || inferAccountCategory(nameA);
  const cB = catB || inferAccountCategory(nameB);
  if (cA && cB && cA !== cB) return 0;

  const nA = normalizeAccToken(rawA);
  const nB = normalizeAccToken(rawB);
  if (nA && nB && nA === nB) return 0.94;
  // 僅當較短詞 >= 3 字元（避免只憑 2 字銀行名「玉山」「國泰」誤判不同卡別）才視為包含近似
  const minLen = Math.min(nA.length, nB.length);
  const maxLen = Math.max(nA.length, nB.length);
  if (nA && nB && minLen >= 3 && (minLen / maxLen) >= 0.6 && (nA.includes(nB) || nB.includes(nA))) {
    return 0.85;
  }
  return Math.max(diceSimilarity(rawA, rawB), diceSimilarity(nA, nB));
}

/**
 * 匯入 CSV 時，針對「尚未完全同名」的匯入帳戶／信用卡產生批次處理建議：
 * 回傳 [{ incomingName, incomingCurrency, incomingCategory, suggestedAction: 'merge'|'create', suggestedTarget, score, reason }]
 */
export function suggestSimilarAccountMatches(incomingAccNames, existingAccounts, incomingCurrencies = {}) {
  const existing = (existingAccounts || []).map((a) => {
    const nm = typeof a === "string" ? a : a?.name;
    return {
      name: nm,
      currency: (typeof a === "object" && a?.currency) || detectAccountCurrency(nm) || "TWD",
      category: inferAccountCategory(a)
    };
  }).filter((a) => a.name);
  const exactSet = new Set(existing.map((a) => a.name));

  const suggestions = [];
  (incomingAccNames || []).forEach((incName) => {
    if (!incName || exactSet.has(incName)) return;
    const incCur = incomingCurrencies[incName] || detectAccountCurrency(incName) || "TWD";
    const incCat = inferAccountCategory(incName);
    let best = null;
    let bestScore = 0;
    for (const ex of existing) {
      // 跨幣別與跨類別（銀行 ↔ 信用卡）絕不建議合併
      if (ex.currency !== incCur) continue;
      const score = computeAccountSimilarity(incName, ex.name, incCat, ex.category);
      if (score > bestScore) {
        bestScore = score;
        best = ex;
      }
    }
    const isStrongMatch = best && bestScore >= 0.72;
    suggestions.push({
      incomingName: incName,
      incomingCurrency: incCur,
      incomingCategory: incCat || "銀行",
      suggestedAction: isStrongMatch ? "merge" : "create",
      suggestedTarget: isStrongMatch ? best.name : "",
      score: Math.round(bestScore * 100),
      reason: isStrongMatch
        ? `同類別（${best.category || incCat || "相同"}）且與既有「${best.name}」相似度 ${Math.round(bestScore * 100)}%（建議合併避免重複）`
        : "無同類型相近既有帳戶（建議建立新帳戶）"
    });
  });
  return suggestions;
}

/**
 * 掃描既有帳戶清單中的「疑似重複帳戶／信用卡」供批次合併
 * - 嚴格限定同幣別、同類別（絕不把銀行建議合併到信用卡）
 * - 防循環／重複配對：每個帳戶僅會出現在最多一組建議中
 */
export function suggestExistingDuplicateAccounts(accounts) {
  const list = (accounts || []).filter((a) => a && a.name);
  const candidates = [];
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i], b = list[j];
      const curA = a.currency || detectAccountCurrency(a.name) || "TWD";
      const curB = b.currency || detectAccountCurrency(b.name) || "TWD";
      if (curA !== curB) continue;
      const catA = inferAccountCategory(a);
      const catB = inferAccountCategory(b);
      if (catA && catB && catA !== catB) continue;
      const score = computeAccountSimilarity(a.name, b.name, catA, catB);
      if (score >= 0.72) {
        candidates.push({ i, j, a, b, cur: curA, cat: catA || catB || "帳戶", score });
      }
    }
  }
  candidates.sort((x, y) => y.score - x.score);

  const pairs = [];
  const used = new Set();
  for (const c of candidates) {
    if (used.has(c.i) || used.has(c.j)) continue;
    const { a, b, cur, cat, score } = c;
    const aKeepScore = (a.card || a.closingDay ? 2 : 0) + (a.values?.some((v) => v !== 0) ? 1 : 0);
    const bKeepScore = (b.card || b.closingDay ? 2 : 0) + (b.values?.some((v) => v !== 0) ? 1 : 0);
    const target = aKeepScore >= bKeepScore ? a.name : b.name;
    const source = target === a.name ? b.name : a.name;
    pairs.push({
      source,
      target,
      currency: cur,
      category: cat,
      score: Math.round(score * 100),
      autoCheck: score >= 0.90,
      reason: `同類別（${cat}）、同幣別且相似度 ${Math.round(score * 100)}%`
    });
    used.add(c.i);
    used.add(c.j);
  }
  return pairs;
}

function normTimeHHMM(t) {
  const m = String(t || "").trim().match(/^(\d{1,2}):(\d{2})/);
  return m ? `${m[1].padStart(2, "0")}:${m[2]}` : "";
}

/**
 * Multiset（多重集計數）CSV 重複分類器：
 * - 不會錯誤刪除「同一份 CSV 內同日搭兩次捷運」的合法多筆交易！
 * - 採用「分（cents = *100）」精度＋幣別＋轉入帳戶，避免美金小數點或不同對象轉帳誤撞！
 */
export function classifyCsvDuplicates(incomingRecords, existingRecords) {
  const amtCents = (r) => Math.round(Math.abs(Number(r.amount || 0)) * 100);
  const exactKey = (r) => `${normalizeIsoDate(r.date)}|${normTimeHHMM(r.time)}|${r.type}|${r.account}|${r.toAccount || ""}|${(r.currency || "TWD").toUpperCase()}|${amtCents(r)}|${String(r.name || "").trim()}`;
  const looseKey = (r) => `${normalizeIsoDate(r.date)}|${r.type}|${r.account}|${r.toAccount || ""}|${(r.currency || "TWD").toUpperCase()}|${amtCents(r)}`;

  const existingExactCounts = new Map();
  const existingLooseCounts = new Map();
  (existingRecords || []).forEach((r) => {
    const ek = exactKey(r);
    const lk = looseKey(r);
    existingExactCounts.set(ek, (existingExactCounts.get(ek) || 0) + 1);
    existingLooseCounts.set(lk, (existingLooseCounts.get(lk) || 0) + 1);
  });

  const clean = [];
  const exactDups = [];
  const suspectDups = [];

  (incomingRecords || []).forEach((r) => {
    const ek = exactKey(r);
    const lk = looseKey(r);
    const remExact = existingExactCounts.get(ek) || 0;
    if (remExact > 0) {
      existingExactCounts.set(ek, remExact - 1);
      if ((existingLooseCounts.get(lk) || 0) > 0) existingLooseCounts.set(lk, existingLooseCounts.get(lk) - 1);
      exactDups.push({ record: r, recommended: "skip", reason: "與現有雲端明細完全相符" });
      return;
    }
    const remLoose = existingLooseCounts.get(lk) || 0;
    if (remLoose > 0) {
      existingLooseCounts.set(lk, remLoose - 1);
      suspectDups.push({ record: r, recommended: "skip", reason: "同日、同帳戶、同幣別、同金額（名稱或時間略有差異）" });
      return;
    }
    clean.push(r);
  });

  return { clean, exactDups, suspectDups };
}

/**
 * O(N) 重複交易群組偵測（以 date|type|account|toAccount|currency|amountCents 分桶取代 O(N^2)）
 */
export function findDuplicateGroupsFast(txList) {
  const buckets = new Map();
  (txList || []).forEach((tx) => {
    if (!tx) return;
    const cents = Math.round(Math.abs(Number(tx.amount || 0)) * 100);
    const key = `${normalizeIsoDate(tx.date || "")}|${tx.type || ""}|${tx.account || ""}|${tx.toAccount || ""}|${(tx.currency || "TWD").toUpperCase()}|${cents}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(tx);
  });
  const groups = [];
  buckets.forEach((items) => {
    if (items.length < 2) return;
    items.sort((a, b) => (Number(a.ts || 0) - Number(b.ts || 0)));
    groups.push(items);
  });
  return groups;
}

/**
 * 帳務準則 #4：《MOZE CSV vs VALT 即時餘額》逐帳戶對帳表
 */
export function buildMozeReconciliationReport(mozeBalances, liveBalances, currenciesByAcc = {}, futureByAcc = {}) {
  const allNames = Array.from(new Set([...Object.keys(mozeBalances || {}), ...Object.keys(liveBalances || {})])).sort();
  return allNames.map((name) => {
    const mozeBal = round2(Number(mozeBalances?.[name] ?? 0));
    const valtBal = round2(Number(liveBalances?.[name] ?? 0));
    const diff = round2(valtBal - mozeBal);
    const futureAmt = round2(Number(futureByAcc?.[name] ?? 0));
    let note = "完全吻合";
    if (Math.abs(diff) >= 0.01) {
      note = futureAmt !== 0
        ? `差異可能含未來分期 ${futureAmt.toLocaleString()} 或既有期初快照`
        : "請檢查期初快照、漏記明細或外幣匯率設定";
    } else if (futureAmt !== 0) {
      note = `已吻合（另含未來分期 ${futureAmt.toLocaleString()} 未提前扣帳）`;
    }
    return {
      account: name,
      currency: currenciesByAcc[name] || detectAccountCurrency(name) || "TWD",
      mozeBalance: mozeBal,
      valtBalance: valtBal,
      diff,
      ok: Math.abs(diff) < 0.01,
      futureAmount: futureAmt,
      note
    };
  });
}

/**
 * Firebase Spark 免費方案讀寫用量追蹤（每日上限：50,000 讀 / 20,000 寫 / 20,000 刪）
 */
export const sparkQuota = {
  LIMITS: Object.freeze({ reads: 50000, writes: 20000, deletes: 20000 }),
  reads: 0,
  writes: 0,
  deletes: 0,
  recordRead(n = 1) { this.reads += Math.max(0, Number(n) || 0); },
  recordWrite(n = 1) { this.writes += Math.max(0, Number(n) || 0); },
  recordDelete(n = 1) { this.deletes += Math.max(0, Number(n) || 0); },
  getStats() {
    return {
      reads: this.reads,
      writes: this.writes,
      deletes: this.deletes,
      readPct: +((this.reads / this.LIMITS.reads) * 100).toFixed(2),
      writePct: +((this.writes / this.LIMITS.writes) * 100).toFixed(2),
      deletePct: +((this.deletes / this.LIMITS.deletes) * 100).toFixed(2),
      limits: this.LIMITS
    };
  }
};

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

/* ==================== 10. iOS 捷徑多重刷卡通知自動去重引擎 ==================== */

export function detectDraftChannel(rawText = "", sourceApp = "") {
  const hay = `${sourceApp || ""} ${rawText || ""}`.trim();
  if (!hay) return "一般通知";
  if (/apple\s*pay|line\s*pay|街口|全支付|台灣\s*pay|悠遊付|icash\s*pay|samsung\s*pay|google\s*pay|行動支付|pi\s*拍錢包/i.test(hay)) {
    return "行動支付";
  }
  if (/line\s*(通知|銀行|官方|消費|刷卡)|【\s*line\s*】|\bline\b/i.test(hay)) {
    return "LINE通知";
  }
  if (/銀行|richart|cube|wallet|home\s*bank|國泰|玉山|台新|中信|中國信託|永豐|聯邦|彰銀|富邦|星展|花旗|刷卡|信用卡|消費通知/i.test(hay)) {
    return "銀行App";
  }
  return "一般通知";
}

function parseDraftTimestampMs(d) {
  if (!d) return NaN;
  if (typeof d.ts === "number" && Number.isFinite(d.ts) && d.ts > 0) return d.ts;
  if (d.createdAt != null) {
    if (typeof d.createdAt === "number" && Number.isFinite(d.createdAt) && d.createdAt > 0) return d.createdAt;
    if (typeof d.createdAt?.toMillis === "function") return d.createdAt.toMillis();
    if (typeof d.createdAt?.seconds === "number") return d.createdAt.seconds * 1000;
    const t = Date.parse(String(d.createdAt));
    if (Number.isFinite(t)) return t;
  }
  const iso = normalizeIsoDate(d.parsedDate || d.date || "");
  if (iso && /^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    const tm = String(d.parsedTime || d.time || "00:00").trim();
    const hm = /^\d{1,2}:\d{2}(:\d{2})?$/.test(tm) ? tm : "00:00";
    const padded = hm.split(":").map((x) => x.padStart(2, "0")).join(":");
    const t = Date.parse(`${iso}T${padded.length === 5 ? padded + ":00" : padded}`);
    if (Number.isFinite(t)) return t;
  }
  return NaN;
}

/**
 * 偵測同一時間窗內（預設 5 分鐘）來自銀行 App、行動支付 App 或 LINE 刷卡通知的同筆重複草稿，
 * 保留資訊最完整的一筆為主草稿，其餘自動標記為 `_autoDup: true`。
 */
export function annotateSimultaneousDraftDuplicates(drafts, opts = {}) {
  const windowMinutes = Math.max(1, Number(opts.windowMinutes ?? 5) || 5);
  const windowMs = windowMinutes * 60 * 1000;
  const list = (drafts || []).map((d, idx) => ({
    ...d,
    _origIdx: idx,
    _channel: detectDraftChannel(d?.rawText || "", d?.sourceApp || d?.source || ""),
    _ts: parseDraftTimestampMs(d),
    _amtCents: Math.round(Math.abs(Number(d?.parsedAmount ?? d?.amount ?? 0)) * 100),
    _autoDup: false,
    _dupOfId: "",
    _dupReason: "",
    _dupCount: 0,
    _dupIds: [],
    _dupChannels: []
  }));

  const byAmt = new Map();
  for (const item of list) {
    if (item._amtCents <= 0 || !Number.isFinite(item._ts)) continue;
    if (!byAmt.has(item._amtCents)) byAmt.set(item._amtCents, []);
    byAmt.get(item._amtCents).push(item);
  }

  for (const group of byAmt.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => a._ts - b._ts || a._origIdx - b._origIdx);

    const clusters = [];
    let cur = [group[0]];
    for (let i = 1; i < group.length; i++) {
      const prev = cur[cur.length - 1];
      const next = group[i];
      if (Math.abs(next._ts - prev._ts) <= windowMs) {
        cur.push(next);
      } else {
        clusters.push(cur);
        cur = [next];
      }
    }
    clusters.push(cur);

    for (const cluster of clusters) {
      if (cluster.length < 2) continue;
      // 挑選主草稿：優先保留文字較完整、資訊量高者（同分取最早到達）
      let primary = cluster[0];
      for (const cand of cluster) {
        const pLen = String(primary.rawText || "").trim().length;
        const cLen = String(cand.rawText || "").trim().length;
        if (cLen > pLen + 4) primary = cand;
      }
      const others = cluster.filter(x => x !== primary);
      primary._dupCount = others.length;
      primary._dupIds = others.map(o => o.id).filter(Boolean);
      primary._dupChannels = Array.from(new Set(others.map(o => o._channel)));

      for (const o of others) {
        const diffSec = Math.max(0, Math.round(Math.abs(o._ts - primary._ts) / 1000));
        const gapText = diffSec < 60 ? `${diffSec} 秒` : `${Math.round(diffSec / 60)} 分鐘`;
        o._autoDup = true;
        o._dupOfId = primary.id || "";
        o._dupReason = `與「${primary._channel}」同金額同時間通知（間隔 ${gapText}），自動標為重複`;
      }
    }
  }

  return list.map(({ _origIdx, _ts, _amtCents, ...clean }) => clean);
}

