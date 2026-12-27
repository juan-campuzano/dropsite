import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:dropsite_client/dropsite_client.dart';
import 'package:dropsite_mobile/src/app.dart';
import 'package:dropsite_mobile/src/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:material_ui/material_ui.dart' hide Visibility;

final origin = Uri.parse('https://api.example.com');

/// Enough of one instance's API for the screens.
class FakeInstance {
  /// `METHOD /path` of every request, in order.
  final requests = <String>[];
  final sites = <Map<String, Object?>>[];
  final invites = <String>[];
  final deploys = <Map<String, Object?>>[];

  /// Answered to finalize instead of publishing.
  String? refuseDeploy;

  /// Holds the upload's answer until completed.
  Completer<void>? holdUpload;

  /// Holds the answer to deleting a site until completed.
  Completer<void>? holdDelete;

  Map<String, Object?> addSite(
    String name, {
    String visibility = 'private',
    String? lastDeployedAt,
  }) {
    final site = <String, Object?>{
      'name': name,
      'url': 'https://$name.example.com/',
      'visibility': visibility,
      'ai': false,
      'liveDeployId': null,
      'lastDeployedAt': lastDeployedAt,
    };
    sites.add(site);
    return site;
  }

  http.Client get http_ => MockClient(_handle);

  Future<http.Response> _handle(http.Request request) async {
    final path = request.url.path;
    requests.add('${request.method} $path');
    http.Response json(Object body, [int status = 200]) => http.Response(
      jsonEncode(body),
      status,
      headers: {'content-type': 'application/json'},
    );
    final body = request.body.startsWith('{')
        ? jsonDecode(request.body) as Map<String, dynamic>
        : const <String, dynamic>{};
    if (path == '/healthz') return json({'ok': true});
    if (path == '/upload') {
      await holdUpload?.future;
      return http.Response('', 200);
    }
    final parts = request.url.pathSegments.skip(1).toList();
    switch ((request.method, parts)) {
      case ('POST', ['auth', 'app', 'token']):
        return json({
          'token': 'ds_app_test',
          'tokenId': 't1',
          'user': {'id': 'u1', 'name': 'Ana', 'email': 'ana@example.com'},
        });
      case ('GET', ['me']):
        return json({'id': 'u1', 'name': 'Ana', 'email': 'ana@example.com'});
      case ('DELETE', ['tokens', 'current']):
        return http.Response('', 204);
      case ('GET', ['sites']):
        return json({'sites': sites});
      case ('POST', ['sites']):
        return json(addSite(body['name'] as String), 201);
      case (_, ['sites', final name]):
        final site = sites.firstWhere((s) => s['name'] == name);
        if (request.method == 'PATCH') site.addAll(body);
        if (request.method == 'DELETE') {
          await holdDelete?.future;
          sites.remove(site);
          return http.Response('', 204);
        }
        return json(site);
      case ('GET', ['sites', _, 'deploys']):
        return json({'deploys': deploys, 'nextCursor': null});
      case ('POST', ['sites', _, 'deploys', 'archive']):
        return json({
          'id': 'd1',
          'upload': {
            'method': 'PUT',
            'url': '$origin/upload',
            'headers': <String, String>{},
          },
        }, 201);
      case ('POST', ['sites', final name, 'deploys', 'd1', 'finalize']):
        if (refuseDeploy != null) {
          return json({
            'error': {'code': 'invalid_archive', 'message': refuseDeploy},
          }, 400);
        }
        final deploy = <String, Object?>{
          'id': 'd1',
          'status': 'finalized',
          'createdAt': '2027-01-10T15:00:00Z',
          'fileCount': 2,
          'totalBytes': 2048,
        };
        deploys.add(deploy);
        final site = sites.firstWhere((s) => s['name'] == name);
        site['liveDeployId'] = 'd1';
        site['lastDeployedAt'] = '2027-01-10T15:00:00Z';
        return json(deploy);
      case ('GET', ['sites', _, 'invites']):
        return json({
          'invites': [
            for (final email in invites)
              {'email': email, 'createdAt': '2027-01-10T15:00:00Z'},
          ],
        });
      case ('POST', ['sites', _, 'invites']):
        invites.add(body['email'] as String);
        return json({
          'email': body['email'],
          'createdAt': '2027-01-10T15:00:00Z',
        }, 201);
      case ('DELETE', ['sites', _, 'invites', final email]):
        invites.remove(email);
        return http.Response('', 204);
      case ('GET', ['sites', final name, 'ai', 'usage']):
        return json({
          'enabled': sites.firstWhere((s) => s['name'] == name)['ai'],
          'used': 120,
          'limit': 20000,
          'resetsAt': '2027-01-11T00:00:00Z',
          'siteUsed': 300,
        });
    }
    return json({
      'error': {'code': 'not_found', 'message': 'Not found'},
    }, 404);
  }
}

/// A keystore in memory.
class MemoryStore implements SessionStore {
  MemoryStore([this.session]);

  StoredSession? session;

  @override
  Future<StoredSession?> read() async => session;

  @override
  Future<void> write(StoredSession value) async => session = value;

  @override
  Future<void> delete() async => session = null;
}

/// A phone talking to [instance].
class Phone {
  Phone({bool signedIn = true, this.release = true})
    : store = MemoryStore(
        signedIn ? StoredSession(origin, 'ds_app_test') : null,
      );

  final instance = FakeInstance();
  final MemoryStore store;
  final bool release;

  /// What the browser comes back with, given the page it was sent to.
  String Function(Uri url) browser = (url) =>
      'dropsite://auth?code=c1&state=${url.queryParameters['state']}';
  final opened = <Uri>[];
  final shared = <Uri>[];
  PickedZip? zip = PickedZip('site.zip', Uint8List(200 * 1024));

  Services get services => Services(
    store: store,
    authenticate: (url) async {
      opened.add(url);
      return browser(url);
    },
    pickZip: () async => zip,
    openUrl: (url) async => opened.add(url),
    shareUrl: (url) async => shared.add(url),
    client: (origin, token) =>
        DropsiteClient(origin, token: token, httpClient: instance.http_),
    release: release,
  );

  Future<void> start(WidgetTester tester) async {
    // Tall enough that every part of a screen is built.
    tester.view.physicalSize = const Size(600, 2400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(DropsiteApp(services: services));
    await tester.pumpAndSettle();
  }
}
