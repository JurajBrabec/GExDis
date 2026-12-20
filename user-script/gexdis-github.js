// ==UserScript==
// @name         GitHub send to GExDis
// @namespace    Violentmonkey Scripts
// @match        https://github.com/*/releases*
// @include      /^https?:\/\/[^/]+\/editor(?:[?#].*)?$/
// @grant        GM.xmlHttpRequest
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM.registerMenuCommand
// @connect      nas.home
// @connect      http://nas.home:10203
// @version      2026.12.20
// @author       NOiSE
// @description  Send GitHub repository artefacts to GexDis downloader
// @icon         https://www.google.com/s2/favicons?sz=64&domain=github.com
// @run-at       document-idle
// @downloadURL  https://raw.githubusercontent.com/JurajBrabec/GExDis/refs/heads/main/user-script/gexdis-github.js
// @updateURL    https://raw.githubusercontent.com/JurajBrabec/GExDis/refs/heads/main/user-script/gexdis-github.js
// ==/UserScript==

(function () {
  "use strict";

  const DIV_SELECTOR =
    "#repo-content-pjax-container > div > div > div > div.Box-body > div.d-flex.flex-md-row.flex-column > div.d-flex.flex-row.flex-1.tmp-mb-3.wb-break-word > div.flex-1";
  const BUTTON_LABEL = "Download with GExDis";
  const BUTTON_LABEL_REDOWNLOAD = "Re-download with GExDis";
  const BUTTON_BUSY_LABEL = "GExDis working…";

  // Settings live in the userscript manager's storage and are edited from its
  // menu. The API key is sent as the x-rules-token header, never in a URL.
  const DEFAULT_API_BASE = "http://nas.home:10203";
  const API_BASE_STORAGE_KEY = "gexdisApiBase";
  const API_TOKEN_STORAGE_KEY = "gexdisApiToken";
  const EDITOR_TOKEN_STORAGE_KEY = "gexdis.rules.token";

  const POLL_INTERVAL_MS = 2000; // how often to poll the status endpoint
  const MAX_POLL_ATTEMPTS = 60; // safety cap (~2 min at 2s interval)

  let apiBase = DEFAULT_API_BASE;
  let apiToken = "";
  const settingsReady = Promise.all([
    GM.getValue(API_BASE_STORAGE_KEY, ""),
    GM.getValue(API_TOKEN_STORAGE_KEY, ""),
  ])
    .then(([base, token]) => {
      apiBase = normalizeApiBase(base) || DEFAULT_API_BASE;
      apiToken = typeof token === "string" ? token.trim() : "";
    })
    .catch((err) => {
      console.warn("Could not load the saved GExDis settings:", err);
    });

  function normalizeApiBase(value) {
    if (typeof value !== "string") return "";
    return value.trim().replace(/\/+$/, "");
  }

  function isValidApiBase(value) {
    try {
      const url = new URL(value);
      return url.protocol === "http:" || url.protocol === "https:";
    } catch {
      return false;
    }
  }

  function isEditorPath() {
    return /\/editor(?:[?#].*)?$/.test(location.href);
  }

  // The rules editor is served by the same origin as the configured API base.
  function isEditorBridgePage() {
    return isEditorPath() && editorOriginMatches();
  }

  function editorOriginMatches() {
    try {
      return new URL(apiBase).origin === location.origin;
    } catch {
      return false;
    }
  }

  // --- Settings menu ----------------------------------------------------

  function registerMenuCommands() {
    if (typeof GM.registerMenuCommand !== "function") return;
    GM.registerMenuCommand("GExDis: set API base URL", configureApiBase);
    GM.registerMenuCommand("GExDis: set API key", configureApiKey);
  }

  async function configureApiBase() {
    await settingsReady;
    const value = window.prompt(
      "GExDis API base URL (leave empty to reset to the default):",
      apiBase,
    );
    if (value === null) return;

    const normalized = normalizeApiBase(value);
    if (normalized && !isValidApiBase(normalized)) {
      window.alert(
        `"${normalized}" is not a valid HTTP(S) base URL. Nothing was saved.`,
      );
      return;
    }
    apiBase = normalized || DEFAULT_API_BASE;
    try {
      await GM.setValue(API_BASE_STORAGE_KEY, apiBase);
    } catch (err) {
      console.error("Could not save the GExDis API base URL:", err);
      window.alert(`Could not save the API base URL: ${err.message || err}`);
      return;
    }
    await applySettingsChange();
  }

  async function configureApiKey() {
    await settingsReady;
    const value = window.prompt(
      "GExDis API key (leave empty to clear it):",
      apiToken,
    );
    if (value === null) return;

    apiToken = value.trim();
    try {
      await GM.setValue(API_TOKEN_STORAGE_KEY, apiToken);
    } catch (err) {
      console.error("Could not save the GExDis API key:", err);
      window.alert(`Could not save the API key: ${err.message || err}`);
      return;
    }
    await applySettingsChange();
  }

  async function applySettingsChange() {
    if (isEditorBridgePage()) {
      await bridgeEditorToken();
      return;
    }
    if (gexdisButton) await queryVariant();
  }

  // Keeps the rules editor's saved token in sync with the API key configured
  // here, so both sides use the same credential. The editor reads its token
  // when the page loads, so a reload is needed after the value changes.
  async function bridgeEditorToken() {
    if (!apiToken) return; // leave any manually saved editor token untouched
    let stored;
    try {
      stored = localStorage.getItem(EDITOR_TOKEN_STORAGE_KEY);
    } catch {
      return; // storage unavailable; nothing to bridge
    }
    if (stored === apiToken) return;
    try {
      localStorage.setItem(EDITOR_TOKEN_STORAGE_KEY, apiToken);
    } catch (err) {
      console.warn("Could not sync the GExDis API key to the editor:", err);
      return;
    }
    location.reload();
  }

  // --- Backend helpers -------------------------------------------------

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // Wraps GM.xmlHttpRequest in a Promise so we can use async/await.
  // GM.xmlHttpRequest bypasses CORS and mixed-content blocking, which
  // plain fetch() cannot do here (https github.com -> http nas.home).
  async function requestJson(url) {
    await settingsReady;
    return new Promise((resolve, reject) => {
      GM.xmlHttpRequest({
        method: "GET",
        url,
        headers: {
          Accept: "application/json",
          ...(apiToken ? { "x-rules-token": apiToken } : {}),
        },
        onload: (res) => {
          let body;
          try {
            body = JSON.parse(res.responseText);
          } catch (err) {
            if (res.status >= 200 && res.status < 300) {
              reject(new Error(`Invalid JSON from ${url}: ${err.message}`));
              return;
            }
            body = {};
          }
          if (res.status < 200 || res.status >= 300) {
            const error = new Error(
              body.error || `GExDis returned HTTP ${res.status}`,
            );
            error.status = res.status;
            reject(error);
            return;
          }
          resolve(body);
        },
        onerror: () => reject(new Error(`Request failed: ${url}`)),
        ontimeout: () => reject(new Error(`Request timed out: ${url}`)),
      });
    });
  }

  function injectStyles() {
    if (document.querySelector("#gexdis-styles")) return;
    const style = document.createElement("style");
    style.id = "gexdis-styles";
    style.textContent = `
      #gexdis-container { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 6px; }
      #gexdis-status { flex-basis: 100%; color: var(--color-fg-muted, #656d76); font-size: 12px; line-height: 1.4; margin-top: 3px; }
      #gexdis-status[data-tone="error"] { color: var(--color-danger-fg, #cf222e); }
      #gexdis-status[data-tone="success"] { color: var(--color-success-fg, #1a7f37); }
      #gexdis-status[data-tone="warning"] { color: var(--color-attention-fg, #9a6700); }
      #gexdis-container .Button--warning {
        color: var(--color-attention-fg, #9a6700);
        background-color: var(--color-attention-subtle, #fff8c5);
        border-color: var(--color-attention-muted, #d4a72c);
      }
      #gexdis-container .Button--warning:hover:not(:disabled) {
        background-color: var(--color-attention-muted, #d4a72c);
      }
      #gexdis-actions { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 4px; }
      .gexdis-pill {
        --c: var(--color-success-fg, #1a7f37); --cs: var(--color-success-subtle, #dafbe1); --cm: var(--color-success-muted, #4ac26b66);
        display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 12px;
        font: inherit; font-size: 12px; font-weight: 500; line-height: 1; white-space: nowrap; cursor: pointer;
        color: var(--c); background: var(--cs); border: 1px solid var(--cm); border-radius: 14px;
      }
      .gexdis-pill[data-tone="warning"] { --c: var(--color-attention-fg, #9a6700); --cs: var(--color-attention-subtle, #fff8c5); --cm: var(--color-attention-muted, #d4a72c66); }
      .gexdis-pill[data-tone="danger"] { --c: var(--color-danger-fg, #cf222e); --cs: var(--color-danger-subtle, #ffebe9); --cm: var(--color-danger-muted, #ff818266); }
      .gexdis-pill-icon { font-size: 14px; }
      .gexdis-pill-caret { font-size: 10px; transition: transform .15s; }
      .gexdis-pill[aria-expanded="true"] .gexdis-pill-caret { transform: rotate(180deg); }
      #gexdis-details { flex-basis: 100%; border: 1px solid var(--color-border-default, #d0d7de); border-radius: 6px; font-size: 12px; overflow: hidden; }
      #gexdis-details[hidden] { display: none; }
      .gexdis-row { display: flex; align-items: center; gap: 8px; padding: 4px 10px; }
      .gexdis-row + .gexdis-row { border-top: 1px solid var(--color-border-muted, #d8dee4); }
      .gexdis-row strong { font-weight: 500; flex: none; max-width: 55%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .gexdis-row-summary { color: var(--color-fg-muted, #656d76); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .gexdis-row[data-tone="success"] .gexdis-row-icon { color: var(--color-success-fg, #1a7f37); }
      .gexdis-row[data-tone="info"] .gexdis-row-icon { color: var(--color-accent-fg, #0969da); }
      .gexdis-row[data-tone="warning"] .gexdis-row-icon { color: var(--color-attention-fg, #9a6700); }
      .gexdis-row[data-tone="danger"] .gexdis-row-icon { color: var(--color-danger-fg, #cf222e); }
    `;
    document.head.appendChild(style);
  }

  function actionDetails(action) {
    const parts = [];
    if (action.path) parts.push(action.path);
    if (action.rule) parts.push(`Rule: ${action.rule}`);
    if (action.error) parts.push(action.error);
    if (action.alreadyDownloaded && action.downloadedAt) {
      parts.push(`Downloaded ${new Date(action.downloadedAt).toLocaleString()}`);
    }
    if (action.status === "unpacked") parts.push(`${action.unpacked ?? 0} files extracted`);
    if (action.status === "copied") parts.push(`${action.copied ?? 0} items copied`);
    if (action.status === "removed") {
      parts.push(`${action.removed ?? 0} paths removed`);
      if (action.failed) parts.push(`${action.failed} removals failed`);
    }
    return parts.join(" · ") || action.url || JSON.stringify(action);
  }

  function actionLabel(action) {
    switch (action.status) {
      case "failed":
        return { icon: "✕", label: "Failed", tone: "danger", summary: action.error || action.path || "Processing failed" };
      case "downloaded":
        return { icon: "↓", label: "Downloaded", tone: "info", summary: action.path || "file" };
      case "unpacked":
        return { icon: "▣", label: "Unpacked", tone: "info", summary: `${action.unpacked ?? 0} files`, count: action.unpacked ?? 0 };
      case "copied":
        return { icon: "⎘", label: "Copied", tone: "success", summary: `${action.copied ?? 0} items`, count: action.copied ?? 0 };
      case "removed":
        return {
          icon: action.failed ? "⚠" : "⌫",
          label: action.failed ? "Cleanup partial" : "Cleaned",
          tone: "warning",
          summary: `${action.removed ?? 0} removed${action.failed ? ` · ${action.failed} failed` : ""}`,
          count: action.removed ?? 0,
        };
      case "planned":
        // Just the asset name, colored green (new) or yellow (already
        // downloaded); no "Matched"/"Already downloaded" prefix word.
        return {
          icon: action.alreadyDownloaded ? "↺" : "✓",
          label: action.url?.split("/").pop() || "asset",
          tone: action.alreadyDownloaded ? "warning" : "success",
          summary: "",
        };
      default:
        return { icon: "?", label: action.status || "Unknown", tone: "info", summary: action.path || "" };
    }
  }

  // One summary pill; click it to list every action underneath.
  let gexdisDetailsOpen = false;

  function summarizeActions(actions) {
    const count = (status) => actions.filter((a) => a.status === status).length;
    const planned = actions.filter((a) => a.status === "planned");
    const word = (n) => `${n} ${n === 1 ? "asset" : "assets"}`;
    if (planned.length === actions.length) {
      const again = planned.every((a) => a.alreadyDownloaded);
      return {
        icon: again ? "↺" : "✓",
        tone: again ? "warning" : "success",
        label: `${word(planned.length)} ${again ? "already downloaded" : "ready"}`,
      };
    }
    const failed = count("failed");
    const done = count("downloaded") || actions.length;
    return failed
      ? { icon: "⚠", tone: "danger", label: `${failed} failed · ${done} done` }
      : { icon: "✓", tone: "success", label: `${word(done)} done` };
  }

  function insertActionTags(actions = []) {
    const container = document.querySelector("#gexdis-actions");
    const details = document.querySelector("#gexdis-details");
    if (!container || !details) return;

    container.innerHTML = "";
    details.innerHTML = "";
    if (!actions.length) return;

    const { icon, tone, label } = summarizeActions(actions);
    const pill = document.createElement("button");
    pill.type = "button";
    pill.className = "gexdis-pill";
    pill.dataset.tone = tone;
    pill.dataset.viewComponent = "true";
    pill.setAttribute("aria-expanded", String(gexdisDetailsOpen));
    pill.append(
      Object.assign(document.createElement("span"), { textContent: icon, className: "gexdis-pill-icon" }),
      Object.assign(document.createElement("span"), { textContent: label }),
      Object.assign(document.createElement("span"), { textContent: "▾", className: "gexdis-pill-caret" }),
    );
    details.hidden = !gexdisDetailsOpen;
    pill.addEventListener("click", () => {
      gexdisDetailsOpen = !gexdisDetailsOpen;
      details.hidden = !gexdisDetailsOpen;
      pill.setAttribute("aria-expanded", String(gexdisDetailsOpen));
    });
    container.appendChild(pill);

    actions.forEach((action) => {
      const row = document.createElement("div");
      const info = actionLabel(action);
      row.className = "gexdis-row";
      row.dataset.tone = info.tone;
      row.title = actionDetails(action);
      row.append(
        Object.assign(document.createElement("span"), { textContent: info.icon, className: "gexdis-row-icon" }),
        Object.assign(document.createElement("strong"), { textContent: info.label }),
        Object.assign(document.createElement("span"), { textContent: info.summary, className: "gexdis-row-summary" }),
      );
      details.appendChild(row);
    });
  }

  function setStatus(message, tone = "muted") {
    const status = document.querySelector("#gexdis-status");
    if (!status) return;
    status.textContent = message;
    status.dataset.tone = tone;
  }

  // Swaps the button between its primary (new assets, green) and warning
  // (every matched asset already downloaded, yellow) look.
  function setButtonTone(alreadyDownloaded) {
    gexdisAlreadyDownloaded = alreadyDownloaded;
    if (!gexdisButton) return;
    gexdisButton.classList.toggle("Button--primary", !alreadyDownloaded);
    gexdisButton.classList.toggle("Button--warning", alreadyDownloaded);
  }

  function setButtonBusy(busy) {
    if (!gexdisButton) return;
    gexdisButton.disabled = busy;
    const label = gexdisAlreadyDownloaded ? BUTTON_LABEL_REDOWNLOAD : BUTTON_LABEL;
    gexdisButton.textContent = busy ? BUTTON_BUSY_LABEL : label;
  }

  function setButtonDisabled(reason) {
    if (!gexdisButton) return;
    gexdisButton.disabled = true;
    gexdisButton.textContent = "GExDis unavailable";
    gexdisButton.title = reason;
    setStatus(reason, "error");
  }

  function missingApiKeyMessage() {
    return "GExDis API key is not configured. Open the userscript menu and choose “GExDis: set API key”.";
  }

  function displayProgress(progress) {
    if (!progress) return;
    const phaseLabels = {
      queued: "Queued",
      downloading: "Downloading",
      removing: "Removing old files",
      unpacking: "Unpacking",
      copying: "Copying",
      completed: "Completed",
      failed: "Failed",
    };
    const phase = phaseLabels[progress.phase] || progress.phase;
    const position = progress.total
      ? ` · File ${progress.current}/${progress.total}`
      : "";
    const file = progress.file ? ` · ${progress.file}` : "";
    setStatus(`${phase}${position}${file}${progress.message && !file ? ` · ${progress.message}` : ""}`);
  }

  // Whether every matched asset in a dry-run result was already downloaded,
  // and when, from the dry-run response's version-tracking fields
  // (see src/versions.ts). Returns undefined when that isn't the case.
  function allDownloadedInfo(result) {
    const allDownloaded =
      Array.isArray(result.actions) &&
      result.actions.length > 0 &&
      result.actions.every((action) => action.alreadyDownloaded);
    if (result.latestDownloadedTag) {
      if (!result.isLatestDownloaded) return undefined;
      return { downloadedAt: result.latestDownloadedAt };
    }
    if (allDownloaded) {
      return {
        downloadedAt: result.actions.find((action) => action.downloadedAt)?.downloadedAt,
      };
    }
    return undefined;
  }

  async function queryVariant() {
    const targetUrl = location.href;
    const processUrl = `${apiBase}/process?url=${encodeURIComponent(targetUrl)}&dry_run=true`;

    setButtonBusy(true);
    setStatus("Checking release and matching assets…");

    try {
      const result = await requestJson(processUrl);
      if (result.status !== "ready") {
        gexdisDownloads = 0;
        insertActionTags(result.actions || []);
        setButtonDisabled(result.reason || result.error || "No matching assets are available.");
        return;
      }

      gexdisDownloads = result.count ?? result.actions?.length ?? 0;
      const title = (result.actions || []).map((action) => action.url?.split("/").pop()).filter(Boolean).join("\n");
      gexdisButton.title = title;
      const downloaded = allDownloadedInfo(result);
      setButtonTone(downloaded !== undefined);
      setButtonBusy(false);
      insertActionTags(result.actions || []);
      // The summary pill already says "N assets ready / already downloaded".
      setStatus(
        downloaded?.downloadedAt
          ? `Downloaded ${new Date(downloaded.downloadedAt).toLocaleString()}.`
          : "",
        downloaded ? "warning" : "muted",
      );
    } catch (err) {
      console.error("queryVariant failed:", err);
      gexdisDownloads = 0;
      setButtonDisabled(
        err.status === 401
          ? "API key required or invalid. Open the userscript menu and choose “GExDis: set API key”."
          : `Availability check failed: ${err.message || err}`,
      );
    }
  }

  async function onButtonClick() {
    const targetUrl = location.href;
    const processUrl = `${apiBase}/process?url=${encodeURIComponent(targetUrl)}`;

    setButtonBusy(true);
    setStatus("Starting download…");
    insertActionTags();
    let keepDisabled = false;

    try {
      // 1) Start the job
      const start = await requestJson(processUrl);
      console.log("Job started:", start);

      if (start.error) {
        setStatus(`Download could not start: ${start.error}`, "error");
        return;
      }
      if (start.status !== "running" || !start.statusUrl) {
        keepDisabled = true;
        insertActionTags(start.actions || []);
        setButtonDisabled(start.reason || start.error || "The server did not start a download job.");
        return;
      }

      // Poll the status endpoint until the job is done.
      const statusUrl = `${apiBase}${start.statusUrl}`;

      let result = start;
      for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS; attempt++) {
        displayProgress(result.progress);
        await sleep(POLL_INTERVAL_MS);
        result = await requestJson(statusUrl);
        insertActionTags(result.actions);
        displayProgress(result.progress);
        if (result.status !== "running") break;
      }

      if (result.status === "running") {
        console.warn("Job still running after max attempts; stopping status polling.");
        setStatus(`Still ${result.progress?.phase || "running"}; status polling timed out. The server job may continue.`, "error");
        return;
      }

      if (result.status === "completed") {
        const failed = (result.actions || []).filter((action) => action.status === "failed").length;
        // Any file that reached the "downloaded" step is now on record
        // server-side (see src/versions.ts) even if a later copy/unpack step
        // failed, so the button should reflect "already downloaded" right away
        // instead of waiting for a page refresh.
        if ((result.actions || []).some((action) => action.status === "downloaded")) {
          setButtonTone(true);
        }
        setStatus(
          failed
            ? `Processing finished · ${failed} of ${result.actions.length} actions failed.`
            : `Download completed · ${(result.actions || []).length} action${result.actions?.length === 1 ? "" : "s"}.`,
          failed ? "error" : "success",
        );
      } else {
        setStatus(`Download failed: ${result.error || result.progress?.message || "Unknown error"}`, "error");
      }
    } catch (err) {
      console.error("onButtonClick failed:", err);
      setStatus(
        err.status === 401
          ? "API key required or invalid. Open the userscript menu and choose “GExDis: set API key”."
          : `Download status unavailable: ${err.message || err}`,
        "error",
      );
    } finally {
      if (!keepDisabled) setButtonBusy(false);
    }
  }

  function insertButton() {
    const div = document.querySelector(DIV_SELECTOR);

    if (!div) return; // div not rendered (yet)

    // Avoid duplicate buttons after pjax navigations / re-renders
    if (div.querySelector("#gexdis-container")) return;

    injectStyles();

    const span = document.createElement("span");
    span.id = "gexdis-container";

    const anchor = document.createElement("a");
    anchor.classList.add(
      "Button--secondary",
      "Button--small",
      "Button",
      "v-align-text-bottom",
    );
    anchor.dataset.viewComponent = "true";
    anchor.href = `${apiBase}/editor`;
    anchor.target = "_blank";
    anchor.textContent = "⚙️";
    anchor.title = "Open GExDis editor";
    anchor.type = "button";

    const button = document.createElement("button");
    button.addEventListener("click", onButtonClick);
    button.classList.add(
      "Button--primary",
      "Button--small",
      "Button",
      "v-align-text-bottom",
    );
    button.dataset.viewComponent = "true";
    button.textContent = BUTTON_LABEL;
    button.type = "button";

    const actions = document.createElement("span");
    actions.id = "gexdis-actions";

    const details = document.createElement("div");
    details.id = "gexdis-details";
    details.hidden = true;

    const status = document.createElement("span");
    status.id = "gexdis-status";
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");

    span.appendChild(anchor);
    span.appendChild(button);
    span.appendChild(actions);
    span.appendChild(details);
    span.appendChild(status);
    div.appendChild(span);

    gexdisButton = button;
    void (async () => {
      await settingsReady;
      if (!apiToken) {
        gexdisDownloads = 0;
        setButtonDisabled(missingApiKeyMessage());
        return;
      }
      await queryVariant();
    })();
  }

  let gexdisButton = null;
  let gexdisDownloads = 0;
  let gexdisAlreadyDownloaded = false;

  async function main() {
    await settingsReady;
    registerMenuCommands();

    // On the rules editor page the script only bridges the configured API key.
    if (isEditorBridgePage()) {
      await bridgeEditorToken();
      return;
    }

    // Initial insert (page may still be loading, so also wait for DOMContentLoaded)
    insertButton();

    document.addEventListener("DOMContentLoaded", insertButton);

    // GitHub navigates with pjax; re-insert after each navigation
    document.addEventListener("pjax:end", insertButton);

    // Fallback: watch for the nav being re-rendered
    const observer = new MutationObserver(insertButton);
    observer.observe(document.body, { childList: true, subtree: true });
  }

  void main();
})();
