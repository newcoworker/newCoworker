import {
  SITE_ORIGIN,
  api,
  clearSession,
  codeChallengeFor,
  loadLastBusinessId,
  loadSession,
  randomUrlSafe,
  saveLastBusinessId,
  saveSession
} from "./common.js";

const PAGE_TEXT_MAX = 12_000;

const signedOut = document.querySelector("#signed-out");
const chat = document.querySelector("#chat");
const businessSelect = document.querySelector("#business");
const signOutButton = document.querySelector("#sign-out");
const messagesEl = document.querySelector("#messages");
const input = document.querySelector("#input");
const sendButton = document.querySelector("#send");
const chatError = document.querySelector("#chat-error");
const signInError = document.querySelector("#sign-in-error");
const pageTitle = document.querySelector("#page-title");
const pageUrl = document.querySelector("#page-url");
const paused = document.querySelector("#paused");

/** Snapshot from the last click. Null means the next message does not include a page. */
let snapshot = null;
let businesses = [];
let activeBusinessId = null;
let sending = false;
/** Bumped on every thread load and send so a late response cannot paint over a newer one. */
let viewGeneration = 0;

function stillCurrent(generation, businessId) {
  return generation === viewGeneration && businessId === activeBusinessId;
}

function showError(node, error) {
  node.hidden = false;
  node.textContent = error instanceof Error ? error.message : "Something went wrong";
}

function clearError(node) {
  node.hidden = true;
  node.textContent = "";
}

/**
 * Runs in the page, only when the owner opens the panel or clicks
 * Use this page. Returns visible text, title, and URL. No screenshots.
 */
function captureVisiblePage() {
  const cap = 12000;
  const title = (document.title || "").slice(0, 300);
  const url = location.href.slice(0, 2000);
  let text = "";
  try {
    text = document.body ? document.body.innerText : "";
  } catch {
    text = "";
  }
  text = text.replace(/\n{4,}/g, "\n\n\n").trim();
  if (text.length > cap) text = text.slice(0, cap);
  return { title, url, text };
}

function renderPage() {
  if (!snapshot) {
    pageTitle.textContent = "No page attached";
    pageUrl.textContent = "Open the panel or click Use this page to share the tab you are looking at.";
    return;
  }
  pageTitle.textContent = snapshot.title || "Untitled page";
  pageUrl.textContent = snapshot.url;
}

async function captureActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs[0];
  if (!tab?.id) {
    snapshot = null;
    renderPage();
    return;
  }
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: captureVisiblePage
    });
    const raw = result?.result;
    let pageUrl = null;
    try {
      pageUrl = new URL(String(raw?.url ?? ""));
    } catch {
      pageUrl = null;
    }
    const httpPage = pageUrl && (pageUrl.protocol === "http:" || pageUrl.protocol === "https:") && !pageUrl.username && !pageUrl.password;
    if (!raw || !httpPage) {
      snapshot = null;
    } else {
      snapshot = {
        title: String(raw.title || "").slice(0, 300),
        url: String(raw.url).slice(0, 2000),
        text: String(raw.text || "").slice(0, PAGE_TEXT_MAX)
      };
    }
  } catch {
    snapshot = null;
    pageTitle.textContent = "This page can't be read";
    pageUrl.textContent = "Click the New Coworker toolbar icon while this tab is active, then try Use this page."; // pragma: allowlist secret
    return;
  }
  renderPage();
}

function renderMessages(messages) {
  messagesEl.replaceChildren();
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    const bubble = document.createElement("div");
    bubble.className = `bubble ${message.role}`;
    bubble.textContent = message.content;
    messagesEl.append(bubble);
  }
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

async function loadThread(options = {}) {
  const businessId = activeBusinessId;
  const generation = ++viewGeneration;
  if (!options.keepError) clearError(chatError);
  const view = await api(`/api/extension/chat?businessId=${encodeURIComponent(businessId)}`);
  if (!stillCurrent(generation, businessId)) return;
  paused.hidden = !view.isPaused;
  renderMessages(view.messages ?? []);
  if (view.pendingJob?.id) {
    void watchJob(view.pendingJob.id, businessId, generation);
  }
}

async function watchJob(jobId, businessId, generation) {
  for (let attempt = 0; attempt < 90; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    if (!stillCurrent(generation, businessId)) return;
    const job = await api(`/api/extension/jobs/${jobId}`);
    if (!stillCurrent(generation, businessId)) return;
    if (job.status === "done") {
      await loadThread();
      return;
    }
    if (job.status === "error") {
      const jobError = new Error(job.errorDetail || "Your coworker could not finish that.");
      if (businessId === activeBusinessId) showError(chatError, jobError);
      try {
        await loadThread({ keepError: true });
      } catch {
        // The job error is already visible. A failed reload must not hide it.
      }
      if (businessId === activeBusinessId) showError(chatError, jobError);
      return;
    }
  }
  if (stillCurrent(generation, businessId)) {
    showError(chatError, new Error("Your coworker is still working. Open the panel again in a moment."));
  }
}

async function chooseBusiness(businessId) {
  activeBusinessId = businessId;
  const session = await loadSession();
  if (session?.userId) await saveLastBusinessId(session.userId, businessId);
  businessSelect.value = businessId;
  await loadThread();
}

async function showChat() {
  signedOut.hidden = true;
  chat.hidden = false;
  signOutButton.hidden = false;
  const session = await loadSession();
  const data = await api("/api/extension/businesses");
  businesses = data.businesses ?? [];
  businessSelect.replaceChildren();
  if (businesses.length === 0) {
    businessSelect.hidden = true;
    showError(chatError, new Error("This account cannot chat for any business yet."));
    return;
  }
  businessSelect.hidden = businesses.length < 2;
  for (const business of businesses) {
    const option = document.createElement("option");
    option.value = business.id;
    option.textContent = business.name;
    businessSelect.append(option);
  }
  const last = session?.userId ? await loadLastBusinessId(session.userId) : null;
  const chosen = businesses.find((business) => business.id === last) ?? businesses[0];
  await chooseBusiness(chosen.id);
}

async function signIn() {
  clearError(signInError);
  const redirectUri = chrome.identity.getRedirectURL();
  const state = randomUrlSafe(16);
  const verifier = randomUrlSafe(32);
  const challenge = await codeChallengeFor(verifier);
  const start = new URL("/api/extension/auth/start", SITE_ORIGIN);
  start.searchParams.set("redirect_uri", redirectUri);
  start.searchParams.set("state", state);
  start.searchParams.set("code_challenge", challenge);
  const returned = await chrome.identity.launchWebAuthFlow({ url: start.toString(), interactive: true });
  if (!returned) throw new Error("Sign-in was cancelled.");
  const params = new URL(returned).searchParams;
  if (params.get("state") !== state) throw new Error("Sign-in did not match this window. Try again.");
  const code = params.get("code");
  if (!code) throw new Error("Sign-in did not return a code.");
  const response = await fetch(`${SITE_ORIGIN}/api/extension/auth/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri
    })
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.ok) {
    throw new Error(body?.error?.message || "Sign-in failed.");
  }
  await saveSession({
    accessToken: body.data.accessToken,
    refreshToken: body.data.refreshToken,
    accessExpiresAt: Date.now() + body.data.expiresIn * 1000,
    userId: body.data.user.id,
    email: body.data.user.email
  });
}

document.querySelector("#sign-in").addEventListener("click", () => {
  signIn()
    .then(() => showChat())
    .catch((error) => showError(signInError, error));
});

signOutButton.addEventListener("click", () => {
  clearSession()
    .then(() => {
      chat.hidden = true;
      signOutButton.hidden = true;
      businessSelect.hidden = true;
      signedOut.hidden = false;
    })
    .catch((error) => showError(chatError, error));
});

businessSelect.addEventListener("change", () => {
  chooseBusiness(businessSelect.value).catch((error) => showError(chatError, error));
});

document.querySelector("#use-page").addEventListener("click", () => {
  captureActiveTab().catch((error) => showError(chatError, error));
});

document.querySelector("#dismiss-page").addEventListener("click", () => {
  snapshot = null;
  renderPage();
});

document.querySelector("#composer").addEventListener("submit", (event) => {
  event.preventDefault();
  const message = input.value.trim();
  if (!message || !activeBusinessId || sending) return;
  sending = true;
  sendButton.disabled = true;
  clearError(chatError);
  const sentSnapshot = snapshot;
  const businessId = activeBusinessId;
  const generation = ++viewGeneration;
  const pageContext = sentSnapshot
    ? { url: sentSnapshot.url, title: sentSnapshot.title, text: sentSnapshot.text }
    : null;
  api("/api/extension/chat", {
    method: "POST",
    body: JSON.stringify({
      businessId,
      message,
      ...(pageContext ? { pageContext } : {})
    })
  })
    .then(async (data) => {
      if (stillCurrent(generation, businessId) || input.value.trim() === message) {
        input.value = "";
      }
      if (snapshot === sentSnapshot) {
        snapshot = null;
        renderPage();
      }
      if (!stillCurrent(generation, businessId)) return;
      renderMessages(data.messages ?? []);
      if (data.jobId && data.mode !== "inline") await watchJob(data.jobId, businessId, generation);
    })
    .catch(async (error) => {
      if (businessId !== activeBusinessId) return;
      showError(chatError, error);
      try {
        await loadThread({ keepError: true });
      } catch {
        // The send error is already visible. A failed reload must not hide it.
      }
      if (businessId === activeBusinessId) showError(chatError, error);
    })
    .finally(() => {
      sending = false;
      sendButton.disabled = false;
    });
});

input.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    document.querySelector("#composer").requestSubmit();
  }
});

loadSession()
  .then(async (session) => {
    await captureActiveTab();
    if (!session) {
      signedOut.hidden = false;
      return;
    }
    await showChat();
  })
  .catch((error) => {
    signedOut.hidden = false;
    showError(signInError, error);
  });
