import test from "node:test";
import assert from "node:assert/strict";
import {
  esc, isValidGasUrl, evaluateSafeMath, normalizeIsoDate, getDayDiffLocal,
  isNearMonthDay, toTwd, convertCurrency, isTransferOrAdvance, getNetTxAmount,
  normalizeOverviewArrays, insertMonthAligned, parseMozeCsv, pairMozeTransfers,
  buildMozeCsvString, computePreMonthSnapshots, estimateLoanPaymentSplit,
  calcSteppedMonthlyPayment, CSV_HEADERS, toCsvLine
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
      toCurrency: "JPY", amount: 21000, toAmount: 100000, fee: 30, discount: 0,
      mainCat: "其他", subCat: "轉帳/調整", name: "換日幣", merchant: "", date: "2026-12-06",
      time: "10:15", project: "", note: "線上結匯", tags: "", counterparty: ""
    },
    {
      type: "轉帳", account: "常用銀行帳戶", toAccount: "現金", currency: "TWD",
      amount: 3000, fee: 5, discount: 0, mainCat: "其他", subCat: "轉帳/調整",
      name: "ATM 提款", merchant: "", date: "2026-12-07", time: "11:00",
      project: "", note: "", tags: "", counterparty: ""
    }
  ];

  const csvStr = buildMozeCsvString(originalTx);
  const parsed = parseMozeCsv(csvStr);
  assert.equal(parsed.error, null);
  assert.equal(parsed.records.length, 5); // 1 expense + 2 paired transfers (4 rows)
  const { merged, pairedCount } = pairMozeTransfers(parsed.records);
  assert.equal(pairedCount, 2);
  assert.equal(merged.length, 3);

  const cross = merged.find((r) => r.name === "換日幣");
  assert.equal(cross.type, "轉帳");
  assert.equal(cross.account, "常用銀行帳戶");
  assert.equal(cross.toAccount, "日幣帳戶");
  assert.equal(cross.amount, 21000);
  assert.equal(cross.currency, "TWD");
  assert.equal(cross.toAmount, 100000);
  assert.equal(cross.toCurrency, "JPY");
  assert.equal(cross.fee, 30);

  // 驗證餘額精確度：
  // 常用銀行帳戶: -(350+15-20) - (21000+30) - (3000+5) = -345 - 21030 - 3005 = -24380
  assert.equal(parsed.accBalances["常用銀行帳戶"], -24380);
  assert.equal(parsed.accBalances["日幣帳戶"], 100000);
  assert.equal(parsed.accBalances["現金"], 3000);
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
