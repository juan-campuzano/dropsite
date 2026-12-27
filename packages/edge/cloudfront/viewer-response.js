// CloudFront Function (runtime 2.0) on the default behavior of the sites
// distribution: files of sites that are not public are never cached by
// shared caches (spec/milestone-3/edge.md#headers-and-caching). The deploy
// replaces __APPS_DOMAIN__.
import cf from "cloudfront";

const APPS_DOMAIN = "__APPS_DOMAIN__";
const kvs = cf.kvs();

async function handler(event) {
  const response = event.response;
  const host = event.request.headers.host.value
    .toLowerCase()
    .replace(/:\d+$/, "")
    .replace(/\.$/, "");
  let isPublic = false;
  try {
    const name = host.slice(0, -(APPS_DOMAIN.length + 1));
    const site = await kvs.get(name, { format: "json" });
    isPublic = site.pub === true;
  } catch (error) {
    // Unknown: treat it as private.
  }
  if (!isPublic) {
    const cache = response.headers["cache-control"];
    const revalidate = !cache || cache.value.indexOf("no-cache") !== -1;
    response.headers["cache-control"] = {
      value: revalidate ? "private, no-cache" : "private, max-age=60",
    };
  }
  return response;
}
