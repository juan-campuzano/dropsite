# Milestone 4 acceptance criteria

Each criterion is one test. Tests start their title with the criterion's ID.
The conventions of
[milestone 2's criteria](../milestone-2/acceptance.md) apply.

- Unless marked, a criterion runs in the conformance suite against the Docker
  setup, with a fake model server as the AI provider and AI turned on for the
  site.
- **(unit)** runs in CI against the adapter or function directly, with fakes.
- **(browser)** runs in Chromium against the Docker setup.
- **(dart)** is a Dart or Flutter test.
- **(live)** runs against a real AWS deployment, started by the operator.

## AI (AI)

- **M4-AI-001** Given Ben signed in to an invited private site, when he posts a
  chat, then the stream holds the model's pieces and one `done` with usage and
  `remainingTokens`, and `ai/usage` shows the tokens used.
- **M4-AI-002** Given no token, then `ai/chat` on a public site answers `401`.
- **M4-AI-003** Given a site with AI off, then `403 ai_not_enabled`; only the
  owner can turn it on.
- **M4-AI-004** Given an instance with no provider, then
  `503 ai_not_configured`.
- **M4-AI-005** Given a user's budget is nearly used, then a call whose
  reservation does not fit answers `429 ai_quota_exceeded` without calling the
  provider, while another user's call succeeds.
- **M4-AI-006** Given the instance budget is used up by one site, then a call
  on another site answers `429`.
- **M4-AI-007** Given concurrent calls, then the tokens reserved never exceed a
  budget.
- **M4-AI-008** Given the client disconnects mid-stream, then the reservation
  stays counted and the provider request is aborted.
- **M4-AI-009** Given the provider fails before the first token, then
  `502 ai_unavailable` and no tokens are counted; after the first token, the
  stream ends with `event: error`.
- **M4-AI-010** Given the eleventh call in a minute, then `429 rate_limited`.
- **M4-AI-011** Given malformed messages, over 32 KiB or a `model` field, then
  `400` or `413` and the provider is not called.
- **M4-AI-012** Then no log line holds a message or an answer.
- **M4-AI-013** (browser) Given a page that iterates `dropsite.ai.chat`, then it
  shows the text as it arrives and `done` resolves with the same text.
- **M4-AI-014** (unit) Then `ai-openai-compatible` sends the key only to the
  base URL and reads pieces, finish reason and usage from a stream.
- **M4-AI-015** (unit) Then `ai-bedrock` maps messages to `ConverseStream` and
  reads pieces, finish reason and usage from its events.
- **M4-AI-016** (live) Given the AWS deployment, then an answer arrives in
  pieces through CloudFront.

## Realtime (RT)

- **M4-RT-001** (browser) Given two signed-in pages subscribed to a collection,
  when one creates, updates and deletes a document, then the other gets
  `onCreate`, `onUpdate` and `onDelete`.
- **M4-RT-002** Given an `owner` document, then only its owner and the site
  owner receive its events, once each.
- **M4-RT-003** (browser) Given two pages on a channel, then a published
  message reaches both with the sender's id and name from the token.
- **M4-RT-004** Given no token, then tickets and publish answer `401`, also on
  a public site.
- **M4-RT-005** Given a ticket, then subscribing to any other topic, or with an
  expired or forged ticket, is refused, and the socket accepts no publish.
- **M4-RT-006** Given a subscribed member whose invite is removed, then they
  receive no later event or message, and a new ticket is refused, while the
  owner keeps receiving.
- **M4-RT-007** (browser) Given the connection drops, then the SDK reconnects,
  subscribes again and calls `onReconnect`.
- **M4-RT-008** Given a message over 8 KiB, the 301st publish in a minute or an
  invalid channel name, then `413`, `429` or `400` and nothing is delivered.
- **M4-RT-009** Given two sites with the same collection and channel names,
  then neither receives the other's events.
- **M4-RT-010** Given publishing fails, then the document write still succeeds.
- **M4-RT-011** (unit) Then the authorizer accepts exactly the tickets and
  topics the Docker server accepts, without a database.
- **M4-RT-012** (unit) Then the synthesized template lets only the API
  function's role publish.
- **M4-RT-013** (live) Given the AWS deployment, then M4-RT-001 and M4-RT-003
  pass against it.

## Zip deploys (ZIP)

- **M4-ZIP-001** Given a zip of a folder, when deployed, then its contents are
  served at the root and `__MACOSX/` and dot files are not.
- **M4-ZIP-002** Given `..`, absolute or `_ds` paths, or a symbolic link, then
  finalize is refused and the live version is unchanged.
- **M4-ZIP-003** Given an archive that unpacks past a file, count or total
  limit while its headers claim less, then finalize stops with `413`.
- **M4-ZIP-004** Given a file that is not a zip or has encrypted entries, then
  `400 invalid_archive`.
- **M4-ZIP-005** Given a user who does not own the site, then `404`; finalizing
  twice makes it live once.
- **M4-ZIP-006** (live) Given 2,000 files in 50 MiB, then finalize succeeds on
  AWS.

## App sign-in (APPAUTH)

- **M4-APPAUTH-001** Given an approved request and the right verifier, then the
  token endpoint returns a `ds_app_` token that lists sites and shows in
  `GET /tokens` as kind `app`.
- **M4-APPAUTH-002** Given another `redirect_uri` or method, then the page
  shows an error and does not redirect.
- **M4-APPAUTH-003** Given a wrong verifier, or a used or expired code, then
  `400 invalid_grant`.
- **M4-APPAUTH-004** Given Deny, then the redirect carries `access_denied` and
  no code.
- **M4-APPAUTH-005** Given the token is revoked, then it answers `401`.

## App and Dart client (APP)

- **M4-APP-001** (dart) Then `dropsite_client` claims a site, deploys a zip,
  changes visibility, manages invites and reads AI usage against the Docker
  setup.
- **M4-APP-002** (dart) Given API errors, then they surface as
  `DropsiteException` with the code.
- **M4-APP-003** (dart) Given a successful browser return, then the app stores
  the token in the keystore and shows the sites; a wrong `state` is rejected.
- **M4-APP-004** (dart) Given the sites screen, then each site shows its
  visibility and last deploy, and a new one can be created.
- **M4-APP-005** (dart) Given a site, then the app deploys a picked zip and
  shows progress and the server's error message.
- **M4-APP-006** (dart) Given delete or a change to `public`, then the app asks
  for confirmation first.
- **M4-APP-007** (dart) Given sign out, then the token is revoked and removed
  from the keystore.
- **M4-APP-008** (dart) Given an `http` URL that is not local, then a release
  build refuses it.

## CLI and examples (CLI)

- **M4-CLI-001** Then `dropsite ai enable`, `usage` and `disable` work and
  support `--json`.
- **M4-CLI-002** Then `dropsite init` writes the `dropsite-ai` and
  `dropsite-realtime` skills.
- **M4-CLI-003** (browser) Given `examples/chat` deployed, then two users chat
  in realtime and ask the AI.
