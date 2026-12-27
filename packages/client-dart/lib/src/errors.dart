/// An error answered by the API, or a request that did not complete.
class DropsiteException implements Exception {
  DropsiteException(
    this.code,
    this.message, {
    this.status,
    this.details = const {},
  });

  /// A stable code of the API's error catalog, or `network_error`.
  final String code;
  final String message;

  /// The HTTP status, or null when no answer arrived.
  final int? status;
  final Map<String, dynamic> details;

  @override
  String toString() => 'DropsiteException($code): $message';
}
