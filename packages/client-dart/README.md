# dropsite_client

Dart client for the dropsite API: app sign-in with PKCE, sites, zip deploys,
invites, visibility, the AI switch and usage, and token revocation. Errors are
a `DropsiteException` with the API's `code`, `status` and `message`.
`apps/mobile` uses it.

```dart
final client = DropsiteClient(Uri.parse('https://api.example.com'), token: t);
final deploy = await client.deployZip('my-site', zipBytes);
```

It is written by hand against [`spec/openapi.yaml`](../../spec/openapi.yaml).

```sh
dart pub get
dart test                      # without a server, the server tests are skipped
sh tool/test_against_docker.sh # with the deploy/docker stack up
```
