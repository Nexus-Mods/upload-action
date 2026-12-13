import { getInput, info, debug, error, setFailed, setOutput, setSecret } from "@actions/core";
import { open } from "fs/promises";
import process from "process";
import path from "path";

import type { Endpoint } from "./api-types.js";
import { readFileChunk, validateUploadFile } from "./file-io.js";
import { sanitizeHeaders, sanitizeText, sanitizeUrl } from "./security.js";
import { parseAndValidateInputs, validateInputs } from "./validation.js";

export { validateInputs };

function createApiClient(apiKey: string, apiBase: string) {
  return async function fetchWithAuth(
    url: Parameters<typeof fetch>[0],
    options?: Parameters<typeof fetch>[1],
  ): ReturnType<typeof fetch> {
    const mergedHeaders = new Headers({
      "Content-Type": "application/json",
      apikey: apiKey,
      "User-Agent": "Nexus-Mods/upload-action",
    });

    if (options?.headers) {
      const extraHeaders = new Headers(options.headers);
      extraHeaders.forEach((value, key) => {
        mergedHeaders.set(key, value);
      });
    }

    const init: RequestInit = { ...options, headers: mergedHeaders };
    const fullUrl = `${apiBase}${String(url)}`;
    debug(
      `Fetching URL: ${sanitizeUrl(fullUrl)} with options: ${JSON.stringify(
        {
          method: init.method ?? "GET",
          headers: sanitizeHeaders(mergedHeaders),
        },
        null,
        2,
      )}`,
    );

    return fetch(fullUrl, init);
  };
}

type ApiClient = ReturnType<typeof createApiClient>;

type CreateMultipartUploadEndpoint = Endpoint<"/uploads/multipart", "post", 201>;

async function createMultipartUpload(
  params: CreateMultipartUploadEndpoint["body"],
  api: ApiClient,
): Promise<CreateMultipartUploadEndpoint["response"]> {
  const { filename, size_bytes } = params;
  const url = `/uploads/multipart`;

  info(`Requesting multipart upload from: ${url}`);
  const response = await api(url, {
    method: "POST",
    body: JSON.stringify({
      filename: path.basename(filename),
      size_bytes: String(size_bytes),
    }),
  });

  if (!response.ok) {
    throw new Error(`Failed to create multipart upload: ${response.status} - ${await response.text()}`);
  }

  return (await response.json()) as CreateMultipartUploadEndpoint["response"];
}

interface PartUploadResult {
  partNumber: number;
  etag: string;
}

async function uploadPart(
  fileHandle: Awaited<ReturnType<typeof open>>,
  partUrl: string,
  partNumber: number,
  totalParts: number,
  partSize: number,
): Promise<PartUploadResult> {
  const offset = (partNumber - 1) * partSize;
  const partData = await readFileChunk(fileHandle, offset, partSize);

  info(`Uploading part ${partNumber}/${totalParts} (${partData.length} bytes)`);

  const response = await fetch(partUrl, {
    method: "PUT",
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(partData.length),
    },
    body: partData,
  });

  if (!response.ok) {
    throw new Error(`Failed to upload part ${partNumber}: ${response.status} ${await response.text()}`);
  }

  const etag = response.headers.get("ETag");
  if (!etag) {
    throw new Error(`No ETag returned for part ${partNumber}`);
  }

  return { partNumber, etag: etag.replace(/"/g, "") };
}

const DEFAULT_CONCURRENCY = 6;

async function uploadParts(
  filePath: string,
  partUrls: string[],
  partSize: number,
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
        return uploadPart(fileHandle, url, partNumber, totalParts, partSize);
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

function buildCompleteMultipartXml(parts: PartUploadResult[]): string {
  const partElements = parts
    .map((p) => `  <Part>\n    <PartNumber>${p.partNumber}</PartNumber>\n    <ETag>${p.etag}</ETag>\n  </Part>`)
    .join("\n");
  return `<CompleteMultipartUpload>\n${partElements}\n</CompleteMultipartUpload>`;
}

async function completeMultipartUpload(completeUrl: string, parts: PartUploadResult[]): Promise<void> {
  const xml = buildCompleteMultipartXml(parts);
  debug(`Completing multipart upload with XML:\n${xml}`);

  const response = await fetch(completeUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/xml",
    },
    body: xml,
  });

  if (!response.ok) {
    throw new Error(`Failed to complete multipart upload: ${response.status} ${await response.text()}`);
  }
}

type FinaliseUploadEndpoint = Endpoint<"/uploads/{id}/finalise", "post">;

async function finaliseUpload(
  params: FinaliseUploadEndpoint["params"],
  api: ApiClient,
): Promise<FinaliseUploadEndpoint["response"]> {
  const { id } = params;
  const url = `/uploads/${encodeURIComponent(id)}/finalise`;
  info(`Finalising upload at: ${url}`);

  const response = await api(url, {
    method: "POST",
  });

  if (!response.ok) {
    throw new Error(`Failed to finalise upload: ${response.status} - ${await response.text()}`);
  }

  return (await response.json()) as FinaliseUploadEndpoint["response"];
}

type GetUploadEndpoint = Endpoint<"/uploads/{id}">;

async function pollUploadState(
  params: GetUploadEndpoint["params"],
  api: ApiClient,
  pollIntervalMs = 2000,
  maxAttempts = 60,
): Promise<GetUploadEndpoint["response"]> {
  const { id } = params;
  const url = `/uploads/${encodeURIComponent(id)}`;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const response = await api(url, {
      method: "GET",
    });

    if (!response.ok) {
      throw new Error(`Failed to get upload state: ${response.status} - ${await response.text()}`);
    }

    const { data } = (await response.json()) as GetUploadEndpoint["response"];
    info(`Polling upload ${id}: state = ${data.state}`);

    if (data.state === "available") {
      return { data };
    }

    const delay = Math.min(pollIntervalMs * Math.pow(1.5, attempt), 30000);
    await new Promise((resolve) => setTimeout(resolve, delay));
  }

  throw new Error(`Upload processing timed out after ${maxAttempts} attempts for ${id}`);
}

type CreateModFileVersionEndpoint = Endpoint<"/mod-files/{id}/versions", "post", 201>;

async function createModFileVersion(
  params: CreateModFileVersionEndpoint["params"] & CreateModFileVersionEndpoint["body"],
  api: ApiClient,
): Promise<CreateModFileVersionEndpoint["response"]> {
  const { id, ...body } = params;
  const url = `/mod-files/${encodeURIComponent(id)}/versions`;
  info(`Creating mod file version at: ${url}`);

  const response = await api(url, {
    method: "POST",
    body: JSON.stringify(body satisfies CreateModFileVersionEndpoint["body"]),
  });

  if (!response.ok) {
    throw new Error(`Failed to create mod file version: ${response.status} - ${await response.text()}`);
  }

  return (await response.json()) as CreateModFileVersionEndpoint["response"];
}

type AddModChangelogEntriesEndpoint = Endpoint<"/mods/{id}/changelogs", "post", 201>;

async function addModChangelogEntries(
  params: AddModChangelogEntriesEndpoint["params"] & AddModChangelogEntriesEndpoint["body"],
  api: ApiClient,
): Promise<AddModChangelogEntriesEndpoint["response"]> {
  const { id, ...body } = params;
  const url = `/mods/${encodeURIComponent(id)}/changelogs`;
  info(`Adding a changelog entry at: ${url}`);

  const response = await api(url, {
    method: "POST",
    body: JSON.stringify(body satisfies AddModChangelogEntriesEndpoint["body"]),
  });

  if (!response.ok) {
    throw new Error(`Failed to add changelog entries: ${response.status} - ${await response.text()}`);
  }

  return (await response.json()) as AddModChangelogEntriesEndpoint["response"];
}

export async function run(): Promise<void> {
  info("Starting NexusMods upload action");

  let secretApiKey = "";
  try {
    const rawApiKey = getInput("api_key", { required: true });
    secretApiKey = rawApiKey.trim();
    if (secretApiKey) {
      setSecret(secretApiKey);
    }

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
        error(sanitizeText(message, secretApiKey ? [secretApiKey] : []), { title: "Invalid input" });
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
    const api = createApiClient(apiKey, apiBase);

    // Step 1: Create multipart upload
    const {
      data: { id: uploadId, part_presigned_urls, part_size_bytes, complete_presigned_url },
    } = await createMultipartUpload({ size_bytes: fileSize, filename }, api);
    info(`Created multipart upload: ${uploadId} (${part_presigned_urls.length} parts, ${part_size_bytes} bytes each)`);

    // Step 2: Upload all parts
    const parts = await uploadParts(filename, part_presigned_urls, part_size_bytes);
    info(`Uploaded ${parts.length} parts successfully`);

    // Step 3: Complete multipart upload
    await completeMultipartUpload(complete_presigned_url, parts);
    info("Multipart upload completed");

    // Step 4: Finalise upload
    const { data: finaliseResult } = await finaliseUpload({ id: uploadId }, api);
    info(`Finalised upload: ${finaliseResult.id} (state: ${finaliseResult.state})`);

    // Step 5: Poll until upload is available
    await pollUploadState({ id: uploadId }, api);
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
    );
    setOutput("version_id", versionId);
    info("Mod file version created successfully");

    // Step 7: Add changelog, if provided
    if (changelog && modId) {
      await addModChangelogEntries({ id: modId, version, changelog }, api);
      info("Changelog added successfully");
    }

    info("File uploaded successfully to NexusMods.");
  } catch (err) {
    const rawMessage = err instanceof Error ? err.message : String(err);
    setFailed(sanitizeText(rawMessage, secretApiKey ? [secretApiKey] : []));
  }
}
