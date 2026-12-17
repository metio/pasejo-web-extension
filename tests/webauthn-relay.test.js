// SPDX-FileCopyrightText: The pasejo Authors
// SPDX-License-Identifier: 0BSD

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadClassicScript } from "./helpers/load-script.js";
import { makeApiMock } from "./helpers/mock-api.js";

describe("content/webauthn-relay.js", () => {
  let api;
  let posted;
  // The background's half of every port the relay opens.
  let backgroundPorts;
  // The relay's window listeners, removed after each test so a reload
  // starts with only its own.
  let listeners;

  beforeEach(() => {
    listeners = [];
    const add = window.addEventListener.bind(window);
    vi.spyOn(window, "addEventListener").mockImplementation((type, fn, opts) => {
      listeners.push([type, fn]);
      add(type, fn, opts);
    });
    vi.useFakeTimers();
    api = makeApiMock();
    globalThis.chrome = api;
    backgroundPorts = [];
    api.runtime.onConnect.addListener((port) => {
      const received = [];
      port.onMessage.addListener((message) => received.push(message));
      backgroundPorts.push({ port, received });
    });
    posted = [];
    vi.spyOn(window, "postMessage").mockImplementation((message, target) => {
      posted.push({ message, target });
    });
    loadClassicScript("src/content/webauthn-relay.js");
  });

  afterEach(() => {
    for (const [type, fn] of listeners) {
      window.removeEventListener(type, fn);
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete globalThis.chrome;
  });

  function fromPage(data, source = window) {
    window.dispatchEvent(new MessageEvent("message", { data, source }));
  }

  function request(id = "r1", options = { publicKey: { challenge: "AA" } }) {
    fromPage({ type: "pasejo:webauthn-request", id, kind: "get", options });
  }

  it("opens one port per request and forwards a plain copy", () => {
    request();
    expect(api.runtime.connect).toHaveBeenCalledWith({ name: "pasejo_passkey" });
    expect(backgroundPorts).toHaveLength(1);
    expect(backgroundPorts[0].received).toEqual([
      {
        type: "request",
        kind: "get",
        options: { publicKey: { challenge: "AA" } },
      },
    ]);
  });

  it("forwards a request without options as null", () => {
    fromPage({ type: "pasejo:webauthn-request", id: "r2", kind: "create" });
    expect(backgroundPorts[0].received[0]).toEqual({
      type: "request",
      kind: "create",
      options: null,
    });
  });

  it("answers the page with the background's reply and closes the port", () => {
    request();
    const { port } = backgroundPorts[0];
    const disconnected = vi.fn();
    port.onDisconnect.addListener(disconnected);
    port.postMessage({ decline: true });
    expect(posted).toEqual([
      {
        message: { type: "pasejo:webauthn-reply", id: "r1", reply: { decline: true } },
        target: "/",
      },
    ]);
    expect(disconnected).toHaveBeenCalled();
  });

  it("rejects when the background goes away without answering", () => {
    request();
    backgroundPorts[0].port.disconnect();
    expect(posted.map((p) => p.message)).toEqual([
      {
        type: "pasejo:webauthn-reply",
        id: "r1",
        reply: { error: "NotAllowedError" },
      },
    ]);
  });

  // A tab that was open while the extension was updated, reloaded or
  // disabled keeps the relay, but its extension context is gone and
  // `runtime.connect` throws.
  it("declines when the background cannot be reached", () => {
    api.runtime.connect.mockImplementationOnce(() => {
      throw new Error("Extension context invalidated.");
    });
    request("x");
    expect(posted.map((p) => p.message)).toEqual([
      { type: "pasejo:webauthn-reply", id: "x", reply: { decline: true } },
    ]);
    vi.advanceTimersByTime(60_000);
    expect(posted).toHaveLength(1);
  });

  it("declines and closes the port when the request cannot be sent", () => {
    const disconnect = vi.fn();
    api.runtime.connect.mockImplementationOnce(() => ({
      onMessage: { addListener: vi.fn() },
      onDisconnect: { addListener: vi.fn() },
      postMessage: vi.fn(() => {
        throw new Error("Attempting to use a disconnected port object");
      }),
      disconnect,
    }));
    request("y");
    expect(posted.map((p) => p.message)).toEqual([
      { type: "pasejo:webauthn-reply", id: "y", reply: { decline: true } },
    ]);
    expect(disconnect).toHaveBeenCalled();
    // The id is free again, so the page may ask once more.
    request("y");
    expect(backgroundPorts).toHaveLength(1);
  });

  it("keeps the background awake while the request is open", () => {
    request();
    vi.advanceTimersByTime(20_000);
    expect(backgroundPorts[0].received.at(-1)).toEqual({ type: "keepalive" });
    backgroundPorts[0].port.postMessage({ decline: true });
    const count = backgroundPorts[0].received.length;
    vi.advanceTimersByTime(60_000);
    expect(backgroundPorts[0].received).toHaveLength(count);
  });

  it("closes the port when the page aborts", () => {
    request();
    const { port } = backgroundPorts[0];
    const disconnected = vi.fn();
    port.onDisconnect.addListener(disconnected);
    fromPage({ type: "pasejo:webauthn-abort", id: "r1" });
    expect(disconnected).toHaveBeenCalled();
    fromPage({ type: "pasejo:webauthn-abort", id: "r1" });
    expect(posted).toEqual([]);
  });

  it("relays a repeated id once and ignores everything else", () => {
    request("r1");
    request("r1");
    fromPage({ type: "pasejo:webauthn-request", id: 5 });
    fromPage("text");
    fromPage({ type: "pasejo:webauthn-request", id: "r9" }, null);
    fromPage({ type: "pasejo:webauthn-reply", id: "r3" });
    expect(backgroundPorts).toHaveLength(1);
  });
});
