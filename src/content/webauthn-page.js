// SPDX-FileCopyrightText: The pasejo Authors
// SPDX-License-Identifier: 0BSD

// Runs in the page's own JavaScript world at document_start, registered by
// the background once the user has allowed passkeys on websites. It
// replaces `navigator.credentials.get` and `create` with versions that
// first offer the request to pasejo, and keeps the originals to pass the
// request on.
//
// The page shares this world and can read or interfere with everything
// here, so the script decides nothing: it serializes the request, relays
// it to webauthn-relay.js with `window.postMessage`, and acts on the
// answer. The extension checks the request against the origin the browser
// attests, never against anything this script says. A page that forges
// messages or replaces these functions affects only its own requests,
// which it could make or skip without pasejo anyway. The script draws
// nothing into the page; the user picks a passkey in the extension's own
// window.
(() => {
  const container = globalThis.navigator?.credentials;
  if (!container || typeof globalThis.PublicKeyCredential !== "function") {
    return;
  }
  const REQUEST = "pasejo:webauthn-request";
  const REPLY = "pasejo:webauthn-reply";
  const ABORT = "pasejo:webauthn-abort";
  const prototype = Object.getPrototypeOf(container);
  const post = window.postMessage.bind(window);
  const uuid = crypto.randomUUID.bind(crypto);
  const waiting = new Map();

  window.addEventListener("message", (event) => {
    const data = event.data;
    if (event.source !== window || data?.type !== REPLY) {
      return;
    }
    const settle = waiting.get(data.id);
    if (settle) {
      waiting.delete(data.id);
      settle(data.reply ?? {});
    }
  });

  function bytes(source) {
    if (source instanceof ArrayBuffer) {
      return new Uint8Array(source);
    }
    if (ArrayBuffer.isView(source)) {
      return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
    }
    throw new TypeError("not a BufferSource");
  }

  function encode(source) {
    return bytes(source).toBase64({ alphabet: "base64url", omitPadding: true });
  }

  function decode(text) {
    return Uint8Array.fromBase64(text, { alphabet: "base64url" }).buffer;
  }

  function descriptors(list) {
    if (list === undefined) {
      return undefined;
    }
    return Array.from(list, (descriptor) => ({
      type: descriptor.type,
      id: encode(descriptor.id),
    }));
  }

  // The request as plain data with every BufferSource in base64url. Throws
  // on a request the browser itself would reject, which then goes to the
  // browser to reject it in its own words.
  function serialize(kind, options) {
    const publicKey = options.publicKey;
    const extensions = { credProps: publicKey.extensions?.credProps === true };
    if (kind === "get") {
      return {
        mediation: options.mediation,
        publicKey: {
          challenge: encode(publicKey.challenge),
          rpId: publicKey.rpId,
          allowCredentials: descriptors(publicKey.allowCredentials),
          userVerification: publicKey.userVerification,
          extensions,
        },
      };
    }
    const selection = publicKey.authenticatorSelection;
    return {
      mediation: options.mediation,
      publicKey: {
        challenge: encode(publicKey.challenge),
        rp: { id: publicKey.rp.id, name: publicKey.rp.name },
        user: {
          id: encode(publicKey.user.id),
          name: publicKey.user.name,
          displayName: publicKey.user.displayName,
        },
        pubKeyCredParams: Array.from(publicKey.pubKeyCredParams, (param) => ({
          type: param.type,
          alg: param.alg,
        })),
        excludeCredentials: descriptors(publicKey.excludeCredentials),
        authenticatorSelection: selection && {
          authenticatorAttachment: selection.authenticatorAttachment,
          userVerification: selection.userVerification,
          residentKey: selection.residentKey,
        },
        extensions,
      },
    };
  }

  // Hands one request to the relay and resolves with the extension's
  // answer. An abort tells the relay to drop the request, which closes
  // pasejo's window.
  function ask(kind, options, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      const id = uuid();
      const onAbort = () => {
        waiting.delete(id);
        post({ type: ABORT, id }, "/");
        reject(signal.reason);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      waiting.set(id, (reply) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(reply);
      });
      post({ type: REQUEST, id, kind, options }, "/");
    });
  }

  // A `PublicKeyCredential` built from what the host signed or created.
  // The objects inherit the browser's prototypes, so `instanceof` holds,
  // and carry their values as own properties, which shadow the
  // prototypes' accessors.
  function build(credential) {
    const json = { clientDataJSON: credential.clientDataJSON };
    let response;
    if (credential.kind === "create") {
      const transports = ["internal"];
      Object.assign(json, {
        authenticatorData: credential.authenticatorData,
        transports,
        publicKey: credential.publicKey,
        publicKeyAlgorithm: credential.publicKeyAlgorithm,
        attestationObject: credential.attestationObject,
      });
      response = Object.create(AuthenticatorAttestationResponse.prototype, {
        clientDataJSON: { value: decode(credential.clientDataJSON) },
        attestationObject: { value: decode(credential.attestationObject) },
        getTransports: { value: () => [...transports] },
        getAuthenticatorData: {
          value: () => decode(credential.authenticatorData),
        },
        getPublicKey: { value: () => decode(credential.publicKey) },
        getPublicKeyAlgorithm: { value: () => credential.publicKeyAlgorithm },
      });
    } else {
      Object.assign(json, {
        authenticatorData: credential.authenticatorData,
        signature: credential.signature,
        userHandle: credential.userHandle,
      });
      response = Object.create(AuthenticatorAssertionResponse.prototype, {
        clientDataJSON: { value: decode(credential.clientDataJSON) },
        authenticatorData: { value: decode(credential.authenticatorData) },
        signature: { value: decode(credential.signature) },
        userHandle: { value: decode(credential.userHandle) },
      });
    }
    const extensions = credential.credProps ? { credProps: { rk: true } } : {};
    return Object.create(PublicKeyCredential.prototype, {
      id: { value: credential.id },
      rawId: { value: decode(credential.id) },
      type: { value: "public-key" },
      authenticatorAttachment: { value: "platform" },
      response: { value: response },
      getClientExtensionResults: { value: () => structuredClone(extensions) },
      toJSON: {
        value: () => ({
          id: credential.id,
          rawId: credential.id,
          type: "public-key",
          authenticatorAttachment: "platform",
          clientExtensionResults: structuredClone(extensions),
          response: { ...json },
        }),
      },
    });
  }

  // Conditional mediation (autofill suggestions) and requests without
  // `publicKey` go straight to the browser.
  function intercept(kind, native) {
    return {
      [kind](options) {
        if (!options?.publicKey || options.mediation === "conditional") {
          return native.call(this, options);
        }
        let serialized;
        try {
          serialized = serialize(kind, options);
        } catch (_) {
          return native.call(this, options);
        }
        return ask(kind, serialized, options.signal).then((reply) => {
          if (reply.decline) {
            return native.call(this, options);
          }
          if (reply.credential) {
            return build(reply.credential);
          }
          const name =
            reply.error === "InvalidStateError"
              ? "InvalidStateError"
              : "NotAllowedError";
          throw new DOMException("The operation was not allowed.", name);
        });
      },
    }[kind];
  }

  for (const kind of ["get", "create"]) {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, kind);
    Object.defineProperty(prototype, kind, {
      ...descriptor,
      value: intercept(kind, descriptor.value),
    });
  }
})();
