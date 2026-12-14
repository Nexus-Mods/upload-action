import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { fetchWithRetry, parseRetryAfterMs, readErrorBody } from "../src/http.js";
import { buildCompleteMultipartXml } from "../src/nexus-api.js";
import { run, type RunOptions } from "../src/index.js";

interface HarnessResult {
  stdout: string;
  githubOutput: string;
  exitCode: number | string | undefined;
}

async function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

async function withMockServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: Buffer) => void | Promise<void>,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer(async (req, res) => {
    try {
      const body = await readRequestBody(req);
      await handler(req, res, body);
    } catch (err) {
      res.statusCode = 500;
      res.end(err instanceof Error ? err.message : String(err));
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    await fn(baseUrl);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

async function runActionWithEnv(
  envOverrides: Record<string, string | undefined>,
  options?: RunOptions,
): Promise<HarnessResult> {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "nexus-upload-stage3-"));
  const outputFile = path.join(tmpDir, "github_output.txt");
  await writeFile(outputFile, "");

  const trackedKeys = [
    "GITHUB_OUTPUT",
    "NEXUSMODS_API_BASE",
    "ACTIONS_STEP_DEBUG",
    "INPUT_API_KEY",
    "INPUT_FILE_ID",
    "INPUT_FILENAME",
    "INPUT_VERSION",
    "INPUT_DISPLAY_NAME",
    "INPUT_DESCRIPTION",
    "INPUT_CATEGORY",
    "INPUT_ARCHIVE_EXISTING_VERSION",
    "INPUT_PRIMARY_MOD_MANAGER_DOWNLOAD",
    "INPUT_ALLOW_MOD_MANAGER_DOWNLOAD",
    "INPUT_SHOW_REQUIREMENTS_POP_UP",
    "INPUT_UPDATE_MOD_VERSION",
    "INPUT_MOD_ID",
    "INPUT_CHANGELOG",
  ];

  const savedEnv: Record<string, string | undefined> = {};
  for (const key of trackedKeys) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }

  process.env.GITHUB_OUTPUT = outputFile;
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  const originalWrite = process.stdout.write.bind(process.stdout);
  const captured: string[] = [];
  process.exitCode = 0;

  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    captured.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;

  try {
    await run({
      apiTimeoutMs: 2000,
      partUploadTimeoutMs: 2000,
      maxRetries: 2,
      retryBaseDelayMs: 5,
      retryMaxDelayMs: 50,
      pollIntervalMs: 5,
      pollMaxAttempts: 5,
      sleep: async () => undefined,
      ...options,
    });
    const githubOutput = await readFile(outputFile, "utf8");
    return {
      stdout: captured.join(""),
      githubOutput,
      exitCode: process.exitCode,
    };
  } finally {
    process.stdout.write = originalWrite;
    process.exitCode = 0;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await rm(tmpDir, { recursive: true, force: true });
  }
}

describe("Stage 3: HTTP utilities and XML builder", () => {
  it("parses Retry-After delta-seconds and HTTP-date headers", () => {
    assert.equal(parseRetryAfterMs("3", 30_000), 3000);
    assert.equal(parseRetryAfterMs("999", 5000), 5000);
    const now = Date.UTC(2026, 11, 14, 12, 0, 0);
    const future = new Date(now + 4000).toUTCString();
    assert.equal(parseRetryAfterMs(future, 30_000, now), 4000);
    assert.equal(parseRetryAfterMs("invalid-date", 30_000, now), undefined);
  });

  it("sorts parts by partNumber and escapes XML entities in ETags", () => {
    const xml = buildCompleteMultipartXml([
      { partNumber: 2, etag: 'etag<2>&"' },
      { partNumber: 1, etag: "etag1" },
    ]);
    const idx1 = xml.indexOf("<PartNumber>1</PartNumber>");
    const idx2 = xml.indexOf("<PartNumber>2</PartNumber>");
    assert.ok(idx1 > 0 && idx2 > idx1, "parts should be sorted ascending");
    assert.ok(xml.includes("<ETag>etag&lt;2&gt;&amp;&quot;</ETag>"));
  });

  it("extracts JSON error messages and sanitizes HTML error responses", async () => {
    const jsonRes = new Response(JSON.stringify({ message: "Invalid key secret-123" }), { status: 401 });
    assert.equal(await readErrorBody(jsonRes, ["secret-123"]), "Invalid key [REDACTED]");

    const htmlRes = new Response("<html><body>502 Bad Gateway</body></html>", { status: 502 });
    assert.equal(await readErrorBody(htmlRes), "<html><body>502 Bad Gateway</body></html>");
  });

  it("aborts hung requests on timeout via AbortController", async () => {
    await withMockServer(
      async (req, _res) => {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 500);
          req.on("close", () => {
            clearTimeout(t);
            resolve();
          });
        });
      },
      async (baseUrl) => {
        await assert.rejects(
          () =>
            fetchWithRetry(
              `${baseUrl}/slow`,
              { method: "GET" },
              {
                timeoutMs: 40,
                maxRetries: 0,
                retryMode: "idempotent",
                label: "Slow request",
              },
            ),
          /timed out after 40ms/,
        );
      },
    );
  });
});

describe("Stage 3: full upload pipeline against local HTTP mock", () => {
  it("completes full happy path with multipart upload, polling, version creation, and changelog", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "nexus-upload-happy-"));
    const zipPath = path.join(tmpDir, "cool-mod.zip");
    const fileBytes = Buffer.from("ABCDEFGHIJKLMNOP"); // 16 bytes -> 2 parts of 10 bytes
    await writeFile(zipPath, fileBytes);

    let pollCount = 0;
    const uploadedParts = new Map<string, Buffer>();
    let completeXml = "";
    let multipartPayload: Record<string, unknown> = {};
    let versionPayload: Record<string, unknown> = {};
    let changelogPayload: Record<string, unknown> = {};
    let seenApiKeyHeader = "";

    try {
      await withMockServer(
        (req, res, body) => {
          const url = req.url ?? "";
          if (req.method === "POST" && url === "/v3/uploads/multipart") {
            seenApiKeyHeader = String(req.headers["apikey"] ?? "");
            multipartPayload = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
            const host = req.headers.host;
            res.statusCode = 201;
            res.setHeader("Content-Type", "application/json");
            res.end(
              JSON.stringify({
                data: {
                  id: "upload-uuid-1",
                  state: "created",
                  user: { id: "user-1" },
                  part_size_bytes: 10,
                  part_presigned_urls: [
                    `http://${host}/s3/part/1?X-Amz-Signature=sig1`,
                    `http://${host}/s3/part/2?X-Amz-Signature=sig2`,
                  ],
                  complete_presigned_url: `http://${host}/s3/complete?X-Amz-Signature=sigc`,
                },
              }),
            );
            return;
          }

          if (req.method === "PUT" && url.startsWith("/s3/part/")) {
            const partNum = url.split("/")[3]?.split("?")[0] ?? "";
            uploadedParts.set(partNum, body);
            res.statusCode = 200;
            res.setHeader("ETag", `"etag-${partNum}"`);
            res.end();
            return;
          }

          if (req.method === "POST" && url.startsWith("/s3/complete")) {
            completeXml = body.toString("utf8");
            res.statusCode = 200;
            res.end("<CompleteMultipartUploadResult/>");
            return;
          }

          if (req.method === "POST" && url === "/v3/uploads/upload-uuid-1/finalise") {
            res.statusCode = 200;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ data: { id: "upload-uuid-1", state: "created", user: { id: "user-1" } } }));
            return;
          }

          if (req.method === "GET" && url === "/v3/uploads/upload-uuid-1") {
            pollCount++;
            res.statusCode = 200;
            res.setHeader("Content-Type", "application/json");
            res.end(
              JSON.stringify({
                data: {
                  id: "upload-uuid-1",
                  state: pollCount >= 2 ? "available" : "created",
                  user: { id: "user-1" },
                },
              }),
            );
            return;
          }

          if (req.method === "POST" && url === "/v3/mod-files/file-77/versions") {
            versionPayload = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
            res.statusCode = 201;
            res.setHeader("Content-Type", "application/json");
            res.end(
              JSON.stringify({
                data: {
                  file: { id: "file-77", game_scoped_id: "77", name: "Cool Mod", file_category: "main" },
                  version: { id: "ver-999", position: "1" },
                },
              }),
            );
            return;
          }

          if (req.method === "POST" && url === "/v3/mods/mod-88/changelogs") {
            changelogPayload = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
            res.statusCode = 201;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ data: { entries: [] } }));
            return;
          }

          res.statusCode = 404;
          res.end("Not found");
        },
        async (baseUrl) => {
          const result = await runActionWithEnv({
            NEXUSMODS_API_BASE: `${baseUrl}/v3`,
            INPUT_API_KEY: "test-api-key-happy",
            INPUT_FILE_ID: "file-77",
            INPUT_FILENAME: zipPath,
            INPUT_VERSION: "2.1.0",
            INPUT_DISPLAY_NAME: "Cool Mod",
            INPUT_DESCRIPTION: "Short release description",
            INPUT_CATEGORY: "main",
            INPUT_ARCHIVE_EXISTING_VERSION: "true",
            INPUT_UPDATE_MOD_VERSION: "true",
            INPUT_MOD_ID: "mod-88",
            INPUT_CHANGELOG: "- Added feature X",
          });

          assert.equal(result.exitCode, 0, result.stdout);
          assert.equal(seenApiKeyHeader, "test-api-key-happy");
          assert.equal(multipartPayload["filename"], "cool-mod.zip");
          assert.equal(multipartPayload["size_bytes"], 16);
          assert.equal(uploadedParts.get("1")?.toString("utf8"), "ABCDEFGHIJ");
          assert.equal(uploadedParts.get("2")?.toString("utf8"), "KLMNOP");
          assert.ok(completeXml.includes("<ETag>etag-1</ETag>"));
          assert.ok(completeXml.includes("<ETag>etag-2</ETag>"));
          assert.equal(pollCount, 2);
          assert.equal(versionPayload["upload_id"], "upload-uuid-1");
          assert.equal(versionPayload["archive_existing_file"], true);
          assert.equal(versionPayload["update_mod_version"], true);
          assert.equal(changelogPayload["version"], "2.1.0");
          assert.equal(changelogPayload["changelog"], "- Added feature X");
          assert.ok(result.githubOutput.includes("version_id"));
          assert.ok(result.githubOutput.includes("ver-999"));
        },
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles 401/403/404/422 without retrying non-transient errors", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "nexus-upload-4xx-"));
    const zipPath = path.join(tmpDir, "mod.zip");
    await writeFile(zipPath, Buffer.from("zip"));

    try {
      for (const status of [401, 403, 404, 422]) {
        let attempts = 0;
        await withMockServer(
          (_req, res) => {
            attempts++;
            res.statusCode = status;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ message: `Error ${status}` }));
          },
          async (baseUrl) => {
            const result = await runActionWithEnv({
              NEXUSMODS_API_BASE: `${baseUrl}/v3`,
              INPUT_API_KEY: "test-key",
              INPUT_FILE_ID: "file-1",
              INPUT_FILENAME: zipPath,
              INPUT_VERSION: "1.0.0",
            });
            assert.equal(result.exitCode, 1);
            assert.equal(attempts, 1, `HTTP ${status} should not be retried`);
            assert.ok(result.stdout.includes(`${status}`));
          },
        );
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("retries 429 with Retry-After and transient 503 on part upload, then succeeds", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "nexus-upload-retry-"));
    const zipPath = path.join(tmpDir, "mod.zip");
    await writeFile(zipPath, Buffer.from("123456"));

    let createAttempts = 0;
    let partAttempts = 0;
    const sleepDelays: number[] = [];

    try {
      await withMockServer(
        (req, res) => {
          const url = req.url ?? "";
          if (req.method === "POST" && url === "/v3/uploads/multipart") {
            createAttempts++;
            if (createAttempts === 1) {
              res.statusCode = 429;
              res.setHeader("Retry-After", "2");
              res.end("Rate limited");
              return;
            }
            const host = req.headers.host;
            res.statusCode = 201;
            res.setHeader("Content-Type", "application/json");
            res.end(
              JSON.stringify({
                data: {
                  id: "up-retry",
                  state: "created",
                  part_size_bytes: 100,
                  part_presigned_urls: [`http://${host}/s3/p1`],
                  complete_presigned_url: `http://${host}/s3/complete`,
                },
              }),
            );
            return;
          }

          if (req.method === "PUT" && url === "/s3/p1") {
            partAttempts++;
            if (partAttempts === 1) {
              res.statusCode = 503;
              res.end("Service Unavailable");
              return;
            }
            res.statusCode = 200;
            res.setHeader("ETag", '"etag-ok"');
            res.end();
            return;
          }

          if (req.method === "POST" && url === "/s3/complete") {
            res.statusCode = 200;
            res.end();
            return;
          }

          if (req.method === "POST" && url === "/v3/uploads/up-retry/finalise") {
            res.statusCode = 200;
            res.end(JSON.stringify({ data: { id: "up-retry", state: "available" } }));
            return;
          }

          if (req.method === "GET" && url === "/v3/uploads/up-retry") {
            res.statusCode = 200;
            res.end(JSON.stringify({ data: { id: "up-retry", state: "available" } }));
            return;
          }

          if (req.method === "POST" && url === "/v3/mod-files/file-1/versions") {
            res.statusCode = 201;
            res.end(JSON.stringify({ data: { version: { id: "ver-retry" } } }));
            return;
          }

          res.statusCode = 404;
          res.end();
        },
        async (baseUrl) => {
          const result = await runActionWithEnv(
            {
              NEXUSMODS_API_BASE: `${baseUrl}/v3`,
              INPUT_API_KEY: "test-key",
              INPUT_FILE_ID: "file-1",
              INPUT_FILENAME: zipPath,
              INPUT_VERSION: "1.0.0",
            },
            {
              retryMaxDelayMs: 5000,
              sleep: async (ms) => {
                sleepDelays.push(ms);
              },
            },
          );

          assert.equal(result.exitCode, 0, result.stdout);
          assert.equal(createAttempts, 2);
          assert.equal(partAttempts, 2);
          assert.ok(
            sleepDelays.includes(2000),
            `Expected 2000ms Retry-After delay, got ${JSON.stringify(sleepDelays)}`,
          );
          assert.ok(result.githubOutput.includes("ver-retry"));
        },
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("fails on invalid JSON, unexpected upload state, and exhausted 503 retries", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "nexus-upload-edge-"));
    const zipPath = path.join(tmpDir, "mod.zip");
    await writeFile(zipPath, Buffer.from("zipdata"));

    try {
      // 1. Invalid JSON from createMultipartUpload
      await withMockServer(
        (_req, res) => {
          res.statusCode = 201;
          res.end("<html>not json</html>");
        },
        async (baseUrl) => {
          const result = await runActionWithEnv({
            NEXUSMODS_API_BASE: `${baseUrl}/v3`,
            INPUT_API_KEY: "test-key",
            INPUT_FILE_ID: "file-1",
            INPUT_FILENAME: zipPath,
            INPUT_VERSION: "1.0.0",
          });
          assert.equal(result.exitCode, 1);
          assert.ok(result.stdout.includes("invalid JSON response"));
        },
      );

      // 2. Exhausted 503 retries
      let attempts503 = 0;
      await withMockServer(
        (_req, res) => {
          attempts503++;
          res.statusCode = 503;
          res.end("Overloaded");
        },
        async (baseUrl) => {
          const result = await runActionWithEnv(
            {
              NEXUSMODS_API_BASE: `${baseUrl}/v3`,
              INPUT_API_KEY: "test-key",
              INPUT_FILE_ID: "file-1",
              INPUT_FILENAME: zipPath,
              INPUT_VERSION: "1.0.0",
            },
            { maxRetries: 2 },
          );
          assert.equal(result.exitCode, 1);
          assert.equal(attempts503, 3);
          assert.ok(result.stdout.includes("503"));
        },
      );

      // 3. Unexpected terminal upload state during polling fails fast
      let pollCalls = 0;
      await withMockServer(
        (req, res) => {
          const url = req.url ?? "";
          if (req.method === "POST" && url === "/v3/uploads/multipart") {
            const host = req.headers.host;
            res.statusCode = 201;
            res.end(
              JSON.stringify({
                data: {
                  id: "up-fail",
                  state: "created",
                  part_size_bytes: 100,
                  part_presigned_urls: [`http://${host}/s3/p1`],
                  complete_presigned_url: `http://${host}/s3/complete`,
                },
              }),
            );
            return;
          }
          if (req.method === "PUT" && url === "/s3/p1") {
            res.statusCode = 200;
            res.setHeader("ETag", '"e1"');
            res.end();
            return;
          }
          if (req.method === "POST" && url === "/s3/complete") {
            res.statusCode = 200;
            res.end();
            return;
          }
          if (req.method === "POST" && url === "/v3/uploads/up-fail/finalise") {
            res.statusCode = 200;
            res.end(JSON.stringify({ data: { id: "up-fail", state: "created" } }));
            return;
          }
          if (req.method === "GET" && url === "/v3/uploads/up-fail") {
            pollCalls++;
            res.statusCode = 200;
            res.end(JSON.stringify({ data: { id: "up-fail", state: "failed" } }));
            return;
          }
          res.statusCode = 404;
          res.end();
        },
        async (baseUrl) => {
          const result = await runActionWithEnv({
            NEXUSMODS_API_BASE: `${baseUrl}/v3`,
            INPUT_API_KEY: "test-key",
            INPUT_FILE_ID: "file-1",
            INPUT_FILENAME: zipPath,
            INPUT_VERSION: "1.0.0",
          });
          assert.equal(result.exitCode, 1);
          assert.equal(pollCalls, 1);
          assert.ok(result.stdout.includes('unexpected terminal state "failed"'));
        },
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("preserves version_id output and reports clear partial-failure diagnostics when changelog fails", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "nexus-upload-partial-"));
    const zipPath = path.join(tmpDir, "mod.zip");
    await writeFile(zipPath, Buffer.from("zipdata"));

    let createVersionCalls = 0;
    let changelogCalls = 0;

    try {
      await withMockServer(
        (req, res) => {
          const url = req.url ?? "";
          if (req.method === "POST" && url === "/v3/uploads/multipart") {
            const host = req.headers.host;
            res.statusCode = 201;
            res.end(
              JSON.stringify({
                data: {
                  id: "up-partial",
                  state: "created",
                  part_size_bytes: 100,
                  part_presigned_urls: [`http://${host}/s3/p1`],
                  complete_presigned_url: `http://${host}/s3/complete`,
                },
              }),
            );
            return;
          }
          if (req.method === "PUT" && url === "/s3/p1") {
            res.statusCode = 200;
            res.setHeader("ETag", '"e1"');
            res.end();
            return;
          }
          if (req.method === "POST" && url === "/s3/complete") {
            res.statusCode = 200;
            res.end();
            return;
          }
          if (req.method === "POST" && url === "/v3/uploads/up-partial/finalise") {
            res.statusCode = 200;
            res.end(JSON.stringify({ data: { id: "up-partial", state: "available" } }));
            return;
          }
          if (req.method === "GET" && url === "/v3/uploads/up-partial") {
            res.statusCode = 200;
            res.end(JSON.stringify({ data: { id: "up-partial", state: "available" } }));
            return;
          }
          if (req.method === "POST" && url === "/v3/mod-files/file-1/versions") {
            createVersionCalls++;
            res.statusCode = 201;
            res.end(JSON.stringify({ data: { version: { id: "ver-created-555" } } }));
            return;
          }
          if (req.method === "POST" && url === "/v3/mods/mod-1/changelogs") {
            changelogCalls++;
            res.statusCode = 500;
            res.end(JSON.stringify({ message: "Internal changelog error" }));
            return;
          }
          res.statusCode = 404;
          res.end();
        },
        async (baseUrl) => {
          const result = await runActionWithEnv({
            NEXUSMODS_API_BASE: `${baseUrl}/v3`,
            INPUT_API_KEY: "test-key",
            INPUT_FILE_ID: "file-1",
            INPUT_FILENAME: zipPath,
            INPUT_VERSION: "1.0.0",
            INPUT_MOD_ID: "mod-1",
            INPUT_CHANGELOG: "Release notes",
          });

          assert.equal(result.exitCode, 1);
          assert.equal(createVersionCalls, 1);
          // Non-idempotent changelog POST must not retry on 500
          assert.equal(changelogCalls, 1);
          assert.ok(result.githubOutput.includes("ver-created-555"), "version_id output must be preserved");
          assert.ok(
            result.stdout.includes("Mod file version was created (version_id=ver-created-555)"),
            "error must clearly state version_id was created",
          );
          assert.ok(result.stdout.includes("Do not re-upload"));
        },
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Stage 3: connection drop recovery and missing response fields", () => {
  it("recovers from a mid-upload connection drop on an idempotent part PUT", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "nexus-upload-drop-"));
    const zipPath = path.join(tmpDir, "mod.zip");
    await writeFile(zipPath, Buffer.from("payload-bytes"));

    let putAttempts = 0;

    try {
      await withMockServer(
        (req, res) => {
          const url = req.url ?? "";
          if (req.method === "POST" && url === "/v3/uploads/multipart") {
            const host = req.headers.host;
            res.statusCode = 201;
            res.end(
              JSON.stringify({
                data: {
                  id: "up-drop",
                  state: "created",
                  part_size_bytes: 100,
                  part_presigned_urls: [`http://${host}/s3/p1`],
                  complete_presigned_url: `http://${host}/s3/complete`,
                },
              }),
            );
            return;
          }
          if (req.method === "PUT" && url === "/s3/p1") {
            putAttempts++;
            if (putAttempts === 1) {
              req.socket.destroy();
              return;
            }
            res.statusCode = 200;
            res.setHeader("ETag", '"etag-recovered"');
            res.end();
            return;
          }
          if (req.method === "POST" && url === "/s3/complete") {
            res.statusCode = 200;
            res.end();
            return;
          }
          if (req.method === "POST" && url === "/v3/uploads/up-drop/finalise") {
            res.statusCode = 200;
            res.end(JSON.stringify({ data: { id: "up-drop", state: "available" } }));
            return;
          }
          if (req.method === "GET" && url === "/v3/uploads/up-drop") {
            res.statusCode = 200;
            res.end(JSON.stringify({ data: { id: "up-drop", state: "available" } }));
            return;
          }
          if (req.method === "POST" && url === "/v3/mod-files/file-1/versions") {
            res.statusCode = 201;
            res.end(JSON.stringify({ data: { version: { id: "ver-drop-ok" } } }));
            return;
          }
          res.statusCode = 404;
          res.end();
        },
        async (baseUrl) => {
          const result = await runActionWithEnv({
            NEXUSMODS_API_BASE: `${baseUrl}/v3`,
            INPUT_API_KEY: "test-key",
            INPUT_FILE_ID: "file-1",
            INPUT_FILENAME: zipPath,
            INPUT_VERSION: "1.0.0",
          });
          assert.equal(result.exitCode, 0, result.stdout);
          assert.equal(putAttempts, 2);
          assert.ok(result.githubOutput.includes("ver-drop-ok"));
        },
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects createModFileVersion responses missing version.id without setting output", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "nexus-upload-missing-id-"));
    const zipPath = path.join(tmpDir, "mod.zip");
    await writeFile(zipPath, Buffer.from("payload"));

    try {
      await withMockServer(
        (req, res) => {
          const url = req.url ?? "";
          if (req.method === "POST" && url === "/v3/uploads/multipart") {
            const host = req.headers.host;
            res.statusCode = 201;
            res.end(
              JSON.stringify({
                data: {
                  id: "up-noid",
                  state: "created",
                  part_size_bytes: 100,
                  part_presigned_urls: [`http://${host}/s3/p1`],
                  complete_presigned_url: `http://${host}/s3/complete`,
                },
              }),
            );
            return;
          }
          if (req.method === "PUT" && url === "/s3/p1") {
            res.statusCode = 200;
            res.setHeader("ETag", '"e1"');
            res.end();
            return;
          }
          if (req.method === "POST" && url === "/s3/complete") {
            res.statusCode = 200;
            res.end();
            return;
          }
          if (req.method === "POST" && url === "/v3/uploads/up-noid/finalise") {
            res.statusCode = 200;
            res.end(JSON.stringify({ data: { id: "up-noid", state: "available" } }));
            return;
          }
          if (req.method === "GET" && url === "/v3/uploads/up-noid") {
            res.statusCode = 200;
            res.end(JSON.stringify({ data: { id: "up-noid", state: "available" } }));
            return;
          }
          if (req.method === "POST" && url === "/v3/mod-files/file-1/versions") {
            res.statusCode = 201;
            res.end(JSON.stringify({ data: { version: {} } }));
            return;
          }
          res.statusCode = 404;
          res.end();
        },
        async (baseUrl) => {
          const result = await runActionWithEnv({
            NEXUSMODS_API_BASE: `${baseUrl}/v3`,
            INPUT_API_KEY: "test-key",
            INPUT_FILE_ID: "file-1",
            INPUT_FILENAME: zipPath,
            INPUT_VERSION: "1.0.0",
          });
          assert.equal(result.exitCode, 1);
          assert.ok(result.stdout.includes("unexpected response payload shape"));
          assert.equal(result.githubOutput.trim(), "");
        },
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
