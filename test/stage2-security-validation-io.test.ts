import assert from "node:assert/strict";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { readFileChunk, validateUploadFile } from "../src/file-io.js";
import { sanitizeHeaders, sanitizeText, sanitizeUrl } from "../src/security.js";
import {
  DEFAULT_API_BASE,
  MAX_DESCRIPTION_LENGTH,
  parseAndValidateInputs,
  parseOptionalBoolean,
  resolveApiBase,
  validateInputs,
  type RawActionInputs,
} from "../src/validation.js";

function makeMinimalRawInputs(overrides: Partial<RawActionInputs> = {}): RawActionInputs {
  return {
    apiKey: "super-secret-api-key-123",
    fileId: "file-42",
    filename: "builds/my-mod.zip",
    version: "1.2.3",
    displayName: "",
    description: "",
    category: "",
    archiveExistingVersion: "",
    primaryModManagerDownload: "",
    allowModManagerDownload: "",
    showRequirementsPopup: "",
    updateModVersion: "",
    modId: "",
    changelog: "",
    apiBase: undefined,
    ...overrides,
  };
}

describe("Stage 2: security sanitization", () => {
  it("strips presigned query parameters and credentials from URLs", () => {
    const presigned =
      "https://user:pass@s3.amazonaws.com/bucket/archive.zip?X-Amz-Signature=deadbeef&X-Amz-Credential=AKIA123#frag";
    const sanitized = sanitizeUrl(presigned);
    assert.equal(sanitized, "https://s3.amazonaws.com/bucket/archive.zip?[REDACTED]");
    assert.ok(!sanitized.includes("deadbeef"));
    assert.ok(!sanitized.includes("AKIA123"));
    assert.ok(!sanitized.includes("pass"));
  });

  it("redacts sensitive HTTP headers case-insensitively", () => {
    const headers = sanitizeHeaders({
      apikey: "nm-secret-key",
      Authorization: "Bearer tok-999",
      "X-Amz-Security-Token": "aws-session",
      "Content-Type": "application/json",
      "User-Agent": "Nexus-Mods/upload-action",
    });

    assert.equal(headers["apikey"], "[REDACTED]");
    assert.equal(headers["authorization"], "[REDACTED]");
    assert.equal(headers["x-amz-security-token"], "[REDACTED]");
    assert.equal(headers["content-type"], "application/json");
    assert.equal(headers["user-agent"], "Nexus-Mods/upload-action");
  });

  it("redacts raw and URL-encoded secrets, presigned URLs, and echoed auth headers from text", () => {
    const secret = "nm+key/with=special&chars";
    const raw = [
      `Failed calling https://s3.example.com/part1?X-Amz-Signature=secret-sig`,
      `echoed key=${secret} encoded=${encodeURIComponent(secret)}`,
      `Authorization: Bearer another-secret-token`,
      `apikey: inline-secret`,
    ].join(" | ");

    const sanitized = sanitizeText(raw, [secret]);
    assert.ok(!sanitized.includes(secret));
    assert.ok(!sanitized.includes(encodeURIComponent(secret)));
    assert.ok(!sanitized.includes("secret-sig"));
    assert.ok(!sanitized.includes("another-secret-token"));
    assert.ok(!sanitized.includes("inline-secret"));
  });

  it("truncates excessively long response bodies", () => {
    const longBody = "x".repeat(2000);
    const sanitized = sanitizeText(longBody, [], 100);
    assert.ok(sanitized.length <= 120);
    assert.ok(sanitized.endsWith("...[truncated]"));
  });
});

describe("Stage 2: input parsing and validation", () => {
  it("parses minimal inputs with expected defaults", () => {
    const result = parseAndValidateInputs(makeMinimalRawInputs());
    assert.deepEqual(result.errors, []);
    assert.ok(result.inputs);
    assert.equal(result.inputs.apiBase, DEFAULT_API_BASE);
    assert.equal(result.inputs.name, "my-mod.zip");
    assert.equal(result.inputs.category, "main");
    assert.equal(result.inputs.archiveExistingVersion, false);
    assert.equal(result.inputs.updateModVersion, false);
    assert.equal(result.inputs.primaryModManagerDownload, undefined);
    assert.equal(result.inputs.allowModManagerDownload, undefined);
    assert.equal(result.inputs.showRequirementsPopup, undefined);
    assert.equal(result.inputs.description, undefined);
    assert.equal(result.inputs.modId, undefined);
    assert.equal(result.inputs.changelog, undefined);
  });

  it("parses full valid inputs including optional booleans and changelog", () => {
    const result = parseAndValidateInputs(
      makeMinimalRawInputs({
        displayName: "My Cool Mod",
        description: "Release notes for v1.2.3",
        category: "main",
        archiveExistingVersion: "true",
        primaryModManagerDownload: "TRUE",
        allowModManagerDownload: "False",
        showRequirementsPopup: "true",
        updateModVersion: "True",
        modId: "mod-99",
        changelog: "- Fixed crash on startup",
        apiBase: "http://127.0.0.1:8787/v3/",
      }),
    );

    assert.deepEqual(result.errors, []);
    assert.ok(result.inputs);
    assert.equal(result.inputs.name, "My Cool Mod");
    assert.equal(result.inputs.archiveExistingVersion, true);
    assert.equal(result.inputs.primaryModManagerDownload, true);
    assert.equal(result.inputs.allowModManagerDownload, false);
    assert.equal(result.inputs.showRequirementsPopup, true);
    assert.equal(result.inputs.updateModVersion, true);
    assert.equal(result.inputs.modId, "mod-99");
    assert.equal(result.inputs.changelog, "- Fixed crash on startup");
    assert.equal(result.inputs.apiBase, "http://127.0.0.1:8787/v3");
  });

  it("validates description length at exact 255 vs 256 boundary for ASCII and multibyte UTF-8", () => {
    assert.deepEqual(validateInputs({ description: "a".repeat(MAX_DESCRIPTION_LENGTH) }), []);
    assert.equal(validateInputs({ description: "a".repeat(MAX_DESCRIPTION_LENGTH + 1) }).length, 1);

    // 255 Cyrillic characters (2 bytes each in UTF-8)
    assert.deepEqual(validateInputs({ description: "ї".repeat(MAX_DESCRIPTION_LENGTH) }), []);
    assert.equal(validateInputs({ description: "ї".repeat(MAX_DESCRIPTION_LENGTH + 1) }).length, 1);

    // 255 4-byte emoji characters (surrogate pairs in UTF-16, 255 Unicode code points)
    assert.deepEqual(validateInputs({ description: "🚀".repeat(MAX_DESCRIPTION_LENGTH) }), []);
    assert.equal(validateInputs({ description: "🚀".repeat(MAX_DESCRIPTION_LENGTH + 1) }).length, 1);
  });

  it("rejects changelog without mod_id", () => {
    const result = parseAndValidateInputs(makeMinimalRawInputs({ changelog: "Fixed bug", modId: "" }));
    assert.ok(result.errors.some((e) => e.includes("mod_id")));
    assert.equal(result.inputs, undefined);
  });

  it("rejects invalid file_id, mod_id, category, and primary_mod_manager_download mismatch", () => {
    const result = parseAndValidateInputs(
      makeMinimalRawInputs({
        fileId: "../etc/passwd",
        modId: "bad mod id",
        category: "invalid-cat",
      }),
    );
    assert.ok(result.errors.some((e) => e.includes("file_id")));
    assert.ok(result.errors.some((e) => e.includes("mod_id")));
    assert.ok(result.errors.some((e) => e.includes("category")));

    const mismatch = parseAndValidateInputs(
      makeMinimalRawInputs({
        category: "optional",
        primaryModManagerDownload: "true",
      }),
    );
    assert.ok(mismatch.errors.some((e) => e.includes("primary_mod_manager_download")));
  });

  it("rejects invalid boolean strings", () => {
    assert.throws(() => parseOptionalBoolean("update_mod_version", "yes"), /must be a boolean/);
    const result = parseAndValidateInputs(makeMinimalRawInputs({ archiveExistingVersion: "1" }));
    assert.ok(result.errors.some((e) => e.includes("archive_existing_version")));
  });

  it("validates NEXUSMODS_API_BASE protocol and format", () => {
    assert.equal(resolveApiBase(undefined), DEFAULT_API_BASE);
    assert.equal(resolveApiBase("https://api.nexusmods.com/v3/"), "https://api.nexusmods.com/v3");
    assert.equal(resolveApiBase("http://localhost:3000/v3/"), "http://localhost:3000/v3");
    assert.equal(resolveApiBase("http://127.0.0.1:8080"), "http://127.0.0.1:8080");
    assert.throws(() => resolveApiBase("http://api.nexusmods.com/v3"), /https:/);
    assert.throws(() => resolveApiBase("https://user:pass@api.nexusmods.com/v3"), /credentials/);
    assert.throws(() => resolveApiBase("https://api.nexusmods.com/v3?foo=bar"), /query parameters/);
    assert.throws(() => resolveApiBase("not-a-url"), /Invalid NEXUSMODS_API_BASE/);
  });
});

describe("Stage 2: file I/O validation and chunk reading", () => {
  it("validates regular files and rejects missing, directory, and empty files", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "nexus-upload-test-"));
    try {
      const validFile = path.join(tmpDir, "archive.zip");
      await writeFile(validFile, Buffer.from("hello nexus mods"));
      const validated = await validateUploadFile(validFile);
      assert.equal(validated.sizeBytes, 16);

      const emptyFile = path.join(tmpDir, "empty.zip");
      await writeFile(emptyFile, Buffer.alloc(0));
      await assert.rejects(() => validateUploadFile(emptyFile), /File is empty/);

      await assert.rejects(() => validateUploadFile(tmpDir), /not a regular file/);
      await assert.rejects(() => validateUploadFile(path.join(tmpDir, "missing.zip")), /File not found/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("reads full chunks and trailing partial chunks cleanly", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "nexus-upload-chunk-"));
    try {
      const filePath = path.join(tmpDir, "data.bin");
      const content = Buffer.from("0123456789abcdef");
      await writeFile(filePath, content);

      const handle = await open(filePath, "r");
      try {
        const first = await readFileChunk(handle, 0, 10);
        const second = await readFileChunk(handle, 10, 10);
        assert.equal(first.toString("utf8"), "0123456789");
        assert.equal(second.toString("utf8"), "abcdef");
        await assert.rejects(() => readFileChunk(handle, 16, 10), /Unexpected EOF/);
      } finally {
        await handle.close();
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Stage 2: end-to-end secret masking in run()", () => {
  it("masks api_key via setSecret and prevents leaks in debug logs and error output", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "nexus-upload-secret-"));
    const zipPath = path.join(tmpDir, "mod.zip");
    await writeFile(zipPath, Buffer.from("zip-bytes"));

    const secretKey = "nm_super_secret_token_987654321";
    const originalFetch = globalThis.fetch;
    const originalWrite = process.stdout.write.bind(process.stdout);
    const capturedStdout: string[] = [];

    const savedEnv: Record<string, string | undefined> = {
      ACTIONS_STEP_DEBUG: process.env.ACTIONS_STEP_DEBUG,
      NEXUSMODS_API_BASE: process.env.NEXUSMODS_API_BASE,
      INPUT_API_KEY: process.env.INPUT_API_KEY,
      INPUT_FILE_ID: process.env.INPUT_FILE_ID,
      INPUT_FILENAME: process.env.INPUT_FILENAME,
      INPUT_VERSION: process.env.INPUT_VERSION,
      INPUT_CATEGORY: process.env.INPUT_CATEGORY,
      INPUT_ARCHIVE_EXISTING_VERSION: process.env.INPUT_ARCHIVE_EXISTING_VERSION,
      INPUT_UPDATE_MOD_VERSION: process.env.INPUT_UPDATE_MOD_VERSION,
      INPUT_MOD_ID: process.env.INPUT_MOD_ID,
      INPUT_CHANGELOG: process.env.INPUT_CHANGELOG,
      INPUT_DESCRIPTION: process.env.INPUT_DESCRIPTION,
      INPUT_DISPLAY_NAME: process.env.INPUT_DISPLAY_NAME,
    };

    try {
      process.env.ACTIONS_STEP_DEBUG = "true";
      process.env.NEXUSMODS_API_BASE = "http://127.0.0.1:19999/v3";
      process.env.INPUT_API_KEY = secretKey;
      process.env.INPUT_FILE_ID = "file-1";
      process.env.INPUT_FILENAME = zipPath;
      process.env.INPUT_VERSION = "1.0.0";
      process.env.INPUT_CATEGORY = "main";
      process.env.INPUT_ARCHIVE_EXISTING_VERSION = "false";
      process.env.INPUT_UPDATE_MOD_VERSION = "false";
      delete process.env.INPUT_MOD_ID;
      delete process.env.INPUT_CHANGELOG;
      delete process.env.INPUT_DESCRIPTION;
      delete process.env.INPUT_DISPLAY_NAME;

      globalThis.fetch = (async () =>
        new Response(`Unauthorized for key ${secretKey} at https://s3.example.com/u?X-Amz-Signature=leak123`, {
          status: 401,
        })) as typeof fetch;

      process.stdout.write = ((chunk: string | Uint8Array): boolean => {
        capturedStdout.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
      }) as typeof process.stdout.write;

      const { run } = await import("../src/index.js");
      await run();

      const output = capturedStdout.join("");
      assert.ok(output.includes(`::add-mask::${secretKey}`), "expected core.setSecret mask command");

      // Strip the single intentional ::add-mask:: command and verify zero leaks anywhere else
      const withoutMaskCmd = output.split(`::add-mask::${secretKey}`).join("");
      assert.ok(!withoutMaskCmd.includes(secretKey), "api_key leaked into logs or error output");
      assert.ok(!withoutMaskCmd.includes("leak123"), "presigned URL signature leaked into logs or error output");
      assert.ok(withoutMaskCmd.includes("[REDACTED]"), "expected redacted placeholder in debug/error output");
    } finally {
      process.stdout.write = originalWrite;
      globalThis.fetch = originalFetch;
      process.exitCode = 0;
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Stage 2: security & I/O regression checks", () => {
  it("redacts JSON-quoted auth headers, Basic auth, and malformed URL credentials/fragments", () => {
    const jsonEcho = JSON.stringify({
      apikey: "secret-json-key",
      authorization: "Basic dXNlcjpwYXNz",
      proxy: "Authorization: Bearer tok-123",
    });
    const sanitized = sanitizeText(jsonEcho);
    assert.ok(!sanitized.includes("secret-json-key"));
    assert.ok(!sanitized.includes("dXNlcjpwYXNz"));
    assert.ok(!sanitized.includes("tok-123"));

    const malformed = sanitizeUrl("https://user:secretpass@[bad host]/path?token=abc#secretfrag");
    assert.ok(!malformed.includes("secretpass"));
    assert.ok(!malformed.includes("abc"));
    assert.ok(!malformed.includes("secretfrag"));
  });

  it("rejects non-integer or negative offset/length in readFileChunk", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "nexus-upload-bounds-"));
    try {
      const filePath = path.join(tmpDir, "data.bin");
      await writeFile(filePath, Buffer.from("abcd"));
      const handle = await open(filePath, "r");
      try {
        await assert.rejects(() => readFileChunk(handle, -1, 4), /Invalid chunk offset/);
        await assert.rejects(() => readFileChunk(handle, Number.NaN, 4), /Invalid chunk offset/);
        await assert.rejects(() => readFileChunk(handle, 0, Number.NaN), /Invalid chunk length/);
        await assert.rejects(() => readFileChunk(handle, 0, 1.5), /Invalid chunk length/);
      } finally {
        await handle.close();
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
