/**
 * Manifest path rules (spec/milestone-1/deploy-protocol.md, "Path rules").
 */
export type PathProblem =
  | "absolute"
  | "empty_segment"
  | "dot_segment"
  | "backslash"
  | "control_character"
  | "too_long"
  | "segment_too_long"
  | "reserved_prefix"
  | "invalid_utf8";

export interface PathLimits {
  maxPathBytes: number;
  maxPathSegmentBytes: number;
}

const DEFAULT_PATH_LIMITS: PathLimits = {
  maxPathBytes: 1024,
  maxPathSegmentBytes: 255,
};

// U+0000 to U+001F and U+007F.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
// A lone surrogate cannot be encoded as UTF-8.
const LONE_SURROGATE =
  /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/**
 * Returns why `path` is not a valid manifest path, or null when it is valid.
 * The checks run in a fixed order, so each path has exactly one reason.
 */
export function checkPath(
  path: string,
  limits: PathLimits = DEFAULT_PATH_LIMITS,
): PathProblem | null {
  if (LONE_SURROGATE.test(path)) return "invalid_utf8";
  if (CONTROL.test(path)) return "control_character";
  if (path.includes("\\")) return "backslash";
  if (path.startsWith("/")) return "absolute";
  if (Buffer.byteLength(path, "utf8") > limits.maxPathBytes) return "too_long";
  const segments = path.split("/");
  for (const segment of segments) {
    if (segment === "") return "empty_segment";
    if (segment === "." || segment === "..") return "dot_segment";
    if (Buffer.byteLength(segment, "utf8") > limits.maxPathSegmentBytes)
      return "segment_too_long";
  }
  if (segments[0] === "_ds") return "reserved_prefix";
  return null;
}

export const SHA256_PATTERN = /^[0-9a-f]{64}$/;
export const DEPLOY_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
