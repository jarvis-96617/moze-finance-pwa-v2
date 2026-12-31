import test from "node:test";
import assert from "node:assert/strict";
import {
  esc, isValidGasUrl, evaluateSafeMath, normalizeIsoDate, getDayDiffLocal,
  isNearMonthDay, toTwd, convertCurrency, isTransferOrAdvance, getNetTxAmount,
  normalizeOverviewArrays, insertMonthAligned, parseMozeCsv, pairMozeTransfers,
  buildMozeCsvString, computePreMonthSnapshots, estimateLoanPaymentSplit,
  calcSteppedMonthlyPayment, CSV_HEADERS, toCsvLine,
  applyLockedFxToTx, txToTwdLocked, computeSingleTxAccountDeltas,
  computeCardStatementStatus, computeAggregatedCardGaps, computeSharedBookSettlement,
  suggestSimilarAccountMatches, suggestExistingDuplicateAccounts, inferAccountCategory,
  classifyCsvDuplicates, findDuplicateGroupsFast, buildMozeReconciliationReport,
  recomputeBalancesFromRecords, sparkQuota,
  detectDraftChannel, annotateSimultaneousDraftDuplicates
} from "../js/utils.js";

test("MOZE CSV: normalizes ROC dates & single-digit dates and handles both negative & positive fee signs accurately", () => {
  const csv = [
    CSV_HEADERS.join(","),
    // MOZE 原生：支出為負，手續費為負 (-15)，折扣為正 (+10) => 帳戶實際扣 -100 - 15 + 10 = -105
    toCsvLine(["現金", "TWD", "支出", "飲食", "午餐", -100, -15, 10, "便當", "自助餐", "114/5/1", "12:00", "", "", "#午餐", ""]),
    // VALT 舊匯出：支出為負，手續費為正 (+15)，折扣為 0 => 帳戶實際扣 -200 - 15 = -215
    toCsvLine(["現金", "TWD", "支出", "購物", "網購", -200, 15, 0, "文具", "蝦皮", "2025/5/2", "14:00", "", "", "", ""]),
    // 收入
    toCsvLine(["現金", "TWD", "收入", "其他", "薪水", 1000, 0, 0, "零用金", "", "2025-5-3", "09:00", "", "", "", ""])
  ].join("\n");

  const parsed = parseMozeCsv(csv);
  assert.equal(parsed.error, null);
  assert.equal(parsed.skippedRows.length, 0);
  assert.equal(parsed.records.length, 3);
  assert.equal(parsed.records[0].date, "2025-05-01");
  assert.equal(parsed.records[1].date, "2025-05-02");
  assert.equal(parsed.records[2].date, "2025-05-03");
  // -105 + (-215) + 1000 = 680
  assert.equal(parsed.accBalances["現金"], 680);
});

test("MOZE CSV: pairs both same-currency and cross-currency transfers losslessly and survives full round-trip", () => {
  const originalTx = [
    {
      type: "支出", account: "常用銀行帳戶", currency: "TWD", mainCat: "飲食", subCat: "晚餐",
      amount: 350, fee: 15, discount: 20, name: "拉麵", merchant: "一蘭", date: "2026-12-05",
      time: "19:30", project: "日本行", note: "好吃", tags: "#美食", counterparty: ""
    },
    {
      type: "轉帳", account: "常用銀行帳戶", toAccount: "日幣帳戶", currency: "TWD",
      toCurrency: "JPY", amount: 21000, toAmount: 100000, fee: 30, toFee: 500, discount: 0,
      mainCat: "其他", subCat: "轉帳/調整", name: "換日幣", merchant: "", date: "2026-12-06",
      time: "10:15", project: "", note: "線上結匯", tags: "", counterparty: ""
    },
    {
      type: "轉帳", account: "常用銀行帳戶", toAccount: "現金", currency: "TWD",
      amount: 3000, fee: 5, discount: 0, mainCat: "其他", subCat: "轉帳/調整",
      name: "ATM 提款", merchant: "", date: "2026-12-07", time: "11:00",
      project: "", note: "", tags: "", counterparty: ""
    },
    {
      type: "餘額調整", account: "現金", currency: "TWD",
      amount: 50, signedAmount: -50, fee: 0, discount: 0,
      mainCat: "其他", subCat: "轉帳/調整", name: "盤點短少", merchant: "",
      date: "2026-12-08", time: "21:00", project: "", note: "", tags: "", counterparty: ""
    }
  ];

  const csvStr = buildMozeCsvString(originalTx);
  const parsed = parseMozeCsv(csvStr, { asOfDate: "2026-12-31" });
  assert.equal(parsed.error, null);
  assert.equal(parsed.records.length, 6); // 1 expense + 2 paired transfers (4 rows) + 1 balance adj
  const { merged, pairedCount } = pairMozeTransfers(parsed.records);
  assert.equal(pairedCount, 2);
  assert.equal(merged.length, 4);

  const cross = merged.find((r) => r.name === "換日幣");
  assert.equal(cross.type, "轉帳");
  assert.equal(cross.account, "常用銀行帳戶");
  assert.equal(cross.toAccount, "日幣帳戶");
  assert.equal(cross.amount, 21000);
  assert.equal(cross.currency, "TWD");
  assert.equal(cross.toAmount, 100000);
  assert.equal(cross.toCurrency, "JPY");
  assert.equal(cross.fee, 30);
  assert.equal(cross.toFee, 500);

  const negAdj = merged.find((r) => r.type === "餘額調整");
  assert.equal(negAdj.signedAmount, -50);

  // 驗證餘額精確度：
  // 常用銀行帳戶: -(350+15-20) - (21000+30) - (3000+5) = -345 - 21030 - 3005 = -24380
  // 日幣帳戶: +100000 - 500 (toFee) = 99500
  // 現金: +3000 - 50 (負向餘額調整) = 2950
  assert.equal(parsed.accBalances["常用銀行帳戶"], -24380);
  assert.equal(parsed.accBalances["日幣帳戶"], 99500);
  assert.equal(parsed.accBalances["現金"], 2950);
});

test("MOZE CSV 3-pass: isolates future installments & protects primary currency on foreign spend", () => {
  const rates = { JPY: 0.21, KRW: 0.024, USD: 32.0 };
  const csv = [
    CSV_HEADERS.join(","),
    toCsvLine(["台新卡", "TWD", "初始金額", "", "", 0, 0, 0, "初始", "", "2026/01/01", "00:00", "", "", "", ""]),
    toCsvLine(["台新卡", "TWD", "支出", "飲食", "晚餐", -1000, 0, 0, "國內餐飲", "", "2026/12/10", "19:00", "", "", "", ""]),
    // 在台幣信用卡上刷 10,000 日幣 => 不應把台新卡改成 JPY，且應以匯率 0.21 換算扣 -2100 TWD
    toCsvLine(["台新卡", "JPY", "支出", "旅遊", "住宿", -10000, 0, 0, "東京飯店", "", "2026/12/15", "14:00", "", "", "", ""]),
    // 未來分期（2027/01/15 與 2027/02/15）=> 不應提前扣入 2026/12/31 的當下餘額
    toCsvLine(["台新卡", "TWD", "支出", "購物", "3C", -5000, 0, 0, "筆電分期 2/6", "", "2027/01/15", "00:00", "", "", "", ""]),
    toCsvLine(["台新卡", "TWD", "支出", "購物", "3C", -5000, 0, 0, "筆電分期 3/6", "", "2027/02/15", "00:00", "", "", "", ""])
  ].join("\n");

  const parsed = parseMozeCsv(csv, { asOfDate: "2026-12-31", rates });
  assert.equal(parsed.currenciesByAcc["台新卡"], "TWD");
  assert.equal(parsed.accBalances["台新卡"], -3100); // -1000 + (-10000 * 0.21)
  assert.equal(parsed.futureCount, 2);
  assert.equal(parsed.futureByAcc["台新卡"], -10000);
});

test("Pre-month snapshot back-calculation prevents current-month double counting on import", () => {
  const cumulative = { "現金": 8500, "常用銀行帳戶": 50000 };
  const allTx = [
    // 上月交易（不應被當月扣掉）
    { date: "2026-11-20", type: "支出", account: "現金", amount: 500, fee: 0, discount: 0 },
    // 當月交易：現金支出 1500，銀行轉入現金 2000 (手續費 15) => 當月現金淨變動 +500，銀行淨變動 -2015
    { date: "2026-12-03", type: "支出", account: "現金", amount: 1500, fee: 0, discount: 0 },
    { date: "2026-12-05", type: "轉帳", account: "常用銀行帳戶", toAccount: "現金", amount: 2000, fee: 15, discount: 0 }
  ];
  const snaps = computePreMonthSnapshots(cumulative, allTx, "2026-12");
  // snapshot + monthDelta === cumulative
  assert.equal(snaps["現金"], 8000); // 8000 + 500 = 8500
  assert.equal(snaps["常用銀行帳戶"], 52015); // 52015 - 2015 = 50000
});

test("Multiset CSV duplicate classification preserves legitimate same-day MRT rides while catching cloud duplicates", () => {
  const existing = [
    { date: "2026-12-10", time: "08:30", type: "支出", account: "悠遊卡", amount: 25, name: "捷運通勤" }
  ];
  const incoming = [
    // 第一筆與雲端完全重複 -> exactDups
    { date: "2026-12-10", time: "08:30", type: "支出", account: "悠遊卡", amount: 25, name: "捷運通勤" },
    // 同日傍晚再搭一次 25 元捷運 -> 應保留為 clean（不可誤判重複）
    { date: "2026-12-10", time: "18:15", type: "支出", account: "悠遊卡", amount: 25, name: "捷運回家" },
    // 同份 CSV 內另一天同日兩筆完全同金額 25 元（雲端無紀錄）-> 兩筆都應為 clean
    { date: "2026-12-11", time: "08:30", type: "支出", account: "悠遊卡", amount: 25, name: "捷運" },
    { date: "2026-12-11", time: "18:30", type: "支出", account: "悠遊卡", amount: 25, name: "捷運" }
  ];
  const res = classifyCsvDuplicates(incoming, existing);
  assert.equal(res.exactDups.length, 1);
  assert.equal(res.suspectDups.length, 0);
  assert.equal(res.clean.length, 3);
});

test("Credit card billing cycle ignores prior-cycle payment before closing day & multi-card gap aggregates shared bank", () => {
  const cardA = { name: "玉山卡", category: "信用卡", currency: "TWD", closingDay: 5, dueDay: 20, card: { closingDay: 5, dueDay: 20, payAccount: "中信薪轉" } };
  const txs = [
    // 上期（10/06~11/05）帳單於 11/20 繳清 NT$ 12,000（在 12/05 結帳前）=> 絕不可把 12/05 本期帳單沖成 0！
    { date: "2026-11-20", type: "轉帳", account: "中信薪轉", toAccount: "玉山卡", amount: 12000, currency: "TWD" },
    // 本期（11/06~12/05）刷卡 NT$ 15,000
    { date: "2026-11-25", type: "支出", account: "玉山卡", amount: 15000, currency: "TWD" },
    // 本期未出帳（12/06 後）刷卡 NT$ 3,000
    { date: "2026-12-08", type: "支出", account: "玉山卡", amount: 3000, currency: "TWD" }
  ];
  const stBeforePay = computeCardStatementStatus(cardA, txs, new Date(2026, 11, 10));
  assert.equal(stBeforePay.billed, 15000);
  assert.equal(stBeforePay.paidAfter, 0);
  assert.equal(stBeforePay.owe, 15000);
  assert.equal(stBeforePay.unbilled, 3000);

  // 12/12 真正繳交本期帳單 NT$ 5,000（d > L）=> owe 降為 10,000
  const txsWithPay = [...txs, { date: "2026-12-12", type: "轉帳", account: "中信薪轉", toAccount: "玉山卡", amount: 5000, currency: "TWD" }];
  const stAfterPay = computeCardStatementStatus(cardA, txsWithPay, new Date(2026, 11, 15));
  assert.equal(stAfterPay.paidAfter, 5000);
  assert.equal(stAfterPay.owe, 10000);

  // 兩張卡共用同一扣款銀行（餘額 20,000），各欠 15,000 => 合計缺口 10,000
  const gaps = computeAggregatedCardGaps(
    [
      { name: "玉山卡", currency: "TWD", card: { payAccount: "中信薪轉" } },
      { name: "國泰卡", currency: "TWD", card: { payAccount: "中信薪轉" } }
    ],
    { "中信薪轉": 20000, "玉山卡": -15000, "國泰卡": -15000 }
  );
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].totalDue, 30000);
  assert.equal(gaps[0].shortfall, 10000);
});

test("Shared book 50/50 settlement and historical locked FX remain exact under FX drift", () => {
  const ratesDay1 = { JPY: 0.21, KRW: 0.024, USD: 32.0 };
  const ratesDay2 = { JPY: 0.25, KRW: 0.028, USD: 35.0 };
  const lockedTx = applyLockedFxToTx({ type: "支出", amount: 10000, currency: "JPY", fee: 0, discount: 0 }, ratesDay1);
  assert.equal(lockedTx.fxRate, 0.21);
  assert.equal(lockedTx.twdAmount, 2100);
  // 即使隔月匯率大漲至 0.25，歷史鎖定台幣金額仍保持 2100
  assert.equal(txToTwdLocked(lockedTx, ratesDay2), 2100);

  const settle = computeSharedBookSettlement([
    { type: "支出", amount: 3000, currency: "TWD", payerEmail: "alice@test.com" },
    { type: "支出", amount: 1000, currency: "TWD", payerEmail: "bob@test.com" }
  ], "alice@test.com", ratesDay1);
  assert.equal(settle.totalShared, 4000);
  assert.equal(settle.myPaid, 3000);
  assert.equal(settle.othersPaid, 1000);
  assert.equal(settle.perPersonShare, 2000);
  assert.equal(settle.netDelta, 1000); // 對方應轉給 alice NT$ 1,000
  assert.ok(settle.summaryText.includes("對方應轉給您 NT$ 1,000"));
});

test("Batch similar account/card suggestions, reconciliation report, fast dedup, and Spark quota tracker", () => {
  const existing = [
    { name: "玉山 Unicard", currency: "TWD", category: "信用卡", card: { closingDay: 5 }, values: [0] },
    { name: "國泰世華銀行", currency: "TWD", category: "銀行", values: [50000] },
    { name: "玉山Unicard", currency: "TWD", category: "信用卡", values: [0] }
  ];
  const incomingSuggestions = suggestSimilarAccountMatches(
    ["玉山Unicard(信用卡)", "全新郵局帳戶"],
    [existing[0], existing[1]],
    { "玉山Unicard(信用卡)": "TWD", "全新郵局帳戶": "TWD" }
  );
  const sim = incomingSuggestions.find(s => s.incomingName === "玉山Unicard(信用卡)");
  const fresh = incomingSuggestions.find(s => s.incomingName === "全新郵局帳戶");
  assert.equal(sim.suggestedAction, "merge");
  assert.equal(sim.suggestedTarget, "玉山 Unicard");
  assert.equal(fresh.suggestedAction, "create");

  const dupPairs = suggestExistingDuplicateAccounts(existing);
  assert.equal(dupPairs.length, 1);
  assert.equal(dupPairs[0].target, "玉山 Unicard");
  assert.equal(dupPairs[0].source, "玉山Unicard");

  const recon = buildMozeReconciliationReport(
    { "現金": 5000, "玉山卡": -3100 },
    { "現金": 5000, "玉山卡": -3100 },
    { "現金": "TWD", "玉山卡": "TWD" },
    { "玉山卡": -10000 }
  );
  assert.equal(recon.every(r => r.ok), true);

  const dupGroups = findDuplicateGroupsFast([
    { id: "1", date: "2026-12-01", type: "支出", account: "現金", amount: 120, ts: 100 },
    { id: "2", date: "2026-12-01", type: "支出", account: "現金", amount: 120, ts: 200 },
    { id: "3", date: "2026-12-02", type: "支出", account: "現金", amount: 120, ts: 300 }
  ]);
  assert.equal(dupGroups.length, 1);
  assert.equal(dupGroups[0].length, 2);

  sparkQuota.recordRead(10);
  sparkQuota.recordWrite(2);
  const qs = sparkQuota.getStats();
  assert.ok(qs.reads >= 10 && qs.writes >= 2 && qs.limits.reads === 50000 && qs.limits.writes === 20000);
});

test("Parallel-array normalization and aligned month insertion prevent index drift", () => {
  const gd = {
    assets: {
      months: ["115/11", "115/12"],
      accounts: [
        { name: "現金", values: [1000, 2000] },
        { name: "損毀帳戶", values: [500] } // drifted length!
      ]
    },
    salary: {
      baseSalary: [50000, 52000],
      luna: [undefined, 3000] // sparse hole!
    }
  };

  normalizeOverviewArrays(gd);
  assert.deepEqual(gd.assets.accounts[1].values, [500, 0]);
  assert.deepEqual(gd.salary.luna, [0, 3000]);

  insertMonthAligned(gd, 0, "115/10", 0);
  assert.deepEqual(gd.assets.months, ["115/10", "115/11", "115/12"]);
  assert.deepEqual(gd.assets.accounts[0].values, [0, 1000, 2000]);
  assert.deepEqual(gd.assets.accounts[1].values, [0, 500, 0]);
  assert.deepEqual(gd.salary.baseSalary, [0, 50000, 52000]);
  assert.deepEqual(gd.salary.luna, [0, 0, 3000]);
});

test("Date, month-boundary reminder, FX conversion, and loan principal split calculations", () => {
  // Local day diff (no UTC+8 offset mismatch)
  assert.equal(getDayDiffLocal("2026-03-01", "2026-3-1"), 0);
  assert.equal(getDayDiffLocal("2026-03-02", "2026-03-01"), 1);

  // Month-boundary subscription reminder
  assert.equal(isNearMonthDay(1, new Date(2026, 11, 31), 3), true);
  assert.equal(isNearMonthDay(31, new Date(2026, 0, 2), 3), true);
  assert.equal(isNearMonthDay(15, new Date(2026, 11, 31), 3), false);

  // Multi-currency FX
  const rates = { JPY: 0.21, KRW: 0.024, USD: 32.0 };
  assert.equal(toTwd(10000, "JPY", rates), 2100);
  assert.equal(convertCurrency(3200, "TWD", "USD", rates), 100);
  assert.equal(convertCurrency(100, "USD", "TWD", rates), 3200);

  // Transfer/Advance exclusion consistency
  assert.equal(isTransferOrAdvance({ type: "支出", mainCat: "其他", subCat: "轉帳/調整" }), true);
  assert.equal(isTransferOrAdvance({ type: "支出", tags: "#代付" }), true);
  assert.equal(isTransferOrAdvance({ type: "支出", mainCat: "飲食", subCat: "午餐" }), false);

  // Net tx amount
  assert.equal(getNetTxAmount({ type: "支出", amount: 100, fee: 10, discount: 5 }), 105);
  assert.equal(getNetTxAmount({ type: "收入", amount: 100, fee: 10, discount: 0 }), 90);

  // Loan principal vs interest split
  const loan = { total: 10000000, paidAmount: 0, rate: 2.4, months: 360, paidMonths: 0 };
  const pmt = calcSteppedMonthlyPayment(loan);
  assert.ok(pmt > 38000 && pmt < 40000);
  const split = estimateLoanPaymentSplit(loan, pmt);
  // First month interest on 10M @ 2.4% = 20,000
  assert.equal(split.interest, 20000);
  assert.equal(split.principal, pmt - 20000);
});

test("Security helpers: safe math, GAS URL validation, and XSS escaping", () => {
  assert.equal(evaluateSafeMath("50+30*2"), 110);
  assert.equal(evaluateSafeMath("(100+20)/4"), 30);
  assert.ok(Number.isNaN(evaluateSafeMath("alert(1)")));

  assert.equal(isValidGasUrl("https://script.google.com/macros/s/AKfycb123/exec"), true);
  assert.equal(isValidGasUrl("https://script.google.com.evil.com/macros/s/abc/exec"), false);
  assert.equal(isValidGasUrl("http://script.google.com/macros/s/abc/exec"), false);

  const escaped = esc(`<img src="x" onerror='alert(1)'>`);
  assert.equal(escaped.includes("<"), false);
  assert.equal(escaped.includes(">"), false);
  assert.equal(escaped.includes('"'), false);
  assert.equal(escaped.includes("'"), false);
});

test("Same-month future installment & future transfer target leg cause zero opening snapshot drift", () => {
  const asOfDate = "2026-12-15";
  const csv = [
    CSV_HEADERS.join(","),
    toCsvLine(["台新卡", "TWD", "初始金額", "", "", 0, 0, 0, "開帳", "", "2026-01-01", "00:00", "", "", "", ""]),
    toCsvLine(["台新卡", "TWD", "支出", "飲食", "午餐", -1000, 0, 0, "已發生消費", "", "2026-12-10", "12:00", "", "", "", ""]),
    toCsvLine(["台新卡", "TWD", "支出", "購物", "分期", -5000, 0, 0, "同月未來分期", "", "2026-12-25", "12:00", "", "", "", ""]),
    toCsvLine(["國泰銀行", "TWD", "轉出", "", "", -3000, 0, 0, "預約繳卡", "", "2026-12-28", "09:00", "", "", "", ""]),
    toCsvLine(["台新卡", "TWD", "轉入", "", "", 3000, 0, 0, "預約繳卡", "", "2026-12-28", "09:00", "", "", "", ""])
  ].join("\n");

  const parsed = parseMozeCsv(csv, { asOfDate });
  const { merged } = pairMozeTransfers(parsed.records);
  const rec = recomputeBalancesFromRecords(merged, { asOfDate, currenciesByAcc: { "台新卡": "TWD", "國泰銀行": "TWD" } });

  assert.equal(rec.accBalances["台新卡"], -1000);
  assert.equal(rec.futureByAcc["台新卡"], -2000); // -5000 future spend + 3000 future transfer inflow
  assert.equal(rec.futureByAcc["國泰銀行"], -3000);
  assert.equal(Object.prototype.hasOwnProperty.call(rec.initialAnchorsByAcc, "台新卡"), true);
  assert.equal(rec.initialAnchorsByAcc["台新卡"], 0);

  const nonInitial = merged.filter(r => r.type !== "初始金額");
  const preSnap = computePreMonthSnapshots(rec.accBalances, nonInitial, "2026-12", { "台新卡": "TWD", "國泰銀行": "TWD" }, undefined, asOfDate);
  assert.equal(preSnap["台新卡"], 0);
  assert.equal(preSnap["國泰銀行"], 0);
});

test("Account similarity strictly isolates Bank vs Credit Card and prevents cyclic/double existing merge pairs", () => {
  assert.equal(inferAccountCategory("玉山銀行"), "銀行");
  assert.equal(inferAccountCategory("玉山信用卡"), "信用卡");

  const existing = [
    { name: "國泰世華銀行", currency: "TWD", category: "銀行" },
    { name: "玉山銀行", currency: "TWD", category: "銀行" },
    { name: "玉山 Unicard", currency: "TWD", category: "信用卡" },
    { name: "玉山Unicard", currency: "TWD", category: "信用卡" }
  ];
  // Import similarity: must NEVER suggest merging 玉山信用卡 into 玉山銀行
  const imp = suggestSimilarAccountMatches(["玉山信用卡", "國泰世華信用卡", "玉山Unicard卡"], existing, {});
  assert.equal(imp.find(x => x.incomingName === "玉山信用卡").suggestedAction, "create");
  assert.equal(imp.find(x => x.incomingName === "國泰世華信用卡").suggestedAction, "create");
  assert.equal(imp.find(x => x.incomingName === "玉山Unicard卡").suggestedAction, "merge");

  // Existing duplicate advisor: must NEVER pair 銀行 with 信用卡, nor double-use any account
  const pairs = suggestExistingDuplicateAccounts([
    { name: "玉山銀行", currency: "TWD", category: "銀行", values: [50000] },
    { name: "玉山信用卡", currency: "TWD", category: "信用卡", values: [-3000] },
    { name: "玉山 Unicard", currency: "TWD", category: "信用卡", card: { closingDay: 5 }, values: [-1000] },
    { name: "玉山Unicard", currency: "TWD", category: "信用卡", values: [-200] },
    { name: "玉山 Unicard卡", currency: "TWD", category: "信用卡", values: [0] }
  ]);
  assert.equal(pairs.some(p => (p.source.includes("銀行") && p.target.includes("卡")) || (p.target.includes("銀行") && p.source.includes("卡"))), false);
  const seen = new Set();
  for (const p of pairs) {
    assert.equal(seen.has(p.source), false);
    assert.equal(seen.has(p.target), false);
    seen.add(p.source);
    seen.add(p.target);
  }
});

test("Credit card billing handles Feb 28 with closingDay=31, includes proxy 轉出 spend, and ignores future payments", () => {
  const card = { name: "月末卡", currency: "TWD", category: "信用卡", closingDay: 31, dueDay: 15 };
  const txs = [
    { type: "支出", account: "月末卡", currency: "TWD", amount: 3000, date: "2026-02-10" },
    { type: "轉出", account: "月末卡", currency: "TWD", amount: 1500, date: "2026-02-20", name: "代付朋友" },
    // 未來預約繳款（> today 2026-02-28）不可提前抵扣本期應繳！
    { type: "轉帳", account: "台新銀行", toAccount: "月末卡", currency: "TWD", amount: 4500, date: "2026-03-10" }
  ];
  const stOnClose = computeCardStatementStatus(card, txs, new Date(2026, 1, 28));
  assert.equal(stOnClose.lastClose, "2026-02-28");
  assert.equal(stOnClose.prevClose, "2026-01-31");
  assert.equal(stOnClose.billed, 4500);
  assert.equal(stOnClose.paidAfter, 0);
  assert.equal(stOnClose.owe, 4500);
});

test("Transfer pairing preserves incoming toFee, USD cents dedup precision, and rejects malformed CSV dates", () => {
  // 1. Incoming transfer fee must land in toFee, not overwrite outRec.fee
  const { merged, pairedCount } = pairMozeTransfers([
    { type: "轉出", account: "台新銀行", currency: "TWD", amount: 32000, fee: 30, date: "2026-05-01", time: "10:00", _hasExplicitTime: true, name: "換匯" },
    { type: "轉入", account: "美金帳戶", currency: "USD", amount: 1000, fee: 5, date: "2026-05-01", time: "10:00", _hasExplicitTime: true, name: "換匯" }
  ]);
  assert.equal(pairedCount, 1);
  assert.equal(merged[0].fee, 30);
  assert.equal(merged[0].toFee, 5);

  // 2. USD $10.20 vs $10.45 must NOT collide as duplicates
  const dupRes = classifyCsvDuplicates(
    [{ type: "支出", account: "美金卡", currency: "USD", amount: 10.45, date: "2026-05-02", name: "Coffee" }],
    [{ id: "ex1", type: "支出", account: "美金卡", currency: "USD", amount: 10.20, date: "2026-05-02", name: "Coffee" }]
  );
  assert.equal(dupRes.clean.length, 1);
  assert.equal(dupRes.suspectDups.length, 0);

  // 3. Malformed CSV date is rejected cleanly into skippedRows
  const badCsv = [
    CSV_HEADERS.join(","),
    toCsvLine(["現金", "TWD", "支出", "飲食", "午餐", -120, 0, 0, "異常日期", "", "not-a-date", "12:00", "", "", "", ""])
  ].join("\n");
  const parsed = parseMozeCsv(badCsv);
  assert.equal(parsed.records.length, 0);
  assert.equal(parsed.skippedRows.length, 1);
});

test("Simultaneous notification auto-dedup marks extra Bank/MobilePay/LINE drafts within 5 min as duplicates", () => {
  assert.equal(detectDraftChannel("Apple Pay 刷卡 NT$250 星巴克", ""), "行動支付");
  assert.equal(detectDraftChannel("LINE Pay 消費通知 250 元", "LINE Pay"), "行動支付");
  assert.equal(detectDraftChannel("國泰世華 LINE 官方帳號消費通知 NT$250", "LINE"), "LINE通知");
  assert.equal(detectDraftChannel("台新 Richart 刷卡消費 NT$250", "台新銀行"), "銀行App");

  const t0 = Date.UTC(2026, 11, 31, 4, 0, 0); // 12:00:00
  const drafts = [
    // Simultaneous 3-channel burst for the same $250 coffee within 20 seconds
    { id: "d1", amount: 250, rawText: "LINE 官方帳號消費通知 NT$250", sourceApp: "LINE", createdAt: t0 },
    { id: "d2", amount: 250, merchant: "星巴克信義門市", account: "台新玫瑰Giving卡", rawText: "Apple Pay 刷卡 NT$250 星巴克信義門市", sourceApp: "Apple Pay", createdAt: t0 + 8_000 },
    { id: "d3", amount: 250, merchant: "星巴克", rawText: "台新銀行 App 刷卡消費 NT$250 星巴克", sourceApp: "台新銀行", createdAt: t0 + 18_000 },
    // Different amount at the same time -> NOT duplicate
    { id: "d4", amount: 85, merchant: "7-ELEVEN", rawText: "街口支付 85 元", sourceApp: "街口支付", createdAt: t0 + 30_000 },
    // Same amount $250, but 12 minutes later (> 5 min window) -> NOT duplicate
    { id: "d5", amount: 250, merchant: "全家便利商店", rawText: "Apple Pay 刷卡 NT$250 全家", sourceApp: "Apple Pay", createdAt: t0 + 12 * 60_000 }
  ];

  const out = annotateSimultaneousDraftDuplicates(drafts, { windowMinutes: 5 });
  const byId = Object.fromEntries(out.map(d => [d.id, d]));

  // d2 has both merchant + account + longer rawText, so it should win as primary
  assert.equal(byId.d2._autoDup, false);
  assert.equal(byId.d2._dupCount, 2);
  assert.deepEqual(byId.d2._dupIds.sort(), ["d1", "d3"]);

  // d1 and d3 are marked as auto duplicates pointing to d2
  assert.equal(byId.d1._autoDup, true);
  assert.equal(byId.d1._dupOfId, "d2");
  assert.equal(byId.d3._autoDup, true);
  assert.equal(byId.d3._dupOfId, "d2");

  // d4 (different amount) and d5 (>5 min later) are NOT duplicates
  assert.equal(byId.d4._autoDup, false);
  assert.equal(byId.d4._dupCount, 0);
  assert.equal(byId.d5._autoDup, false);
  assert.equal(byId.d5._dupCount, 0);
});


