// SPDX-FileCopyrightText: The pasejo Authors
// SPDX-License-Identifier: 0BSD

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadClassicScript } from "./helpers/load-script.js";
import { makeApiMock } from "./helpers/mock-api.js";
import { loadPageBody } from "./helpers/page-dom.js";

const PASSKEY = Object.freeze({
  name: "example",
  store: "personal",
  rp_id: "example.com",
  user_name: "alice",
  credential_id: "Y3JlZA",
  confirm: false,
});

const SIGN_IN = Object.freeze({
  kind: "get",
  origin: "https://login.example.com",
  rpId: "example.com",
  rpName: "",
  userName: "",
  userDisplayName: "",
  stores: ["personal", "work"],
  passkeys: [PASSKEY],
  lookalikes: [],
});

const REGISTRATION = Object.freeze({
  kind: "create",
  origin: "https://login.example.com",
  rpId: "example.com",
  rpName: "Example",
  userName: "alice",
  userDisplayName: "Alice",
  stores: ["personal", "work"],
  passkeys: [],
  lookalikes: [],
});

async function flush() {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

describe("passkey/passkey.js", () => {
  let api;
  let page;
  let sent;

  // `answers` maps a message type to the background's reply, or to a
  // function computing it.
  async function setUp(answers) {
    api = makeApiMock();
    globalThis.chrome = api;
    sent = [];
    api.runtime.sendMessage = vi.fn(async (message) => {
      sent.push(message);
      const answer = answers[message.type];
      return typeof answer === "function" ? answer(message) : answer;
    });
    window.location.hash = "#req-1";
    loadPageBody(document, "src/passkey/passkey.html");
    loadClassicScript("src/protocol.js");
    loadClassicScript("src/passkeys.js");
    page = loadClassicScript("src/passkey/passkey.js", {
      expose: ["elements", "state", "CONFIRM_ARM_DELAY_MS"],
    });
    await flush();
  }

  function rows() {
    return [...page.elements.passkeys.querySelectorAll("li")];
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete globalThis.PASEJO;
    delete globalThis.PASEJO_PASSKEYS;
    delete globalThis.chrome;
    document.body.innerHTML = "";
  });

  describe("sign-in", () => {
    it("lists the passkeys the host offered", async () => {
      await setUp({ passkey_pending: { ok: true, pending: SIGN_IN } });
      expect(sent[0]).toEqual({ type: "passkey_pending", id: "req-1" });
      expect(page.elements.origin.textContent).toBe("https://login.example.com");
      expect(page.elements.heading.textContent).toBe(
        "Sign in to example.com with a passkey",
      );
      expect(page.elements.passkeys.hidden).toBe(false);
      expect(page.elements.create.hidden).toBe(true);
      expect(page.elements.warning.hidden).toBe(true);
      expect(page.elements.status.textContent).toBe(
        "Pick the passkey to sign in with.",
      );
      expect(page.elements.fallback.textContent).toBe("Use another authenticator");
      const [row] = rows();
      expect(row.getAttribute("aria-label")).toBe("Sign in as alice");
      expect(row.textContent).toBe("aliceexamplestore: personal");
    });

    it("names a passkey without a user name by its own name", async () => {
      await setUp({
        passkey_pending: {
          ok: true,
          pending: { ...SIGN_IN, passkeys: [{ ...PASSKEY, user_name: "" }] },
        },
      });
      expect(rows()[0].querySelector(".name").textContent).toBe("example");
    });

    it("warns about look-alikes when nothing matched", async () => {
      await setUp({
        passkey_pending: {
          ok: true,
          pending: { ...SIGN_IN, passkeys: [], lookalikes: ["exarnple.com", "examp1e.com"] },
        },
      });
      expect(page.elements.warning.hidden).toBe(false);
      expect(page.elements.warning.textContent).toContain(
        "exarnple.com, examp1e.com",
      );
      expect(page.elements.passkeys.hidden).toBe(true);
      expect(page.elements.status.textContent).toBe(
        "No passkey in pasejo for example.com.",
      );
    });

    it("signs with the picked passkey and waits for the window to close", async () => {
      await setUp({
        passkey_pending: { ok: true, pending: SIGN_IN },
        passkey_choose: { ok: true, done: true },
      });
      rows()[0].click();
      expect(page.elements.status.classList.contains("waiting")).toBe(true);
      await flush();
      expect(sent.at(-1)).toEqual({
        type: "passkey_choose",
        store: "personal",
        name: "example",
        id: "req-1",
      });
      expect(page.elements.cancel.disabled).toBe(true);
      expect(page.state.busy).toBe(true);
    });

    it("sends one pick while one is in flight", async () => {
      await setUp({
        passkey_pending: { ok: true, pending: SIGN_IN },
        passkey_choose: { ok: true, done: true },
      });
      rows()[0].click();
      rows()[0].click();
      await flush();
      expect(sent.filter((m) => m.type === "passkey_choose")).toHaveLength(1);
    });

    it.each([
      [{ error: "passkeys_refused" }, "The store refuses passkeys"],
      [{ error: "not_matched", hint: "why" }, "The host did not release this credential for this site. Refresh and pick the match again. (why)"],
      [{ error: "brand_new" }, "Host returned brand_new."],
    ])("shows the host's error %j and lets the user pick again", async (response, copy) => {
      await setUp({
        passkey_pending: { ok: true, pending: SIGN_IN },
        passkey_choose: { ok: true, response },
      });
      rows()[0].click();
      await flush();
      expect(page.elements.status.textContent).toContain(copy);
      expect(page.elements.status.getAttribute("role")).toBe("alert");
      expect(page.state.busy).toBe(false);
      expect(page.elements.cancel.disabled).toBe(false);
    });

    it.each([
      [{ ok: false, error: "busy" }, "Could not reach the host: busy"],
      [{ ok: false }, "Could not reach the host: background error"],
      [undefined, "Could not reach the host: background error"],
    ])("reports a failed round-trip %j", async (reply, copy) => {
      await setUp({
        passkey_pending: { ok: true, pending: SIGN_IN },
        passkey_choose: reply,
      });
      rows()[0].click();
      await flush();
      expect(page.elements.status.textContent).toBe(copy);
    });

    it("picks with Enter or Space on the row only", async () => {
      await setUp({
        passkey_pending: { ok: true, pending: SIGN_IN },
        passkey_choose: { ok: true, response: { error: "not_matched" } },
      });
      const [row] = rows();
      row.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
      row
        .querySelector(".name")
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      expect(sent).toHaveLength(1);
      row.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await flush();
      row.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
      await flush();
      expect(sent.filter((m) => m.type === "passkey_choose")).toHaveLength(2);
    });

    it("asks before signing with a passkey whose login asks to be confirmed", async () => {
      vi.useFakeTimers();
      await setUp({
        passkey_pending: {
          ok: true,
          pending: { ...SIGN_IN, passkeys: [{ ...PASSKEY, confirm: true }] },
        },
        passkey_choose: { ok: true, done: true },
      });
      const [row] = rows();
      row.click();
      row.click();
      expect(row.querySelectorAll(".confirm")).toHaveLength(1);
      expect(row.querySelector(".confirm-text").textContent).toBe(
        "Sign in to example.com with example? This login asks to be confirmed every time.",
      );
      const [confirm, dismiss] = row.querySelectorAll(".confirm button");
      expect(confirm.textContent).toBe("Sign in now");
      confirm.click();
      expect(sent.filter((m) => m.type === "passkey_choose")).toHaveLength(0);
      vi.advanceTimersByTime(page.CONFIRM_ARM_DELAY_MS);
      confirm.click();
      await flush();
      expect(sent.filter((m) => m.type === "passkey_choose")).toHaveLength(1);
      dismiss.click();
      expect(row.querySelector(".confirm")).toBeNull();
    });
  });

  describe("registration", () => {
    it("offers the stores and the RP ID as the name", async () => {
      await setUp({ passkey_pending: { ok: true, pending: REGISTRATION } });
      expect(page.elements.heading.textContent).toBe("Save a passkey for Example");
      expect(page.elements.account.hidden).toBe(false);
      expect(page.elements.account.textContent).toBe("Account: alice");
      expect([...page.elements.store.options].map((o) => o.value)).toEqual([
        "personal",
        "work",
      ]);
      expect(page.elements.name.value).toBe("example.com");
      expect(page.elements.create.hidden).toBe(false);
      expect(page.elements.passkeys.hidden).toBe(true);
    });

    it("falls back to the RP ID and the display name", async () => {
      await setUp({
        passkey_pending: {
          ok: true,
          pending: { ...REGISTRATION, rpName: "", userName: "" },
        },
      });
      expect(page.elements.heading.textContent).toBe(
        "Save a passkey for example.com",
      );
      expect(page.elements.account.textContent).toBe("Account: Alice");
    });

    it("shows no account the site did not name", async () => {
      await setUp({
        passkey_pending: {
          ok: true,
          pending: { ...REGISTRATION, userName: "", userDisplayName: "" },
        },
      });
      expect(page.elements.account.hidden).toBe(true);
    });

    it("saves under the trimmed name in the picked store", async () => {
      await setUp({
        passkey_pending: { ok: true, pending: REGISTRATION },
        passkey_save: { ok: true, done: true },
      });
      page.elements.store.value = "work";
      page.elements.name.value = "  site  ";
      page.elements.create.dispatchEvent(
        new Event("submit", { cancelable: true }),
      );
      await flush();
      expect(sent.at(-1)).toEqual({
        type: "passkey_save",
        store: "work",
        name: "site",
        id: "req-1",
      });
    });

    it("asks for a name before saving", async () => {
      await setUp({ passkey_pending: { ok: true, pending: REGISTRATION } });
      page.elements.name.value = "   ";
      page.elements.create.dispatchEvent(
        new Event("submit", { cancelable: true }),
      );
      expect(page.elements.status.textContent).toBe("Name the passkey.");
      expect(sent).toHaveLength(1);
    });
  });

  describe("dismissal", () => {
    it.each([
      ["fallback", true],
      ["cancel", false],
    ])("%s tells the background", async (button, fallback) => {
      await setUp({
        passkey_pending: { ok: true, pending: SIGN_IN },
        passkey_dismiss: { ok: true, done: true },
      });
      page.elements[button].click();
      await flush();
      expect(sent.at(-1)).toEqual({ type: "passkey_dismiss", fallback, id: "req-1" });
      expect(page.elements.fallback.disabled).toBe(true);
    });

    it("closes itself when the background no longer knows the request", async () => {
      await setUp({
        passkey_pending: { ok: true, pending: SIGN_IN },
        passkey_dismiss: { ok: false, error: "unknown passkey request" },
      });
      const close = vi.spyOn(window, "close").mockImplementation(() => {});
      page.elements.cancel.click();
      await flush();
      expect(close).toHaveBeenCalled();
    });

    it("says so when the request has ended before the window opened", async () => {
      await setUp({ passkey_pending: { ok: false, error: "unknown passkey request" } });
      expect(page.elements.status.textContent).toBe(
        "This passkey request has ended. Close this window.",
      );
      expect(page.elements.fallback.disabled).toBe(true);
    });
  });
});
