// SPDX-FileCopyrightText: The pasejo Authors
// SPDX-License-Identifier: 0BSD

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { loadClassicScript } from "./helpers/load-script.js";

const TOP = Object.freeze({ frameId: 0, origin: "https://login.example.com" });

function b64(bytes) {
  return new Uint8Array(bytes).toBase64({
    alphabet: "base64url",
    omitPadding: true,
  });
}

const CHALLENGE = b64([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
const USER = b64([7, 7, 7]);

function getOptions(publicKey = {}, rest = {}) {
  return { ...rest, publicKey: { challenge: CHALLENGE, ...publicKey } };
}

function createOptions(publicKey = {}, rest = {}) {
  return {
    ...rest,
    publicKey: {
      challenge: CHALLENGE,
      rp: { id: "example.com", name: "Example" },
      user: { id: USER, name: "alice", displayName: "Alice" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      ...publicKey,
    },
  };
}

describe("passkeys.js", () => {
  let P;

  beforeEach(() => {
    loadClassicScript("src/protocol.js");
    loadClassicScript("src/passkeys.js");
    P = globalThis.PASEJO_PASSKEYS;
  });

  afterEach(() => {
    delete globalThis.PASEJO;
    delete globalThis.PASEJO_PASSKEYS;
  });

  it("freezes its exports", () => {
    expect(Object.isFrozen(P)).toBe(true);
    expect(P.PASSKEY_ORIGINS).toEqual(["https://*/*", "http://*.localhost/*"]);
    expect(Object.isFrozen(P.SCRIPT_IDS)).toBe(true);
  });

  describe("base64url", () => {
    it("round-trips bytes without padding", () => {
      const bytes = new Uint8Array([251, 255, 0, 1]);
      const text = P.toBase64Url(bytes);
      expect(text).toBe("-_8AAQ");
      expect([...P.fromBase64Url(text)]).toEqual([...bytes]);
    });

    it("refuses what is not unpadded base64url", () => {
      expect(P.fromBase64Url(42)).toBeNull();
      expect(P.fromBase64Url("ab+/")).toBeNull();
      expect(P.fromBase64Url("AAAA=")).toBeNull();
      // One leftover character cannot encode a byte.
      expect(P.fromBase64Url("A")).toBeNull();
      // Trailing bits set: decodable, yet not the encoding of its bytes.
      expect(P.fromBase64Url("AB")).toBeNull();
    });
  });

  describe("originHost", () => {
    it.each([
      ["https://example.com", "example.com"],
      ["https://example.com:8443", "example.com"],
      ["http://localhost:3000", "localhost"],
      ["http://app.localhost", "app.localhost"],
    ])("accepts %s", (origin, host) => {
      expect(P.originHost(origin)).toBe(host);
    });

    it.each([
      "http://example.com",
      "https://192.168.1.1",
      "https://[::1]",
      "ftp://example.com",
      "file:///etc/passwd",
      "not a url",
      undefined,
    ])("refuses %s", (origin) => {
      expect(P.originHost(origin)).toBeNull();
    });
  });

  describe("rpIdPermitted", () => {
    it("accepts the host and its suffixes at a label boundary", () => {
      expect(P.rpIdPermitted("login.example.com", "login.example.com")).toBe(true);
      expect(P.rpIdPermitted("example.com", "login.example.com")).toBe(true);
    });

    it.each([
      [42, "example.com"],
      ["Example.com", "example.com"],
      ["", "example.com"],
      [".example.com", "a.example.com"],
      ["example.com.", "example.com"],
      ["ample.com", "example.com"],
      ["other.com", "example.com"],
      ["login.example.com", "example.com"],
    ])("refuses %s on %s", (rpId, host) => {
      expect(P.rpIdPermitted(rpId, host)).toBe(false);
    });
  });

  describe("supportsPasskeys", () => {
    it("needs a known protocol version and the passkeys feature", () => {
      expect(
        P.supportsPasskeys({ protocol_version: 3, features: ["passkeys"] }),
      ).toBe(true);
    });

    it.each([
      [null],
      [{ error: "decode_error", protocol_version: 3, features: ["passkeys"] }],
      [{ protocol_version: 1, features: ["passkeys"] }],
      [{ protocol_version: 3 }],
      [{ protocol_version: 3, features: [] }],
    ])("refuses %j", (reply) => {
      expect(P.supportsPasskeys(reply)).toBe(false);
    });
  });

  describe("hostCreates", () => {
    const PLAIN = { protocol_version: 3, features: ["passkeys"] };
    const ML_DSA = { protocol_version: 3, features: ["passkeys", "passkeys-ml-dsa"] };

    it("creates ES256 on every host and ML-DSA only with the feature", () => {
      expect(P.createdAlgorithms(PLAIN)).toEqual([-7]);
      expect(P.createdAlgorithms(ML_DSA)).toEqual([-50, -49, -7]);
    });

    it.each([
      [[-7], PLAIN, true],
      [[-50, -49], PLAIN, false],
      [[-49], ML_DSA, true],
      [[-50, -257], ML_DSA, true],
      [[-257, -8], ML_DSA, false],
    ])("algorithms %j on %j: %s", (algorithms, reply, expected) => {
      expect(P.hostCreates({ algorithms }, reply)).toBe(expected);
    });
  });

  it("lists the store names of a list_stores reply", () => {
    expect(P.storeNames(undefined)).toEqual([]);
    expect(P.storeNames({ stores: "x" })).toEqual([]);
    expect(
      P.storeNames({
        stores: [{ name: "a" }, null, { name: "" }, { name: 3 }, { name: "b" }],
      }),
    ).toEqual(["a", "b"]);
  });

  it("serializes client data in WebAuthn's member order", () => {
    expect(P.clientDataJSON("webauthn.get", "abc", "https://example.com")).toBe(
      '{"type":"webauthn.get","challenge":"abc","origin":"https://example.com","crossOrigin":false}',
    );
  });

  it("hashes text with SHA-256", async () => {
    const hash = await P.sha256("abc");
    expect(P.toBase64Url(hash)).toBe(
      "ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0",
    );
  });

  describe("examine", () => {
    it("normalizes a sign-in", () => {
      const options = getOptions({
        rpId: "example.com",
        allowCredentials: [
          { type: "public-key", id: USER },
          { type: "other", id: "!" },
        ],
      });
      expect(P.examine("get", options, TOP)).toEqual({
        kind: "get",
        origin: TOP.origin,
        rpId: "example.com",
        challenge: CHALLENGE,
        allowCredentials: [USER],
        credProps: false,
      });
    });

    it("takes the origin's host as RP ID by default", () => {
      expect(P.examine("get", getOptions(), TOP).rpId).toBe("login.example.com");
      expect(P.examine("create", createOptions({ rp: {} }), TOP)).toMatchObject({
        rpId: "login.example.com",
        rpName: "",
      });
    });

    it("normalizes a registration", () => {
      const options = createOptions(
        {
          excludeCredentials: [{ type: "public-key", id: USER }],
          authenticatorSelection: { residentKey: "required" },
          extensions: { credProps: true },
        },
        { mediation: "required" },
      );
      expect(P.examine("create", options, TOP)).toEqual({
        kind: "create",
        origin: TOP.origin,
        rpId: "example.com",
        rpName: "Example",
        challenge: CHALLENGE,
        userHandle: USER,
        userName: "alice",
        userDisplayName: "Alice",
        algorithms: [-7],
        excludeCredentials: [USER],
        credProps: true,
      });
    });

    it("passes on registrations that offer only ML-DSA", () => {
      const request = P.examine(
        "create",
        createOptions({ pubKeyCredParams: [{ type: "public-key", alg: -50 }, { type: "public-key", alg: -49 }] }),
        TOP,
      );
      expect(request.algorithms).toEqual([-50, -49]);
    });

    it("reads an empty pubKeyCredParams as ES256 and RS256", () => {
      const request = P.examine(
        "create",
        createOptions({ pubKeyCredParams: [], user: { id: USER } }),
        TOP,
      );
      expect(request.algorithms).toEqual([-7, -257]);
      expect(request.userName).toBe("");
      expect(request.userDisplayName).toBe("");
    });

    it.each([
      ["a subframe", "get", getOptions(), { frameId: 3, origin: TOP.origin }],
      ["no sender", "get", getOptions(), undefined],
      ["an insecure origin", "get", getOptions(), { frameId: 0, origin: "http://example.com" }],
      ["a missing publicKey", "get", {}, TOP],
      ["a non-object request", "get", null, TOP],
      ["conditional mediation", "get", getOptions({}, { mediation: "conditional" }), TOP],
      ["silent mediation", "get", getOptions({}, { mediation: "silent" }), TOP],
      ["a missing challenge", "get", { publicKey: {} }, TOP],
      ["a foreign RP ID", "get", getOptions({ rpId: "other.com" }), TOP],
      ["required user verification", "get", getOptions({ userVerification: "required" }), TOP],
      ["a malformed allow list", "get", getOptions({ allowCredentials: "x" }), TOP],
      ["a malformed credential id", "get", getOptions({ allowCredentials: [{ type: "public-key", id: "+" }] }), TOP],
      ["a non-object allow entry", "get", getOptions({ allowCredentials: [null] }), TOP],
      ["an unknown kind", "store", getOptions(), TOP],
      ["a missing rp", "create", createOptions({ rp: null }), TOP],
      ["a missing user", "create", createOptions({ user: "alice" }), TOP],
      ["a foreign rp.id", "create", createOptions({ rp: { id: "other.com" } }), TOP],
      ["a malformed selection", "create", createOptions({ authenticatorSelection: [] }), TOP],
      ["required user verification", "create", createOptions({ authenticatorSelection: { userVerification: "required" } }), TOP],
      ["a cross-platform authenticator", "create", createOptions({ authenticatorSelection: { authenticatorAttachment: "cross-platform" } }), TOP],
      ["malformed params", "create", createOptions({ pubKeyCredParams: "x" }), TOP],
      ["a param without alg", "create", createOptions({ pubKeyCredParams: [{ type: "public-key" }] }), TOP],
      ["no known algorithm", "create", createOptions({ pubKeyCredParams: [{ type: "public-key", alg: -257 }, { type: "other", alg: -7 }] }), TOP],
      ["a malformed exclude list", "create", createOptions({ excludeCredentials: "x" }), TOP],
      ["a user handle over 64 bytes", "create", createOptions({ user: { id: b64(new Array(65).fill(1)) } }), TOP],
      ["an overlong user name", "create", createOptions({ user: { id: USER, name: "a".repeat(1025) } }), TOP],
      ["a non-text display name", "create", createOptions({ user: { id: USER, displayName: 5 } }), TOP],
      ["a non-text rp name", "create", createOptions({ rp: { name: 5 } }), TOP],
    ])("declines %s", (_label, kind, options, sender) => {
      expect(P.examine(kind, options, sender).decline).toBeTypeOf("string");
    });

    it("declines more credentials than it accepts", () => {
      const many = Array.from({ length: 65 }, () => ({ type: "public-key", id: USER }));
      expect(P.examine("get", getOptions({ allowCredentials: many }), TOP)).toEqual({
        decline: "malformed",
      });
    });
  });
});
