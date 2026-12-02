// SPDX-FileCopyrightText: The pasejo Authors
// SPDX-License-Identifier: 0BSD

// The window in which the user answers a website's passkey request. The
// background opens it with the request's id in the URL fragment and holds
// everything else: the request, the client data and the host's answers.
// Picking a passkey or a store sends one message back; the background
// answers the page and closes this window. Closing it by hand rejects the
// request, and "Use another authenticator" passes it to the browser.

const { ERROR_MESSAGE_IDS, api, t, localize } = globalThis.PASEJO;

const elements = {
  origin: document.getElementById("origin"),
  heading: document.getElementById("heading"),
  account: document.getElementById("account"),
  warning: document.getElementById("warning"),
  passkeys: document.getElementById("passkeys"),
  create: document.getElementById("create"),
  store: document.getElementById("store"),
  name: document.getElementById("name"),
  save: document.getElementById("save"),
  status: document.getElementById("status"),
  fallback: document.getElementById("fallback"),
  cancel: document.getElementById("cancel"),
};

// A passkey whose login asks to be confirmed signs only after a second
// click on a button that stays inactive this long, so a double click on
// the row cannot confirm.
const CONFIRM_ARM_DELAY_MS = 500;

const state = {
  id: location.hash.slice(1),
  busy: false,
};

function setStatus(text, kind) {
  elements.status.textContent = text;
  elements.status.classList.toggle("error", kind === "error");
  elements.status.classList.toggle("waiting", kind === "waiting");
  elements.status.setAttribute("role", kind === "error" ? "alert" : "status");
  elements.status.setAttribute(
    "aria-live",
    kind === "error" ? "assertive" : "polite",
  );
}

async function send(message) {
  const reply = await api.runtime.sendMessage({ ...message, id: state.id });
  if (!reply?.ok) {
    throw new Error(reply?.error ?? "background error");
  }
  return reply;
}

function hostErrorCopy(response) {
  const messageId = ERROR_MESSAGE_IDS[response.error];
  const copy = messageId
    ? t(messageId)
    : t("statusHostReturnedError", String(response.error));
  return response.hint ? `${copy}${t("hostErrorHintSuffix", response.hint)}` : copy;
}

function setBusy(busy) {
  state.busy = busy;
  for (const control of [elements.save, elements.fallback, elements.cancel]) {
    control.disabled = busy;
  }
  elements.passkeys.setAttribute("aria-busy", String(busy));
}

// Sends one decision to the background. When it settles the request, the
// background closes this window and the controls stay disabled until
// then; a host error is shown and the user may decide again.
async function decide(message) {
  if (state.busy) {
    return;
  }
  setBusy(true);
  setStatus(t("passkeyWaiting"), "waiting");
  try {
    const reply = await send(message);
    if (reply.done) {
      return;
    }
    setStatus(hostErrorCopy(reply.response), "error");
  } catch (err) {
    setStatus(t("statusHostUnreachable", err.message), "error");
  }
  setBusy(false);
}

function choose(passkey) {
  return decide({
    type: "passkey_choose",
    store: passkey.store,
    name: passkey.name,
  });
}

// Shows the confirmation on the row; its button signs once armed.
function askToConfirm(passkey, row, rpId) {
  if (row.querySelector(".confirm")) {
    return;
  }
  const box = document.createElement("div");
  box.className = "confirm";
  const text = document.createElement("span");
  text.className = "confirm-text";
  text.textContent = t("passkeyConfirmPrompt", passkey.name, rpId);
  const confirm = document.createElement("button");
  confirm.type = "button";
  confirm.textContent = t("passkeyConfirmButton");
  confirm.setAttribute("aria-disabled", "true");
  setTimeout(() => confirm.removeAttribute("aria-disabled"), CONFIRM_ARM_DELAY_MS);
  confirm.addEventListener("click", (event) => {
    event.stopPropagation();
    if (!confirm.hasAttribute("aria-disabled")) {
      choose(passkey);
    }
  });
  const dismiss = document.createElement("button");
  dismiss.type = "button";
  dismiss.textContent = t("cancelButton");
  dismiss.addEventListener("click", (event) => {
    event.stopPropagation();
    box.remove();
  });
  box.append(text, confirm, dismiss);
  row.append(box);
}

function renderPasskey(passkey, rpId) {
  const row = document.createElement("li");
  row.tabIndex = 0;
  row.setAttribute(
    "aria-label",
    t("passkeyRowAriaLabel", passkey.user_name || passkey.name),
  );
  const primary = document.createElement("div");
  primary.className = "row-primary";
  const user = document.createElement("span");
  user.className = "name";
  user.textContent = passkey.user_name || passkey.name;
  primary.append(user);
  const secondary = document.createElement("div");
  secondary.className = "row-secondary";
  const name = document.createElement("span");
  name.textContent = passkey.name;
  const store = document.createElement("span");
  store.textContent = t("storeInlineLabel", passkey.store);
  secondary.append(name, store);
  row.append(primary, secondary);
  const pick = () => {
    if (passkey.confirm) {
      askToConfirm(passkey, row, rpId);
    } else {
      choose(passkey);
    }
  };
  row.addEventListener("click", pick);
  row.addEventListener("keydown", (event) => {
    if (event.target === row && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      pick();
    }
  });
  return row;
}

function renderSignIn(pending) {
  elements.heading.textContent = t("passkeySignInHeading", pending.rpId);
  if (pending.passkeys.length === 0) {
    elements.warning.textContent = t(
      "warningPasskeyLookalike",
      pending.rpId,
      pending.lookalikes.join(", "),
    );
    elements.warning.hidden = false;
    setStatus(t("passkeyNoneFound", pending.rpId));
    return;
  }
  elements.passkeys.replaceChildren(
    ...pending.passkeys.map((passkey) => renderPasskey(passkey, pending.rpId)),
  );
  elements.passkeys.hidden = false;
  setStatus(t("passkeyPick"));
}

function renderCreate(pending) {
  elements.heading.textContent = t(
    "passkeyCreateHeading",
    pending.rpName || pending.rpId,
  );
  const user = pending.userName || pending.userDisplayName;
  if (user) {
    elements.account.textContent = t("passkeyAccount", user);
    elements.account.hidden = false;
  }
  elements.store.replaceChildren(
    ...pending.stores.map((store) => {
      const option = document.createElement("option");
      option.value = store;
      option.textContent = store;
      return option;
    }),
  );
  elements.name.value = pending.rpId;
  elements.create.hidden = false;
  setStatus(t("passkeyCreateHint"));
}

elements.create.addEventListener("submit", (event) => {
  event.preventDefault();
  const name = elements.name.value.trim();
  if (name === "") {
    setStatus(t("passkeyNameMissing"), "error");
    return;
  }
  decide({ type: "passkey_save", store: elements.store.value, name });
});

// Dismissing never waits for the host. Should the background no longer
// know the request, the window closes itself.
async function dismiss(fallback) {
  setBusy(true);
  try {
    await send({ type: "passkey_dismiss", fallback });
  } catch (_) {
    window.close();
  }
}

elements.fallback.addEventListener("click", () => dismiss(true));
elements.cancel.addEventListener("click", () => dismiss(false));

async function main() {
  let pending;
  try {
    ({ pending } = await send({ type: "passkey_pending" }));
  } catch (_) {
    setStatus(t("passkeyRequestGone"), "error");
    elements.fallback.disabled = true;
    return;
  }
  elements.origin.textContent = pending.origin;
  if (pending.kind === "get") {
    renderSignIn(pending);
  } else {
    renderCreate(pending);
  }
}

localize(document);
main();
