import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:crypto/crypto.dart';
import 'package:http/http.dart' as http;

import 'errors.dart';
import 'models.dart';

const _uploadChunk = 64 * 1024;

/// Calls one dropsite instance. Requests are never retried.
class DropsiteClient {
  /// [apiOrigin] is the instance's API, such as `https://api.example.com`.
  DropsiteClient(this.apiOrigin, {this.token, http.Client? httpClient})
    : _http = httpClient ?? http.Client();

  final Uri apiOrigin;

  /// The account token; null before sign-in.
  String? token;
  final http.Client _http;

  void close() => _http.close();

  Uri _url(List<String> segments, [Map<String, String>? query]) =>
      apiOrigin.replace(
        pathSegments: ['v1', ...segments],
        queryParameters: query == null || query.isEmpty ? null : query,
      );

  Future<http.Response> _send(http.BaseRequest request) async {
    try {
      return await http.Response.fromStream(await _http.send(request));
    } on http.ClientException catch (error) {
      throw DropsiteException('network_error', error.message);
    } on Exception catch (error) {
      // Such as a certificate the phone does not accept.
      throw DropsiteException('network_error', 'Could not connect: $error');
    }
  }

  static DropsiteException _error(http.Response response) {
    Map<String, dynamic> error = const {};
    try {
      final body = jsonDecode(response.body);
      if (body is Map && body['error'] is Map) {
        error = (body['error'] as Map).cast<String, dynamic>();
      }
    } on FormatException {
      // Not JSON: a proxy's page.
    }
    return DropsiteException(
      error['code'] as String? ?? 'http_error',
      error['message'] as String? ??
          'The request failed with status ${response.statusCode}.',
      status: response.statusCode,
      details: (error['details'] as Map?)?.cast<String, dynamic>() ?? const {},
    );
  }

  Future<Map<String, dynamic>> _call(
    String method,
    List<String> segments, {
    Object? body,
    Map<String, String>? query,
    bool authenticated = true,
  }) async {
    final request = http.Request(method, _url(segments, query));
    if (authenticated && token != null) {
      request.headers['authorization'] = 'Bearer $token';
    }
    if (body != null) {
      request.headers['content-type'] = 'application/json';
      request.body = jsonEncode(body);
    }
    final response = await _send(request);
    if (response.statusCode >= 300) throw _error(response);
    if (response.body.isEmpty) return const {};
    return jsonDecode(utf8.decode(response.bodyBytes)) as Map<String, dynamic>;
  }

  static List<T> _list<T>(
    Object? items,
    T Function(Map<String, dynamic>) parse,
  ) => [for (final item in items as List) parse(item as Map<String, dynamic>)];

  /// Whether a dropsite API answers at [apiOrigin].
  Future<bool> healthy() async {
    try {
      final response = await _send(
        http.Request('GET', apiOrigin.replace(path: '/healthz')),
      );
      return response.statusCode == 200;
    } on DropsiteException {
      return false;
    }
  }

  /// Ends a sign-in: exchanges the code for a token and keeps it.
  Future<AppSession> exchangeAppCode(String code, String codeVerifier) async {
    final session = AppSession.fromJson(
      await _call(
        'POST',
        ['auth', 'app', 'token'],
        body: {'code': code, 'codeVerifier': codeVerifier},
        authenticated: false,
      ),
    );
    token = session.token;
    return session;
  }

  /// Revokes the client's own token.
  Future<void> revokeCurrentToken() async {
    await _call('DELETE', ['tokens', 'current']);
    token = null;
  }

  Future<User> me() async => User.fromJson(await _call('GET', ['me']));

  Future<List<Site>> listSites() async =>
      _list((await _call('GET', ['sites']))['sites'], Site.fromJson);

  Future<Site> createSite(String name, {Visibility? visibility}) async =>
      Site.fromJson(
        await _call(
          'POST',
          ['sites'],
          body: {'name': name, 'visibility': ?visibility?.wire},
        ),
      );

  Future<Site> getSite(String name) async =>
      Site.fromJson(await _call('GET', ['sites', name]));

  /// Changes the visibility, the AI switch, or both.
  Future<Site> updateSite(
    String name, {
    Visibility? visibility,
    bool? ai,
  }) async => Site.fromJson(
    await _call(
      'PATCH',
      ['sites', name],
      body: {'visibility': ?visibility?.wire, 'ai': ?ai},
    ),
  );

  Future<void> deleteSite(String name) => _call('DELETE', ['sites', name]);

  Future<DeployPage> listDeploys(
    String site, {
    int? limit,
    String? cursor,
  }) async {
    final body = await _call(
      'GET',
      ['sites', site, 'deploys'],
      query: {'limit': ?limit?.toString(), 'cursor': ?cursor},
    );
    return DeployPage(
      _list(body['deploys'], Deploy.fromJson),
      body['nextCursor'] as String?,
    );
  }

  /// Deploys a zip: the server unpacks it, checks it and makes it live.
  /// [onProgress] gets the fraction of the upload sent, from 0 to 1.
  Future<Deploy> deployZip(
    String site,
    Uint8List zip, {
    void Function(double fraction)? onProgress,
  }) async {
    final created = await _call(
      'POST',
      ['sites', site, 'deploys', 'archive'],
      body: {'size': zip.length, 'sha256': sha256.convert(zip).toString()},
    );
    await _upload(created['upload'] as Map<String, dynamic>, zip, onProgress);
    return Deploy.fromJson(
      await _call('POST', [
        'sites',
        site,
        'deploys',
        created['id'] as String,
        'finalize',
      ]),
    );
  }

  /// Sends the archive to its signed URL, without the account token.
  Future<void> _upload(
    Map<String, dynamic> upload,
    Uint8List zip,
    void Function(double)? onProgress,
  ) async {
    final request = _ChunkedUpload(
      upload['method'] as String,
      Uri.parse(upload['url'] as String),
      zip,
      onProgress,
    );
    (upload['headers'] as Map).forEach((name, value) {
      // The request sets the length itself.
      if ((name as String).toLowerCase() != 'content-length') {
        request.headers[name] = value as String;
      }
    });
    final response = await _send(request);
    if (response.statusCode >= 300) throw _error(response);
  }

  Future<List<Invite>> listInvites(String site) async => _list(
    (await _call('GET', ['sites', site, 'invites']))['invites'],
    Invite.fromJson,
  );

  Future<Invite> addInvite(String site, String email) async => Invite.fromJson(
    await _call('POST', ['sites', site, 'invites'], body: {'email': email}),
  );

  Future<void> removeInvite(String site, String email) =>
      _call('DELETE', ['sites', site, 'invites', email]);

  Future<AiUsage> aiUsage(String site) async =>
      AiUsage.fromJson(await _call('GET', ['sites', site, 'ai', 'usage']));
}

/// A request whose body is sent in pieces, reporting how far it got.
class _ChunkedUpload extends http.BaseRequest {
  _ChunkedUpload(super.method, super.url, this.bytes, this.onProgress) {
    contentLength = bytes.length;
  }

  final Uint8List bytes;
  final void Function(double)? onProgress;

  @override
  http.ByteStream finalize() {
    super.finalize();
    return http.ByteStream(_chunks());
  }

  Stream<List<int>> _chunks() async* {
    for (var start = 0; start < bytes.length; start += _uploadChunk) {
      final end = start + _uploadChunk < bytes.length
          ? start + _uploadChunk
          : bytes.length;
      yield Uint8List.sublistView(bytes, start, end);
      onProgress?.call(end / bytes.length);
    }
  }
}
