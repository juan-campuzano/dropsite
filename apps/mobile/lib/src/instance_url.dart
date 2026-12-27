/// Hosts that are this machine, or the Android emulator's host.
bool _local(String host) =>
    host == 'localhost' ||
    host.endsWith('.localhost') ||
    host == '127.0.0.1' ||
    host == '::1' ||
    host == '10.0.2.2';

/// The API origin of what was typed. Only `https` is accepted, and also
/// `http` to a local instance unless [release]. Throws [FormatException].
Uri parseInstanceUrl(String input, {required bool release}) {
  var text = input.trim();
  if (text.isEmpty) throw const FormatException('Type the instance URL.');
  if (!text.contains('://')) text = 'https://$text';
  final uri = Uri.tryParse(text);
  if (uri == null || uri.host.isEmpty || uri.userInfo.isNotEmpty) {
    throw const FormatException('That is not a URL.');
  }
  final allowed =
      uri.scheme == 'https' ||
      (uri.scheme == 'http' && !release && _local(uri.host));
  if (!allowed) {
    throw const FormatException('The app needs an https address.');
  }
  return Uri(
    scheme: uri.scheme,
    host: uri.host,
    port: uri.hasPort ? uri.port : null,
  );
}
