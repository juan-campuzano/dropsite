import 'dart:async';

import 'package:dropsite_mobile/src/instance_url.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart' hide Visibility;

import 'fake_instance.dart';

Future<void> tapAndSettle(WidgetTester tester, Finder finder) async {
  await tester.tap(finder);
  await tester.pumpAndSettle();
}

Future<void> connect(WidgetTester tester, String url) async {
  await tester.enterText(find.byType(TextField), url);
  await tapAndSettle(tester, find.widgetWithText(FilledButton, 'Sign in'));
}

Future<Phone> openSite(WidgetTester tester, [Phone? given]) async {
  final phone = given ?? Phone();
  phone.instance.addSite('blog');
  await phone.start(tester);
  await tapAndSettle(tester, find.text('blog'));
  return phone;
}

void main() {
  testWidgets(
    'M4-APP-003 a successful sign-in stores the token and shows the sites',
    (tester) async {
      final phone = Phone(signedIn: false);
      phone.instance.addSite('blog');
      await phone.start(tester);
      await connect(tester, 'api.example.com');

      expect(phone.opened.single.path, '/authorize/app');
      expect(
        phone.opened.single.queryParameters['code_challenge_method'],
        'S256',
      );
      expect(phone.store.session?.token, 'ds_app_test');
      expect(phone.store.session?.origin, origin);
      expect(find.text('blog'), findsOneWidget);
    },
  );

  testWidgets('M4-APP-003 an answer with another state is rejected', (
    tester,
  ) async {
    final phone = Phone(signedIn: false);
    phone.browser = (_) => 'dropsite://auth?code=c1&state=other';
    await phone.start(tester);
    await connect(tester, 'api.example.com');

    expect(find.text('The answer belongs to another sign-in.'), findsOneWidget);
    expect(phone.store.session, isNull);
    expect(phone.instance.requests, isNot(contains('POST /v1/auth/app/token')));
  });

  testWidgets('M4-APP-004 the sites show visibility and last deploy', (
    tester,
  ) async {
    final phone = Phone();
    phone.instance.addSite('blog', visibility: 'public');
    phone.instance.addSite('notes', lastDeployedAt: '2027-01-10T15:00:00Z');
    await phone.start(tester);

    expect(find.text('Public · Never deployed'), findsOneWidget);
    expect(find.textContaining('Private · Deployed 2027-01-'), findsOneWidget);
  });

  testWidgets('M4-APP-004 a new site can be created', (tester) async {
    final phone = Phone();
    await phone.start(tester);
    expect(find.text('No sites yet.'), findsOneWidget);

    await tapAndSettle(tester, find.text('New site'));
    await tester.enterText(find.byType(TextField), 'portfolio');
    await tapAndSettle(tester, find.text('Create'));

    expect(phone.instance.requests, contains('POST /v1/sites'));
    // The new site's screen opens.
    expect(find.text('https://portfolio.example.com/'), findsOneWidget);
    await tester.pageBack();
    await tester.pumpAndSettle();
    expect(find.text('Private · Never deployed'), findsOneWidget);
  });

  testWidgets('M4-APP-005 a picked zip is deployed with progress', (
    tester,
  ) async {
    final phone = await openSite(tester);
    final hold = phone.instance.holdUpload = Completer<void>();

    await tester.tap(find.text('Deploy a zip'));
    for (var i = 0; i < 5; i++) {
      await tester.pump(const Duration(milliseconds: 10));
    }
    expect(find.byType(LinearProgressIndicator), findsOneWidget);
    expect(find.text('Publishing…'), findsOneWidget);

    hold.complete();
    await tester.pumpAndSettle();
    expect(find.text('site.zip is live.'), findsOneWidget);
    expect(find.byType(LinearProgressIndicator), findsNothing);
    expect(find.textContaining('2 files · 2.0 KB'), findsOneWidget);
  });

  testWidgets("M4-APP-005 a refused zip shows the server's message", (
    tester,
  ) async {
    final phone = await openSite(tester);
    phone.instance.refuseDeploy = 'The archive holds a symbolic link';

    await tapAndSettle(tester, find.text('Deploy a zip'));

    expect(find.text('The archive holds a symbolic link'), findsOneWidget);
    expect(find.byType(LinearProgressIndicator), findsNothing);
  });

  testWidgets('M4-APP-006 deleting a site asks first', (tester) async {
    final phone = await openSite(tester);

    await tapAndSettle(tester, find.text('Delete site'));
    await tapAndSettle(tester, find.text('Cancel'));
    expect(phone.instance.requests, isNot(contains('DELETE /v1/sites/blog')));

    await tapAndSettle(tester, find.text('Delete site'));
    await tapAndSettle(tester, find.widgetWithText(FilledButton, 'Delete'));
    expect(phone.instance.requests, contains('DELETE /v1/sites/blog'));
    expect(find.text('No sites yet.'), findsOneWidget);
  });

  testWidgets('going back while a site is deleted keeps the list', (
    tester,
  ) async {
    final phone = await openSite(tester);
    final hold = phone.instance.holdDelete = Completer<void>();
    await tapAndSettle(tester, find.text('Delete site'));
    await tapAndSettle(tester, find.widgetWithText(FilledButton, 'Delete'));

    await tester.pageBack();
    await tester.pump();
    hold.complete();
    await tester.pumpAndSettle();

    expect(find.text('Sites'), findsOneWidget);
  });

  testWidgets('M4-APP-006 making a site public asks first', (tester) async {
    final phone = await openSite(tester);

    await tapAndSettle(tester, find.text('Public'));
    await tapAndSettle(tester, find.text('Cancel'));
    expect(phone.instance.requests, isNot(contains('PATCH /v1/sites/blog')));
    expect(phone.instance.sites.single['visibility'], 'private');

    await tapAndSettle(tester, find.text('Public'));
    await tapAndSettle(tester, find.text('Make public'));
    expect(phone.instance.sites.single['visibility'], 'public');
  });

  testWidgets('M4-APP-007 signing out revokes the token and forgets it', (
    tester,
  ) async {
    final phone = Phone();
    await phone.start(tester);
    await tapAndSettle(tester, find.byTooltip('Account'));
    expect(find.text('ana@example.com'), findsOneWidget);

    await tapAndSettle(tester, find.text('Sign out'));

    expect(phone.instance.requests, contains('DELETE /v1/tokens/current'));
    expect(phone.store.session, isNull);
    expect(find.text('Instance URL'), findsOneWidget);
  });

  testWidgets('M4-APP-008 a release build refuses an http instance', (
    tester,
  ) async {
    final phone = Phone(signedIn: false);
    await phone.start(tester);
    await connect(tester, 'http://api.example.com');

    expect(find.text('The app needs an https address.'), findsOneWidget);
    expect(phone.instance.requests, isEmpty);
    expect(phone.opened, isEmpty);
  });

  test('M4-APP-008 only a debug build allows http, and only locally', () {
    for (final url in ['http://api.example.com', 'http://192.168.1.5']) {
      expect(
        () => parseInstanceUrl(url, release: false),
        throwsFormatException,
      );
      expect(() => parseInstanceUrl(url, release: true), throwsFormatException);
    }
    for (final url in ['http://localhost:8080', 'http://api.localhost']) {
      expect(parseInstanceUrl(url, release: false).scheme, 'http');
      expect(() => parseInstanceUrl(url, release: true), throwsFormatException);
    }
    expect(
      parseInstanceUrl(' api.example.com/path ', release: true).toString(),
      'https://api.example.com',
    );
  });

  testWidgets('the site screen shares, invites and turns AI on', (
    tester,
  ) async {
    final phone = await openSite(tester);

    await tapAndSettle(tester, find.text('Share'));
    expect(phone.shared.single.toString(), 'https://blog.example.com/');

    await tester.enterText(find.byType(TextField), 'bea@example.com');
    await tapAndSettle(tester, find.byTooltip('Invite'));
    expect(find.text('bea@example.com'), findsOneWidget);
    await tapAndSettle(tester, find.byTooltip('Remove bea@example.com'));
    expect(phone.instance.invites, isEmpty);

    await tapAndSettle(tester, find.byType(Switch));
    expect(phone.instance.sites.single['ai'], true);
    expect(find.textContaining('120 of 20000 tokens'), findsOneWidget);
  });
}
