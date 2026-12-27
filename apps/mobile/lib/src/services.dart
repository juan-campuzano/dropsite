/// What the app needs from the phone, behind interfaces the tests replace.
library;

import 'dart:convert';

import 'package:dropsite_client/dropsite_client.dart';
import 'package:file_picker/file_picker.dart';
import 'package:flutter/services.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_web_auth_2/flutter_web_auth_2.dart';

/// The instance and account token kept between runs.
class StoredSession {
  StoredSession(this.origin, this.token);

  final Uri origin;
  final String token;
}

/// Where the session is kept: the platform keystore, never preferences.
abstract class SessionStore {
  Future<StoredSession?> read();
  Future<void> write(StoredSession session);
  Future<void> delete();
}

class KeystoreSessionStore implements SessionStore {
  static const _key = 'dropsite.session';
  static const _storage = FlutterSecureStorage();

  @override
  Future<StoredSession?> read() async {
    try {
      final value = await _storage.read(key: _key);
      if (value == null) return null;
      final json = jsonDecode(value) as Map<String, dynamic>;
      return StoredSession(
        Uri.parse(json['origin'] as String),
        json['token'] as String,
      );
    } catch (_) {
      // Unreadable, for instance restored to another phone: sign in again.
      return null;
    }
  }

  @override
  Future<void> write(StoredSession session) => _storage.write(
    key: _key,
    value: jsonEncode({
      'origin': session.origin.toString(),
      'token': session.token,
    }),
  );

  @override
  Future<void> delete() => _storage.delete(key: _key);
}

/// A zip chosen on the phone.
class PickedZip {
  PickedZip(this.name, this.bytes);

  final String name;
  final Uint8List bytes;
}

/// Larger files are not read into memory; the server's limit is far lower.
const maxPickedBytes = 200 * 1024 * 1024;

Future<PickedZip?> pickZipFromPhone() async {
  final file = await FilePicker.pickFile(
    type: FileType.custom,
    allowedExtensions: ['zip'],
  );
  if (file == null) return null;
  if ((await file.length() ?? 0) > maxPickedBytes) {
    throw const FormatException('That file is too large to deploy.');
  }
  return PickedZip(file.name, await file.readAsBytes());
}

/// Handled by the few lines of native code in each platform's project.
const _links = MethodChannel('dropsite/links');

class Services {
  Services({
    required this.store,
    required this.authenticate,
    required this.pickZip,
    required this.openUrl,
    required this.shareUrl,
    required this.client,
    required this.release,
  });

  factory Services.device({required bool release}) => Services(
    store: KeystoreSessionStore(),
    authenticate: (url) => FlutterWebAuth2.authenticate(
      url: url.toString(),
      callbackUrlScheme: 'dropsite',
    ),
    pickZip: pickZipFromPhone,
    openUrl: (url) => _links.invokeMethod('open', url.toString()),
    shareUrl: (url) => _links.invokeMethod('share', url.toString()),
    client: (origin, token) => DropsiteClient(origin, token: token),
    release: release,
  );

  final SessionStore store;

  /// Opens the system browser and returns the address it came back to.
  final Future<String> Function(Uri url) authenticate;
  final Future<PickedZip?> Function() pickZip;
  final Future<void> Function(Uri url) openUrl;
  final Future<void> Function(Uri url) shareUrl;
  final DropsiteClient Function(Uri origin, String? token) client;

  /// A release build talks `https` only.
  final bool release;
}
