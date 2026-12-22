## OpenSwells mobile

The iOS and Android app for OpenSwells: the swell map, favorites and a
Google account, in three bottom tabs, talking to the Go server in
[`../app`](../app/README.md).

| Tab | What it shows |
| --- | --- |
| **Map** | The web map's swell heatmap and NWPS nearshore frames with the 16-day timeline (scrub or play), ~6k surf spots (clustered), NDBC buoys and NWS beach forecasts. Tap a place for its current report; open its full forecast page. Search spots and buoys from the top bar, switch forecast model (NOAA GFS-Wave or OpenSwells SFNO), or jump to where you are. |
| **Favorites** | Saved beaches and buoys in your custom order with the current report, 16-day outlook and day cards: the website's favorites page. Filter by kind, sort, pull to refresh, drag into order. Search finds any spot or buoy, favorites first, to open or star. Works signed out: the list then lives on the device. |
| **Account** | Sign in with Google (the only sign-in), units (ft/m), forecast model, links. Favorites are the same account as openswells.com. |

The app opens on the map where you left it, or near you by time zone the
first time. Layers shows the swell scale, controls for surf spots, buoys and
beach zones, and a link to share the view. Step through forecast times with the
arrows, drag the timeline or tap Now to return to current conditions.
Search also lists saved locations before you type.

### Stack

[Expo](https://expo.dev) SDK 58 (React Native 0.88), Expo Router with native
tab bars, [MapLibre React Native](https://maplibre.org/maplibre-react-native/)
(the same engine and CARTO basemap as the web map), the native Google Sign-In
SDK, and `react-native-webview` for the forecast pages (including inline live
surf cams and native share sheet integration). Bun is the package manager and
test runner.

### How it fits the server

- **Map data** comes from the same files and routes as the web map:
  `/static/metadata.json`, `/static/heatmap_XXX.webp`, `/static/nwps_*.png`,
  `/api/spots`, `/api/buoys`, `/api/beaches`, `/api/beach/:zone`. Frames are
  downloaded to the app's cache (`src/lib/frameCache.ts`) so playback waits
  for each frame, like the web's `runPlayback`.
- **Map cards and the favorites tab** use JSON endpoints added for the app
  (`app/server/mobile_api.go`): `/api/spot-report/:id`,
  `/api/buoy-report/:id` and `/api/favorites/summary` (including your custom
  favorite order and optional `?model=`). If a report route returns 404,
  the app uses the public v1 spot or buoy report for current conditions.
  The full forecast is still available by tapping View forecast.
- **Forecast pages** (`/surf-spots/:id`, `/forecast/:id`, `/beach/:zone`)
  open in a WebView, in the "embedded" mode the web map's modal uses. The
  app sets `window.OpenSwellsApp` before the page loads; the page then shows
  its close button, leaves the favorite button to the app, plays live cams
  inline, and opens the native Share sheet (`src/app/forecast.tsx`).
- **Forecast model**: the choice is kept on the device (`src/lib/model.tsx`)
  and sent as `?model=` to reports, favorites and spot pages. Map frames come
  from the model's own `staticPrefix`, as `/api/models` lists it.
- **Sign-in**: the native Google SDK returns a Google ID token, which
  Firebase's Identity Toolkit REST API exchanges for a Firebase session in
  the website's project (`open-swells-89714`). The server's existing
  `requireAuth` verifies those Firebase ID tokens, so no server change was
  needed. The refresh token is kept in the Keychain / Android Keystore
  (`expo-secure-store`).

---

### Quickstart: run on your iPhone (free Apple Personal Team)

Needs macOS with Xcode, CocoaPods (`brew install cocoapods`), Bun, and the
iOS device platform (Xcode → Settings → Components, or
`xcodebuild -downloadPlatform iOS`). The app uses native modules (MapLibre,
Google Sign-In), so it runs as a **development build**, not in Expo Go.

Personal signing lives in `mobile/.env.local` (git-ignored) so nothing
personal or work-specific is stored in the repo, and `bun run ios:device`
explicitly refuses to sign with Encore or without a `APPLE_TEAM_ID`.

1. **Bootstrap local config & deps**:
   ```sh
   cd mobile
   bun run setup
   ```
2. **Sign in to Xcode with your personal Apple ID** (Xcode → Settings →
   Accounts). Your free **Personal Team** is enough (no $99/yr Apple
   Developer membership required).
3. **Find your Personal Team ID** (and verify it is NOT Encore):
   ```sh
   bun run signing:teams
   ```
   (Or read the 10-character Team ID from Xcode → Settings → Accounts → your
   Personal Team.)
4. **Put your Personal Team ID in `mobile/.env.local`**:
   ```sh
   APPLE_TEAM_ID=ABCDE12345          # your Personal Team ID (NOT Encore)
   # If Xcode says com.openswells.app is claimed by another team:
   # IOS_BUNDLE_IDENTIFIER=com.yourname.openswells
   # Optional extra safety net — paste Encore's Team ID to always reject it:
   # BLOCKED_APPLE_TEAM_IDS=ENCORE1234
   ```
5. **Prepare the iPhone** (one-time):
   - Connect by USB, unlock it, and tap **Trust This Computer**.
   - Enable **Settings → Privacy & Security → Developer Mode** (the phone
     restarts).
   - Connect the Mac and iPhone to the **same Wi-Fi** (and make sure macOS
     Firewall allows ports `8081` and `8082`).
6. **Start the Go server** in another terminal (it must be from this branch
   so `/api/spot-report`, `/api/buoy-report`, and `/api/favorites/summary`
   exist):
   ```sh
   cd app && go run ./server        # http://localhost:8081
   ```
   *(Once this branch is deployed to production, you can also test against
   live data without running the Go server locally by setting
   `EXPO_PUBLIC_API_URL=https://openswells.com` in `mobile/.env.local`.)*
7. **Build and install on your iPhone**:
   ```sh
   cd mobile
   bun run ios:device               # checks signing, syncs ios/, picks your iPhone
   ```
   `bun run ios:device` automatically checks that `APPLE_TEAM_ID` is your
   personal team (never Encore), regenerates `ios/` if your team or bundle ID
   changed, compiles & installs the dev build, and starts Metro on port 8082.
8. **Trust your developer certificate on the iPhone** (first time only):
   **Settings → General → VPN & Device Management → your Apple ID → Trust**.

**Day-to-day testing & 7-day renewal:**
- While the dev build is installed on your iPhone, you only need `bun start`
  (JS changes reload instantly over Wi-Fi).
- Free Personal Team installs expire after **7 days**. Plug the iPhone in and
  run `bun run ios:device` again to renew it in one command.
- To test on the iOS Simulator (no Apple signing needed): `bun run ios:sim`.

---

### Run on Android (emulator or USB phone)

Needs Android Studio with an SDK, JDK 17, and `ANDROID_HOME` set.

1. Start the Go server (`cd app && go run ./server`), or set
   `EXPO_PUBLIC_API_URL` in `mobile/.env.local`.
2. Build and launch:
   ```sh
   cd mobile
   bun install
   bun run android                  # starts Metro on port 8082
   ```

**Which server does the app use?** In development it uses the computer
running Metro on port 8081 (`src/lib/config.ts`), so emulators and phones on
the same Wi-Fi work without setup. Set `EXPO_PUBLIC_API_URL` in
`mobile/.env.local` to point somewhere else. Release builds default to
`https://openswells.com`.

---

### Sign in with Google (optional for trying the map)

The default iOS app (`com.openswells.app`) uses the website’s Google OAuth
web client and a separate iOS client in Firebase project `open-swells-89714`.
Both public client IDs are in `google-ios.json`. No OAuth secret or Firebase
service account belongs in the app. The app uses the website’s favorites
API and falls back to individual reports if the summary route returns 404.

The map, search, favorites and full forecast pages work signed out.
Favorites saved signed out stay on the device; signing in adds them to the
account, as on the website (`src/lib/deviceFavorites.ts`).
For Android, custom bundle IDs, or your own server, check these settings:

1. **Server**: run it with Firebase credentials (`/etc/open-swells/firebase.json`
   or `FIREBASE_CREDENTIALS`); without them the favorites routes return 503.
2. **OAuth clients**, in Google Cloud console → APIs & Services → Credentials
   for the Firebase project (`open-swells-89714`):
   - **Web client ID**: Firebase console → Authentication → Sign-in method →
     Google → Web SDK configuration.
   - **Android client**: type Android, package `com.openswells.app`, SHA-1 of
     the signing key (`keytool -list -v -keystore android/app/debug.keystore ...`).
   - **iOS client**: type iOS, bundle ID matching your `IOS_BUNDLE_IDENTIFIER`
     (default `com.openswells.app`).
3. **Firebase API key**: the website's key only accepts calls from the
   website, so sign-in fails with "Permission denied on the service" until
   the app has its own. On the same Credentials page: Create credentials →
   API key; under Application restrictions choose iOS apps and add
   `com.openswells.app`; under API restrictions allow Identity Toolkit API and
   Token Service API. Set it as `EXPO_PUBLIC_FIREBASE_API_KEY` in
   `mobile/.env.local` and restart the dev server.
4. Fill in `EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID` and
   `EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID` in `mobile/.env.local` and rebuild
   (`bun run ios:device` or `bun run android`).

---

### Easy builds & deployments (EAS)

[`eas.json`](eas.json) defines `development`, `development-simulator`,
`preview` (direct-install Android APK + iOS internal), and `production`
(App Store + Play Store AAB with auto-incrementing versions).

Log in once with your **personal** Expo account (never Encore):

```sh
bunx eas-cli login
```

Optionally set `EXPO_OWNER=<your-personal-expo-username>` in
`mobile/.env.local`. All build scripts verify your EAS account is not Encore
before starting:

```sh
bun run build:android:apk   # Direct-install Android APK (free personal Expo account)
bun run build:preview       # Preview builds for Android + iOS
bun run build:prod          # Production store builds (auto-increments build number)
bun run release:android     # Production Android build + auto-submit to Play Store
bun run release:ios         # Production iOS build + auto-submit to TestFlight / App Store
```

*(Note: iOS cloud builds and TestFlight/App Store submission require a paid
personal Apple Developer account; with a free Personal Team, use
`bun run ios:device` locally on macOS for iPhone and `bun run build:android:apk`
for Android.)*

You can also trigger cloud builds from GitHub Actions via **Actions → Mobile
build (EAS)** (`.github/workflows/mobile-build.yml`) after adding your
personal `EXPO_TOKEN` repository secret.

---

### Logo and fonts

The icon, splash screen and in-app logos are drawn from [`../brand`](../brand)
by `sh scripts/brand-assets.sh` (needs `rsvg-convert`). Text is Inter and data
is JetBrains Mono, from `assets/fonts` (the server's Latin subsets). Use
`Text` from `src/components/Text.tsx`, not React Native's, so text gets them.
Icons and fonts are built into the app: rebuild after changing them.

---

### Checks

```sh
bun run check       # unit tests + typecheck + lint + signing check
bun run doctor      # expo-doctor: SDK/dependency compatibility
```

Pull requests touching `mobile/` automatically run `.github/workflows/mobile-checks.yml`.

### Layout

```
src/app/                 routes (Expo Router)
  _layout.tsx            providers + root stack (tabs, forecast page)
  (tabs)/_layout.tsx     native bottom tabs
  (tabs)/index.tsx       Map
  (tabs)/favorites.tsx   Favorites
  (tabs)/account.tsx     Account
  forecast.tsx           forecast page in a WebView, under a native back arrow
src/components/          map, timeline, cards, search, legend
src/lib/                 API client, auth, favorites, units, map style, frame cache
scripts/mobile.mjs       setup, personal signing guard, iPhone & EAS helpers
scripts/brand-assets.sh  redraws the icon, splash and logos from ../brand
test/                    bun tests
```
