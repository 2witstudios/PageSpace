# PageSpace Desktop

Native desktop application for PageSpace. This is an Electron wrapper that connects to your PageSpace cloud instance.

## Architecture

The desktop app is a lightweight Electron wrapper that loads your PageSpace web application from your cloud VPS. It provides native desktop integration including:

- **System Tray Integration**: Minimize to tray, quick access
- **Native Menus**: macOS/Windows/Linux native application menus
- **Auto-Updates**: Automatic application updates
- **Deep Linking**: Support for `pagespace://` URLs
- **Window State Persistence**: Remembers window size and position

## Connect this computer

On Windows or macOS 15.4 or later, sign in to PageSpace Desktop on the deployment where you want to connect a folder. Choose **Connect this computer** and approve the pairing code in your browser. Being signed in is all it takes: no passkey is asked for, there or in Desktop. Desktop then tells you what is happening — your account, the drive, and that a project folder is what PageSpace may read and write — before the folder picker opens; choosing **Not now** there connects nothing.

One dialog then asks what PageSpace may do on this computer without asking you. It shows the account, the drive and the folder, and offers three access levels:

- **Files only**: read and write files in the folder. Commands and terminals are not allowed.
- **Ask me** (selected by default): files run; every command and terminal waits for one click per new program.
- **Full access**: commands and terminals run without asking, except for a short always-ask list (deleting your home folder or the top of the disk, and writes into credential folders such as `~/.ssh`). Choosing it shows one warning that names the consequence and asks you to confirm it once. The list is a seatbelt for common accidents, not a boundary.

Whatever runs does so with your OS privileges and may reach beyond the folder. A computer paired by an earlier Desktop is asked to choose a level the next time it connects; nothing is widened before you do.

Check the connection status from the PageSpace icon in the Windows system tray or macOS menu bar. **Edit permissions** opens the computer's settings page in PageSpace, the same setting Imago and Classic show, where the level is one control. Changing it there needs no reconnect: PageSpace sends the new level to the connection, and the page says when the computer has confirmed it. Disconnect, sign-out, Quit, and revocation stop the bridge. Choose **Reconnect** after reopening Desktop to use the saved enrollment. Revocation requires a new enrollment. CLI enrollment is available under **Advanced setup**.

## Development

### Prerequisites

- Node.js 20+
- bun
- On Windows, run builds in an x64 Visual Studio Developer Command Prompt with the C++ build tools and Windows SDK installed.

### Running Locally

```bash
# From the root of the monorepo
bun run --filter 'desktop' dev
```

This will launch the Electron app pointing to `http://localhost:3000` (make sure the web app is running).

### Building

```bash
# Build TypeScript
bun run --filter 'desktop' build

# Create distributable packages
bun run --filter 'desktop' package        # Build for current platform
bun run --filter 'desktop' package:mac    # Build for macOS
bun run --filter 'desktop' package:win    # Build for Windows
bun run --filter 'desktop' package:linux  # Build for Linux
```

## Configuration

### Environment Variables

Create a `.env` file in `apps/desktop/`:

```bash
# URL of your PageSpace instance
PAGESPACE_URL=https://your-vps-url.com

# Environment (development/production)
NODE_ENV=production
```

### User Preferences

The app stores user preferences in the system's application data directory:

- **macOS**: `~/Library/Application Support/desktop/config.json`
- **Windows**: `%APPDATA%/desktop/config.json`
- **Linux**: `~/.config/desktop/config.json`

Preferences include:
- Window size and position
- Custom app URL override
- Minimize to tray setting

## Packaging & Distribution

### Code Signing

For production releases, you'll need to configure code signing:

**macOS:**
1. Get an Apple Developer certificate
2. Set environment variables:
   ```bash
   export CSC_LINK=/path/to/certificate.p12
   export CSC_KEY_PASSWORD=your_password
   ```

**Windows:**
1. Get a code signing certificate
2. Set environment variables:
   ```bash
   export CSC_LINK=/path/to/certificate.pfx
   export CSC_KEY_PASSWORD=your_password
   ```

### Auto-Updates

The app uses `electron-updater` with GitHub Releases for automatic updates. **Auto-updates are only enabled for macOS** builds that are properly signed and notarized.

**How it works:**
- App checks for updates on launch and every 4 hours
- When an update is found, it downloads in the background
- User is notified when download is complete with a dialog
- User can choose to install immediately or on next restart
- Update installs automatically when app quits

**Manual Check:**
Users can manually check for updates via **Help → Check for Updates...**

### Creating a Release

PageSpace Desktop uses electron-builder to automatically publish releases to GitHub.

**Release Process:**

1. **Update Version Number**
   ```bash
   cd apps/desktop
   # Edit package.json and bump the version
   # Example: "version": "1.0.1" -> "version": "1.0.2"
   ```

2. **Commit and Push Changes**
   ```bash
   git add apps/desktop/package.json
   git commit -m "chore(desktop): bump version to 1.0.2"
   git push origin master
   ```

3. **Trigger GitHub Actions Workflow**
   - Go to https://github.com/2witstudios/PageSpace/actions
   - Select "Build Desktop App" workflow
   - Click "Run workflow"
   - Select the branch (usually `master`)
   - Click "Run workflow" button

4. **Review Draft Release**
   - The workflow will build, sign, and notarize the macOS app
   - When complete, go to https://github.com/2witstudios/PageSpace/releases
   - Find the draft release created by electron-builder
   - Review the release notes and attached binaries

5. **Publish Release**
   - Edit the draft release if needed
   - Click "Publish release"
   - Users with the desktop app will automatically be notified of the update

**Required GitHub Secrets for macOS:**
- `MACOS_CERTIFICATE`: Base64-encoded .p12 certificate
- `MACOS_CERTIFICATE_PWD`: Password for the certificate
- `APPLE_ID`: Apple ID for notarization
- `APPLE_APP_SPECIFIC_PASSWORD`: App-specific password for notarization
- `APPLE_TEAM_ID`: Apple Developer Team ID

The GitHub Actions workflow handles signing and notarization automatically.

## Platform-Specific Notes

### macOS

- Universal binary includes both Intel and Apple Silicon
- Outputs: DMG installer and ZIP archive
- Supports Touch Bar if available
- HiDPI/Retina display ready

### Windows

- NSIS installer with installation wizard
- Portable executable (no installation required)
- Desktop shortcut creation
- Start menu integration

### Linux

- AppImage (universal, no installation)
- DEB package (Debian/Ubuntu)
- RPM package (Fedora/RHEL)

## Assets

Place your application icons in `apps/desktop/assets/`:

- `icon.icns` - macOS icon (512x512 or larger)
- `icon.ico` - Windows icon (256x256 or larger)
- `icon.png` - Linux icon (512x512 PNG)
- `tray-icon.png` - System tray icon (16x16 or 32x32)

You can use tools like:
- [electron-icon-builder](https://www.npmjs.com/package/electron-icon-builder)
- [png2icons](https://www.npmjs.com/package/png2icons)

## Troubleshooting

### App Won't Start

1. Check that the configured URL is accessible
2. Check the console logs: `View > Toggle Developer Tools`
3. Verify environment variables are set correctly

### Can't Connect to Cloud Instance

1. Verify `PAGESPACE_URL` is correct
2. Check firewall/network settings
3. Ensure CORS is configured on your VPS

### Build Errors

1. Ensure all dependencies are installed: `bun install`
2. Clear the build cache: `rm -rf dist dist-electron`
3. Rebuild: `bun run build && bun run package`

## License

CC-BY-NC-SA-4.0 - Same as PageSpace
