# VALT · 財務與記帳管家（MOZE 風格獨立優化版 v2）

本專案為基於原版 `moze-finance-pwa` 主體架構獨立建置的優化版本，**完全獨立於原專案，不影響原線上系統與原資料庫**，同時維持 **100% 雲端與本機資料格式向下相容**，可從原本的 MOZE App 或原版 `moze-finance-pwa` 無痛轉移、零資料缺失。

---

## 一、無痛轉移指南（Zero-Data-Loss Migration）

### 情境 A：從原版 `moze-finance-pwa`（VALT）無痛切換
1. **雲端資料自動共用**：沿用相同的 Firebase Firestore 集合與文件路徑（`users/{uid}/overview/latest`、`settings/preferences`、`settings/features`、`transactions/*`、`proxies/*`、`drafts/*`、`push/*`、`sharedBooks/*`），登入同一個帳號即可直接讀取既有資料，不會覆寫或破壞舊欄位。
2. **本機資料鍵名相容**：沿用相同的 IndexedDB（`financePhotosV1`、`financeCatIconsV1`、`financeAvatarV1`）與 `localStorage` 設定鍵。
3. **建議轉移步驟**：
   - 先於「**更多 → 匯出我的全部資料（JSON 完整包）**」留存一份備份（v2 版已補齊訂閱、貸款、捷徑規則與所有共同帳本明細）。
   - 開啟「**更多 → 資料完整性健檢與無痛轉移診斷**」掃描 5 項結構健康度（非標準日期、平行陣列錯位、異常 `_book` 欄位、孤兒帳戶、潛在重複明細），一鍵修復歷史遺留問題。

### 情境 B：從原生 MOZE App（CSV 匯出）無痛匯入
1. 從 MOZE App 匯出標準 16 欄位 CSV（支援 UTF-8 BOM 與 Big5 編碼自動偵測）。
2. 進入「**更多 → CSV 匯入 / 匯出備份**」選擇檔案，系統會先顯示**預檢報告**（編碼、日期範圍、轉帳配對組數、異常略過列清單、各帳戶累計餘額）。
3. 匯入時已徹底修正：
   - **民國年與單數月日標準化**（`114/5/1`、`2025/5/1` → `2025-05-01`），避免 Firestore 區間查詢漏抓。
   - **手續費正負號一致性**：同時正確處理 MOZE 原生負手續費與舊版匯出正手續費，不再把費用反加回餘額。
   - **跨幣別轉帳配對**：保留目標幣別與入帳金額（`toAmount`、`toCurrency`），不再把外幣直接以原數字寫入台幣戶。
   - **期初快照防重複計算**：反推「總累計餘額 − 當月淨變動」寫入期初快照，杜絕當月明細被重複計算兩次。
   - **批次寫入優化**：先 `batch.commit()` 成功再批次更新記憶體並單次渲染，大量資料匯入不卡頓。

---

## 二、核心架構優化與修復清單

### 1. 模組化重構（保留原靜態 PWA 零打包架構）
- 抽出 [js/utils.js](js/utils.js)：單一真相來源，統一 HTML 跳脫、四則安全運算、日期標準化、多幣別匯率、平行陣列對齊、MOZE CSV 解析/匯出、貸款本息拆算、本機照片庫與圖示節流。
- 抽出 [js/core.js](js/core.js)：將原 `index.html` 內嵌 3,400+ 行主程式獨立模組化，`index.html` 精簡至 1,770 行。
- 保持與 GitHub Pages 原生靜態部署 100% 相容（`.github/workflows/build-css.yml`、`push-notify.yml` 已同步納入 `./js/**/*.js`）。

### 2. 重大資料遺失與崩潰修復
- **帳戶刪除崩潰修復**：補齊遺漏的 `setLastDeletedAccountSnapshot`，刪除與復原不再拋出 `ReferenceError`。
- **平行陣列錯位防護**：`normalizeOverviewArrays` + `insertMonthAligned` 確保所有帳戶與薪資陣列長度嚴格等於 `months.length`。
- **JSON 備份／還原補全**：匯出與還原（相容 v1/v2）皆完整涵蓋 `subscriptions`、`loans`、`notifyRules`、`personalTransactions`（即使停在共同帳本也全數匯出）與所有 `sharedBooksTransactions`。
- **帳號刪除順序防護**：先檢查登入時間是否在安全驗證視窗內，再依序清除雲端資料並退出共同帳本，避免觸發 `requires-recent-login` 導致資料已清空但帳號殘留。
- **跨帳本非同步競態與 `_book` 修復**：快速切換共同帳本不互相覆寫；從帳戶明細編輯交易正確寫回原屬帳本，不再外洩 `_book` 欄位。
- **左滑刪除復原保留本機照片**：刪除前先暫存照片 Blob，點「復原」時自動回寫至新文件 ID。
- **登出狀態完全隔離**：`features.js` 與 `stage3-addons.js` 完整監聽 `finance:logout`，防止同裝置切換帳號殘留他人資料與重複綁定事件。

### 3. 帳務與多幣別計算精準化
- **多幣別統一換算**：月度收支總覽、日支出、分類圓餅圖、六個月長條圖、共同帳本結算、專案預算、信用卡帳單與卡費補水皆依匯率折算並計入手續費／折扣。
- **統計圖表排除調整項**：與明細頁共用 `isTransferOrAdvance`，餘額調整與 `#代付` 不再汙染統計圖表。
- **餘額調整防重複計算**：更新當月快照改為 `target - monthDelta`，帳面即時餘額精準等於盤點值。
- **貸款本息拆算**：記錄本期還款自動估算利息與實還本金，不再將利息誤計入已還本金。
- **持股多幣別與清空歸零**：支援台股／美股跨幣別換算、美元保留小數兩位、清空持股自動歸零，新月份自動延續持股清單。
- **跨月訂閱提醒與通知中心**：修正月底跨 1 號提醒失效，並將訂閱收款提醒完整呈現於通知中心（消除未讀紅點幽靈數）。

### 4. 安全與體驗強化
- 修復訂閱清單、貸款分段與選項的 Stored XSS（全面改用 `esc()`）。
- 嚴格驗證 GAS URL（`https://script.google.com/macros/...`），防範惡意網域竊取 Firebase `idToken`。
- 修復彈窗背景點擊誤判未儲存表單、App 鎖忘記密碼無法登出陷阱、iOS Safari 缺乏全域 `Notification` 崩潰、PWA `?action=add` 捷徑無反應與 `push/send.mjs` 舊紀錄自動清理。

---

## 三、本地測試與驗證

```bash
# 執行自動化財務運算與 MOZE 無損轉移單元測試
node --test tests/integrity.test.mjs

# 語法檢查
node --check js/utils.js js/core.js quick-entry.js stage3-addons.js features.js sw.js
```
