// CloudFront Function (runtime 2.0) on every behavior of the sites
// distribution: spec/milestone-3/edge.md. The deploy replaces
// __APPS_DOMAIN__. Keep it under 10 KB (M3-EDGE-006); the runtime has no
// for...of, optional chaining or async closures, and `await` only as the
// whole right side of a statement.
import cf from "cloudfront";
const crypto = require("crypto");

const APPS_DOMAIN = "__APPS_DOMAIN__";
const EDGE_SESSION_SECONDS = 3600;
const MAX_KEY_PATH_BYTES = 900;
const NOT_FOUND =
  '<!doctype html>\n<html lang="en">\n<head><meta charset="utf-8"><title>Not found</title></head>\n<body><h1>Not found</h1><p>There is no site or page at this address.</p></body>\n</html>';

const kvs = cf.kvs();

function header(value) {
  return { value: value };
}

function respond(statusCode, headers, body) {
  headers["x-content-type-options"] = header("nosniff");
  headers["referrer-policy"] = header("strict-origin-when-cross-origin");
  headers["strict-transport-security"] = header("max-age=31536000");
  const response = { statusCode: statusCode, headers: headers };
  if (body) response.body = body;
  return response;
}

function notFound() {
  const headers = {
    "content-type": header("text/html; charset=utf-8"),
    "cache-control": header("no-cache"),
  };
  return respond(404, headers, NOT_FOUND);
}

function siteName(host) {
  if (!host) return null;
  const name = host.value.toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  const suffix = "." + APPS_DOMAIN;
  if (!name.endsWith(suffix)) return null;
  const label = name.slice(0, -suffix.length);
  return /^[a-z0-9-]+$/.test(label) ? label : null;
}

function isSafe(path) {
  if (path.indexOf("\\") !== -1 || path.indexOf("\0") !== -1) return false;
  return path.split("/").every((part) => part !== "." && part !== "..");
}

function encodePath(path) {
  return path.split("/").map(encodeURIComponent).join("/");
}

function queryString(query) {
  const parts = [];
  Object.keys(query).forEach((name) => {
    const values = query[name].multiValue || [query[name]];
    values.forEach((item) => {
      parts.push(item.value === "" ? name : name + "=" + item.value);
    });
  });
  return parts.length ? "?" + parts.join("&") : "";
}

function sameString(a, b) {
  if (a.length !== b.length) return false;
  let different = 0;
  for (let i = 0; i < a.length; i++)
    different |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return different === 0;
}

// The `ds_site` cookie of milestone 2: `v1.<claims>.<signature>`.
function isSession(value, name, id, key, now) {
  const parts = value.split(".");
  if (value.length > 2048 || parts.length !== 3 || parts[0] !== "v1")
    return false;
  const expected = crypto
    .createHmac("sha256", key)
    .update("v1." + parts[1])
    .digest("base64url");
  if (!sameString(expected, parts[2])) return false;
  try {
    const claims = JSON.parse(
      Buffer.from(parts[1], "base64url").toString("utf8"),
    );
    return (
      claims.site === name &&
      claims.sid === id &&
      typeof claims.iat === "number" &&
      claims.iat <= now + 60 &&
      now - claims.iat < EDGE_SESSION_SECONDS
    );
  } catch (error) {
    return false;
  }
}

function hasSession(cookies, name, id, key) {
  const cookie = cookies["__Host-ds_site"];
  if (!cookie) return false;
  const now = Math.floor(Date.now() / 1000);
  return (cookie.multiValue || [cookie]).some((item) =>
    isSession(item.value, name, id, key, now),
  );
}

async function handler(event) {
  const request = event.request;
  const headers = request.headers;
  // Only this function and the origin configuration may say these.
  delete headers["x-dropsite-host"];
  delete headers["x-dropsite-client-ip"];
  delete headers["x-dropsite-visibility"];
  delete headers["x-dropsite-path"];
  delete headers["x-dropsite-query"];

  const name = siteName(headers.host);
  if (!name) return notFound();
  let site;
  try {
    site = await kvs.get(name, { format: "json" });
  } catch (error) {
    return notFound();
  }
  headers["x-dropsite-host"] = header(headers.host.value);
  headers["x-dropsite-client-ip"] = header(event.viewer.ip);
  let path;
  try {
    path = decodeURIComponent(request.uri);
  } catch (error) {
    return notFound();
  }
  // Also for `/_ds/`: CloudFront picks the behavior from the normalized path
  // and sends the origin the path as it came.
  if (!isSafe(path)) return notFound();
  if (request.uri.startsWith("/_ds/")) return request;

  if (request.method !== "GET" && request.method !== "HEAD") {
    return respond(405, {
      allow: header("GET, HEAD"),
      "cache-control": header("no-cache"),
    });
  }
  if (path.startsWith("/_ds/")) return notFound();

  if (!site.pub) {
    let key = null;
    try {
      const secret = await kvs.get(":session");
      key = Buffer.from(secret, "base64url");
    } catch (error) {
      // Without the key nobody has a session.
    }
    if (!key || !hasSession(request.cookies, name, site.id, key)) {
      const back = request.uri + queryString(request.querystring);
      return respond(302, {
        location: header("/_ds/login?return=" + encodeURIComponent(back)),
        "cache-control": header("no-store"),
      });
    }
  }
  if (!site.v) return notFound();

  headers["x-dropsite-visibility"] = header(site.pub ? "public" : "private");
  // S3 must not see the query string, which it would read as its own
  // parameters. The not-found function needs it, and the path as asked for.
  const query = queryString(request.querystring).slice(1);
  if (query) headers["x-dropsite-query"] = header(query);
  request.querystring = {};
  headers["x-dropsite-path"] = header(encodePath(path.slice(1)));
  let file = path.slice(1);
  if (file === "" || file.endsWith("/")) file += "index.html";
  const key =
    Buffer.byteLength(file) > MAX_KEY_PATH_BYTES
      ? "_ds/long/" + crypto.createHash("sha256").update(file).digest("hex")
      : encodePath(file);
  request.uri = "/sites/" + name + "/" + site.v + "/" + key;
  return request;
}
