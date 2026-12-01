import UIKit
import Capacitor

/// App-level callbacks only. The window, its lifecycle and URL / universal-link
/// handling live in `SceneDelegate` (UIScene lifecycle, required from iOS 27).
@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    /// Mirrors the scene's window (set by `SceneDelegate`) for plugins that still
    /// read `UIApplication.shared.delegate?.window`.
    var window: UIWindow?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        return true
    }

    // MARK: - UIScene

    func application(_ application: UIApplication, configurationForConnecting connectingSceneSession: UISceneSession, options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        // Matches the "Default Configuration" entry in Info.plist's UIApplicationSceneManifest.
        return UISceneConfiguration(name: "Default Configuration", sessionRole: connectingSceneSession.role)
    }

    // MARK: - Push Notifications

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        NotificationCenter.default.post(name: .capacitorDidRegisterForRemoteNotifications, object: deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        NotificationCenter.default.post(name: .capacitorDidFailToRegisterForRemoteNotifications, object: error)
    }
}
