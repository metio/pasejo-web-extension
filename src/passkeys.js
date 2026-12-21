// SPDX-FileCopyrightText: The pasejo Authors
// SPDX-License-Identifier: 0BSD

// The WebAuthn client half of pasejo's passkeys: which requests the
// extension answers, the client data it builds, and the names the
// background, the passkey window and the options page share. Loaded as a
// classic script after protocol.js, so it installs its exports on
// `globalThis.PASEJO_PASSKEYS`.
//
// Every check here runs in the extension, never in the page: the page
// script only relays (see content/webauthn-page.js). The host repeats the
// origin and RP ID check with the public suffix list, which this file
// does not carry, so a request this file lets through can still be
// refused there with `origin_mismatch`.
(function installPasejoPasskeys(scope) {
  // The COSE algorithms pasejo creates passkeys for. Every host with
  // passkeys creates ES256; hosts that list `ML_DSA_FEATURE` also create
  // ML-DSA-87 and ML-DSA-65 and pick the relying party's first choice.
  const ES256 = -7;
  const ML_DSA_65 = -49;
  const ML_DSA_87 = -50;
  const KNOWN_ALGORITHMS = Object.freeze([ML_DSA_87, ML_DSA_65, ES256]);

  // The entry of `list_stores`' `features` that announces the
  // `passkey_query`, `passkey_get` and `passkey_create` actions.
  const PASSKEY_FEATURE = "passkeys";

  // The entry of `list_stores`' `features` that announces ML-DSA passkeys.
  const ML_DSA_FEATURE = "passkeys-ml-dsa";

  // The pages the WebAuthn scripts run on: secure origins, and plain
  // `http` only on `localhost` and its subdomains, which WebAuthn also
  // treats as secure. `*.localhost` matches `localhost` itself.
  const PASSKEY_ORIGINS = Object.freeze(["https://*/*", "http://*.localhost/*"]);

  // Ids of the two content scripts the background registers once the
  // user grants `PASSKEY_ORIGINS`.
  const SCRIPT_IDS = Object.freeze({
    page: "pasejo-webauthn-page",
    relay: "pasejo-webauthn-relay",
  });

  // Name of the port the relay opens to the background per request.
  const PORT_NAME = "pasejo_passkey";

  // Upper bounds on what a page may hand over. A challenge is at least 16
  // bytes in practice and rarely above 64; credential lists stay short.
  // Anything larger is declined and left to the browser.
  const MAX_CHALLENGE_BYTES = 1024;
  const MAX_CREDENTIAL_ID_BYTES = 1023;
  const MAX_USER_HANDLE_BYTES = 64;
  const MAX_CREDENTIALS = 64;
  const MAX_TEXT = 1024;

  const BASE64URL = /^[A-Za-z0-9_-]*$/;

  function toBase64Url(bytes) {
    return bytes.toBase64({ alphabet: "base64url", omitPadding: true });
  }

  // The bytes of an unpadded base64url string, or null when `text` is not
  // one. Only the canonical encoding counts, the one `toBase64Url` would
  // write for the same bytes.
  function fromBase64Url(text) {
    if (typeof text !== "string" || !BASE64URL.test(text)) {
      return null;
    }
    let bytes;
    try {
      bytes = Uint8Array.fromBase64(text, { alphabet: "base64url" });
    } catch (_) {
      return null;
    }
    return toBase64Url(bytes) === text ? bytes : null;
  }

  // Whether `text` is base64url of `min` to `max` bytes.
  function isBase64UrlOf(text, min, max) {
    const bytes = fromBase64Url(text);
    return bytes !== null && bytes.length >= min && bytes.length <= max;
  }

  // The host of a WebAuthn origin: `https` with a domain, or `http` on
  // `localhost` and its subdomains. Null for anything else, including IP
  // addresses, which cannot be RP IDs.
  function originHost(origin) {
    let url;
    try {
      url = new URL(origin);
    } catch (_) {
      return null;
    }
    const host = url.hostname;
    if (host === "" || host.startsWith("[") || /^[0-9.]+$/.test(host)) {
      return null;
    }
    if (url.protocol === "https:") {
      return host;
    }
    const local = host === "localhost" || host.endsWith(".localhost");
    return url.protocol === "http:" && local ? host : null;
  }

  // Whether a page on `host` may name `rpId`: the host itself or a
  // suffix of it at a label boundary (WebAuthn L3 §5.1.3). The host
  // additionally refuses public suffixes.
  function rpIdPermitted(rpId, host) {
    if (typeof rpId !== "string" || rpId !== rpId.toLowerCase()) {
      return false;
    }
    if (rpId === "" || rpId.startsWith(".") || rpId.endsWith(".")) {
      return false;
    }
    return rpId === host || host.endsWith(`.${rpId}`);
  }

  // Whether a `list_stores` reply comes from a host that serves the
  // passkey actions in a protocol version the extension speaks.
  function supportsPasskeys(reply) {
    const { SUPPORTED_PROTOCOL_VERSIONS } = scope.PASEJO;
    return (
      Boolean(reply) &&
      typeof reply.error !== "string" &&
      SUPPORTED_PROTOCOL_VERSIONS.includes(reply.protocol_version) &&
      Array.isArray(reply.features) &&
      reply.features.includes(PASSKEY_FEATURE)
    );
  }

  // The COSE algorithms the host of a `list_stores` reply creates.
  function createdAlgorithms(reply) {
    return Array.isArray(reply?.features) && reply.features.includes(ML_DSA_FEATURE)
      ? KNOWN_ALGORITHMS
      : [ES256];
  }

  // Whether the host of a `list_stores` reply creates a key type the
  // registration `request` accepts. Sign-ins need no check: the host
  // signs with whatever key the stored passkey holds.
  function hostCreates(request, reply) {
    const created = createdAlgorithms(reply);
    return request.algorithms.some((alg) => created.includes(alg));
  }

  // The names of the stores in a `list_stores` reply.
  function storeNames(reply) {
    if (!Array.isArray(reply?.stores)) {
      return [];
    }
    return reply.stores
      .map((store) => store?.name)
      .filter((name) => typeof name === "string" && name !== "");
  }

  // `clientDataJSON` in the member order WebAuthn L3 §5.8.1.2 serializes
  // it, so relying parties that compare a prefix accept it. Only requests
  // of top-level documents are answered, so `crossOrigin` is false and
  // `topOrigin` is absent.
  function clientDataJSON(type, challenge, origin) {
    return JSON.stringify({ type, challenge, origin, crossOrigin: false });
  }

  async function sha256(text) {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(text),
    );
    return new Uint8Array(digest);
  }

  function isText(value) {
    return typeof value === "string" && value.length <= MAX_TEXT;
  }

  function isObject(value) {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
  }

  // The credential ids of a serialized `allowCredentials` or
  // `excludeCredentials`, or null when the list is malformed.
  function credentialIds(list) {
    if (list === undefined) {
      return [];
    }
    if (!Array.isArray(list) || list.length > MAX_CREDENTIALS) {
      return null;
    }
    const ids = [];
    for (const entry of list) {
      if (!isObject(entry)) {
        return null;
      }
      if (entry.type !== "public-key") {
        continue;
      }
      if (!isBase64UrlOf(entry.id, 1, MAX_CREDENTIAL_ID_BYTES)) {
        return null;
      }
      ids.push(entry.id);
    }
    return ids;
  }

  // The COSE algorithms of a serialized `pubKeyCredParams`, or null when
  // the list is malformed. An empty list stands for ES256 and RS256
  // (WebAuthn L3 §5.1.3, step 10).
  function algorithms(params) {
    if (!Array.isArray(params) || params.length > MAX_CREDENTIALS) {
      return null;
    }
    if (params.length === 0) {
      return [ES256, -257];
    }
    const algs = [];
    for (const param of params) {
      if (!isObject(param) || !Number.isInteger(param.alg)) {
        return null;
      }
      if (param.type === "public-key") {
        algs.push(param.alg);
      }
    }
    return algs;
  }

  function decline(reason) {
    return { decline: reason };
  }

  // Decides whether pasejo answers one request. `kind` is `get` or
  // `create`, `options` the page's request as webauthn-page.js serialized
  // it (untrusted), and `sender` the browser-attested sender of the
  // relay's port. Returns `{decline: reason}` when the request goes to the
  // browser's own authenticator, or the normalized request.
  //
  // Declined: requests of frames other than the top-level document,
  // origins WebAuthn does not accept, RP IDs the origin may not use,
  // conditional and silent mediation, required user verification (the
  // host signs with UV=0, so the relying party would refuse the
  // assertion), cross-platform authenticators, registrations that offer
  // none of `KNOWN_ALGORITHMS`, and anything malformed. Whether the host
  // at hand creates one of the offered algorithms is `hostCreates`'.
  function examine(kind, options, sender) {
    if (sender?.frameId !== 0) {
      return decline("frame");
    }
    const origin = sender.origin;
    const host = originHost(origin);
    if (host === null) {
      return decline("origin");
    }
    if (!isObject(options) || !isObject(options.publicKey)) {
      return decline("malformed");
    }
    const mediation = options.mediation ?? "optional";
    if (mediation !== "optional" && mediation !== "required") {
      return decline("mediation");
    }
    const publicKey = options.publicKey;
    if (!isBase64UrlOf(publicKey.challenge, 1, MAX_CHALLENGE_BYTES)) {
      return decline("malformed");
    }
    const credProps = publicKey.extensions?.credProps === true;
    if (kind === "get") {
      return examineGet(publicKey, origin, host, credProps);
    }
    if (kind === "create") {
      return examineCreate(publicKey, origin, host, credProps);
    }
    return decline("malformed");
  }

  function examineGet(publicKey, origin, host, credProps) {
    const rpId = publicKey.rpId ?? host;
    if (!rpIdPermitted(rpId, host)) {
      return decline("rp_id");
    }
    if (publicKey.userVerification === "required") {
      return decline("user_verification");
    }
    const allowCredentials = credentialIds(publicKey.allowCredentials);
    if (allowCredentials === null) {
      return decline("malformed");
    }
    return {
      kind: "get",
      origin,
      rpId,
      challenge: publicKey.challenge,
      allowCredentials,
      credProps,
    };
  }

  function examineCreate(publicKey, origin, host, credProps) {
    const { rp, user } = publicKey;
    if (!isObject(rp) || !isObject(user)) {
      return decline("malformed");
    }
    const rpId = rp.id ?? host;
    if (!rpIdPermitted(rpId, host)) {
      return decline("rp_id");
    }
    const selection = publicKey.authenticatorSelection ?? {};
    if (!isObject(selection)) {
      return decline("malformed");
    }
    if (selection.userVerification === "required") {
      return decline("user_verification");
    }
    if (selection.authenticatorAttachment === "cross-platform") {
      return decline("attachment");
    }
    const algs = algorithms(publicKey.pubKeyCredParams);
    if (algs === null) {
      return decline("malformed");
    }
    if (!algs.some((alg) => KNOWN_ALGORITHMS.includes(alg))) {
      return decline("algorithm");
    }
    const excludeCredentials = credentialIds(publicKey.excludeCredentials);
    if (
      excludeCredentials === null ||
      !isBase64UrlOf(user.id, 1, MAX_USER_HANDLE_BYTES) ||
      !isText(user.name ?? "") ||
      !isText(user.displayName ?? "") ||
      !isText(rp.name ?? "")
    ) {
      return decline("malformed");
    }
    return {
      kind: "create",
      origin,
      rpId,
      rpName: rp.name ?? "",
      challenge: publicKey.challenge,
      userHandle: user.id,
      userName: user.name ?? "",
      userDisplayName: user.displayName ?? "",
      algorithms: algs,
      excludeCredentials,
      credProps,
    };
  }

  scope.PASEJO_PASSKEYS = Object.freeze({
    ES256,
    ML_DSA_65,
    ML_DSA_87,
    PASSKEY_FEATURE,
    ML_DSA_FEATURE,
    PASSKEY_ORIGINS,
    SCRIPT_IDS,
    PORT_NAME,
    toBase64Url,
    fromBase64Url,
    originHost,
    rpIdPermitted,
    supportsPasskeys,
    createdAlgorithms,
    hostCreates,
    storeNames,
    clientDataJSON,
    sha256,
    examine,
  });
})(globalThis);
