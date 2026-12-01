import UIKit
import Capacitor

/// UIScene lifecycle entry point. iOS 27 traps at launch any app that has not
/// adopted scenes (`_UIApplicationEvaluateRuntimeIssueForNoSceneLifecycleAdoption`).
///
/// The window and its root `MyViewController` come from `Main.storyboard`, named by
/// `UISceneStoryboardFile` in Info.plist's `UIApplicationSceneManifest` — so this
/// class never builds a window or a bridge view controller itself (doing both is
/// what makes a second, orphaned `CAPBridgeViewController`).
///
/// Under scenes UIKit stops calling `application(_:open:options:)` and
/// `application(_:continue:restorationHandler:)` on the app delegate; URL opens and
/// universal links arrive here instead. Each is handed to Capacitor's
/// `ApplicationDelegateProxy`, which is what records `App.getLaunchUrl()` and fires
/// `appUrlOpen` — the two halves `DeepLinkHandler.tsx` relies on.
class SceneDelegate: UIResponder, UIWindowSceneDelegate {

    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard scene is UIWindowScene else { return }

        // Some plugins (e.g. @capacitor/splash-screen) still look for the window on
        // the app delegate first.
        (UIApplication.shared.delegate as? AppDelegate)?.window = window

        // Cold start: a launch URL or universal link is delivered in the connection
        // options, not through openURLContexts / continue. The bridge has not loaded
        // yet, so nothing is listening — but the proxy stores it as `lastURL`, which
        // is exactly what `App.getLaunchUrl()` reads once the web app boots.
        if let urlContext = connectionOptions.urlContexts.first {
            openURL(urlContext)
        }
        if let userActivity = connectionOptions.userActivities.first {
            continueUserActivity(userActivity)
        }
    }

    // Warm start: custom-scheme URLs (pagespace://, Google OAuth reversed-client-id).
    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        for context in URLContexts {
            openURL(context)
        }
    }

    // Warm start: universal links (https://pagespace.ai/invite/*, /auth/magic-link/*).
    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        continueUserActivity(userActivity)
    }

    // MARK: - Forwarding to Capacitor

    private func openURL(_ context: UIOpenURLContext) {
        var options: [UIApplication.OpenURLOptionsKey: Any] = [
            .openInPlace: context.options.openInPlace
        ]
        if let sourceApplication = context.options.sourceApplication {
            options[.sourceApplication] = sourceApplication
        }
        if let annotation = context.options.annotation {
            options[.annotation] = annotation
        }
        _ = ApplicationDelegateProxy.shared.application(UIApplication.shared, open: context.url, options: options)
    }

    private func continueUserActivity(_ userActivity: NSUserActivity) {
        _ = ApplicationDelegateProxy.shared.application(UIApplication.shared, continue: userActivity) { _ in }
    }
}
