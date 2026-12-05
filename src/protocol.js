// SPDX-FileCopyrightText: The pasejo Authors
// SPDX-License-Identifier: 0BSD

// Loaded as a classic script (Firefox event page) or via
// `importScripts` (Chromium service worker), so this file installs its
// exports on `globalThis` rather than using ES module syntax.
(function installPasejoProtocol(scope) {
  // Cross-browser binding for the WebExtensions API. Firefox exposes
  // `browser`; Chromium-family browsers only expose `chrome`. The shapes
  // we use (runtime ports, tabs.query, scripting, i18n.getMessage)
  // are identical across both, so we pick whichever global is defined.
  const api = scope.browser ?? scope.chrome;

  // Localized-string lookup. Wraps `i18n.getMessage` so every surface
  // (popup, background) resolves user-facing text the same way and the
  // browser picks the locale from `_locales/`, falling back to English.
  // Returns "" when the i18n API is unavailable so a caller never renders
  // `undefined`; substitutions are stringified to match the API contract.
  function t(key, ...subs) {
    const args = subs.length > 0 ? subs.map(String) : undefined;
    return api?.i18n?.getMessage(key, args) ?? "";
  }

  // Replaces the static text carried in `data-i18n*` attributes with the
  // localized copy. WebExtensions only substitute `__MSG_*__` tokens in
  // the manifest and CSS, never in HTML, so every extension page
  // localizes its chrome on load.
  function localize(root) {
    for (const el of root.querySelectorAll("[data-i18n]")) {
      el.textContent = t(el.dataset.i18n);
    }
    for (const el of root.querySelectorAll("[data-i18n-title]")) {
      el.title = t(el.dataset.i18nTitle);
    }
    for (const el of root.querySelectorAll("[data-i18n-aria-label]")) {
      el.setAttribute("aria-label", t(el.dataset.i18nAriaLabel));
    }
  }

  // Storage key holding the per-host remembered store. Value shape:
  //   { [hostname]: { store: string, lastUsedAt: number } }
  const HOST_STORE_KEY = "pasejo:host-stores";

  // Validate a stored host->store map, dropping any malformed entries.
  function coerceHostStoreMap(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return {};
    }
    const out = {};
    for (const [hostname, entry] of Object.entries(raw)) {
      if (!entry || typeof entry !== "object") {
        continue;
      }
      const store = entry.store;
      const lastUsedAt = entry.lastUsedAt;
      if (typeof store !== "string" || typeof lastUsedAt !== "number") {
        continue;
      }
      out[hostname] = { store, lastUsedAt };
    }
    return out;
  }

  // The store the user last chose for `hostname`, or null. Read-only and
  // failure-tolerant: any storage error yields null (no remembered choice).
  async function recallStoreForHost(api, hostname) {
    if (!hostname || !api?.storage?.local) {
      return null;
    }
    try {
      const result = await api.storage.local.get(HOST_STORE_KEY);
      const map = coerceHostStoreMap(result[HOST_STORE_KEY]);
      return map[hostname]?.store ?? null;
    } catch (_) {
      return null;
    }
  }

  scope.PASEJO = Object.freeze({
    // Native-messaging host registered by `pasejo browser install-manifest`.
    // Must match `HOST_NAME` in the pasejo install-manifest module.
    NATIVE_HOST: "wtf.metio.pasejo",

    // The newest `protocol_version` the extension speaks. Mirrors
    // `PROTOCOL_VERSION` in src/browser/protocol.rs. Version 2 introduced
    // the two-step release: a `query` answers with metadata only and a
    // `reveal` releases one credential for one domain. Version 3 adds the
    // `policy_forbidden` error, whose `policy` object names the
    // organization policy that refused the request. Version 4 names the
    // page of a `query` or `reveal` by its origin instead of its host, so
    // the host can refuse a credential stored for https on a page served
    // over http.
    PROTOCOL_VERSION: 4,

    // Every `protocol_version` the extension operates against; it refuses
    // any other host. Version 3 only adds an error kind, so a host of
    // version 2 is still understood in full; a host older than version 4
    // is sent the page's host instead of its origin.
    SUPPORTED_PROTOCOL_VERSIONS: Object.freeze([2, 3, 4]),

    // Storage key + helpers for the per-host remembered store (defined
    // above).
    HOST_STORE_KEY,
    coerceHostStoreMap,
    recallStoreForHost,

    // Request actions accepted by `pasejo browser host`.
    ACTION: Object.freeze({
      Query: "query",
      ListStores: "list_stores",
      Reveal: "reveal",
      // Offered only by hosts whose `list_stores` reply lists the
      // `passkeys` feature; an older host answers them with
      // `decode_error`.
      PasskeyQuery: "passkey_query",
      PasskeyGet: "passkey_get",
      PasskeyCreate: "passkey_create",
    }),

    // Error kinds the host can return. Mirrors `ErrorKind` in
    // src/browser/protocol.rs.
    ERROR_KIND: Object.freeze({
      UnknownStore: "unknown_store",
      UnknownAction: "unknown_action",
      DecodeError: "decode_error",
      IdentityLocked: "identity_locked",
      HookFailed: "hook_failed",
      StoreUnreachable: "store_unreachable",
      NoStoreConfigured: "no_store_configured",
      ResponseTooLarge: "response_too_large",
      NotMatched: "not_matched",
      PolicyForbidden: "policy_forbidden",
      ReleaseLogFailed: "release_log_failed",
      OriginMismatch: "origin_mismatch",
      AlgorithmUnsupported: "algorithm_unsupported",
      CredentialExcluded: "credential_excluded",
      PasskeyExists: "passkey_exists",
      PasskeysRefused: "passkeys_refused",
    }),

    // `_locales` message id per host error kind. Anything outside this
    // map falls back to a generic message plus the host-supplied `hint`.
    // The text itself lives in `_locales/<lang>/messages.json`; the popup
    // resolves a kind to its localized copy via `t(ERROR_MESSAGE_IDS[kind])`.
    ERROR_MESSAGE_IDS: Object.freeze({
      unknown_store: "errorUnknownStore",
      no_store_configured: "errorNoStoreConfigured",
      identity_locked: "errorIdentityLocked",
      hook_failed: "errorHookFailed",
      store_unreachable: "errorStoreUnreachable",
      decode_error: "errorDecodeError",
      response_too_large: "errorResponseTooLarge",
      not_matched: "errorNotMatched",
      // The popup words a `policy_forbidden` reply from its `policy`
      // object; this generic copy covers a reply without a usable one.
      policy_forbidden: "errorPolicyGeneric",
      release_log_failed: "errorReleaseLogFailed",
      // Answered to the passkey actions only.
      origin_mismatch: "errorPasskeyOriginMismatch",
      algorithm_unsupported: "errorPasskeyAlgorithmUnsupported",
      credential_excluded: "errorPasskeyCredentialExcluded",
      passkey_exists: "errorPasskeyExists",
      passkeys_refused: "errorPasskeysRefused",
    }),

    // Localized-string lookup (see `t` above), exposed so the popup and
    // background resolve user-facing text through one seam.
    t,
    localize,

    api,
  });
})(globalThis);
