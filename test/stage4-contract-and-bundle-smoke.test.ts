import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

const REPO_ROOT = process.cwd();

function parseActionYamlNames(yamlText: string, section: "inputs" | "outputs"): string[] {
  const lines = yamlText.split(/\r?\n/);
  const names: string[] = [];
  let inSection = false;

  for (const line of lines) {
    if (/^[a-zA-Z0-9_-]+:\s*$/.test(line)) {
      inSection = line.startsWith(`${section}:`);
      continue;
    }
    if (!inSection) continue;
    const match = /^  ([a-zA-Z0-9_-]+):\s*$/.exec(line);
    if (match?.[1]) {
      names.push(match[1]);
    }
  }
  return names;
}

function parseReadmeTableNames(readmeText: string, heading: "## Inputs" | "## Outputs"): string[] {
  const startIdx = readmeText.indexOf(heading);
  assert.ok(startIdx !== -1, `Missing ${heading} section in README.md`);
  const after = readmeText.slice(startIdx + heading.length);
  const nextHeading = after.search(/\n## /);
  const section = nextHeading === -1 ? after : after.slice(0, nextHeading);

  const names: string[] = [];
  for (const line of section.split(/\r?\n/)) {
    const match = /^\|\s*([a-z0-9_]+)\s*\|/.exec(line);
    if (match?.[1] && match[1] !== "Name") {
      names.push(match[1]);
    }
  }
  return names;
}

async function runBundleProcess(env: Record<string, string | undefined>): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(REPO_ROOT, "dist", "index.js")], {
      cwd: REPO_ROOT,
      env: {
        PATH: process.env.PATH,
        SYSTEMROOT: process.env.SYSTEMROOT,
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const out: string[] = [];
    const err: string[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => err.push(d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout: out.join(""), stderr: err.join("") });
    });
  });
}

async function withServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

describe("Stage 4: action.yml, src/index.ts, and README.md contract parity", () => {
  it("keeps exact 1:1 parity for all inputs and outputs across action.yml, src/index.ts, and README.md", async () => {
    const [actionYml, indexTs, readmeMd] = await Promise.all([
      readFile(path.join(REPO_ROOT, "action.yml"), "utf8"),
      readFile(path.join(REPO_ROOT, "src", "index.ts"), "utf8"),
      readFile(path.join(REPO_ROOT, "README.md"), "utf8"),
    ]);

    const yamlInputs = parseActionYamlNames(actionYml, "inputs").sort();
    const yamlOutputs = parseActionYamlNames(actionYml, "outputs").sort();

    const srcInputs = Array.from(indexTs.matchAll(/getInput\("([^"]+)"/g), (m) => m[1]).sort();
    const srcOutputs = Array.from(indexTs.matchAll(/setOutput\("([^"]+)"/g), (m) => m[1]).sort();

    const readmeInputs = parseReadmeTableNames(readmeMd, "## Inputs").sort();
    const readmeOutputs = parseReadmeTableNames(readmeMd, "## Outputs").sort();

    assert.deepEqual(srcInputs, yamlInputs, "src/index.ts inputs must match action.yml");
    assert.deepEqual(readmeInputs, yamlInputs, "README.md inputs must match action.yml");
    assert.deepEqual(srcOutputs, yamlOutputs, "src/index.ts outputs must match action.yml");
    assert.deepEqual(readmeOutputs, yamlOutputs, "README.md outputs must match action.yml");
  });
});

describe("Stage 4: dist/index.js bundle smoke tests", () => {
  it("runs built dist/index.js end-to-end against local mock server (happy path + secret masking)", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "nexus-smoke-happy-"));
    const zipPath = path.join(tmpDir, "bundle-mod.zip");
    const outputFile = path.join(tmpDir, "github_output.txt");
    const secretKey = "nm_bundle_smoke_secret_key";
    await writeFile(zipPath, Buffer.from("smoke-test-archive-bytes"));
    await writeFile(outputFile, "");

    try {
      await withServer(
        (req, res) => {
          const url = req.url ?? "";
          if (req.method === "POST" && url === "/v3/uploads/multipart") {
            const host = req.headers.host;
            res.statusCode = 201;
            res.setHeader("Content-Type", "application/json");
            res.end(
              JSON.stringify({
                data: {
                  id: "up-smoke",
                  state: "created",
                  part_size_bytes: 1024,
                  part_presigned_urls: [`http://${host}/s3/p1?X-Amz-Signature=smoke-sig`],
                  complete_presigned_url: `http://${host}/s3/complete?X-Amz-Signature=smoke-csig`,
                },
              }),
            );
            return;
          }
          if (req.method === "PUT" && url.startsWith("/s3/p1")) {
            res.statusCode = 200;
            res.setHeader("ETag", '"etag-smoke"');
            res.end();
            return;
          }
          if (req.method === "POST" && url.startsWith("/s3/complete")) {
            res.statusCode = 200;
            res.end();
            return;
          }
          if (req.method === "POST" && url === "/v3/uploads/up-smoke/finalise") {
            res.statusCode = 200;
            res.end(JSON.stringify({ data: { id: "up-smoke", state: "available" } }));
            return;
          }
          if (req.method === "GET" && url === "/v3/uploads/up-smoke") {
            res.statusCode = 200;
            res.end(JSON.stringify({ data: { id: "up-smoke", state: "available" } }));
            return;
          }
          if (req.method === "POST" && url === "/v3/mod-files/file-smoke/versions") {
            res.statusCode = 201;
            res.end(JSON.stringify({ data: { version: { id: "ver-smoke-1" } } }));
            return;
          }
          res.statusCode = 404;
          res.end();
        },
        async (baseUrl) => {
          const result = await runBundleProcess({
            GITHUB_OUTPUT: outputFile,
            ACTIONS_STEP_DEBUG: "true",
            NEXUSMODS_API_BASE: `${baseUrl}/v3`,
            INPUT_API_KEY: secretKey,
            INPUT_FILE_ID: "file-smoke",
            INPUT_FILENAME: zipPath,
            INPUT_VERSION: "1.0.0",
            INPUT_CATEGORY: "main",
            INPUT_ARCHIVE_EXISTING_VERSION: "false",
            INPUT_UPDATE_MOD_VERSION: "false",
          });

          assert.equal(result.code, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
          assert.ok(result.stdout.includes(`::add-mask::${secretKey}`));
          const withoutMask = result.stdout.split(`::add-mask::${secretKey}`).join("");
          assert.ok(!withoutMask.includes(secretKey), "api_key leaked in dist/index.js output");
          assert.ok(!withoutMask.includes("smoke-sig"), "presigned signature leaked in dist/index.js output");

          const ghOut = await readFile(outputFile, "utf8");
          assert.ok(ghOut.includes("ver-smoke-1"));
        },
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("fails fast in dist/index.js on invalid input before making any HTTP requests", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "nexus-smoke-invalid-"));
    const zipPath = path.join(tmpDir, "bundle-mod.zip");
    await writeFile(zipPath, Buffer.from("zip"));
    let requestCount = 0;

    try {
      await withServer(
        (_req, res) => {
          requestCount++;
          res.statusCode = 500;
          res.end();
        },
        async (baseUrl) => {
          const result = await runBundleProcess({
            NEXUSMODS_API_BASE: `${baseUrl}/v3`,
            INPUT_API_KEY: "secret-key",
            INPUT_FILE_ID: "file-1",
            INPUT_FILENAME: zipPath,
            INPUT_VERSION: "1.0.0",
            INPUT_CHANGELOG: "Added stuff without mod_id",
            INPUT_DESCRIPTION: "x".repeat(256),
          });

          assert.equal(result.code, 1);
          assert.equal(requestCount, 0, "no HTTP requests should be sent on invalid input");
          assert.ok(result.stdout.includes("mod_id"));
          assert.ok(result.stdout.includes("Max description length is 255"));
        },
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
