import fs from "node:fs";
import path from "node:path";

const WINDOWS_RESERVED_STEM_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const VALID_EXT_RE = /^\.[a-z0-9]{1,8}$/i;

/**
 * Sanitize a browser-suggested download filename for safe cross-platform local paths.
 * Strips Windows-illegal characters, control/zero-width characters, and truncation ellipses
 * (such as U+2026 "…" inserted by Google Flow in truncated tile titles) while preserving
 * legitimate Unicode letters/CJK characters and file extensions.
 */
export function sanitizeDownloadFilename(name: string): string {
  const cleanedRaw = (name || "")
    // Strip ASCII control chars, DEL, and invisible Unicode formatting / zero-width chars
    .replace(/[\x00-\x1f\x7f\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, "")
    .trim();

  if (!cleanedRaw) {
    return `flow-asset-${Date.now()}`;
  }

  const parsedExt = path.extname(cleanedRaw);
  const ext = VALID_EXT_RE.test(parsedExt) ? parsedExt : "";
  const rawStem = ext ? cleanedRaw.slice(0, cleanedRaw.length - ext.length) : cleanedRaw;

  let stem = rawStem
    // Replace Unicode ellipses (…, ⋮, ⋯, ⋰, ⋱) and multi-dot runs ("...") with an underscore
    .replace(/[\u2026\u22EE-\u22F1]+/g, "_")
    .replace(/\.{2,}/g, "_")
    // Replace Windows-illegal path characters and path separators
    .replace(/[<>:"/\\|?*]/g, "_")
    // Normalize whitespace adjacent to underscores and collapse repeated underscores
    .replace(/\s*_\s*/g, "_")
    .replace(/_{2,}/g, "_")
    // Trim leading/trailing dots, spaces, and stray separator characters
    .replace(/^[\s._-]+|[\s._-]+$/g, "");

  if (!stem || WINDOWS_RESERVED_STEM_RE.test(stem)) {
    stem = stem ? `${stem}_asset` : `flow-asset-${Date.now()}`;
  }

  return `${stem}${ext}`;
}

export function resolveUniqueFilePath(dir: string, filename: string): string {
  const safe = sanitizeDownloadFilename(filename);
  const parsed = path.parse(safe);
  let candidate = path.join(dir, safe);
  let counter = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${parsed.name}_${counter}${parsed.ext}`);
    counter += 1;
  }
  return candidate;
}
