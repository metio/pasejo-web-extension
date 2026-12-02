// SPDX-FileCopyrightText: The pasejo Authors
// SPDX-License-Identifier: 0BSD

import { generateKeyPairSync, randomBytes } from "node:crypto";

import { expect, test } from "./fixtures.js";

// Passkeys against the real host. The page is served at
// `https://example.com` by request interception, a secure origin, so
// WebAuthn runs there. The test build holds the optional grant passkeys
// need (see TEST_HOST_PERMISSIONS), so the WebAuthn scripts run on it.
//
// Two tests run against every host: requests pasejo passes on reach the
// browser's own authenticator, here Chromium's virtual authenticator over
// CDP. The round trip through pasejo needs a host that offers passkeys and
// skips itself against one that does not, such as a release without them.

const ORIGIN = "https://example.com";

function b64(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

async function servePage(context) {
  await context.route(`${ORIGIN}/**`, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><html lang=\"en\"><body>passkeys</body></html>",
    }),
  );
}

function worker(context) {
  const [serviceWorker] = context.serviceWorkers();
  return serviceWorker;
}

// The background registers the scripts once it sees the grant; a page
// loaded before that would run without them.
async function waitForPasskeyScripts(context) {
  await expect
    .poll(() =>
      worker(context).evaluate(
        async () => (await chrome.scripting.getRegisteredContentScripts()).length,
      ),
    )
    .toBe(2);
}

// The `features` the host announces in its `list_stores` reply.
async function hostFeatures(context) {
  const reply = await worker(context).evaluate(
    () =>
      new Promise((resolve) => {
        const port = chrome.runtime.connectNative("wtf.metio.pasejo");
        port.onMessage.addListener((message) => {
          resolve(message);
          port.disconnect();
        });
        port.postMessage({ request_id: 1, action: "list_stores" });
      }),
  );
  return reply.features ?? [];
}

async function openPage(context) {
  await servePage(context);
  await waitForPasskeyScripts(context);
  const page = await context.newPage();
  await page.goto(`${ORIGIN}/login`);
  // Positive control: the page script replaced the browser's methods, so
  // a request that reaches the virtual authenticator went through it.
  expect(
    await page.evaluate(() =>
      String(Object.getPrototypeOf(navigator.credentials).get).includes(
        "[native code]",
      ),
    ),
  ).toBe(false);
  return page;
}

async function addVirtualAuthenticator(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return { cdp, authenticatorId };
}

test.beforeEach(async ({ nativeHost }) => {
  expect(nativeHost).toBeTruthy();
});

test("passes a sign-in no store answers to the browser's authenticator", async ({
  context,
}) => {
  const page = await openPage(context);
  const { cdp, authenticatorId } = await addVirtualAuthenticator(page);
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const credentialId = randomBytes(16);
  await cdp.send("WebAuthn.addCredential", {
    authenticatorId,
    credential: {
      credentialId: credentialId.toString("base64"),
      isResidentCredential: false,
      rpId: "example.com",
      privateKey: privateKey
        .export({ format: "der", type: "pkcs8" })
        .toString("base64"),
      signCount: 0,
    },
  });

  const id = await page.evaluate(async (credential) => {
    const result = await navigator.credentials.get({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        rpId: "example.com",
        allowCredentials: [
          {
            type: "public-key",
            id: Uint8Array.fromBase64(credential, { alphabet: "base64url" }),
          },
        ],
        userVerification: "discouraged",
      },
    });
    return result.id;
  }, b64(credentialId));

  expect(id).toBe(b64(credentialId));
  const { credentials } = await cdp.send("WebAuthn.getCredentials", {
    authenticatorId,
  });
  expect(credentials[0].signCount).toBe(1);
});

test("passes a registration without ES256 to the browser's authenticator", async ({
  context,
}) => {
  const page = await openPage(context);
  const { cdp, authenticatorId } = await addVirtualAuthenticator(page);

  const algorithm = await page.evaluate(async () => {
    const credential = await navigator.credentials.create({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        rp: { id: "example.com", name: "Example" },
        user: {
          id: crypto.getRandomValues(new Uint8Array(16)),
          name: "alice",
          displayName: "Alice",
        },
        pubKeyCredParams: [{ type: "public-key", alg: -257 }],
      },
    });
    return credential.response.getPublicKeyAlgorithm();
  });

  expect(algorithm).toBe(-257);
  const { credentials } = await cdp.send("WebAuthn.getCredentials", {
    authenticatorId,
  });
  expect(credentials).toHaveLength(1);
});

test("registers and signs in with a passkey stored in pasejo", async ({
  context,
}) => {
  test.skip(
    !(await hostFeatures(context)).includes("passkeys"),
    "the host does not offer passkeys",
  );
  const page = await openPage(context);
  const name = `e2e-${Date.now()}`;

  // Registration: the window opens, the user picks the store and a name.
  const passkeyWindow = context.waitForEvent("page", (opened) =>
    opened.url().includes("/passkey/passkey.html"),
  );
  await page.evaluate(() => {
    window.registration = navigator.credentials
      .create({
        publicKey: {
          challenge: crypto.getRandomValues(new Uint8Array(32)),
          rp: { id: "example.com", name: "Example" },
          user: {
            id: crypto.getRandomValues(new Uint8Array(16)),
            name: "alice@example.com",
            displayName: "Alice",
          },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          authenticatorSelection: { residentKey: "required" },
          extensions: { credProps: true },
        },
      })
      .then((credential) => ({
        json: credential.toJSON(),
        instance: credential instanceof PublicKeyCredential,
        extensions: credential.getClientExtensionResults(),
      }));
  });
  const createWindow = await passkeyWindow;
  await expect(createWindow.locator("#heading")).toHaveText(
    "Save a passkey for Example",
  );
  await createWindow.locator("#store").selectOption("test");
  await createWindow.locator("#name").fill(name);
  await createWindow.locator("#save").click();

  const registration = await page.evaluate(() => window.registration);
  expect(registration.instance).toBe(true);
  expect(registration.extensions).toEqual({ credProps: { rk: true } });
  expect(registration.json.response.publicKeyAlgorithm).toBe(-7);
  const createData = JSON.parse(
    Buffer.from(registration.json.response.clientDataJSON, "base64url"),
  );
  expect(createData).toMatchObject({ type: "webauthn.create", origin: ORIGIN });

  // Sign-in: the window lists the passkey; picking it signs.
  const signInWindow = context.waitForEvent("page", (opened) =>
    opened.url().includes("/passkey/passkey.html"),
  );
  await page.evaluate(() => {
    window.assertion = navigator.credentials
      .get({
        publicKey: {
          challenge: crypto.getRandomValues(new Uint8Array(32)),
          rpId: "example.com",
        },
      })
      .then((credential) => credential.toJSON());
  });
  const getWindow = await signInWindow;
  await getWindow.locator("#passkeys li", { hasText: name }).click();

  const assertion = await page.evaluate(() => window.assertion);
  expect(assertion.id).toBe(registration.json.id);

  // The signature verifies with the key the registration returned, over
  // authenticator data for example.com with user presence, backup
  // eligibility and backup state set and user verification clear.
  const verdict = await page.evaluate(
    async ({ publicKey, response }) => {
      const decode = (text) =>
        Uint8Array.fromBase64(text, { alphabet: "base64url" });
      const authData = decode(response.authenticatorData);
      const clientData = decode(response.clientDataJSON);
      const der = decode(response.signature);
      // DER ECDSA signature to the raw r || s form WebCrypto verifies.
      const integer = (offset) => {
        const length = der[offset + 1];
        const bytes = der.slice(offset + 2, offset + 2 + length);
        const trimmed = bytes.slice(Math.max(0, bytes.length - 32));
        const out = new Uint8Array(32);
        out.set(trimmed, 32 - trimmed.length);
        return { value: out, next: offset + 2 + length };
      };
      const r = integer(2);
      const s = integer(r.next);
      const raw = new Uint8Array([...r.value, ...s.value]);
      const key = await crypto.subtle.importKey(
        "spki",
        decode(publicKey),
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"],
      );
      const clientHash = new Uint8Array(
        await crypto.subtle.digest("SHA-256", clientData),
      );
      const signed = new Uint8Array([...authData, ...clientHash]);
      const rpHash = new Uint8Array(
        await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode("example.com"),
        ),
      );
      return {
        valid: await crypto.subtle.verify(
          { name: "ECDSA", hash: "SHA-256" },
          key,
          raw,
          signed,
        ),
        rpHash: authData.slice(0, 32).every((byte, i) => byte === rpHash[i]),
        flags: authData[32],
        clientData: JSON.parse(new TextDecoder().decode(clientData)),
      };
    },
    {
      publicKey: registration.json.response.publicKey,
      response: assertion.response,
    },
  );
  expect(verdict.valid).toBe(true);
  expect(verdict.rpHash).toBe(true);
  expect(verdict.flags & 0x01).toBe(0x01);
  expect(verdict.flags & 0x04).toBe(0);
  expect(verdict.flags & 0x18).toBe(0x18);
  expect(verdict.clientData).toMatchObject({
    type: "webauthn.get",
    origin: ORIGIN,
    crossOrigin: false,
  });
});
