import { getInput, info, debug, error, setFailed, setOutput, setSecret } from "@actions/core";
import { open } from "fs/promises";
import process from "process";
import path from "path";

import { readFileChunk, validateUploadFile } from "./file-io.js";
import {
  DEFAULT_API_TIMEOUT_MS,
  DEFAULT_MAX_RETRIES,
  DEFAULT_PART_UPLOAD_TIMEOUT_MS,
  DEFAULT_RETRY_BASE_DELAY_MS,
  DEFAULT_RETRY_MAX_DELAY_MS,
  defaultSleep,
  fetchWithRetry,
  parseJsonResponse,
  readErrorBody,
  type RetryMode,
} from "./http.js";
import {
  buildCompleteMultipartXml,
  isAddModChangelogEntriesResponse,
  isCreateModFileVersionResponse,
  isCreateMultipartUploadResponse,
  isUploadResponse,
  type AddModChangelogEntriesEndpoint,
  type CreateModFileVersionEndpoint,
  type CreateMultipartUploadEndpoint,
  type FinaliseUploadEndpoint,
  type GetUploadEndpoint,
  type PartUploadResult,
} from "./nexus-api.js";
import { sanitizeHeaders, sanitizeText, sanitizeUrl } from "./security.js";
import { parseAndValidateInputs, validateInputs } from "./validation.js";

export { validateInputs };

export interface RunOptions {
  apiTimeoutMs?: number;
  partUploadTimeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  pollIntervalMs?: number;
  pollMaxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
}

interface ResolvedRuntimeConfig {
  apiTimeoutMs: number;
  partUploadTimeoutMs: number;
  maxRetries: number;
  retryBaseDelayMs: number;
  retryMaxDelayMs: number;
  pollIntervalMs: number;
  pollMaxAttempts: number;
  sleep: (ms: number) => Promise<void>;
}

function resolveRuntimeConfig(options?: RunOptions): ResolvedRuntimeConfig {
  return {
    apiTimeoutMs: options?.apiTimeoutMs ?? DEFAULT_API_TIMEOUT_MS,
    partUploadTimeoutMs: options?.partUploadTimeoutMs ?? DEFAULT_PART_UPLOAD_TIMEOUT_MS,
    maxRetries: options?.maxRetries ?? DEFAULT_MAX_RETRIES,
    retryBaseDelayMs: options?.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS,
    retryMaxDelayMs: options?.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS,
    pollIntervalMs: options?.pollIntervalMs ?? 2000,
    pollMaxAttempts: options?.pollMaxAttempts ?? 60,
    sleep: options?.sleep ?? defaultSleep,
  };
}

interface ApiRequestOptions {
  method?: string;
  body?: string;
  headers?: HeadersInit;
  retryMode: RetryMode;
  label: string;
}

function createApiClient(apiKey: string, apiBase: string, config: ResolvedRuntimeConfig) {
  const secrets = [apiKey];

  return async function fetchWithAuth(urlPath: string, options: ApiRequestOptions): Promise<Response> {
    const mergedHeaders = new Headers({
      "Content-Type": "application/json",
      apikey: apiKey,
      "User-Agent": "Nexus-Mods/upload-action",
    });

    if (options.headers) {
      const extraHeaders = new Headers(options.headers);
      extraHeaders.forEach((value, key) => {
        mergedHeaders.set(key, value);
      });
    }

    const fullUrl = `${apiBase}${urlPath}`;
    const method = options.method ?? "GET";
    debug(
      `Fetching URL: ${sanitizeUrl(fullUrl)} with options: ${JSON.stringify(
        {
          method,
          headers: sanitizeHeaders(mergedHeaders),
        },
        null,
        2,
      )}`,
    );

    return fetchWithRetry(
      fullUrl,
      {
        method,
        body: options.body,
        headers: mergedHeaders,
      },
      {
        timeoutMs: config.apiTimeoutMs,
        maxRetries: config.maxRetries,
        baseDelayMs: config.retryBaseDelayMs,
        maxDelayMs: config.retryMaxDelayMs,
        retryMode: options.retryMode,
        secrets,
        sleep: config.sleep,
        label: options.label,
      },
    );
  };
}

type ApiClient = ReturnType<typeof createApiClient>;

async function createMultipartUpload(
  params: CreateMultipartUploadEndpoint["body"],
  api: ApiClient,
  secrets: readonly string[],
): Promise<CreateMultipartUploadEndpoint["response"]> {
  const { filename, size_bytes } = params;
  const url = `/uploads/multipart`;

  info(`Requesting multipart upload from: ${url}`);
  const payload = {
    filename: path.basename(filename),
    size_bytes,
  } satisfies CreateMultipartUploadEndpoint["body"];

  const response = await api(url, {
    method: "POST",
    body: JSON.stringify(payload),
    retryMode: "rate-limit-only",
    label: "Create multipart upload",
  });

  if (!response.ok) {
    throw new Error(
      `Failed to create multipart upload: ${response.status} - ${await readErrorBody(response, secrets)}`,
    );
  }

  return parseJsonResponse(response, isCreateMultipartUploadResponse, "Create multipart upload", secrets);
}

async function uploadPart(
  fileHandle: Awaited<ReturnType<typeof open>>,
  partUrl: string,
  partNumber: number,
  totalParts: number,
  partSize: number,
  config: ResolvedRuntimeConfig,
  secrets: readonly string[],
): Promise<PartUploadResult> {
  const offset = (partNumber - 1) * partSize;
  const partData = await readFileChunk(fileHandle, offset, partSize);

  info(`Uploading part ${partNumber}/${totalParts} (${partData.length} bytes)`);

  const response = await fetchWithRetry(
    partUrl,
    {
      method: "PUT",
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(partData.length),
      },
      body: partData,
    },
    {
      timeoutMs: config.partUploadTimeoutMs,
      maxRetries: config.maxRetries,
      baseDelayMs: config.retryBaseDelayMs,
      maxDelayMs: config.retryMaxDelayMs,
      retryMode: "idempotent",
      secrets,
      sleep: config.sleep,
      label: `Upload part ${partNumber}/${totalParts}`,
    },
  );

  if (!response.ok) {
    throw new Error(
      `Failed to upload part ${partNumber}: ${response.status} ${await readErrorBody(response, secrets)}`,
    );
  }

  const etag = response.headers.get("ETag")?.replace(/"/g, "").trim();
  if (!etag) {
    throw new Error(`No ETag returned for part ${partNumber}`);
  }

  return { partNumber, etag };
}

const DEFAULT_CONCURRENCY = 6;

async function uploadParts(
  filePath: string,
  partUrls: string[],
  partSize: number,
  config: ResolvedRuntimeConfig,
  secrets: readonly string[],
  concurrency: number = DEFAULT_CONCURRENCY,
): Promise<PartUploadResult[]> {
  const fileHandle = await open(filePath, "r");
  const results: PartUploadResult[] = [];
  const totalParts = partUrls.length;
  let primaryError: unknown;

  try {
    // Process parts in batches for controlled concurrency
    for (let i = 0; i < totalParts; i += concurrency) {
      const batch = partUrls.slice(i, i + concurrency);
      const batchPromises = batch.map((url, batchIndex) => {
        const partNumber = i + batchIndex + 1;
        return uploadPart(fileHandle, url, partNumber, totalParts, partSize, config, secrets);
      });

      const settled = await Promise.allSettled(batchPromises);
      const firstRejected = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
      if (firstRejected) {
        throw firstRejected.reason;
      }
      for (const item of settled) {
        if (item.status === "fulfilled") {
          results.push(item.value);
        }
      }
    }
  } catch (err) {
    primaryError = err;
    throw err;
  } finally {
    try {
      await fileHandle.close();
    } catch (closeErr) {
      if (!primaryError) {
        throw closeErr;
      }
      debug(`Failed to close file handle after upload error: ${String(closeErr)}`);
    }
  }

  return results;
}

async function completeMultipartUpload(
  completeUrl: string,
  parts: PartUploadResult[],
  config: ResolvedRuntimeConfig,
  secrets: readonly string[],
): Promise<void> {
  const xml = buildCompleteMultipartXml(parts);
  debug(`Completing multipart upload with XML:\n${xml}`);

  const response = await fetchWithRetry(
    completeUrl,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/xml",
      },
      body: xml,
    },
    {
      timeoutMs: config.apiTimeoutMs,
      maxRetries: config.maxRetries,
      baseDelayMs: config.retryBaseDelayMs,
      maxDelayMs: config.retryMaxDelayMs,
      retryMode: "idempotent",
      secrets,
      sleep: config.sleep,
      label: "Complete multipart upload",
    },
  );

  if (!response.ok) {
    throw new Error(
      `Failed to complete multipart upload: ${response.status} ${await readErrorBody(response, secrets)}`,
    );
  }
}

async function finaliseUpload(
  params: FinaliseUploadEndpoint["params"],
  api: ApiClient,
  secrets: readonly string[],
): Promise<{ data: { id: string; state: string } }> {
  const { id } = params;
  const url = `/uploads/${encodeURIComponent(id)}/finalise`;
  info(`Finalising upload at: ${url}`);

  const response = await api(url, {
    method: "POST",
    retryMode: "idempotent",
    label: "Finalise upload",
  });

  if (!response.ok) {
    throw new Error(`Failed to finalise upload: ${response.status} - ${await readErrorBody(response, secrets)}`);
  }

  return parseJsonResponse(response, isUploadResponse, "Finalise upload", secrets);
}

async function pollUploadState(
  params: GetUploadEndpoint["params"],
  api: ApiClient,
  config: ResolvedRuntimeConfig,
  secrets: readonly string[],
): Promise<{ data: { id: string; state: string } }> {
  const { id } = params;
  const url = `/uploads/${encodeURIComponent(id)}`;

  for (let attempt = 0; attempt < config.pollMaxAttempts; attempt++) {
    const response = await api(url, {
      method: "GET",
      retryMode: "idempotent",
      label: "Get upload state",
    });

    if (!response.ok) {
      throw new Error(`Failed to get upload state: ${response.status} - ${await readErrorBody(response, secrets)}`);
    }

    const { data } = await parseJsonResponse(response, isUploadResponse, "Get upload state", secrets);
    info(`Polling upload ${id}: state = ${data.state}`);

    if (data.state === "available") {
      return { data };
    }

    if (data.state !== "created") {
      throw new Error(`Upload ${id} entered unexpected terminal state "${data.state}"`);
    }

    if (attempt + 1 < config.pollMaxAttempts) {
      const delay = Math.min(config.pollIntervalMs * Math.pow(1.5, attempt), 30000);
      await config.sleep(delay);
    }
  }

  throw new Error(`Upload processing timed out after ${config.pollMaxAttempts} attempts for ${id}`);
}

async function createModFileVersion(
  params: CreateModFileVersionEndpoint["params"] & CreateModFileVersionEndpoint["body"],
  api: ApiClient,
  secrets: readonly string[],
): Promise<CreateModFileVersionEndpoint["response"]> {
  const { id, ...body } = params;
  const url = `/mod-files/${encodeURIComponent(id)}/versions`;
  info(`Creating mod file version at: ${url}`);

  const response = await api(url, {
    method: "POST",
    body: JSON.stringify(body satisfies CreateModFileVersionEndpoint["body"]),
    retryMode: "rate-limit-only",
    label: "Create mod file version",
  });

  if (!response.ok) {
    throw new Error(
      `Failed to create mod file version: ${response.status} - ${await readErrorBody(response, secrets)}`,
    );
  }

  return parseJsonResponse(response, isCreateModFileVersionResponse, "Create mod file version", secrets);
}

async function addModChangelogEntries(
  params: AddModChangelogEntriesEndpoint["params"] & AddModChangelogEntriesEndpoint["body"],
  api: ApiClient,
  secrets: readonly string[],
): Promise<AddModChangelogEntriesEndpoint["response"]> {
  const { id, ...body } = params;
  const url = `/mods/${encodeURIComponent(id)}/changelogs`;
  info(`Adding a changelog entry at: ${url}`);

  const response = await api(url, {
    method: "POST",
    body: JSON.stringify(body satisfies AddModChangelogEntriesEndpoint["body"]),
    retryMode: "rate-limit-only",
    label: "Add changelog entries",
  });

  if (!response.ok) {
    throw new Error(`Failed to add changelog entries: ${response.status} - ${await readErrorBody(response, secrets)}`);
  }

  return parseJsonResponse(response, isAddModChangelogEntriesResponse, "Add changelog entries", secrets);
}

export async function run(options?: RunOptions): Promise<void> {
  info("Starting NexusMods upload action");

  let secretApiKey = "";
  try {
    const rawApiKey = getInput("api_key", { required: true });
    secretApiKey = rawApiKey.trim();
    if (secretApiKey) {
      setSecret(secretApiKey);
    }
    const secrets = secretApiKey ? [secretApiKey] : [];

    const parsed = parseAndValidateInputs({
      apiKey: rawApiKey,
      fileId: getInput("file_id", { required: true }),
      filename: getInput("filename", { required: true }),
      version: getInput("version", { required: true }),
      displayName: getInput("display_name"),
      description: getInput("description"),
      category: getInput("category"),
      archiveExistingVersion: getInput("archive_existing_version"),
      primaryModManagerDownload: getInput("primary_mod_manager_download"),
      allowModManagerDownload: getInput("allow_mod_manager_download"),
      showRequirementsPopup: getInput("show_requirements_pop_up"),
      updateModVersion: getInput("update_mod_version"),
      modId: getInput("mod_id"),
      changelog: getInput("changelog"),
      apiBase: process.env.NEXUSMODS_API_BASE,
    });

    if (parsed.errors.length > 0 || !parsed.inputs) {
      for (const message of parsed.errors) {
        error(sanitizeText(message, secrets), { title: "Invalid input" });
      }
      throw new Error(`Input validation failed (${parsed.errors.length} problem(s), see above)`);
    }

    const {
      apiKey,
      apiBase,
      fileId,
      filename,
      version,
      name,
      description,
      category,
      archiveExistingVersion,
      primaryModManagerDownload,
      allowModManagerDownload,
      showRequirementsPopup,
      updateModVersion,
      modId,
      changelog,
    } = parsed.inputs;

    const { sizeBytes: fileSize } = await validateUploadFile(filename);
    const config = resolveRuntimeConfig(options);
    const api = createApiClient(apiKey, apiBase, config);

    // Step 1: Create multipart upload
    const {
      data: { id: uploadId, part_presigned_urls, part_size_bytes, complete_presigned_url },
    } = await createMultipartUpload({ size_bytes: fileSize, filename }, api, secrets);

    if (part_presigned_urls.length * part_size_bytes < fileSize) {
      throw new Error(
        `Multipart upload configuration mismatch: ${part_presigned_urls.length} part(s) of ${part_size_bytes} bytes cannot cover ${fileSize} bytes`,
      );
    }

    info(`Created multipart upload: ${uploadId} (${part_presigned_urls.length} parts, ${part_size_bytes} bytes each)`);

    // Step 2: Upload all parts
    const parts = await uploadParts(filename, part_presigned_urls, part_size_bytes, config, secrets);
    info(`Uploaded ${parts.length} parts successfully`);

    // Step 3: Complete multipart upload
    await completeMultipartUpload(complete_presigned_url, parts, config, secrets);
    info("Multipart upload completed");

    // Step 4: Finalise upload
    const { data: finaliseResult } = await finaliseUpload({ id: uploadId }, api, secrets);
    info(`Finalised upload: ${finaliseResult.id} (state: ${finaliseResult.state})`);

    // Step 5: Poll until upload is available
    await pollUploadState({ id: uploadId }, api, config, secrets);
    info("Upload is now available");

    // Step 6: Create a new version of the file
    const {
      data: {
        version: { id: versionId },
      },
    } = await createModFileVersion(
      {
        id: fileId,
        upload_id: uploadId,
        name,
        description,
        version,
        file_category: category,
        archive_existing_file: archiveExistingVersion,
        primary_mod_manager_download: primaryModManagerDownload,
        allow_mod_manager_download: allowModManagerDownload,
        show_requirements_pop_up: showRequirementsPopup,
        update_mod_version: updateModVersion,
      },
      api,
      secrets,
    );
    setOutput("version_id", versionId);
    info(`Mod file version created successfully (version_id: ${versionId})`);

    // Step 7: Add changelog, if provided
    if (changelog && modId) {
      try {
        await addModChangelogEntries({ id: modId, version, changelog }, api, secrets);
        info("Changelog added successfully");
      } catch (changelogErr) {
        const reason = sanitizeText(
          changelogErr instanceof Error ? changelogErr.message : String(changelogErr),
          secrets,
        );
        throw new Error(
          `Mod file version was created (version_id=${versionId}), but adding the changelog failed: ${reason}. Do not re-upload the file unless you intend to create a duplicate version.`,
        );
      }
    }

    info("File uploaded successfully to NexusMods.");
  } catch (err) {
    const rawMessage = err instanceof Error ? err.message : String(err);
    setFailed(sanitizeText(rawMessage, secretApiKey ? [secretApiKey] : []));
  }
}
