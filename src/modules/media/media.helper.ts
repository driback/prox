const MAX_FILENAME_LENGTH = 255;
// No control characters (CRLF included), quote, backslash, or semicolon:
// nothing that could break out of the quoted filename parameter.
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
const SAFE_FILENAME = /^[^\x00-\x1f\x7f"\\;]+$/u;
const PATH_SEPARATOR = /[\\/]/u;
const FILENAME_STAR = /^[^']*'[^']*'(?<value>.+)$/u;
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/u;
const NON_PRINTABLE_ASCII = /[^\x20-\x7e]/gu;

const sanitizeFilename = (raw: string): string | null => {
  // Basename only: never let a path ride along in the download name.
  const name = raw.split(PATH_SEPARATOR).pop()?.trim() ?? "";
  if (
    !name ||
    name === "." ||
    name === ".." ||
    name.length > MAX_FILENAME_LENGTH ||
    !SAFE_FILENAME.test(name)
  ) {
    return null;
  }
  return name;
};

const decodeFilenameStar = (raw: string): string | null => {
  const match = FILENAME_STAR.exec(raw.trim());
  if (!match?.groups?.value) return null;
  try {
    return decodeURIComponent(match.groups.value);
  } catch {
    return null;
  }
};

/**
 * Pass a valid upstream `attachment` disposition through (downloads keep
 * their filename); anything else stays `inline` so playback is unchanged.
 * The header is rebuilt from a sanitized filename, never forwarded raw,
 * so CRLF or quote injection from upstream cannot reach the browser.
 */
export const resolveContentDisposition = (
  upstreamValue: string | null
): string => {
  if (!upstreamValue) return "inline";
  const [type, ...params] = upstreamValue.split(";");
  if (type?.trim().toLowerCase() !== "attachment") return "inline";

  let filename: string | null = null;
  let filenameStar: string | null = null;
  for (const param of params) {
    const eq = param.indexOf("=");
    if (eq === -1) continue;
    const key = param.slice(0, eq).trim().toLowerCase();
    let value = param.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1);
    }
    if (key === "filename") filename = sanitizeFilename(value);
    if (key === "filename*") {
      const decoded = decodeFilenameStar(value);
      filenameStar = decoded ? sanitizeFilename(decoded) : null;
    }
  }

  const name = filenameStar ?? filename;
  if (!name) return "attachment";
  if (PRINTABLE_ASCII.test(name)) {
    return `attachment; filename="${name}"`;
  }
  const fallback = name.replace(NON_PRINTABLE_ASCII, "_");
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
};
