// SPDX-FileCopyrightText: The pasejo Authors
// SPDX-License-Identifier: 0BSD

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadClassicScript } from "./helpers/load-script.js";

// Stand-ins for the browser's WebAuthn interfaces. Like the real ones,
// their accessors throw on objects the browser did not create, so a
// credential the page script builds passes only by carrying its values as
// own properties.
function illegal() {
  throw new TypeError("Illegal invocation");
}

class PublicKeyCredential {
  get id() {
    return illegal();
  }
  get rawId() {
    return illegal();
  }
  get response() {
    return illegal();
  }
}
class AuthenticatorAssertionResponse {
  get signature() {
    return illegal();
  }
}
class AuthenticatorAttestationResponse {
  get attestationObject() {
    return illegal();
  }
}

function bytes(text) {
  return Uint8Array.fromBase64(text, { alphabet: "base64url" });
}

function b64(buffer) {
  return new Uint8Array(buffer).toBase64({
    alphabet: "base64url",
    omitPadding: true,
  });
}

const GET_CREDENTIAL = Object.freeze({
  kind: "get",
  id: "Y3JlZA",
  clientDataJSON: "Y2Q",
  authenticatorData: "YXV0aA",
  signature: "c2ln",
  userHandle: "dXNlcg",
});

const CREATE_CREDENTIAL = Object.freeze({
  kind: "create",
  id: "bmV3",
  clientDataJSON: "Y2Q",
  attestationObject: "YXR0",
  authenticatorData: "YXV0aA",
  publicKey: "cGs",
  publicKeyAlgorithm: -7,
  credProps: true,
});

describe("content/webauthn-page.js", () => {
  let container;
  let nativeGet;
  let nativeCreate;
  let posted;
  let listeners = [];

  function install({ withWebAuthn = true } = {}) {
    nativeGet = vi.fn(async () => "native-get");
    nativeCreate = vi.fn(async () => "native-create");
    class CredentialsContainer {}
    Object.defineProperty(CredentialsContainer.prototype, "get", {
      value: nativeGet,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(CredentialsContainer.prototype, "create", {
      value: nativeCreate,
      writable: true,
      configurable: true,
    });
    container = new CredentialsContainer();
    Object.defineProperty(navigator, "credentials", {
      value: container,
      configurable: true,
    });
    if (withWebAuthn) {
      Object.assign(globalThis, {
        PublicKeyCredential,
        AuthenticatorAssertionResponse,
        AuthenticatorAttestationResponse,
      });
    }
    posted = [];
    const add = window.addEventListener.bind(window);
    vi.spyOn(window, "addEventListener").mockImplementation((type, fn, opts) => {
      listeners.push([type, fn]);
      add(type, fn, opts);
    });
    vi.spyOn(window, "postMessage").mockImplementation((message, target) => {
      posted.push({ message, target });
    });
    loadClassicScript("src/content/webauthn-page.js");
  }

  function reply(id, answer, source = window) {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "pasejo:webauthn-reply", id, reply: answer },
        source,
      }),
    );
  }

  function lastRequest() {
    return posted.at(-1).message;
  }

  afterEach(() => {
    for (const [type, fn] of listeners) {
      window.removeEventListener(type, fn);
    }
    listeners = [];
    vi.restoreAllMocks();
    delete navigator.credentials;
    delete globalThis.PublicKeyCredential;
    delete globalThis.AuthenticatorAssertionResponse;
    delete globalThis.AuthenticatorAttestationResponse;
  });

  it("changes nothing where the browser has no WebAuthn", () => {
    install({ withWebAuthn: false });
    expect(Object.getPrototypeOf(container).get).toBe(nativeGet);
  });

  it("changes nothing without navigator.credentials", () => {
    Object.defineProperty(navigator, "credentials", {
      value: undefined,
      configurable: true,
    });
    expect(() =>
      loadClassicScript("src/content/webauthn-page.js"),
    ).not.toThrow();
  });

  describe("with WebAuthn", () => {
    beforeEach(() => install());

    it("keeps the methods' names and attributes", () => {
      const descriptor = Object.getOwnPropertyDescriptor(
        Object.getPrototypeOf(container),
        "get",
      );
      expect(descriptor.value.name).toBe("get");
      expect(descriptor.writable).toBe(true);
      expect(descriptor.configurable).toBe(true);
      expect(Object.getPrototypeOf(container).create.name).toBe("create");
    });

    it.each([
      [undefined],
      [{ password: true }],
      [{ publicKey: { challenge: new Uint8Array(16) }, mediation: "conditional" }],
      [{ publicKey: { challenge: "not a buffer" } }],
    ])("passes %j straight to the browser", async (options) => {
      await expect(container.get(options)).resolves.toBe("native-get");
      expect(nativeGet).toHaveBeenCalledWith(options);
      expect(posted).toEqual([]);
    });

    it("serializes a sign-in and builds the assertion it is answered with", async () => {
      const challenge = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]);
      const options = {
        publicKey: {
          challenge: challenge.buffer,
          rpId: "example.com",
          allowCredentials: [
            { type: "public-key", id: new Uint8Array([9, 9, 1, 2]).subarray(2) },
          ],
          userVerification: "preferred",
        },
      };
      const pending = container.get(options);
      expect(posted).toHaveLength(1);
      expect(posted[0].target).toBe("/");
      const request = lastRequest();
      expect(request).toEqual({
        type: "pasejo:webauthn-request",
        id: expect.any(String),
        kind: "get",
        options: {
          mediation: undefined,
          publicKey: {
            challenge: "AAECAwQFBgc",
            rpId: "example.com",
            allowCredentials: [{ type: "public-key", id: "AQI" }],
            userVerification: "preferred",
            extensions: { credProps: false },
          },
        },
      });
      reply(request.id, { credential: GET_CREDENTIAL });
      const credential = await pending;
      expect(credential).toBeInstanceOf(PublicKeyCredential);
      expect(credential.id).toBe("Y3JlZA");
      expect(b64(credential.rawId)).toBe("Y3JlZA");
      expect(credential.type).toBe("public-key");
      expect(credential.authenticatorAttachment).toBe("platform");
      expect(credential.response).toBeInstanceOf(AuthenticatorAssertionResponse);
      expect(b64(credential.response.clientDataJSON)).toBe("Y2Q");
      expect(b64(credential.response.authenticatorData)).toBe("YXV0aA");
      expect(b64(credential.response.signature)).toBe("c2ln");
      expect(b64(credential.response.userHandle)).toBe("dXNlcg");
      expect(credential.getClientExtensionResults()).toEqual({});
      expect(credential.toJSON()).toEqual({
        id: "Y3JlZA",
        rawId: "Y3JlZA",
        type: "public-key",
        authenticatorAttachment: "platform",
        clientExtensionResults: {},
        response: {
          clientDataJSON: "Y2Q",
          authenticatorData: "YXV0aA",
          signature: "c2ln",
          userHandle: "dXNlcg",
        },
      });
    });

    it("serializes a registration and builds the attestation it is answered with", async () => {
      const options = {
        publicKey: {
          challenge: new Uint8Array([1, 2, 3]),
          rp: { id: "example.com", name: "Example" },
          user: { id: bytes("dXNlcg"), name: "alice", displayName: "Alice" },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          excludeCredentials: [{ type: "public-key", id: bytes("b2xk") }],
          authenticatorSelection: {
            authenticatorAttachment: "platform",
            userVerification: "preferred",
            residentKey: "required",
            ignored: true,
          },
          extensions: { credProps: true },
        },
      };
      const pending = container.create(options);
      const request = lastRequest();
      expect(request.kind).toBe("create");
      expect(request.options).toEqual({
        mediation: undefined,
        publicKey: {
          challenge: "AQID",
          rp: { id: "example.com", name: "Example" },
          user: { id: "dXNlcg", name: "alice", displayName: "Alice" },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          excludeCredentials: [{ type: "public-key", id: "b2xk" }],
          authenticatorSelection: {
            authenticatorAttachment: "platform",
            userVerification: "preferred",
            residentKey: "required",
          },
          extensions: { credProps: true },
        },
      });
      reply(request.id, { credential: CREATE_CREDENTIAL });
      const credential = await pending;
      expect(credential).toBeInstanceOf(PublicKeyCredential);
      const response = credential.response;
      expect(response).toBeInstanceOf(AuthenticatorAttestationResponse);
      expect(b64(response.attestationObject)).toBe("YXR0");
      expect(b64(response.clientDataJSON)).toBe("Y2Q");
      expect(b64(response.getAuthenticatorData())).toBe("YXV0aA");
      expect(b64(response.getPublicKey())).toBe("cGs");
      expect(response.getPublicKeyAlgorithm()).toBe(-7);
      expect(response.getTransports()).toEqual(["internal"]);
      expect(credential.getClientExtensionResults()).toEqual({
        credProps: { rk: true },
      });
      expect(credential.toJSON().response).toEqual({
        clientDataJSON: "Y2Q",
        authenticatorData: "YXV0aA",
        transports: ["internal"],
        publicKey: "cGs",
        publicKeyAlgorithm: -7,
        attestationObject: "YXR0",
      });
    });

    it("serializes a registration without selection or exclusions", () => {
      container.create({
        publicKey: {
          challenge: new Uint8Array([1]),
          rp: {},
          user: { id: new Uint8Array([2]) },
          pubKeyCredParams: [],
        },
      });
      const { publicKey } = lastRequest().options;
      expect(publicKey.authenticatorSelection).toBeUndefined();
      expect(publicKey.excludeCredentials).toBeUndefined();
    });

    it("hands a declined request to the browser with the page's own options", async () => {
      const options = { publicKey: { challenge: new Uint8Array([1]) } };
      const pending = container.create.call(container, {
        ...options,
        publicKey: {
          ...options.publicKey,
          rp: {},
          user: { id: new Uint8Array([1]) },
          pubKeyCredParams: [],
        },
      });
      reply(lastRequest().id, { decline: true });
      await expect(pending).resolves.toBe("native-create");
      expect(nativeCreate.mock.contexts[0]).toBe(container);
    });

    it.each([
      [{ error: "InvalidStateError" }, "InvalidStateError"],
      [{ error: "NotAllowedError" }, "NotAllowedError"],
      [undefined, "NotAllowedError"],
    ])("rejects on %j", async (answer, name) => {
      const pending = container.get({ publicKey: { challenge: new Uint8Array(4) } });
      reply(lastRequest().id, answer);
      await expect(pending).rejects.toMatchObject({ name });
    });

    it("ignores replies from other windows, of other types or for unknown ids", async () => {
      const pending = container.get({ publicKey: { challenge: new Uint8Array(4) } });
      const { id } = lastRequest();
      reply(id, { decline: true }, null);
      reply("other", { decline: true });
      window.dispatchEvent(
        new MessageEvent("message", { data: "text", source: window }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "pasejo:webauthn-request", id },
          source: window,
        }),
      );
      reply(id, { decline: true });
      await expect(pending).resolves.toBe("native-get");
      expect(nativeGet).toHaveBeenCalledTimes(1);
    });

    it("rejects at once with an aborted signal", async () => {
      const controller = new AbortController();
      controller.abort(new DOMException("gone", "AbortError"));
      await expect(
        container.get({
          publicKey: { challenge: new Uint8Array(4) },
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(posted).toEqual([]);
    });

    it("tells the relay when the page aborts and ignores the late answer", async () => {
      const controller = new AbortController();
      const pending = container.get({
        publicKey: { challenge: new Uint8Array(4) },
        signal: controller.signal,
      });
      const { id } = lastRequest();
      controller.abort(new DOMException("gone", "AbortError"));
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      expect(lastRequest()).toEqual({ type: "pasejo:webauthn-abort", id });
      reply(id, { decline: true });
      expect(nativeGet).not.toHaveBeenCalled();
    });

    it("stops listening for the abort once answered", async () => {
      const controller = new AbortController();
      const pending = container.get({
        publicKey: { challenge: new Uint8Array(4) },
        signal: controller.signal,
      });
      reply(lastRequest().id, { decline: true });
      await pending;
      const count = posted.length;
      controller.abort();
      expect(posted).toHaveLength(count);
    });
  });
});
