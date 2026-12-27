import 'package:dropsite_client/dropsite_client.dart';

String visibilityLabel(Visibility visibility) => switch (visibility) {
  Visibility.private => 'Private',
  Visibility.signedIn => 'Signed-in users',
  Visibility.public => 'Public',
};

/// `2027-01-10 15:00`, in the phone's time zone.
String formatTime(DateTime time) {
  final local = time.toLocal();
  String two(int n) => n.toString().padLeft(2, '0');
  return '${local.year}-${two(local.month)}-${two(local.day)} '
      '${two(local.hour)}:${two(local.minute)}';
}

String lastDeploy(Site site) => site.lastDeployedAt == null
    ? 'Never deployed'
    : 'Deployed ${formatTime(site.lastDeployedAt!)}';

String formatBytes(int bytes) {
  if (bytes < 1024) return '$bytes B';
  if (bytes < 1024 * 1024) return '${(bytes / 1024).toStringAsFixed(1)} KB';
  return '${(bytes / (1024 * 1024)).toStringAsFixed(1)} MB';
}
