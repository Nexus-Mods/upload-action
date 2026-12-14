import type { Endpoint } from "./api-types.js";

export type CreateMultipartUploadEndpoint = Endpoint<"/uploads/multipart", "post", 201>;
export type FinaliseUploadEndpoint = Endpoint<"/uploads/{id}/finalise", "post">;
export type GetUploadEndpoint = Endpoint<"/uploads/{id}">;
export type CreateModFileVersionEndpoint = Endpoint<"/mod-files/{id}/versions", "post", 201>;
export type AddModChangelogEntriesEndpoint = Endpoint<"/mods/{id}/changelogs", "post", 201>;

export interface PartUploadResult {
  partNumber: number;
  etag: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isHttpOrHttpsUrl(value: unknown): value is string {
  if (!isNonEmptyString(value)) {
    return false;
  }
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function isCreateMultipartUploadResponse(value: unknown): value is CreateMultipartUploadEndpoint["response"] {
  if (!isRecord(value) || !isRecord(value["data"])) {
    return false;
  }
  const data = value["data"];
  const partUrls = data["part_presigned_urls"];
  const partSize = data["part_size_bytes"];

  if (!isNonEmptyString(data["id"])) {
    return false;
  }
  if (typeof partSize !== "number" || !Number.isSafeInteger(partSize) || partSize <= 0) {
    return false;
  }
  if (!Array.isArray(partUrls) || partUrls.length === 0 || !partUrls.every(isHttpOrHttpsUrl)) {
    return false;
  }
  if (!isHttpOrHttpsUrl(data["complete_presigned_url"])) {
    return false;
  }

  return true;
}

export function isUploadResponse(value: unknown): value is { data: { id: string; state: string } } {
  if (!isRecord(value) || !isRecord(value["data"])) {
    return false;
  }
  const data = value["data"];
  return isNonEmptyString(data["id"]) && isNonEmptyString(data["state"]);
}

export function isCreateModFileVersionResponse(value: unknown): value is CreateModFileVersionEndpoint["response"] {
  if (!isRecord(value) || !isRecord(value["data"])) {
    return false;
  }
  const data = value["data"];
  if (!isRecord(data["version"])) {
    return false;
  }
  return isNonEmptyString(data["version"]["id"]);
}

export function isAddModChangelogEntriesResponse(value: unknown): value is AddModChangelogEntriesEndpoint["response"] {
  return isRecord(value) && isRecord(value["data"]);
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Builds an S3-compliant `CompleteMultipartUpload` XML payload with parts sorted in ascending
 * `PartNumber` order and XML-escaped `ETag` values.
 */
export function buildCompleteMultipartXml(parts: readonly PartUploadResult[]): string {
  const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
  const partElements = sorted
    .map(
      (p) => `  <Part>\n    <PartNumber>${p.partNumber}</PartNumber>\n    <ETag>${escapeXml(p.etag)}</ETag>\n  </Part>`,
    )
    .join("\n");
  return `<CompleteMultipartUpload>\n${partElements}\n</CompleteMultipartUpload>`;
}
