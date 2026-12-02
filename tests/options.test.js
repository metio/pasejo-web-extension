// SPDX-FileCopyrightText: The pasejo Authors
// SPDX-License-Identifier: 0BSD

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadClassicScript } from "./helpers/load-script.js";
import { makeApiMock } from "./helpers/mock-api.js";
import { loadPageBody } from "./helpers/page-dom.js";

const PERMISSION = { origins: ["https://*/*", "http://*.localhost/*"] };
const SUPPORTED = {
  ok: true,
  response: { protocol_version: 3, features: ["passkeys"], stores: [] },
};
const UNSUPPORTED = {
  ok: true,
  response: { protocol_version: 3, stores: [] },
};

async function flush() {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

describe("options/options.js", () => {
  let api;
  let checkbox;
  let status;

  async function setUp({ granted, listing }) {
    api = makeApiMock();
    globalThis.chrome = api;
    api.permissions.contains.mockResolvedValue(granted);
    api.runtime.sendMessage = vi.fn(async () => {
      if (listing instanceof Error) {
        throw listing;
      }
      return listing;
    });
    loadPageBody(document, "src/options/options.html");
    loadClassicScript("src/protocol.js");
    loadClassicScript("src/passkeys.js");
    loadClassicScript("src/options/options.js");
    await flush();
    checkbox = document.getElementById("passkeys");
    status = document.getElementById("status");
  }

  function toggle(checked) {
    checkbox.checked = checked;
    checkbox.dispatchEvent(new Event("change"));
  }

  afterEach(() => {
    vi.restoreAllMocks();
    delete globalThis.PASEJO;
    delete globalThis.PASEJO_PASSKEYS;
    delete globalThis.chrome;
    document.body.innerHTML = "";
  });

  it("shows the grant and localizes the page", async () => {
    await setUp({ granted: true, listing: SUPPORTED });
    expect(api.permissions.contains).toHaveBeenCalledWith(PERMISSION);
    expect(api.runtime.sendMessage).toHaveBeenCalledWith({ type: "list_stores" });
    expect(checkbox.checked).toBe(true);
    expect(checkbox.disabled).toBe(false);
    expect(status.textContent).toBe("");
    expect(document.querySelector("h1").textContent).toBe("Passkeys");
  });

  it.each([
    [UNSUPPORTED],
    [{ ok: false, error: "x" }],
    [undefined],
    [new Error("no host")],
  ])("cannot be turned on without a host that serves passkeys: %j", async (listing) => {
    await setUp({ granted: false, listing });
    expect(checkbox.disabled).toBe(true);
    expect(status.textContent).toBe(
      "The installed pasejo does not offer passkeys. Update pasejo to use them.",
    );
  });

  it("can still be turned off when the host lost passkeys", async () => {
    await setUp({ granted: true, listing: UNSUPPORTED });
    expect(checkbox.checked).toBe(true);
    expect(checkbox.disabled).toBe(false);
  });

  it("requests the grant within the change event", async () => {
    await setUp({ granted: false, listing: SUPPORTED });
    toggle(true);
    expect(api.permissions.request).toHaveBeenCalledWith(PERMISSION);
    await flush();
    expect(checkbox.checked).toBe(true);
  });

  it("stays off when the user declines the grant", async () => {
    await setUp({ granted: false, listing: SUPPORTED });
    api.permissions.request.mockResolvedValue(false);
    toggle(true);
    await flush();
    expect(checkbox.checked).toBe(false);
  });

  it("removes the grant when turned off", async () => {
    await setUp({ granted: true, listing: SUPPORTED });
    toggle(false);
    expect(api.permissions.remove).toHaveBeenCalledWith(PERMISSION);
    await flush();
    expect(checkbox.checked).toBe(false);
    api.permissions.remove.mockResolvedValue(false);
    toggle(false);
    await flush();
    expect(checkbox.checked).toBe(true);
  });

  it("reverts and says why when the browser refuses", async () => {
    await setUp({ granted: false, listing: SUPPORTED });
    api.permissions.request.mockRejectedValue(new Error("no gesture"));
    toggle(true);
    await flush();
    expect(checkbox.checked).toBe(false);
    expect(status.textContent).toBe("Could not change the permission: no gesture");
    expect(status.classList.contains("error")).toBe(true);
  });
});
