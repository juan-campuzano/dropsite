# dropsite mobile

A Flutter app for Android and iOS that manages your sites and deploys a zip
from the phone. It is one more client of the API, through
[`dropsite_client`](../../packages/client-dart), and works against any dropsite
instance. Its behavior is in
[the spec](../../spec/milestone-4/app.md).

It lists and creates sites, opens and shares their address (with a QR code),
changes who can open them, manages invites, turns AI on and shows its usage,
deploys a zip, lists deploys and deletes sites.

## Run it

```sh
flutter pub get
flutter run                 # debug: also allows http to a local instance
```

On the first screen, type your instance's API address, such as
`https://api.example.com`. Sign-in happens in the system browser, where you
approve the phone. The app keeps its token in the Android keystore or the iOS
keychain; signing out revokes it.

To try it against [the Docker setup](../../deploy/docker) on your computer, a
debug build accepts `http` to `localhost`, `*.localhost` and the Android
emulator's `10.0.2.2`. A release build accepts only `https`.

## Install it on a phone

The app is not published to a store; you build it from source.

- **Android:** `flutter build apk --debug`, then install the APK from
  `build/app/outputs/flutter-apk/`. A release build is signed with the debug key until
  you set up [your own](https://docs.flutter.dev/deployment/android).
- **iOS:** open `ios/Runner.xcworkspace` in Xcode, pick your team and run on the
  phone. With a free Apple ID the app stops opening after 7 days until you
  install it again.

## Develop it

```sh
flutter analyze
flutter test
```

The tests drive the screens against a fake instance in memory. CI also builds
the debug APK. It does not build for iOS.
