import path from "path";
import type { Endpoint } from "./api-types.js";
import { sanitizeUrl } from "./security.js";

export const DEFAULT_API_BASE = "https://api.nexusmods.com/v3";
export const MAX_DESCRIPTION_LENGTH = 255;

export const ALLOWED_FILE_CATEGORIES = ["main", "optional", "miscellaneous"] as const;
export type FileCategory = Endpoint<"/mod-files/{id}/versions", "post", 201>["body"]["file_category"];

const LOCAL_HTTP_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const TRUE_VALUES = new Set(["true", "True", "TRUE"]);
const FALSE_VALUES = new Set(["false", "False", "FALSE"]);

export function isFileCategory(value: string): value is FileCategory {
  return (ALLOWED_FILE_CATEGORIES as readonly string[]).includes(value);
}

/**
 * Validates and normalizes `NEXUSMODS_API_BASE`.
 * Enforces HTTPS for remote hosts while allowing HTTP strictly for local loopback hosts (testing).
 */
export function resolveApiBase(rawBase: string | undefined): string {
  const trimmed = rawBase?.trim();
  if (!trimmed) {
    return DEFAULT_API_BASE;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid NEXUSMODS_API_BASE URL: "${sanitizeUrl(trimmed)}"`);
  }

  if (parsed.username || parsed.password) {
    throw new Error("NEXUSMODS_API_BASE must not contain embedded credentials");
  }

  if (parsed.search || parsed.hash) {
    throw new Error("NEXUSMODS_API_BASE must not contain query parameters or fragments");
  }

  const isHttps = parsed.protocol === "https:";
  const isLocalHttp = parsed.protocol === "http:" && LOCAL_HTTP_HOSTS.has(parsed.hostname.toLowerCase());

  if (!isHttps && !isLocalHttp) {
    throw new Error("NEXUSMODS_API_BASE must use https: (or http: for localhost/127.0.0.1/::1 only)");
  }

  return parsed.toString().replace(/\/+$/, "");
}

/**
 * Parses a YAML 1.2 boolean input string matching `@actions/core` semantics.
 * Returns `defaultValue` when the input is empty; throws a descriptive error on invalid values.
 */
export function parseOptionalBoolean(name: string, rawValue: string, defaultValue?: boolean): boolean | undefined {
  const trimmed = rawValue.trim();
  if (trimmed === "") {
    return defaultValue;
  }
  if (TRUE_VALUES.has(trimmed)) {
    return true;
  }
  if (FALSE_VALUES.has(trimmed)) {
    return false;
  }
  throw new Error(`\`${name}\` must be a boolean ("true" or "false"), got "${trimmed}"`);
}

function isSafePathSegmentId(value: string): boolean {
  if (!value || /\s/.test(value)) {
    return false;
  }
  if (value === "." || value === ".." || value.includes("/") || value.includes("\\")) {
    return false;
  }
  if (value.includes("?") || value.includes("#") || value.includes("%")) {
    return false;
  }
  return true;
}

export interface ValidatableInputs {
  apiKey?: string;
  fileId?: string;
  filename?: string;
  version?: string;
  displayName?: string;
  description?: string;
  category?: string;
  primaryModManagerDownload?: boolean;
  changelog?: string;
  modId?: string;
  apiBase?: string;
}

/**
 * Checks inputs against rules the API would otherwise reject, so we fail before uploading anything.
 * Returns every problem found rather than stopping at the first.
 */
export function validateInputs({
  apiKey,
  fileId,
  filename,
  version,
  description,
  category,
  primaryModManagerDownload,
  changelog,
  modId,
  apiBase,
}: ValidatableInputs): string[] {
  const errors: string[] = [];

  if (apiKey !== undefined && apiKey.trim() === "") {
    errors.push("`api_key` must not be empty");
  }

  if (fileId !== undefined && !isSafePathSegmentId(fileId.trim())) {
    errors.push("`file_id` must be a non-empty identifier without whitespace or path characters");
  }

  if (filename !== undefined && filename.trim() === "") {
    errors.push("`filename` must not be empty");
  }

  if (version !== undefined && version.trim() === "") {
    errors.push("`version` must not be empty");
  }

  if (description !== undefined) {
    const length = Array.from(description).length;
    if (length > MAX_DESCRIPTION_LENGTH) {
      errors.push(`\`description\` is ${length} characters; Max description length is ${MAX_DESCRIPTION_LENGTH}.`);
    }
  }

  if (category !== undefined && !isFileCategory(category)) {
    errors.push(`\`category\` must be one of: ${ALLOWED_FILE_CATEGORIES.join(", ")} (got "${category}")`);
  }

  if (primaryModManagerDownload === true && category !== undefined && category !== "main") {
    errors.push("`primary_mod_manager_download` can only be `true` when `category` is `main`");
  }

  if (modId !== undefined && modId !== "" && !isSafePathSegmentId(modId.trim())) {
    errors.push("`mod_id` must be a non-empty identifier without whitespace or path characters");
  }

  if (changelog && !modId?.trim()) {
    errors.push("`mod_id` is required when `changelog` is set");
  }

  if (apiBase !== undefined) {
    try {
      resolveApiBase(apiBase);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  return errors;
}

export interface RawActionInputs {
  apiKey: string;
  fileId: string;
  filename: string;
  version: string;
  displayName: string;
  description: string;
  category: string;
  archiveExistingVersion: string;
  primaryModManagerDownload: string;
  allowModManagerDownload: string;
  showRequirementsPopup: string;
  updateModVersion: string;
  modId: string;
  changelog: string;
  apiBase?: string;
}

export interface ParsedActionInputs {
  apiKey: string;
  apiBase: string;
  fileId: string;
  filename: string;
  version: string;
  name: string;
  description?: string;
  category: FileCategory;
  archiveExistingVersion: boolean;
  primaryModManagerDownload?: boolean;
  allowModManagerDownload?: boolean;
  showRequirementsPopup?: boolean;
  updateModVersion: boolean;
  modId?: string;
  changelog?: string;
}

export interface ParseInputsResult {
  inputs?: ParsedActionInputs;
  errors: string[];
}

/**
 * Parses and validates all action inputs in one pass, collecting every validation error before failing.
 */
export function parseAndValidateInputs(raw: RawActionInputs): ParseInputsResult {
  const errors: string[] = [];

  const apiKey = raw.apiKey.trim();
  const fileId = raw.fileId.trim();
  const filename = raw.filename.trim();
  const version = raw.version.trim();
  const displayNameTrimmed = raw.displayName.trim();
  const name = displayNameTrimmed || (filename ? path.basename(filename) : "");
  const description = raw.description || undefined;
  const rawCategory = raw.category.trim() || "main";
  const modId = raw.modId.trim() || undefined;
  const changelog = raw.changelog || undefined;

  let archiveExistingVersion = false;
  let primaryModManagerDownload: boolean | undefined;
  let allowModManagerDownload: boolean | undefined;
  let showRequirementsPopup: boolean | undefined;
  let updateModVersion = false;

  try {
    archiveExistingVersion =
      parseOptionalBoolean("archive_existing_version", raw.archiveExistingVersion, false) ?? false;
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }

  try {
    primaryModManagerDownload = parseOptionalBoolean("primary_mod_manager_download", raw.primaryModManagerDownload);
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }

  try {
    allowModManagerDownload = parseOptionalBoolean("allow_mod_manager_download", raw.allowModManagerDownload);
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }

  try {
    showRequirementsPopup = parseOptionalBoolean("show_requirements_pop_up", raw.showRequirementsPopup);
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }

  try {
    updateModVersion = parseOptionalBoolean("update_mod_version", raw.updateModVersion, false) ?? false;
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }

  let apiBase = DEFAULT_API_BASE;
  try {
    apiBase = resolveApiBase(raw.apiBase);
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }

  errors.push(
    ...validateInputs({
      apiKey,
      fileId,
      filename,
      version,
      description,
      category: rawCategory,
      primaryModManagerDownload,
      changelog,
      modId,
    }),
  );

  if (errors.length > 0 || !isFileCategory(rawCategory)) {
    return { errors };
  }

  return {
    errors: [],
    inputs: {
      apiKey,
      apiBase,
      fileId,
      filename,
      version,
      name,
      description,
      category: rawCategory,
      archiveExistingVersion,
      primaryModManagerDownload,
      allowModManagerDownload,
      showRequirementsPopup,
      updateModVersion,
      modId,
      changelog,
    },
  };
}
