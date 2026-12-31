// SPDX-FileCopyrightText: The pasejo Authors
// SPDX-License-Identifier: 0BSD

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadClassicScript } from "./helpers/load-script.js";
import { makeApiMock, makePortMock, POPUP_SENDER } from "./helpers/mock-api.js";

const ORIGIN = "https://login.example.com";
const TOP = Object.freeze({ frameId: 0, origin: ORIGIN });
const CHALLENGE = "AQIDBAUGBwgJCgsMDQ4PEA";
const WINDOW_URL = "chrome-extension://pasejo-test/passkey/passkey.html";
const WINDOW_SENDER = Object.freeze({
  id: "pasejo-test",
  url: `${WINDOW_URL}#ignored`,
});

const PASSKEY = Object.freeze({
  name: "example",
  store: "personal",
  rp_id: "example.com",
  user_name: "alice",
  credential_id: "Y3JlZA",
  confirm: false,
});

const LISTING = Object.freeze({
  protocol_version: 3,
  features: ["passkeys"],
  stores: [
    { name: "personal", default: true },
    { name: "work", default: false },
  ],
});

const ASSERTION = Object.freeze({
  name: "example",
  store: "personal",
  credential_id: "Y3JlZA",
  authenticator_data: "YXV0aA",
  signature: "c2ln",
  user_handle: "dXNlcg",
});

const REGISTRATION = Object.freeze({
  name: "example.com",
  store: "work",
  credential_id: "bmV3",
  attestation_object: "YXR0",
  authenticator_data: "YXV0aA",
  public_key: "cGs",
  public_key_algorithm: -7,
});

function getRequest(publicKey = {}) {
  return {
    publicKey: { challenge: CHALLENGE, rpId: "example.com", ...publicKey },
  };
}

function createRequest(pubKeyCredParams = [{ type: "public-key", alg: -7 }]) {
  return {
    publicKey: {
      challenge: CHALLENGE,
      rp: { id: "example.com", name: "Example" },
      user: { id: "dXNlcg", name: "alice", displayName: "Alice" },
      pubKeyCredParams,
      excludeCredentials: [{ type: "public-key", id: "b2xk" }],
      extensions: { credProps: true },
    },
  };
}

// Lets every pending promise chain and zero-delay timer run.
async function flush() {
  for (let i = 0; i < 20; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function clientData(type) {
  return JSON.stringify({
    type,
    challenge: CHALLENGE,
    origin: ORIGIN,
    crossOrigin: false,
  });
}

function base64url(text) {
  return new TextEncoder()
    .encode(text)
    .toBase64({ alphabet: "base64url", omitPadding: true });
}

describe("background.js passkeys", () => {
  let api;
  let hostRequests;

  // Loads the background against a mock whose native host answers every
  // request through `responder`. A responder returning an Error
  // disconnects the port instead, as a host that dies does; one returning
  // a promise answers once the promise resolves.
  function load({ responder = () => LISTING, setup = () => {} } = {}) {
    api = makeApiMock();
    globalThis.chrome = api;
    hostRequests = [];
    api.runtime.connectNative = vi.fn(() => {
      const port = makePortMock();
      port.postMessage = vi.fn((request) => {
        hostRequests.push(request);
        const answer = (reply) => {
          if (reply instanceof Error) {
            port.__emitDisconnect();
          } else {
            port.__emitMessage(reply);
          }
        };
        const reply = responder(request);
        if (reply instanceof Promise) {
          reply.then(answer);
        } else {
          queueMicrotask(() => answer(reply));
        }
      });
      return port;
    });
    setup(api);
    loadClassicScript("src/protocol.js");
    loadClassicScript("src/passkeys.js");
    loadClassicScript("src/background.js");
  }

  // Opens the relay's port for one page request and collects what the
  // background answers on it.
  function pageRequest(kind, options, sender = TOP) {
    const port = api.__connectFromContent("pasejo_passkey", sender);
    const replies = [];
    port.onMessage.addListener((reply) => replies.push(reply));
    port.postMessage({ type: "request", kind, options });
    return { port, replies };
  }

  function windowMessage(message, sender = WINDOW_SENDER) {
    const [listener] = api.__onMessageListeners;
    return new Promise((resolve) => {
      listener(message, sender, resolve);
    });
  }

  function openedId() {
    const { url } = api.windows.create.mock.calls.at(-1)[0];
    return url.slice(url.indexOf("#") + 1);
  }

  // A host reply the test releases when it chooses.
  function held() {
    let release;
    const promise = new Promise((resolve) => {
      release = resolve;
    });
    return { answer: () => promise, release };
  }

  function hostAnswers(answers) {
    return (request) => {
      const answer = answers[request.action];
      return typeof answer === "function" ? answer(request) : answer;
    };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    delete globalThis.PASEJO;
    delete globalThis.PASEJO_PASSKEYS;
    delete globalThis.chrome;
  });

  describe("script registration", () => {
    const ids = ["pasejo-webauthn-page", "pasejo-webauthn-relay"];

    it("registers nothing without the grant", async () => {
      load();
      await flush();
      expect(api.permissions.contains).toHaveBeenCalledWith({
        origins: ["https://*/*", "http://*.localhost/*"],
      });
      expect(api.scripting.registerContentScripts).not.toHaveBeenCalled();
      expect(api.scripting.unregisterContentScripts).not.toHaveBeenCalled();
    });

    it("registers the page script in the main world and the relay beside it", async () => {
      load({
        setup: (mock) => mock.permissions.contains.mockResolvedValue(true),
      });
      await flush();
      const [scripts] = api.scripting.registerContentScripts.mock.calls[0];
      expect(scripts).toEqual([
        {
          id: ids[0],
          js: ["content/webauthn-page.js"],
          matches: ["https://*/*", "http://*.localhost/*"],
          runAt: "document_start",
          world: "MAIN",
          allFrames: false,
        },
        {
          id: ids[1],
          js: ["content/webauthn-relay.js"],
          matches: ["https://*/*", "http://*.localhost/*"],
          runAt: "document_start",
          world: "ISOLATED",
          allFrames: false,
        },
      ]);
    });

    it("leaves a complete registration alone while the grant holds", async () => {
      load({
        setup: (mock) => {
          mock.permissions.contains.mockResolvedValue(true);
          mock.scripting.getRegisteredContentScripts.mockResolvedValue(
            ids.map((id) => ({ id })),
          );
        },
      });
      await flush();
      expect(api.scripting.registerContentScripts).not.toHaveBeenCalled();
      expect(api.scripting.unregisterContentScripts).not.toHaveBeenCalled();
    });

    it("replaces a partial registration", async () => {
      load({
        setup: (mock) => {
          mock.permissions.contains.mockResolvedValue(true);
          mock.scripting.getRegisteredContentScripts.mockResolvedValue([
            { id: ids[0] },
          ]);
        },
      });
      await flush();
      expect(api.scripting.unregisterContentScripts).toHaveBeenCalledWith({
        ids: [ids[0]],
      });
      expect(api.scripting.registerContentScripts).toHaveBeenCalledTimes(1);
    });

    it("unregisters the scripts when the grant is revoked", async () => {
      load();
      await flush();
      api.scripting.getRegisteredContentScripts.mockResolvedValue(
        ids.map((id) => ({ id })),
      );
      api.__emit("permissions.onRemoved", { origins: ["https://*/*"] });
      await flush();
      expect(api.scripting.unregisterContentScripts).toHaveBeenCalledWith({
        ids,
      });
    });

    it("registers the scripts when the grant arrives", async () => {
      load();
      await flush();
      api.permissions.contains.mockResolvedValue(true);
      api.__emit("permissions.onAdded", { origins: ["https://*/*"] });
      await flush();
      expect(api.scripting.registerContentScripts).toHaveBeenCalledTimes(1);
    });

    it("warns and carries on when the registration fails", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      load({
        setup: (mock) =>
          mock.permissions.contains.mockRejectedValue(new Error("boom")),
      });
      await flush();
      expect(warn).toHaveBeenCalledWith(
        "pasejo: could not update the passkey scripts:",
        expect.any(Error),
      );
      api.permissions.contains.mockResolvedValue(true);
      api.__emit("permissions.onAdded", {});
      await flush();
      expect(api.scripting.registerContentScripts).toHaveBeenCalledTimes(1);
    });
  });

  describe("declined requests", () => {
    it("declines what examine declines without asking the host", async () => {
      load();
      const { replies } = pageRequest("get", getRequest(), {
        frameId: 2,
        origin: ORIGIN,
      });
      await flush();
      expect(replies).toEqual([{ decline: true }]);
      expect(hostRequests).toEqual([]);
    });

    it("declines when the host does not announce passkeys", async () => {
      load({ responder: () => ({ ...LISTING, features: [] }) });
      const { replies } = pageRequest("get", getRequest());
      await flush();
      expect(replies).toEqual([{ decline: true }]);
      expect(hostRequests).toEqual([{ action: "list_stores" }]);
    });

    it("declines when an older host refuses the passkey actions", async () => {
      // A released host without passkeys answers `list_stores` without
      // `features`.
      load({ responder: () => ({ protocol_version: 3, stores: LISTING.stores }) });
      const { replies } = pageRequest("create", createRequest());
      await flush();
      expect(replies).toEqual([{ decline: true }]);
    });

    it("declines an ML-DSA-only registration on a host without ML-DSA", async () => {
      load({ responder: () => LISTING });
      const { replies } = pageRequest(
        "create",
        createRequest([{ type: "public-key", alg: -50 }]),
      );
      await flush();
      expect(replies).toEqual([{ decline: true }]);
      expect(api.windows.create).not.toHaveBeenCalled();
    });

    it("opens the window for an ML-DSA-only registration on a host with ML-DSA", async () => {
      load({
        responder: () => ({ ...LISTING, features: ["passkeys", "passkeys-ml-dsa"] }),
      });
      const { replies } = pageRequest(
        "create",
        createRequest([{ type: "public-key", alg: -50 }, { type: "public-key", alg: -49 }]),
      );
      await flush();
      expect(replies).toEqual([]);
      expect(api.windows.create).toHaveBeenCalledTimes(1);
    });

    it("declines when no store is configured", async () => {
      load({ responder: () => ({ ...LISTING, stores: [] }) });
      const { replies } = pageRequest("get", getRequest());
      await flush();
      expect(replies).toEqual([{ decline: true }]);
    });

    it("declines when the host cannot be reached", async () => {
      load({ responder: () => new Error("gone") });
      const { replies } = pageRequest("get", getRequest());
      await flush();
      expect(replies).toEqual([{ decline: true }]);
    });

    it("declines a sign-in no store has a passkey for, asking every store", async () => {
      load({
        responder: hostAnswers({
          list_stores: LISTING,
          passkey_query: (request) =>
            request.store === "work" ? new Error("gone") : { passkeys: [] },
        }),
      });
      const { replies } = pageRequest(
        "get",
        getRequest({ allowCredentials: [{ type: "public-key", id: "Y3JlZA" }] }),
      );
      await flush();
      expect(replies).toEqual([{ decline: true }]);
      expect(hostRequests.slice(1)).toEqual([
        {
          action: "passkey_query",
          origin: ORIGIN,
          rp_id: "example.com",
          store: "personal",
          allow_credentials: ["Y3JlZA"],
        },
        {
          action: "passkey_query",
          origin: ORIGIN,
          rp_id: "example.com",
          store: "work",
          allow_credentials: ["Y3JlZA"],
        },
      ]);
      expect(api.windows.create).not.toHaveBeenCalled();
    });

    it("answers nothing once the page went away", async () => {
      load({ responder: () => ({ ...LISTING, features: [] }) });
      const { port, replies } = pageRequest("get", getRequest());
      port.disconnect();
      await flush();
      expect(hostRequests).toEqual([{ action: "list_stores" }]);
      expect(replies).toEqual([]);
    });

    it("declines when the window cannot be opened", async () => {
      load({
        responder: hostAnswers({
          list_stores: LISTING,
          passkey_query: { passkeys: [PASSKEY] },
        }),
      });
      api.windows.create.mockRejectedValue(new Error("no windows"));
      const { replies } = pageRequest("get", getRequest());
      await flush();
      expect(replies).toEqual([{ decline: true }]);
    });

    it("ignores keepalives and anything before the request", async () => {
      load();
      const port = api.__connectFromContent("pasejo_passkey", TOP);
      const replies = [];
      port.onMessage.addListener((reply) => replies.push(reply));
      port.postMessage({ type: "keepalive" });
      port.postMessage(null);
      await flush();
      expect(hostRequests).toEqual([]);
      port.postMessage({ type: "request", kind: "get", options: {} });
      port.postMessage({ type: "request", kind: "get", options: {} });
      port.postMessage({ type: "keepalive" });
      await flush();
      expect(replies).toEqual([{ decline: true }]);
    });

    it("leaves ports of other names alone", () => {
      load();
      api.__connectFromContent("something_else", TOP).postMessage({
        type: "request",
      });
      expect(hostRequests).toEqual([]);
    });
  });

  describe("sign-in", () => {
    function loadSignIn(getAnswer = { assertion: ASSERTION }, passkey = PASSKEY) {
      load({
        responder: hostAnswers({
          list_stores: LISTING,
          passkey_query: (request) =>
            request.store === "personal"
              ? { passkeys: [passkey] }
              : { passkeys: [], lookalikes: ["exarnple.com"] },
          passkey_get: getAnswer,
        }),
      });
    }

    it("opens the window and describes the request", async () => {
      loadSignIn();
      pageRequest("get", getRequest());
      await flush();
      expect(api.windows.create).toHaveBeenCalledWith({
        url: expect.stringMatching(new RegExp(`^${WINDOW_URL}#[0-9a-f-]{36}$`)),
        type: "popup",
        width: 440,
        height: 600,
      });
      const reply = await windowMessage({
        type: "passkey_pending",
        id: openedId(),
      });
      expect(reply).toEqual({
        ok: true,
        pending: {
          kind: "get",
          origin: ORIGIN,
          rpId: "example.com",
          rpName: "",
          userName: "",
          userDisplayName: "",
          stores: ["personal", "work"],
          passkeys: [PASSKEY],
          lookalikes: ["exarnple.com"],
        },
      });
    });

    it("signs with the picked passkey and answers the page", async () => {
      loadSignIn();
      const { port, replies } = pageRequest("get", getRequest());
      await flush();
      const reply = await windowMessage({
        type: "passkey_choose",
        id: openedId(),
        store: "personal",
        name: "example",
      });
      expect(reply).toEqual({ ok: true, done: true });
      const data = clientData("webauthn.get");
      const hash = new Uint8Array(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data)),
      ).toBase64({ alphabet: "base64url", omitPadding: true });
      expect(hostRequests.at(-1)).toEqual({
        action: "passkey_get",
        store: "personal",
        name: "example",
        origin: ORIGIN,
        rp_id: "example.com",
        client_data_hash: hash,
      });
      expect(replies).toEqual([
        {
          credential: {
            kind: "get",
            id: "Y3JlZA",
            clientDataJSON: base64url(data),
            authenticatorData: "YXV0aA",
            signature: "c2ln",
            userHandle: "dXNlcg",
          },
        },
      ]);
      expect(api.windows.remove).toHaveBeenCalledWith(100);
      // The relay disconnects once it has the answer.
      port.disconnect();
      expect(api.windows.remove).toHaveBeenCalledTimes(1);
      // The request is gone: the window cannot act on it again.
      expect(
        await windowMessage({ type: "passkey_pending", id: openedId() }),
      ).toEqual({ ok: false, error: "unknown passkey request" });
    });

    it("hands a host error to the window and keeps the request open", async () => {
      loadSignIn({ error: "not_matched" });
      const { replies } = pageRequest("get", getRequest());
      await flush();
      const reply = await windowMessage({
        type: "passkey_choose",
        id: openedId(),
        store: "personal",
        name: "example",
      });
      expect(reply).toEqual({ ok: true, response: { error: "not_matched" } });
      expect(replies).toEqual([]);
    });

    it("reports a host that went away to the window", async () => {
      loadSignIn(new Error("gone"));
      pageRequest("get", getRequest());
      await flush();
      const reply = await windowMessage({
        type: "passkey_choose",
        id: openedId(),
        store: "personal",
        name: "example",
      });
      expect(reply).toEqual({
        ok: false,
        error: "native host disconnected before reply",
      });
    });

    it("refuses a passkey the query did not offer", async () => {
      loadSignIn();
      pageRequest("get", getRequest());
      await flush();
      const id = openedId();
      for (const pick of [
        { store: "work", name: "example" },
        { store: "personal", name: "other" },
      ]) {
        expect(
          await windowMessage({ type: "passkey_choose", id, ...pick }),
        ).toEqual({ ok: false, error: "passkey was not offered" });
      }
      expect(
        await windowMessage({
          type: "passkey_save",
          id,
          store: "personal",
          name: "x",
        }),
      ).toEqual({ ok: false, error: "invalid passkey registration" });
    });

    it("signs once while a pick is in flight", async () => {
      loadSignIn();
      pageRequest("get", getRequest());
      await flush();
      const id = openedId();
      const pick = { type: "passkey_choose", id, store: "personal", name: "example" };
      const [first, second] = await Promise.all([
        windowMessage(pick),
        windowMessage(pick),
      ]);
      expect(first).toEqual({ ok: true, done: true });
      expect(second).toEqual({ ok: false, error: "busy" });
      expect(
        hostRequests.filter((request) => request.action === "passkey_get"),
      ).toHaveLength(1);
    });

    it("opens the window for look-alikes alone", async () => {
      load({
        responder: hostAnswers({
          list_stores: { ...LISTING, stores: [{ name: "personal" }] },
          passkey_query: { passkeys: [], lookalikes: ["exarnple.com"] },
        }),
      });
      pageRequest("get", getRequest());
      await flush();
      expect(api.windows.create).toHaveBeenCalledTimes(1);
    });

    it.each([
      [true, { decline: true }],
      [false, { error: "NotAllowedError" }],
    ])("dismisses with fallback %s", async (fallback, answer) => {
      loadSignIn();
      const { replies } = pageRequest("get", getRequest());
      await flush();
      expect(
        await windowMessage({ type: "passkey_dismiss", id: openedId(), fallback }),
      ).toEqual({ ok: true, done: true });
      expect(replies).toEqual([answer]);
    });

    it("refuses messages from anything but the passkey window", async () => {
      loadSignIn();
      pageRequest("get", getRequest());
      await flush();
      const id = openedId();
      for (const sender of [
        null,
        { id: "other", url: WINDOW_URL },
        { id: "pasejo-test" },
        { id: "pasejo-test", url: "https://evil.test/passkey/passkey.html" },
      ]) {
        expect(
          await windowMessage({ type: "passkey_pending", id }, sender),
        ).toEqual({ ok: false, error: "unknown passkey request" });
      }
      expect(
        await windowMessage({ type: "passkey_pending", id: "nope" }),
      ).toEqual({ ok: false, error: "unknown passkey request" });
    });

    it("rejects the request when the user closes the window", async () => {
      loadSignIn();
      const { replies } = pageRequest("get", getRequest());
      await flush();
      api.__emit("windows.onRemoved", 999);
      expect(replies).toEqual([]);
      api.__emit("windows.onRemoved", 100);
      expect(replies).toEqual([{ error: "NotAllowedError" }]);
      expect(api.windows.remove).not.toHaveBeenCalled();
    });

    it("still answers the page with a passkey signed after the window closed", async () => {
      const reply = held();
      loadSignIn(reply.answer);
      const { replies } = pageRequest("get", getRequest());
      await flush();
      const choosing = windowMessage({
        type: "passkey_choose",
        id: openedId(),
        store: "personal",
        name: PASSKEY.name,
      });
      await flush();
      api.__emit("windows.onRemoved", 100);
      expect(replies).toEqual([]);
      reply.release({ assertion: ASSERTION });
      expect(await choosing).toEqual({ ok: true, done: true });
      expect(replies).toEqual([
        { credential: expect.objectContaining({ kind: "get" }) },
      ]);
      expect(api.windows.remove).not.toHaveBeenCalled();
    });

    it("closes the window when the page goes away", async () => {
      loadSignIn();
      const { port } = pageRequest("get", getRequest());
      await flush();
      api.windows.remove.mockRejectedValue(new Error("already closed"));
      port.disconnect();
      await flush();
      expect(api.windows.remove).toHaveBeenCalledWith(100);
      expect(
        await windowMessage({ type: "passkey_pending", id: openedId() }),
      ).toEqual({ ok: false, error: "unknown passkey request" });
    });

    it("opens no window when the page went away during the search", async () => {
      load({
        responder: hostAnswers({
          list_stores: LISTING,
          passkey_query: { passkeys: [PASSKEY] },
        }),
      });
      const { port } = pageRequest("get", getRequest());
      port.disconnect();
      await flush();
      expect(api.windows.create).not.toHaveBeenCalled();
    });

    it("closes a window that opened after the page went away", async () => {
      loadSignIn();
      let opened;
      api.windows.create.mockImplementation(
        () =>
          new Promise((resolve) => {
            opened = resolve;
          }),
      );
      const { port } = pageRequest("get", getRequest());
      await flush();
      port.disconnect();
      opened({ id: 7 });
      await flush();
      expect(api.windows.remove).toHaveBeenCalledWith(7);
    });

    it("finishes the request when the page cannot take the answer", async () => {
      loadSignIn();
      pageRequest("get", getRequest());
      await flush();
      const background = api.__streamPairs.at(-1).backgroundPort;
      background.postMessage.mockImplementation(() => {
        throw new Error("port closed");
      });
      await windowMessage({
        type: "passkey_dismiss",
        id: openedId(),
        fallback: true,
      });
      expect(
        await windowMessage({ type: "passkey_pending", id: openedId() }),
      ).toEqual({ ok: false, error: "unknown passkey request" });
    });
  });

  describe("registration", () => {
    function loadCreate(createAnswer = { registration: REGISTRATION }) {
      load({
        responder: hostAnswers({
          list_stores: LISTING,
          passkey_create: createAnswer,
        }),
      });
    }

    it("opens the window without searching and describes the request", async () => {
      loadCreate();
      pageRequest("create", createRequest());
      await flush();
      expect(hostRequests).toEqual([{ action: "list_stores" }]);
      const reply = await windowMessage({
        type: "passkey_pending",
        id: openedId(),
      });
      expect(reply.pending).toEqual({
        kind: "create",
        origin: ORIGIN,
        rpId: "example.com",
        rpName: "Example",
        userName: "alice",
        userDisplayName: "Alice",
        stores: ["personal", "work"],
        passkeys: [],
        lookalikes: [],
      });
    });

    it("creates the passkey in the picked store and answers the page", async () => {
      loadCreate();
      const { replies } = pageRequest("create", createRequest());
      await flush();
      const reply = await windowMessage({
        type: "passkey_save",
        id: openedId(),
        store: "work",
        name: "example.com",
      });
      expect(reply).toEqual({ ok: true, done: true });
      expect(hostRequests.at(-1)).toEqual({
        action: "passkey_create",
        store: "work",
        name: "example.com",
        origin: ORIGIN,
        rp_id: "example.com",
        user_handle: "dXNlcg",
        user_name: "alice",
        user_display_name: "Alice",
        algorithms: [-7],
        exclude_credentials: ["b2xk"],
      });
      expect(replies).toEqual([
        {
          credential: {
            kind: "create",
            id: "bmV3",
            clientDataJSON: base64url(clientData("webauthn.create")),
            attestationObject: "YXR0",
            authenticatorData: "YXV0aA",
            publicKey: "cGs",
            publicKeyAlgorithm: -7,
            credProps: true,
          },
        },
      ]);
    });

    it("rejects an excluded credential as WebAuthn does", async () => {
      loadCreate({ error: "credential_excluded" });
      const { replies } = pageRequest("create", createRequest());
      await flush();
      expect(
        await windowMessage({
          type: "passkey_save",
          id: openedId(),
          store: "work",
          name: "example.com",
        }),
      ).toEqual({ ok: true, done: true });
      expect(replies).toEqual([{ error: "InvalidStateError" }]);
    });

    it("hands other host errors to the window", async () => {
      loadCreate({ error: "passkey_exists", store: "work" });
      const { replies } = pageRequest("create", createRequest());
      await flush();
      expect(
        await windowMessage({
          type: "passkey_save",
          id: openedId(),
          store: "work",
          name: "example.com",
        }),
      ).toEqual({
        ok: true,
        response: { error: "passkey_exists", store: "work" },
      });
      expect(replies).toEqual([]);
    });

    it("still answers the page with a passkey created after the window closed", async () => {
      const reply = held();
      loadCreate(reply.answer);
      const { replies } = pageRequest("create", createRequest());
      await flush();
      const saving = windowMessage({
        type: "passkey_save",
        id: openedId(),
        store: "work",
        name: "example.com",
      });
      await flush();
      api.__emit("windows.onRemoved", 100);
      expect(replies).toEqual([]);
      reply.release({ registration: REGISTRATION });
      expect(await saving).toEqual({ ok: true, done: true });
      expect(replies).toEqual([
        {
          credential: expect.objectContaining({ kind: "create", id: "bmV3" }),
        },
      ]);
      expect(api.windows.remove).not.toHaveBeenCalled();
    });

    it("rejects the request when the save fails after the window closed", async () => {
      const reply = held();
      loadCreate(reply.answer);
      const { replies } = pageRequest("create", createRequest());
      await flush();
      const saving = windowMessage({
        type: "passkey_save",
        id: openedId(),
        store: "work",
        name: "example.com",
      });
      await flush();
      api.__emit("windows.onRemoved", 100);
      reply.release({ error: "passkey_exists", store: "work" });
      await saving;
      expect(replies).toEqual([{ error: "NotAllowedError" }]);
      expect(api.windows.remove).not.toHaveBeenCalled();
    });

    it("rejects the request when the host dies after the window closed", async () => {
      const reply = held();
      loadCreate(reply.answer);
      const { replies } = pageRequest("create", createRequest());
      await flush();
      const saving = windowMessage({
        type: "passkey_save",
        id: openedId(),
        store: "work",
        name: "example.com",
      });
      await flush();
      api.__emit("windows.onRemoved", 100);
      reply.release(new Error("host died"));
      await saving.catch(() => {});
      await flush();
      expect(replies).toEqual([{ error: "NotAllowedError" }]);
    });

    it.each([
      [{ store: "elsewhere", name: "x" }],
      [{ store: "work", name: "   " }],
      [{ store: "work", name: 5 }],
    ])("refuses %j", async (fields) => {
      loadCreate();
      pageRequest("create", createRequest());
      await flush();
      expect(
        await windowMessage({ type: "passkey_save", id: openedId(), ...fields }),
      ).toEqual({ ok: false, error: "invalid passkey registration" });
    });

    it("refuses a sign-in pick for a registration", async () => {
      loadCreate();
      pageRequest("create", createRequest());
      await flush();
      expect(
        await windowMessage({
          type: "passkey_choose",
          id: openedId(),
          store: "work",
          name: "x",
        }),
      ).toEqual({ ok: false, error: "passkey was not offered" });
    });
  });

  describe("reply validation", () => {
    it("refuses features that are not strings", async () => {
      load({
        responder: () => ({ protocol_version: 3, features: [1], stores: [] }),
      });
      const [listener] = api.__onMessageListeners;
      const reply = await new Promise((resolve) =>
        listener({ type: "list_stores" }, POPUP_SENDER, resolve),
      );
      expect(reply.response).toEqual({
        error: "decode_error",
        hint: "`features` is not an array of strings",
      });
    });

    async function viaWindow(answers, message) {
      load({ responder: hostAnswers({ list_stores: LISTING, ...answers }) });
      const kind = message.type === "passkey_choose" ? "get" : "create";
      pageRequest(kind, kind === "get" ? getRequest() : createRequest());
      await flush();
      return windowMessage({ ...message, id: openedId() });
    }

    it.each([
      [{ passkeys: "x" }, "`passkeys` is not an array"],
      [{ passkeys: [null] }, "`passkeys[]` is not an object"],
      [{ passkeys: [{ ...PASSKEY, rp_id: 1 }] }, "`passkeys[].rp_id` is not a string"],
      [{ passkeys: [{ ...PASSKEY, confirm: "yes" }] }, "`passkeys[].confirm` is not a boolean"],
      [{ passkeys: [PASSKEY], lookalikes: [1] }, "`lookalikes` is not an array of strings"],
    ])("treats a malformed passkey_query reply as no answer: %j", async (reply) => {
      load({
        responder: hostAnswers({ list_stores: LISTING, passkey_query: reply }),
      });
      const { replies } = pageRequest("get", getRequest());
      await flush();
      // decode_error replies carry no passkeys, so nothing is offered.
      expect(replies).toEqual([{ decline: true }]);
    });

    it.each([
      [{ assertion: null }, "`assertion` is not an object"],
      [{ assertion: { ...ASSERTION, signature: "+/" } }, "`assertion.signature` is not base64url"],
    ])("refuses a malformed passkey_get reply: %j", async (reply, hint) => {
      const answer = await viaWindow(
        {
          passkey_query: { passkeys: [PASSKEY] },
          passkey_get: reply,
        },
        { type: "passkey_choose", store: "personal", name: "example" },
      );
      expect(answer).toEqual({
        ok: true,
        response: { error: "decode_error", hint },
      });
    });

    it.each([
      [{ registration: { ...REGISTRATION, public_key: 1 } }, "`registration.public_key` is not base64url"],
      [{ registration: { ...REGISTRATION, public_key_algorithm: "es256" } }, "`registration.public_key_algorithm` is not an integer"],
    ])("refuses a malformed passkey_create reply: %j", async (reply, hint) => {
      const answer = await viaWindow(
        { passkey_create: reply },
        { type: "passkey_save", store: "work", name: "example.com" },
      );
      expect(answer).toEqual({
        ok: true,
        response: { error: "decode_error", hint },
      });
    });
  });
});
