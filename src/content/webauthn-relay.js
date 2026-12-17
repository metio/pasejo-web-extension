// SPDX-FileCopyrightText: The pasejo Authors
// SPDX-License-Identifier: 0BSD

// Runs in the extension's isolated world beside webauthn-page.js and
// carries its requests to the background, one port per request, because
// the page's world cannot reach the extension. The background reads the
// page's origin from the port's browser-attested sender; nothing this
// script forwards can change it.
(() => {
  const api = globalThis.browser ?? globalThis.chrome;
  const REQUEST = "pasejo:webauthn-request";
  const REPLY = "pasejo:webauthn-reply";
  const ABORT = "pasejo:webauthn-abort";
  const PORT_NAME = "pasejo_passkey";

  // Chromium ends an idle service worker after 30 seconds, and a message
  // on an open port resets that timer. The user may take longer than that
  // to pick a passkey.
  const KEEPALIVE_MS = 20_000;

  const ports = new Map();

  // The page waits for a reply with no timeout of its own, so every
  // request gets one. A decline hands the request to the browser's own
  // authenticator.
  function relay(id, kind, options) {
    try {
      connect(id, kind, options);
    } catch (_) {
      // The extension context is gone (the extension was updated,
      // reloaded or disabled while this tab stayed open) or the port
      // broke before the request went out.
      window.postMessage({ type: REPLY, id, reply: { decline: true } }, "/");
      abort(id);
    }
  }

  function connect(id, kind, options) {
    // A JSON copy leaves only plain data of this world: Firefox hands
    // the page's objects to content scripts behind wrappers that a
    // port's structured clone may refuse.
    const request = { type: "request", kind, options: JSON.parse(JSON.stringify(options)) };
    const port = api.runtime.connect({ name: PORT_NAME });
    const keepalive = setInterval(() => {
      port.postMessage({ type: "keepalive" });
    }, KEEPALIVE_MS);
    // Runs once: the relay disconnects after the first reply, and a port
    // reports only the other side's disconnect.
    const answer = (reply) => {
      clearInterval(keepalive);
      ports.delete(id);
      window.postMessage({ type: REPLY, id, reply }, "/");
    };
    ports.set(id, { port, keepalive });
    port.onMessage.addListener((reply) => {
      answer(reply);
      port.disconnect();
    });
    // The background went away without answering.
    port.onDisconnect.addListener(() => answer({ error: "NotAllowedError" }));
    port.postMessage(request);
  }

  function abort(id) {
    const open = ports.get(id);
    if (open) {
      ports.delete(id);
      clearInterval(open.keepalive);
      open.port.disconnect();
    }
  }

  window.addEventListener("message", (event) => {
    const data = event.data;
    if (event.source !== window || typeof data?.id !== "string") {
      return;
    }
    if (data.type === REQUEST && !ports.has(data.id)) {
      relay(data.id, String(data.kind), data.options ?? null);
    } else if (data.type === ABORT) {
      abort(data.id);
    }
  });
})();
