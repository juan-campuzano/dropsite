// Against a running instance (the Docker setup in CI). Run it with
// tool/test_against_docker.sh, which makes the account.
import 'dart:io';
import 'dart:typed_data';

import 'package:dropsite_client/dropsite_client.dart';
import 'package:test/test.dart';

void main() {
  final url = Platform.environment['DROPSITE_TEST_URL'];
  final token = Platform.environment['DROPSITE_TEST_TOKEN'];
  final zipPath = Platform.environment['DROPSITE_TEST_ZIP'];
  final skip = url == null || token == null || zipPath == null
      ? 'no instance: see tool/test_against_docker.sh'
      : null;

  test(
    'M4-APP-001 claim, deploy a zip, share, invite and read AI usage',
    () async {
      final client = DropsiteClient(Uri.parse(url!), token: token);
      addTearDown(client.close);
      expect(await client.healthy(), isTrue);
      expect((await client.me()).canPublish, isTrue);

      final name = 'dart-${DateTime.now().millisecondsSinceEpoch}';
      final site = await client.createSite(name);
      expect(site.visibility, Visibility.private);
      final Uint8List zip = File(zipPath!).readAsBytesSync();
      final deploy = await client.deployZip(name, zip);
      expect(deploy.status, 'finalized');
      expect(deploy.fileCount, 2);
      expect((await client.listDeploys(name)).deploys.first.id, deploy.id);

      final shared = await client.updateSite(
        name,
        visibility: Visibility.signedIn,
        ai: true,
      );
      expect(shared.visibility, Visibility.signedIn);
      expect(shared.ai, isTrue);
      expect((await client.listSites()).map((s) => s.name), contains(name));

      await client.addInvite(name, 'ben@example.com');
      expect((await client.listInvites(name)).single.email, 'ben@example.com');
      await client.removeInvite(name, 'ben@example.com');
      expect(await client.listInvites(name), isEmpty);

      expect((await client.aiUsage(name)).used, 0);
      await client.deleteSite(name);
    },
    skip: skip,
  );

  test('M4-APP-002 the server\'s refusals carry their code', () async {
    final client = DropsiteClient(Uri.parse(url!), token: token);
    addTearDown(client.close);
    await expectLater(
      client.getSite('no-such-site'),
      throwsA(
        isA<DropsiteException>().having(
          (e) => e.code,
          'code',
          'site_not_found',
        ),
      ),
    );
  }, skip: skip);
}
