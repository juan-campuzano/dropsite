import 'dart:convert';
import 'dart:math';

import 'package:crypto/crypto.dart';

/// One sign-in attempt of a native app: authorization code with PKCE
/// through the system browser.
class AppSignIn {
  AppSignIn({required this.apiOrigin, required this.clientName, Random? random})
    : state = _token(random ?? Random.secure()),
      codeVerifier = _token(random ?? Random.secure());

  static const redirectUri = 'dropsite://auth';

  final Uri apiOrigin;

  /// Shown on the approval page and in the account's token list.
  final String clientName;
  final String state;
  final String codeVerifier;

  static String _token(Random random) => base64Url
      .encode(List.generate(32, (_) => random.nextInt(256)))
      .replaceAll('=', '');

  String get codeChallenge => base64Url
      .encode(sha256.convert(ascii.encode(codeVerifier)).bytes)
      .replaceAll('=', '');

  /// The page to open in the browser.
  Uri get authorizeUrl => apiOrigin.replace(
    path: '/authorize/app',
    queryParameters: {
      'redirect_uri': redirectUri,
      'state': state,
      'code_challenge': codeChallenge,
      'code_challenge_method': 'S256',
      'client_name': clientName,
    },
  );

  /// The code of the address the browser came back to, or null when the
  /// visitor denied the request. Throws a [FormatException] for any other
  /// address, such as one whose `state` is not this attempt's.
  String? codeFrom(String callback) {
    final uri = Uri.parse(callback);
    if (uri.scheme != 'dropsite' || uri.host != 'auth') {
      throw const FormatException('Not an answer to this sign-in.');
    }
    if (uri.queryParameters['state'] != state) {
      throw const FormatException('The answer belongs to another sign-in.');
    }
    if (uri.queryParameters['error'] == 'access_denied') return null;
    final code = uri.queryParameters['code'];
    if (code == null || code.isEmpty) {
      throw const FormatException('The answer holds no code.');
    }
    return code;
  }
}
