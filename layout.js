/* layout.js — 電腦版 / 手機版雙介面控制、側邊欄同步、快捷鍵與主畫面精簡 */
(function () {
  var LAYOUT_KEY = "uiLayoutMode";
  var PAGE_META = {
    "tab-ledger": { title: "明細與日曆", sub: "收支明細、每日花費與快捷篩選" },
    "tab-stats": { title: "收支與統計", sub: "支出結構、月度現金流與淨資產走勢" },
    "tab-assets": { title: "資產與投資", sub: "帳戶餘額、薪資分配、卡費補水與貸款專戶" },
    "tab-more": { title: "工具與設定", sub: "匯入匯出、自動化草稿、資料健檢與外觀設定" }
  };

  function $(id) { return document.getElementById(id); }
  function getPref() {
    try {
      var v = localStorage.getItem(LAYOUT_KEY);
      return (v === "desktop" || v === "mobile") ? v : "auto";
    } catch (e) { return "auto"; }
  }
  function setPref(mode) {
    var next = (mode === "desktop" || mode === "mobile") ? mode : "auto";
    try { localStorage.setItem(LAYOUT_KEY, next); } catch (e) {}
    applyDeviceLayout();
  }
  function computeDevice(pref) {
    if (pref === "desktop" || pref === "mobile") return pref;
    return window.innerWidth >= 1024 ? "desktop" : "mobile";
  }

  function syncLedgerSectionTitle() {
    var titleEl = $("txt-ledger-section-title");
    if (!titleEl) return;
    var isDesk = document.documentElement.getAttribute("data-device") === "desktop";
    var txt = titleEl.textContent || "";
    if (isDesk && txt.indexOf("左右滑動編輯 / 刪除") !== -1) {
      titleEl.textContent = txt.replace("左右滑動編輯 / 刪除", "點擊項目或滑過右側按鈕編輯 / 刪除");
    } else if (!isDesk && txt.indexOf("點擊項目或滑過右側按鈕編輯 / 刪除") !== -1) {
      titleEl.textContent = txt.replace("點擊項目或滑過右側按鈕編輯 / 刪除", "左右滑動編輯 / 刪除");
    }
  }

  function syncLayoutControls() {
    var pref = getPref();
    var dev = document.documentElement.getAttribute("data-device") || "mobile";
    var devLabel = dev === "desktop" ? "電腦版" : "手機版";
    var lbl = $("txt-layout-mode-label");
    if (lbl) {
      if (pref === "auto") lbl.textContent = "介面模式：自動偵測（目前" + devLabel + "）";
      else if (pref === "desktop") lbl.textContent = "介面模式：固定電腦版";
      else lbl.textContent = "介面模式：固定手機版";
    }
    document.querySelectorAll("#desk-layout-seg button[data-lmode]").forEach(function (b) {
      b.classList.toggle("is-on", b.getAttribute("data-lmode") === pref);
    });
    syncLedgerSectionTitle();
  }

  function applyDeviceLayout() {
    var pref = getPref();
    var dev = computeDevice(pref);
    document.documentElement.setAttribute("data-layout-pref", pref);
    document.documentElement.setAttribute("data-device", dev);
    syncLayoutControls();
  }

  function updateDesktopHeader(tabId) {
    var meta = PAGE_META[tabId] || PAGE_META["tab-ledger"];
    var t = $("desk-page-title");
    var s = $("desk-page-sub");
    if (t) t.textContent = meta.title;
    if (s) s.textContent = meta.sub;
  }

  window.__getLayoutMode = getPref;
  window.__setLayoutMode = setPref;
  window.__updateDesktopHeader = updateDesktopHeader;

  document.addEventListener("DOMContentLoaded", function () {
    applyDeviceLayout();

    var mq = window.matchMedia("(min-width: 1024px)");
    if (mq.addEventListener) mq.addEventListener("change", applyDeviceLayout);
    else if (mq.addListener) mq.addListener(applyDeviceLayout);
    window.addEventListener("resize", applyDeviceLayout);

    /* 專案預算返回與管理 */
    var page = $("project-page");
    $("btn-project-back")?.addEventListener("click", function () { page?.classList.add("hidden"); });
    $("btn-project-manage")?.addEventListener("click", function () {
      page?.classList.add("hidden");
      $("btn-open-manage")?.click();
    });

    /* 搜尋展開 */
    var wrap = $("tx-search-wrap"), inp = $("inp-tx-search");
    $("btn-toggle-search")?.addEventListener("click", function () {
      if (!wrap) return;
      var willOpen = wrap.classList.contains("hidden");
      wrap.classList.toggle("hidden", !willOpen);
      if (willOpen && inp) inp.focus();
    });
    if (inp) inp.addEventListener("input", function () { if (inp.value && wrap) wrap.classList.remove("hidden"); });

    /* 介面模式切換（側邊欄 + 更多分頁） */
    document.querySelectorAll("#desk-layout-seg button[data-lmode]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var next = btn.getAttribute("data-lmode") || "auto";
        setPref(next);
        if (window.showToast) {
          var names = { auto: "已切換為自動偵測版面", desktop: "已切換為電腦版介面", mobile: "已切換為手機版介面" };
          window.showToast(names[next] || "已更新介面模式");
        }
      });
    });

    $("btn-layout-mode")?.addEventListener("click", function () {
      var order = ["auto", "desktop", "mobile"];
      var cur = getPref();
      var next = order[(order.indexOf(cur) + 1) % order.length];
      setPref(next);
      if (window.showToast) {
        var names = { auto: "介面模式：自動偵測", desktop: "已切換為電腦版工作台介面", mobile: "已切換為手機版單手介面" };
        window.showToast(names[next]);
      }
    });

    /* 電腦版側邊欄快捷按鈕綁定 */
    $("btn-desk-book")?.addEventListener("click", function () {
      $("btn-book-picker")?.click();
    });
    $("btn-desk-quick-add")?.addEventListener("click", function () {
      if (typeof window.__openQuickSheet === "function") {
        window.__openQuickSheet(null, null);
      } else {
        $("qe-center-fan-btn")?.click();
      }
    });
    $("btn-desk-projects")?.addEventListener("click", function () {
      var p = $("project-page");
      if (p) {
        p.classList.remove("hidden");
        if (window.lucide) window.lucide.createIcons();
      } else {
        $("btn-toggle-projects")?.click();
      }
    });
    $("btn-desk-notif")?.addEventListener("click", function () {
      var btn = $("btn-bell") || $("btn-notif");
      if (btn) btn.click();
      else $("notif-page")?.classList.remove("hidden");
    });
    $("btn-desk-health")?.addEventListener("click", function () {
      $("more-open-health")?.click();
    });

    /* 雙向同步：帳本名稱、草稿徽章、通知徽章、明細副標題 */
    function mirrorText(srcId, dstId) {
      var src = $(srcId), dst = $(dstId);
      if (!src || !dst) return;
      var sync = function () { dst.textContent = src.textContent; };
      sync();
      new MutationObserver(sync).observe(src, { childList: true, characterData: true, subtree: true });
    }
    mirrorText("txt-active-book", "desk-sidebar-book-name");

    function mirrorBadge(srcId, dstId) {
      var src = $(srcId), dst = $(dstId);
      if (!src || !dst) return;
      var sync = function () {
        var hidden = src.classList.contains("hidden") || !src.textContent.trim() || src.textContent.trim() === "0";
        dst.textContent = src.textContent;
        dst.classList.toggle("hidden", hidden);
      };
      sync();
      new MutationObserver(sync).observe(src, { attributes: true, attributeFilter: ["class"], childList: true, characterData: true, subtree: true });
    }
    mirrorBadge("more-draft-badge", "desk-draft-badge");

    if ($("notif-badge") && !$("notif-badge").__deskMirrored) {
      $("notif-badge").__deskMirrored = true;
      mirrorBadge("notif-badge", "desk-notif-badge");
    } else {
      var notifWatcher = new MutationObserver(function () {
        if ($("notif-badge") && !$("notif-badge").__deskMirrored) {
          $("notif-badge").__deskMirrored = true;
          mirrorBadge("notif-badge", "desk-notif-badge");
          notifWatcher.disconnect();
        }
      });
      notifWatcher.observe(document.body, { childList: true, subtree: true });
    }

    var ledgerTitle = $("txt-ledger-section-title");
    if (ledgerTitle) {
      new MutationObserver(syncLedgerSectionTitle).observe(ledgerTitle, { childList: true, characterData: true, subtree: true });
    }

    /* 同步頂部工作區標題 */
    document.querySelectorAll("nav .tabbar-item").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var target = btn.getAttribute("data-tab");
        if (target) updateDesktopHeader(target);
      });
    });

    /* 電腦版鍵盤快捷鍵（僅在未聚焦輸入框且未鎖定時生效；彈窗 Esc 由 core.js 統一處理避免雙重關閉） */
    document.addEventListener("keydown", function (e) {
      if ($("lock-screen")) return;
      if (document.documentElement.getAttribute("data-device") !== "desktop") return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      var activeEl = document.activeElement;
      var tag = activeEl ? activeEl.tagName : "";
      var typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (activeEl && activeEl.isContentEditable);

      if (e.key === "Escape") {
        // 若有開啟中的 [role="dialog"]，交由 core.js 統一關閉最上層彈窗，避免連關兩層
        if (document.querySelector('[role="dialog"]:not(.hidden)')) return;
        var projPage = $("project-page");
        if (projPage && !projPage.classList.contains("hidden")) {
          projPage.classList.add("hidden");
          e.preventDefault();
          return;
        }
        var notifPage = $("notif-page");
        if (notifPage && !notifPage.classList.contains("hidden")) {
          notifPage.classList.add("hidden");
          e.preventDefault();
          return;
        }
        return;
      }

      if (typing) return;
      if (document.querySelector('[role="dialog"]:not(.hidden)')) return;
      var appEl = $("app");
      if (!appEl || appEl.classList.contains("hidden")) return;

      var k = e.key.toLowerCase();
      if (k === "n") {
        e.preventDefault();
        $("btn-desk-quick-add")?.click();
      } else if (e.key === "/") {
        e.preventDefault();
        var ledgerBtn = document.querySelector('#desktop-sidebar .tabbar-item[data-tab="tab-ledger"]');
        if ($("tab-ledger")?.classList.contains("hidden") && ledgerBtn) ledgerBtn.click();
        if (wrap) wrap.classList.remove("hidden");
        if (inp) { inp.focus(); inp.select(); }
      } else if (k === "1" || k === "2" || k === "3" || k === "4") {
        var map = { "1": "tab-ledger", "2": "tab-stats", "3": "tab-assets", "4": "tab-more" };
        var tabBtn = document.querySelector('#desktop-sidebar .tabbar-item[data-tab="' + map[k] + '"]');
        if (tabBtn) { e.preventDefault(); tabBtn.click(); }
      } else if (e.key === "[") {
        e.preventDefault();
        $("btn-prev-month")?.click();
      } else if (e.key === "]") {
        e.preventDefault();
        $("btn-next-month")?.click();
      }
    });
  });
})();
