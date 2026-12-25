/// Dart client for the dropsite API.
///
/// This is a placeholder. The real client will be generated from
/// `spec/openapi.yaml` and used by the Flutter app in `apps/mobile`.
library;

/// Entry point for talking to a dropsite server.
class DropsiteClient {
  /// Creates a client for the server at [baseUrl].
  DropsiteClient(this.baseUrl);

  /// Base URL of the dropsite API, for example `https://api.example.com`.
  final Uri baseUrl;

  /// Lists the sites owned by the signed-in user.
  Future<List<String>> listSites() {
    throw UnimplementedError('dropsite_client: listSites');
  }
}
