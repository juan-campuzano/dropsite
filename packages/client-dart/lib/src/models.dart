/// Who may open a site.
enum Visibility {
  private('private'),
  signedIn('signed-in'),
  public('public');

  const Visibility(this.wire);

  /// The value the API uses.
  final String wire;

  static Visibility parse(String wire) =>
      values.firstWhere((v) => v.wire == wire, orElse: () => private);
}

DateTime? _time(Object? value) =>
    value is String ? DateTime.parse(value) : null;

class User {
  User({
    required this.id,
    required this.name,
    this.email,
    this.canPublish = true,
  });

  factory User.fromJson(Map<String, dynamic> json) => User(
    id: json['id'] as String,
    name: json['name'] as String,
    email: json['email'] as String?,
    canPublish: json['canPublish'] as bool? ?? true,
  );

  final String id;
  final String name;
  final String? email;

  /// Whether the user may claim new sites.
  final bool canPublish;
}

/// What the app's sign-in ends with.
class AppSession {
  AppSession({required this.token, required this.tokenId, required this.user});

  factory AppSession.fromJson(Map<String, dynamic> json) => AppSession(
    token: json['token'] as String,
    tokenId: json['tokenId'] as String,
    user: User.fromJson(json['user'] as Map<String, dynamic>),
  );

  final String token;
  final String tokenId;
  final User user;
}

class Site {
  Site({
    required this.name,
    required this.url,
    required this.visibility,
    required this.ai,
    this.liveDeployId,
    this.lastDeployedAt,
  });

  factory Site.fromJson(Map<String, dynamic> json) => Site(
    name: json['name'] as String,
    url: Uri.parse(json['url'] as String),
    visibility: Visibility.parse(json['visibility'] as String),
    ai: json['ai'] as bool? ?? false,
    liveDeployId: json['liveDeployId'] as String?,
    lastDeployedAt: _time(json['lastDeployedAt']),
  );

  final String name;
  final Uri url;
  final Visibility visibility;

  /// Whether the site's pages may call the AI proxy.
  final bool ai;
  final String? liveDeployId;
  final DateTime? lastDeployedAt;
}

class Deploy {
  Deploy({
    required this.id,
    required this.status,
    required this.createdAt,
    required this.fileCount,
    required this.totalBytes,
    this.finalizedAt,
  });

  factory Deploy.fromJson(Map<String, dynamic> json) => Deploy(
    id: json['id'] as String,
    status: json['status'] as String,
    createdAt: DateTime.parse(json['createdAt'] as String),
    finalizedAt: _time(json['finalizedAt']),
    fileCount: json['fileCount'] as int,
    totalBytes: json['totalBytes'] as int,
  );

  final String id;

  /// `pending`, `finalized`, `superseded` or `expired`.
  final String status;
  final DateTime createdAt;
  final DateTime? finalizedAt;
  final int fileCount;
  final int totalBytes;
}

/// One page of a site's deploys, newest first.
class DeployPage {
  DeployPage(this.deploys, this.nextCursor);

  final List<Deploy> deploys;

  /// Null on the last page.
  final String? nextCursor;
}

class Invite {
  Invite({required this.email, required this.createdAt});

  factory Invite.fromJson(Map<String, dynamic> json) => Invite(
    email: json['email'] as String,
    createdAt: DateTime.parse(json['createdAt'] as String),
  );

  final String email;
  final DateTime createdAt;
}

/// The caller's AI tokens used today on a site.
class AiUsage {
  AiUsage({
    required this.enabled,
    required this.used,
    required this.limit,
    required this.resetsAt,
    this.siteUsed,
  });

  factory AiUsage.fromJson(Map<String, dynamic> json) => AiUsage(
    enabled: json['enabled'] as bool,
    used: json['used'] as int,
    limit: json['limit'] as int,
    resetsAt: DateTime.parse(json['resetsAt'] as String),
    siteUsed: json['siteUsed'] as int?,
  );

  /// Whether the instance has AI and the site has it on.
  final bool enabled;
  final int used;
  final int limit;
  final DateTime resetsAt;

  /// All users of the site today; only its owner sees it.
  final int? siteUsed;
}
