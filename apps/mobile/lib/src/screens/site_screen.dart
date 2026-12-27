import 'package:dropsite_client/dropsite_client.dart';
import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart' hide Visibility;
import 'package:qr_flutter/qr_flutter.dart';

import '../app.dart';
import '../format.dart';
import '../services.dart';

/// One site: its address, who may open it, its deploys, and removing it.
class SiteScreen extends StatefulWidget {
  const SiteScreen({
    super.key,
    required this.services,
    required this.session,
    required this.site,
  });

  final Services services;
  final Session session;
  final Site site;

  @override
  State<SiteScreen> createState() => _SiteScreenState();
}

class _SiteScreenState extends State<SiteScreen> {
  late Site _site = widget.site;
  List<Deploy> _deploys = const [];
  List<Invite> _invites = const [];
  AiUsage? _ai;
  final _email = TextEditingController();

  /// Null when no deploy is running; 1 while the server unpacks.
  double? _upload;
  String? _deployError;
  bool _deleting = false;

  DropsiteClient get _client => widget.session.client;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => _load());
  }

  @override
  void dispose() {
    _email.dispose();
    super.dispose();
  }

  Future<bool> _run(Future<void> Function() action) =>
      run(context, widget.session, action);

  Future<void> _load() => _run(() async {
    final site = await _client.getSite(_site.name);
    final deploys = await _client.listDeploys(_site.name, limit: 10);
    final invites = await _client.listInvites(_site.name);
    final ai = await _client.aiUsage(_site.name);
    if (!mounted) return;
    setState(() {
      _site = site;
      _deploys = deploys.deploys;
      _invites = invites;
      _ai = ai;
    });
  });

  Future<void> _setVisibility(Visibility visibility) async {
    if (visibility == _site.visibility) return;
    if (visibility == Visibility.public &&
        !await confirm(
          context,
          title: 'Make ${_site.name} public?',
          message: 'Anyone with the address will be able to open it.',
          action: 'Make public',
        )) {
      return;
    }
    if (!mounted) return;
    await _run(() async {
      final site = await _client.updateSite(_site.name, visibility: visibility);
      if (mounted) setState(() => _site = site);
    });
  }

  Future<void> _setAi(bool enabled) => _run(() async {
    final site = await _client.updateSite(_site.name, ai: enabled);
    final ai = await _client.aiUsage(_site.name);
    if (mounted) {
      setState(() {
        _site = site;
        _ai = ai;
      });
    }
  });

  Future<void> _invite() async {
    final email = _email.text.trim();
    if (email.isEmpty) return;
    await _run(() async {
      await _client.addInvite(_site.name, email);
      _email.clear();
      final invites = await _client.listInvites(_site.name);
      if (mounted) setState(() => _invites = invites);
    });
  }

  Future<void> _uninvite(String email) => _run(() async {
    await _client.removeInvite(_site.name, email);
    final invites = await _client.listInvites(_site.name);
    if (mounted) setState(() => _invites = invites);
  });

  Future<void> _deploy() async {
    final PickedZip? zip;
    try {
      zip = await widget.services.pickZip();
    } catch (error) {
      if (mounted) setState(() => _deployError = describeError(error));
      return;
    }
    if (zip == null || !mounted) return;
    final messenger = ScaffoldMessenger.of(context);
    setState(() {
      _upload = 0;
      _deployError = null;
    });
    try {
      await _client.deployZip(
        _site.name,
        zip.bytes,
        onProgress: (fraction) {
          if (mounted) setState(() => _upload = fraction);
        },
      );
      messenger.showSnackBar(SnackBar(content: Text('${zip.name} is live.')));
      await _load();
    } catch (error) {
      if (error is DropsiteException && error.status == 401) {
        await widget.session.onSignedOut();
      } else if (mounted) {
        // The server's own message says what to fix in the zip.
        setState(() => _deployError = describeError(error));
      }
    } finally {
      if (mounted) setState(() => _upload = null);
    }
  }

  Future<void> _delete() async {
    if (!await confirm(
      context,
      title: 'Delete ${_site.name}?',
      message: 'Its pages, data and files are removed. This cannot be undone.',
      action: 'Delete',
    )) {
      return;
    }
    if (!mounted) return;
    setState(() => _deleting = true);
    final deleted = await _run(() => _client.deleteSite(_site.name));
    if (!mounted) return;
    setState(() => _deleting = false);
    // Not if the person already went back: that would leave no screen.
    if (deleted && (ModalRoute.of(context)?.isCurrent ?? false)) {
      Navigator.pop(context);
    }
  }

  Widget _heading(String text) => Padding(
    padding: const EdgeInsets.fromLTRB(16, 24, 16, 8),
    child: Text(text, style: Theme.of(context).textTheme.titleMedium),
  );

  @override
  Widget build(BuildContext context) {
    final ai = _ai;
    final upload = _upload;
    final url = _site.url.toString();
    return Scaffold(
      appBar: AppBar(title: Text(_site.name)),
      body: ListView(
        padding: const EdgeInsets.only(bottom: 32),
        children: [
          ListTile(title: Text(url), subtitle: Text(lastDeploy(_site))),
          OverflowBar(
            alignment: MainAxisAlignment.center,
            spacing: 8,
            children: [
              TextButton.icon(
                onPressed: () => _run(() => widget.services.openUrl(_site.url)),
                icon: const Icon(Icons.open_in_browser),
                label: const Text('Open'),
              ),
              TextButton.icon(
                onPressed: () =>
                    _run(() => widget.services.shareUrl(_site.url)),
                icon: const Icon(Icons.share),
                label: const Text('Share'),
              ),
              TextButton.icon(
                onPressed: () async {
                  final messenger = ScaffoldMessenger.of(context);
                  await Clipboard.setData(ClipboardData(text: url));
                  messenger.showSnackBar(
                    const SnackBar(content: Text('Address copied.')),
                  );
                },
                icon: const Icon(Icons.copy),
                label: const Text('Copy'),
              ),
            ],
          ),
          Center(
            child: ColoredBox(
              color: Colors.white,
              child: QrImageView(data: url, size: 180),
            ),
          ),
          _heading('Deploy'),
          if (upload == null)
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16),
              child: FilledButton.icon(
                onPressed: _deploy,
                icon: const Icon(Icons.upload),
                label: const Text('Deploy a zip'),
              ),
            )
          else ...[
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16),
              child: LinearProgressIndicator(value: upload < 1 ? upload : null),
            ),
            ListTile(
              title: Text(
                upload < 1
                    ? 'Uploading ${(upload * 100).floor()}%'
                    : 'Publishing…',
              ),
            ),
          ],
          if (_deployError != null)
            ListTile(
              leading: const Icon(Icons.error_outline),
              title: Text(_deployError!),
            ),
          for (final deploy in _deploys)
            ListTile(
              dense: true,
              title: Text(
                '${formatTime(deploy.createdAt)} · ${deploy.status}'
                '${deploy.id == _site.liveDeployId ? ' · live' : ''}',
              ),
              subtitle: Text(
                '${deploy.fileCount} files · ${formatBytes(deploy.totalBytes)}',
              ),
            ),
          _heading('Who can open it'),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 16),
            child: SegmentedButton<Visibility>(
              segments: [
                for (final v in Visibility.values)
                  ButtonSegment(value: v, label: Text(visibilityLabel(v))),
              ],
              selected: {_site.visibility},
              onSelectionChanged: (chosen) => _setVisibility(chosen.single),
            ),
          ),
          _heading('Invited'),
          for (final invite in _invites)
            ListTile(
              title: Text(invite.email),
              trailing: IconButton(
                tooltip: 'Remove ${invite.email}',
                icon: const Icon(Icons.close),
                onPressed: () => _uninvite(invite.email),
              ),
            ),
          ListTile(
            title: TextField(
              controller: _email,
              keyboardType: TextInputType.emailAddress,
              autocorrect: false,
              decoration: const InputDecoration(labelText: 'Invite by email'),
              onSubmitted: (_) => _invite(),
            ),
            trailing: IconButton(
              tooltip: 'Invite',
              icon: const Icon(Icons.person_add),
              onPressed: _invite,
            ),
          ),
          _heading('AI'),
          SwitchListTile(
            title: const Text('Pages may call the AI model'),
            subtitle: ai == null
                ? null
                : Text(
                    _site.ai && !ai.enabled
                        ? 'This instance has no AI provider.'
                        : 'Today: ${ai.used} of ${ai.limit} tokens for you'
                              '${ai.siteUsed == null ? '' : ', ${ai.siteUsed} in all'}.',
                  ),
            value: _site.ai,
            onChanged: _setAi,
          ),
          const SizedBox(height: 24),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 16),
            child: OutlinedButton.icon(
              onPressed: _deleting ? null : _delete,
              icon: const Icon(Icons.delete_outline),
              label: const Text('Delete site'),
            ),
          ),
        ],
      ),
    );
  }
}
