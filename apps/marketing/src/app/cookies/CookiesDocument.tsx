import { LegalPageShell } from "@/components/LegalPageShell";
import { legalHref } from "@/lib/legal-embed";
import { LEGAL_LAST_UPDATED } from "@/lib/metadata";

/** The cookies page's text. `embed` drops the site navigation and footer for the iOS app (`?embed=1`). */
export function CookiesDocument({ embed }: { embed: boolean }) {
  return (
    <LegalPageShell embed={embed}>

      <div className="container mx-auto px-4 py-12 md:py-16 max-w-4xl">
        <div className="mb-8">
          <h1 className="text-4xl font-bold mb-2">Cookie Policy</h1>
          <p className="text-muted-foreground">Last updated: {LEGAL_LAST_UPDATED}</p>
        </div>

        <div className="prose prose-lg max-w-none dark:prose-invert">
          <section className="mb-8">
            <h2 className="text-2xl font-semibold mb-4">1. Introduction</h2>
            <p className="mb-4">
              This Cookie Policy explains how PageSpace uses cookies and similar technologies (such as
              browser local storage) when you use our service, and how you can control your
              preferences. See our <a href={legalHref("/privacy", embed)} className="text-primary hover:underline">Privacy Policy</a> for
              how this fits into our overall data-processing practices.
            </p>
          </section>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold mb-4">2. Strictly Necessary Cookies</h2>
            <p className="mb-4">
              These cookies are required for the service to function and cannot be switched off. They
              are always on and do not require consent under ePrivacy rules:
            </p>
            <ul className="list-disc pl-6 mb-4">
              <li><strong>Session cookie:</strong> an opaque session token that keeps you signed in between requests. Session tokens are hashed at rest and are never readable as plaintext credentials.</li>
              <li><strong><code>ps_consent</code>:</strong> stores your cookie-preference choices (necessary / analytics / preferences) so we don&#39;t re-ask on every visit. Expires after 1 year.</li>
              <li><strong><code>login_csrf</code>:</strong> a short-lived token that protects the sign-in flow against cross-site request forgery.</li>
            </ul>
          </section>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold mb-4">3. Every Cookie We Set</h2>
            <p className="mb-4">
              This covers our public site and the app. The site our own staff sign in to is not included.
            </p>
            <p className="mb-4">Signing in and staying signed in:</p>
            <ul className="list-disc pl-6 mb-4">
              <li><code>session</code>: keeps you signed in. 7 days in a browser and in the phone apps, 90 days in the desktop app.</li>
              <li><code>ps_logged_in</code>: says only that you are signed in, so our public pages can show it. 7 days.</li>
              <li><code>login_csrf</code>: protects the sign-in form. 5 minutes.</li>
              <li><code>csrf_token</code>: hands your browser the token that protects your requests, just after some kinds of sign-in. 1 minute.</li>
              <li><code>__Host-oauth_login_nonce_google</code>, <code>__Host-oauth_login_nonce_apple</code> and <code>__Host-oauth_login_nonce_google-one-tap</code>: tie a Google or Apple sign-in to the browser that started it. 10 minutes.</li>
              <li><code>ps_device_token</code>: hands your browser its sign-in credential for this device after a Google or Apple sign-in. Removed once read, and after 1 minute at most.</li>
              <li><code>ps_agent_account_oauth</code>: ties connecting a Google account for an agent to the browser that started it. 10 minutes.</li>
              <li><code>__Host-ps_preview</code>: lets you open a preview of an app you are building, on the preview&#39;s own address. 10 minutes. The app in the preview can set cookies of its own there.</li>
            </ul>
            <p className="mb-4">Remembering your choices and where you were:</p>
            <ul className="list-disc pl-6 mb-4">
              <li><code>ps_consent</code>: your cookie choices. 1 year.</li>
              <li><code>theme</code>: light, dark or your system&#39;s setting. 1 year.</li>
              <li><code>imago-text-size</code>: your text size. 1 year.</li>
              <li><code>imago-tier</code>: whether this browser last showed the phone or the desktop layout, so the right one appears first. 1 year.</li>
              <li><code>activeConversationId</code> and <code>activeAgentId</code>: the chat and the agent you last had open. 30 days, or until someone else signs in here.</li>
            </ul>
            <p className="mb-4">
              Two services we load can set cookies of their own. Stripe, our payment provider, uses
              cookies to run its payment form and to prevent fraud
              (see <a href="https://stripe.com/legal/cookies-policy" className="text-primary hover:underline">Stripe&#39;s cookie policy</a>).
              Google sets <code>g_state</code> to remember that you closed its one-tap sign-in, and only
              if you allow Preferences (below).
            </p>
          </section>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold mb-4">4. Analytics</h2>
            <p className="mb-4">
              With your consent, we use a first-party, self-hosted usage tracker — not a third-party
              analytics SDK — to understand how the product is used (e.g. feature usage, page views).
              Events are sent directly to our own backend, not to an external analytics vendor.
              Analytics is off by default, only runs once you opt in via the cookie banner, and is
              disabled entirely on self-hosted (on-premises) deployments.
            </p>
            <p className="mb-4">
              The same choice would cover session replay, a recording of how pages are used. Session
              replay is currently switched off: nothing is recorded, and nothing is stored in your
              browser for it.
            </p>
            <p className="mb-4">
              The tracker sends a small, fixed set of events to our own <code>/api/track</code>
              endpoint: <code>page_view</code> (path, page title, referrer, screen size),{" "}
              <code>feature_used</code>, <code>user_action</code>, <code>click</code>,{" "}
              <code>search</code> (the first 100 characters of the query and the result count),{" "}
              <code>client_error</code>, and <code>slow_operation</code>. Each event carries a
              timestamp, your user ID, and the IP address and browser user-agent of the request.
              Events are stored in our user-activity log and deleted after 180 days.
            </p>
            <p className="mb-4">
              To recognise this browser as the same device across sign-ins, we store a device
              identifier in your browser&#39;s local storage under the key{" "}
              <code>browser_device_id</code>. It is a random value, not derived from your
              browser, your name, your email, or any other personal information. A browser that was
              given an identifier before we made them random keeps the one it has, which is a short
              one-way hash of general browser characteristics (user agent, screen size, colour depth,
              timezone offset, language, platform, and CPU-core count). The identifier is used to
              label the device in your account&#39;s device list,
              to tie sign-in sessions to a device, and to register the device for push
              notifications, so it is strictly necessary. It is not sent with analytics events. It
              persists until you clear your browser storage, and the copy held in your device list is
              removed when you revoke the device or delete your account.
            </p>
            <p className="mb-4">
              Also in local storage, <code>deviceToken</code> is a per-device sign-in credential used
              to refresh your session, and is strictly necessary.
            </p>
          </section>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold mb-4">5. Preferences</h2>
            <p className="mb-4">
              With your consent, this category enables optional third-party sign-in convenience
              features — currently, Google Identity Services (used for the &quot;Sign in with Google&quot;
              one-tap flow). Google may set its own cookies once this script loads. This category is
              off by default.
            </p>
          </section>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold mb-4">6. No Third-Party Advertising Cookies</h2>
            <p className="mb-4">
              PageSpace does not use third-party advertising or cross-site tracking cookies, and we do
              not sell your data to advertisers.
            </p>
          </section>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold mb-4">7. Managing Your Preferences</h2>
            <p className="mb-4">
              You can accept all cookies, reject all optional cookies, or customize your choices for
              Analytics and Preferences at any time using the cookie consent banner shown on your
              first visit. Necessary cookies cannot be disabled, since the service cannot function
              without them.
            </p>
          </section>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold mb-4">8. Changes to This Policy</h2>
            <p className="mb-4">
              We may update this Cookie Policy from time to time. We will notify you of any changes by
              posting the new policy on this page and updating the &quot;Last updated&quot; date.
            </p>
          </section>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold mb-4">9. Contact Us</h2>
            <p className="mb-4">
              If you have questions about this Cookie Policy, please contact us at{" "}
              <strong>hello@pagespace.ai</strong>.
            </p>
          </section>
        </div>
      </div>

    </LegalPageShell>
  );
}
