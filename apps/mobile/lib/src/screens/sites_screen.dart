import 'package:dropsite_client/dropsite_client.dart';
import 'package:material_ui/material_ui.dart';

import '../app.dart';
import '../format.dart';
import '../services.dart';
import 'account_screen.dart';
import 'site_screen.dart';

/// The account's sites, and a way to make one.
class SitesScreen extends StatefulWidget {
  const SitesScreen({super.key, required this.services, required this.session});

  final Services services;
  final Session session;

  @override
  State<SitesScreen> createState() => _SitesScreenState();
}

class _SitesScreenState extends State<SitesScreen> {
  List<Site>? _sites;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    try {
      final sites = await widget.session.client.listSites();
      if (mounted) {
        setState(() {
          _sites = sites;
          _error = null;
        });
      }
    } catch (error) {
      if (error is DropsiteException && error.status == 401) {
        await widget.session.onSignedOut();
      } else if (mounted) {
        setState(() => _error = describeError(error));
      }
    }
  }

  Future<void> _open(Site site) async {
    await Navigator.push(
      context,
      MaterialPageRoute<void>(
        builder: (_) => SiteScreen(
          services: widget.services,
          session: widget.session,
          site: site,
        ),
      ),
    );
    await _load();
  }

  Future<void> _create() async {
    final name = await showDialog<String>(
      context: context,
      builder: (_) => const _NewSiteDialog(),
    );
    if (name == null || !mounted) return;
    await run(context, widget.session, () async {
      final site = await widget.session.client.createSite(name);
      await _load();
      if (mounted) await _open(site);
    });
  }

  @override
  Widget build(BuildContext context) {
    final sites = _sites;
    return Scaffold(
      appBar: AppBar(
        title: const Text('Sites'),
        actions: [
          IconButton(
            tooltip: 'Account',
            icon: const Icon(Icons.account_circle_outlined),
            onPressed: () => Navigator.push(
              context,
              MaterialPageRoute<void>(
                builder: (_) => AccountScreen(session: widget.session),
              ),
            ),
          ),
        ],
      ),
      floatingActionButton: FloatingActionButton.extended(
        onPressed: _create,
        icon: const Icon(Icons.add),
        label: const Text('New site'),
      ),
      body: RefreshIndicator(
        onRefresh: _load,
        child: ListView(
          children: [
            if (_error != null)
              ListTile(
                title: Text(_error!),
                trailing: TextButton(
                  onPressed: _load,
                  child: const Text('Retry'),
                ),
              )
            else if (sites == null)
              const LinearProgressIndicator()
            else if (sites.isEmpty)
              const ListTile(title: Text('No sites yet.'))
            else
              for (final site in sites)
                ListTile(
                  title: Text(site.name),
                  subtitle: Text(
                    '${visibilityLabel(site.visibility)} · '
                    '${lastDeploy(site)}',
                  ),
                  onTap: () => _open(site),
                ),
          ],
        ),
      ),
    );
  }
}

class _NewSiteDialog extends StatefulWidget {
  const _NewSiteDialog();

  @override
  State<_NewSiteDialog> createState() => _NewSiteDialogState();
}

class _NewSiteDialogState extends State<_NewSiteDialog> {
  final _name = TextEditingController();

  @override
  void dispose() {
    _name.dispose();
    super.dispose();
  }

  void _done() {
    final name = _name.text.trim();
    if (name.isNotEmpty) Navigator.pop(context, name);
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: const Text('New site'),
    content: TextField(
      controller: _name,
      autofocus: true,
      autocorrect: false,
      decoration: const InputDecoration(
        labelText: 'Name',
        helperText: 'The first part of its address. Private at first.',
      ),
      onSubmitted: (_) => _done(),
    ),
    actions: [
      TextButton(
        onPressed: () => Navigator.pop(context),
        child: const Text('Cancel'),
      ),
      FilledButton(onPressed: _done, child: const Text('Create')),
    ],
  );
}
