import 'dart:convert';
import 'dart:typed_data';

import 'package:dropsite_client/dropsite_client.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:test/test.dart';

final origin = Uri.parse('https://api.example.com');

DropsiteClient answering(
  Future<http.Response> Function(http.Request) handler, {
  String? token = 'ds_app_x',
}) => DropsiteClient(origin, token: token, httpClient: MockClient(handler));

http.Response json(Object body, [int status = 200]) =>
    http.Response(jsonEncode(body), status);

void main() {
  test('M4-APP-002 API errors surface as DropsiteException', () async {
    final client = answering(
      (_) async => json({
        'error': {
          'code': 'site_not_found',
          'message': 'No such site.',
          'requestId': 'r',
        },
      }, 404),
    );
    await expectLater(
      client.getSite('nope'),
      throwsA(
        isA<DropsiteException>()
            .having((e) => e.code, 'code', 'site_not_found')
            .having((e) => e.status, 'status', 404)
            .having((e) => e.message, 'message', 'No such site.'),
      ),
    );
    await expectLater(
      answering((_) async => http.Response('<html>', 502)).me(),
      throwsA(
        isA<DropsiteException>().having((e) => e.code, 'code', 'http_error'),
      ),
    );
    await expectLater(
      answering((_) async => throw http.ClientException('down')).me(),
      throwsA(
        isA<DropsiteException>().having((e) => e.code, 'code', 'network_error'),
      ),
    );
  });

  test('a zip is created, uploaded without the token and finalized', () async {
    final seen = <String>[];
    final progress = <double>[];
    final zip = Uint8List(200 * 1024);
    final client = answering((request) async {
      seen.add(
        '${request.method} ${request.url.path} '
        '${request.headers['authorization'] ?? '-'}',
      );
      if (request.url.path.endsWith('/archive')) {
        return json({
          'id': 'dep_1',
          'upload': {
            'method': 'PUT',
            'url': 'https://files.example.com/put',
            'headers': {
              'content-type': 'application/octet-stream',
              'content-length': '${zip.length}',
            },
          },
        }, 201);
      }
      if (request.url.path == '/put') {
        expect(request.bodyBytes.length, zip.length);
        return http.Response('', 204);
      }
      return json({
        'id': 'dep_1',
        'status': 'finalized',
        'createdAt': '2027-01-10T15:00:00Z',
        'fileCount': 2,
        'totalBytes': 5,
      });
    });
    final deploy = await client.deployZip('s', zip, onProgress: progress.add);
    expect(deploy.fileCount, 2);
    expect(seen, [
      'POST /v1/sites/s/deploys/archive Bearer ds_app_x',
      'PUT /put -',
      'POST /v1/sites/s/deploys/dep_1/finalize Bearer ds_app_x',
    ]);
    expect(progress.last, 1);
    expect(progress.length, greaterThan(1));
  });

  test('a sign-in sends PKCE and reads only its own answer', () {
    final signIn = AppSignIn(apiOrigin: origin, clientName: 'Phone');
    final url = signIn.authorizeUrl;
    expect(url.path, '/authorize/app');
    expect(url.queryParameters['redirect_uri'], 'dropsite://auth');
    expect(url.queryParameters['code_challenge_method'], 'S256');
    expect(url.queryParameters['code_challenge'], hasLength(43));
    expect(signIn.codeVerifier, hasLength(43));
    final state = signIn.state;
    expect(signIn.codeFrom('dropsite://auth?code=abc&state=$state'), 'abc');
    expect(
      signIn.codeFrom('dropsite://auth?error=access_denied&state=$state'),
      isNull,
    );
    for (final bad in [
      'dropsite://auth?code=abc&state=other',
      'dropsite://other?code=abc&state=$state',
      'dropsite://auth?state=$state',
    ]) {
      expect(() => signIn.codeFrom(bad), throwsFormatException, reason: bad);
    }
  });

  test('a connection that fails in another way is a network error', () async {
    final client = DropsiteClient(
      Uri.parse('https://api.example.com'),
      httpClient: MockClient((_) async => throw Exception('bad certificate')),
    );
    await expectLater(
      client.me(),
      throwsA(
        isA<DropsiteException>().having((e) => e.code, 'code', 'network_error'),
      ),
    );
    expect(await client.healthy(), isFalse);
  });
}
