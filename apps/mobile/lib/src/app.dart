import 'dart:io' show Platform;

import 'package:dropsite_client/dropsite_client.dart';
import 'package:material_ui/material_ui.dart';

import 'screens/connect_screen.dart';
import 'screens/sites_screen.dart';
import 'services.dart';

/// The signed-in state: the client, and how to leave.
class Session {
  Session(this.client, this.onSignedOut);

  final DropsiteClient client;

  /// Forgets the stored token and returns to the first screen.
  final Future<void> Function() onSignedOut;
}

/// What to tell the person about [error].
String describeError(Object error) => switch (error) {
  DropsiteException(:final message) => message,
  FormatException(:final message) => message,
  _ => 'Something went wrong. Try again.',
};

/// Runs [action], showing its error. A token the server no longer accepts
/// signs the app out. Returns whether it succeeded.
Future<bool> run(
  BuildContext context,
  Session session,
  Future<void> Function() action,
) async {
  final messenger = ScaffoldMessenger.of(context);
  try {
    await action();
    return true;
  } catch (error) {
    if (error is DropsiteException && error.status == 401) {
      await session.onSignedOut();
    } else {
      messenger.showSnackBar(SnackBar(content: Text(describeError(error))));
    }
    return false;
  }
}

/// Asks before something that cannot be undone or opens a site to all.
Future<bool> confirm(
  BuildContext context, {
  required String title,
  required String message,
  required String action,
}) async =>
    await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text(title),
        content: Text(message),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: const Text('Cancel'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, true),
            child: Text(action),
          ),
        ],
      ),
    ) ??
    false;

String clientName() =>
    Platform.isIOS ? 'dropsite on iOS' : 'dropsite on Android';

class DropsiteApp extends StatefulWidget {
  const DropsiteApp({super.key, required this.services});

  final Services services;

  @override
  State<DropsiteApp> createState() => _DropsiteAppState();
}

class _DropsiteAppState extends State<DropsiteApp> {
  final _navigator = GlobalKey<NavigatorState>();
  Session? _session;
  bool _loading = true;

  @override
  void initState() {
    super.initState();
    _restore();
  }

  Future<void> _restore() async {
    final stored = await widget.services.store.read();
    if (!mounted) return;
    setState(() {
      _loading = false;
      if (stored != null) _session = _open(stored);
    });
  }

  Session _open(StoredSession stored) =>
      Session(widget.services.client(stored.origin, stored.token), _signedOut);

  Future<void> _signedIn(StoredSession stored) async {
    await widget.services.store.write(stored);
    if (mounted) setState(() => _session = _open(stored));
  }

  Future<void> _signedOut() async {
    await widget.services.store.delete();
    if (!mounted) return;
    _navigator.currentState?.popUntil((route) => route.isFirst);
    setState(() {
      _session?.client.close();
      _session = null;
    });
  }

  @override
  Widget build(BuildContext context) {
    final session = _session;
    return MaterialApp(
      title: 'dropsite',
      navigatorKey: _navigator,
      theme: ThemeData(colorSchemeSeed: const Color(0xff1a1a1a)),
      home: _loading
          ? const Scaffold(body: Center(child: CircularProgressIndicator()))
          : session == null
          ? ConnectScreen(services: widget.services, onSignedIn: _signedIn)
          : SitesScreen(services: widget.services, session: session),
    );
  }
}
