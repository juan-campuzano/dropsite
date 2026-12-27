// CloudFront Function (runtime 2.0) on the api distribution: the server
// takes the client's address, for rate limits, from the header set here
// (spec/milestone-3/edge.md#protecting-the-origins).
function handler(event) {
  const request = event.request;
  delete request.headers["x-dropsite-host"];
  delete request.headers["x-dropsite-visibility"];
  delete request.headers["x-dropsite-path"];
  delete request.headers["x-dropsite-query"];
  request.headers["x-dropsite-client-ip"] = { value: event.viewer.ip };
  return request;
}
