import Flutter
import UIKit

@main
@objc class AppDelegate: FlutterAppDelegate, FlutterImplicitEngineDelegate {
  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  func didInitializeImplicitFlutterEngine(_ engineBridge: FlutterImplicitEngineBridge) {
    GeneratedPluginRegistrant.register(with: engineBridge.pluginRegistry)
    FlutterMethodChannel(
      name: "dropsite/links",
      binaryMessenger: engineBridge.applicationRegistrar.messenger()
    ).setMethodCallHandler { [weak self] call, result in
      self?.handleLink(call, result)
    }
  }

  /// Opens or shares a site's address. Only web addresses are accepted.
  private func handleLink(_ call: FlutterMethodCall, _ result: @escaping FlutterResult) {
    guard let text = call.arguments as? String, let url = URL(string: text),
      url.scheme == "https" || url.scheme == "http"
    else {
      result(FlutterError(code: "bad_url", message: "Not a web address", details: nil))
      return
    }
    switch call.method {
    case "open":
      UIApplication.shared.open(url)
      result(nil)
    case "share":
      let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
      guard var top = scene?.windows.first(where: { $0.isKeyWindow })?.rootViewController else {
        result(FlutterError(code: "no_window", message: "Cannot share now", details: nil))
        return
      }
      while let presented = top.presentedViewController {
        top = presented
      }
      let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
      sheet.popoverPresentationController?.sourceView = top.view
      sheet.popoverPresentationController?.sourceRect = CGRect(
        x: top.view.bounds.midX, y: top.view.bounds.midY, width: 0, height: 0)
      top.present(sheet, animated: true)
      result(nil)
    default:
      result(FlutterMethodNotImplemented)
    }
  }
}
