// SPDX-FileCopyrightText: The pasejo Authors
// SPDX-License-Identifier: 0BSD

// Turns passkeys on and off. On means the user granted the optional host
// permissions for every secure website, which the WebAuthn scripts need
// to run before a page's own scripts; the background registers the
// scripts while the grant holds (see `syncPasskeyScripts`). The browser
// keeps the grant, so there is no setting of our own.

const { api, t, localize } = globalThis.PASEJO;
const { PASSKEY_ORIGINS, supportsPasskeys } = globalThis.PASEJO_PASSKEYS;

const checkbox = document.getElementById("passkeys");
const status = document.getElementById("status");
const permission = Object.freeze({ origins: [...PASSKEY_ORIGINS] });

function setStatus(text, kind) {
  status.textContent = text;
  status.classList.toggle("error", kind === "error");
}

// Whether the host the browser starts serves passkeys. A host that
// cannot be reached counts as one that does not.
async function hostSupportsPasskeys() {
  try {
    const reply = await api.runtime.sendMessage({ type: "list_stores" });
    return reply?.ok === true && supportsPasskeys(reply.response);
  } catch (_) {
    return false;
  }
}

// `permissions.request` runs in the change event's own task, before any
// await, because Firefox grants it only while handling the user's input.
checkbox.addEventListener("change", () => {
  const wanted = checkbox.checked;
  const change = wanted
    ? api.permissions.request(permission)
    : api.permissions.remove(permission);
  change
    .then((done) => {
      checkbox.checked = done ? wanted : !wanted;
    })
    .catch((err) => {
      checkbox.checked = !wanted;
      setStatus(t("optionsPasskeysFailed", err.message), "error");
    });
});

async function main() {
  const [granted, supported] = await Promise.all([
    api.permissions.contains(permission),
    hostSupportsPasskeys(),
  ]);
  checkbox.checked = granted;
  if (!supported) {
    // Turning passkeys off stays possible; turning them on would only add
    // a script whose every request falls through to the browser.
    checkbox.disabled = !granted;
    setStatus(t("optionsPasskeysUnsupported"));
  }
}

localize(document);
main();
