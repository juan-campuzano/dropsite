/**
 * The server's manifest path rules (spec/milestone-1/deploy-protocol.md),
 * repeated here so the CLI can name a bad file before calling the API.
 */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const LONE_SURROGATE =
  /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

export function pathProblem(path: string): string | null {
  if (LONE_SURROGATE.test(path)) return "it is not valid UTF-8";
  if (CONTROL.test(path)) return "it contains a control character";
  if (path.includes("\\")) return "it contains a backslash";
  if (Buffer.byteLength(path, "utf8") > 1024)
    return "the path is longer than 1,024 bytes";
  const segments = path.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..")
      return "it has an empty, . or .. segment";
    if (Buffer.byteLength(segment, "utf8") > 255)
      return "a folder or file name is longer than 255 bytes";
  }
  if (segments[0] === "_ds") return "the _ds folder is reserved";
  return null;
}
