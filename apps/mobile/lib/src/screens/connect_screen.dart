import 'package:dropsite_client/dropsite_client.dart';
import 'package:material_ui/material_ui.dart';

import '../app.dart';
import '../instance_url.dart';
import '../services.dart';

/// Takes the instance URL, checks it and signs in through the browser.
class ConnectScreen extends StatefulWidget {
  const ConnectScreen({
    super.key,
    required this.services,
    required this.onSignedIn,
  });

  final Services services;
  final Future<void> Function(StoredSession session) onSignedIn;

  @override
  State<ConnectScreen> createState() => _ConnectScreenState();
}

class _ConnectScreenState extends State<ConnectScreen> {
  final _url = TextEditingController();
  String? _error;
  bool _busy = false;

  @override
  void dispose() {
    _url.dispose();
    super.dispose();
  }

  Future<void> _signIn() async {
    setState(() {
      _busy = true;
      _error = null;
    });
    DropsiteClient? client;
    try {
      final origin = parseInstanceUrl(
        _url.text,
        release: widget.services.release,
      );
      client = widget.services.client(origin, null);
      if (!await client.healthy()) {
        throw const FormatException('No dropsite instance answers there.');
      }
      final signIn = AppSignIn(apiOrigin: origin, clientName: clientName());
      final String callback;
      try {
        callback = await widget.services.authenticate(signIn.authorizeUrl);
      } catch (_) {
        throw const FormatException('Sign-in was not finished.');
      }
      final code = signIn.codeFrom(callback);
      if (code == null) throw const FormatException('Sign-in was denied.');
      final session = await client.exchangeAppCode(code, signIn.codeVerifier);
      await widget.onSignedIn(StoredSession(origin, session.token));
    } catch (error) {
      if (mounted) setState(() => _error = describeError(error));
    } finally {
      client?.close();
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: const Text('dropsite')),
    body: ListView(
      padding: const EdgeInsets.all(24),
      children: [
        const Text('Connect to your dropsite instance.'),
        const SizedBox(height: 16),
        TextField(
          controller: _url,
          keyboardType: TextInputType.url,
          autocorrect: false,
          decoration: InputDecoration(
            labelText: 'Instance URL',
            hintText: 'https://api.example.com',
            errorText: _error,
            errorMaxLines: 4,
          ),
          onSubmitted: (_) => _busy ? null : _signIn(),
        ),
        const SizedBox(height: 16),
        FilledButton(
          onPressed: _busy ? null : _signIn,
          child: const Text('Sign in'),
        ),
        if (_busy) ...[
          const SizedBox(height: 16),
          const Center(child: CircularProgressIndicator()),
        ],
      ],
    ),
  );
}
