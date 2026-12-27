import 'package:dropsite_client/dropsite_client.dart';
import 'package:material_ui/material_ui.dart';

import '../app.dart';

/// Who is signed in, and signing out.
class AccountScreen extends StatefulWidget {
  const AccountScreen({super.key, required this.session});

  final Session session;

  @override
  State<AccountScreen> createState() => _AccountScreenState();
}

class _AccountScreenState extends State<AccountScreen> {
  User? _user;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      run(context, widget.session, () async {
        final user = await widget.session.client.me();
        if (mounted) setState(() => _user = user);
      });
    });
  }

  /// Revokes the token, then forgets it. If the server cannot be reached the
  /// app stays signed in, so that no live token is left behind unnoticed.
  Future<void> _signOut() => run(context, widget.session, () async {
    await widget.session.client.revokeCurrentToken();
    await widget.session.onSignedOut();
  });

  @override
  Widget build(BuildContext context) {
    final user = _user;
    return Scaffold(
      appBar: AppBar(title: const Text('Account')),
      body: ListView(
        children: [
          if (user != null)
            ListTile(title: Text(user.name), subtitle: Text(user.email ?? '')),
          ListTile(
            title: const Text('Instance'),
            subtitle: Text(widget.session.client.apiOrigin.toString()),
          ),
          Padding(
            padding: const EdgeInsets.all(16),
            child: FilledButton(
              onPressed: _signOut,
              child: const Text('Sign out'),
            ),
          ),
        ],
      ),
    );
  }
}
