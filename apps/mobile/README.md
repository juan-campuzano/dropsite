# dropsite mobile

Flutter app that is just another client of the dropsite API, like the CLI, so it
works with any server adapter.

Planned flows:

1. **Upload a zip or folder:** pick a `.zip`, upload it to a signed URL, the server unpacks it into the site.
2. **From a GitHub repo:** connect a repo through a GitHub App and trigger a workflow that builds and runs `dropsite deploy`.
3. **Create a site with AI:** describe the site, preview the generated `index.html` in a WebView, deploy if you like it.

Also: list sites, change visibility, invite people, see AI usage, share a site with a QR code.

Sign-in uses the system browser with PKCE (`flutter_web_auth_2`) and stores the
refresh token with `flutter_secure_storage`.

Status: placeholder. Platform folders (`android/`, `ios/`) will be generated
with `flutter create .` when work on the app starts.
