## OpenSwells mobile

The iOS and Android app for OpenSwells: the swell map, favorites and a
Google account, in three bottom tabs, talking to the Go server in
[`../app`](../app/README.md).

| Tab | What it shows |
| --- | --- |
| **Map** | The web map's swell heatmap and NWPS nearshore frames with the 16-day timeline (scrub or play), ~6k surf spots (clustered), NDBC buoys and NWS beach forecasts. Tap a place for its current report; open its full forecast in a sheet. Search spots and buoys from the top bar. |
| **Favorites** | Saved beaches and buoys with the current report, 16-day outlook and day cards: the website's favorites page. Pull to refresh, add from search, remove with the star. |
| **Account** | Sign in with Google (the only sign-in), units (ft/m), links. Favorites are the same account as openswells.com. |

There is no home page; the app opens on the map.

### Stack

[Expo](https://expo.dev) SDK 58 (React Native 0.88), Expo Router with native
tab bars, [MapLibre React Native](https://maplibre.org/maplibre-react-native/)
(the same engine and CARTO basemap as the web map), the native Google Sign-In
SDK, and `react-native-webview` for the forecast pages. Bun is the package
manager and test runner.

**Why not LynxJS?** Lynx has no map component and no Google sign-in module,
and it can't produce a standalone app: it embeds into a native iOS/Android
host app you write and maintain yourself. Both features this app is built
around would have meant writing native modules. Expo gives MapLibre and
Google Sign-In as maintained packages, and EAS builds and submits to the App
Store and Play Store without hand-managed Xcode/Gradle projects.

### How it fits the server

- **Map data** comes from the same files and routes as the web map:
  `/static/metadata.json`, `/static/heatmap_XXX.webp`, `/static/nwps_*.png`,
  `/api/spots`, `/api/buoys`, `/api/beaches`, `/api/beach/:zone`. Frames are
  downloaded to the app's cache (`src/lib/frameCache.ts`) so playback waits
  for each frame, like the web's `runPlayback`.
- **Map cards and the favorites tab** use JSON endpoints added for the app
  (`app/server/mobile_api.go`): `/api/spot-report/:id`,
  `/api/buoy-report/:id` and `/api/favorites/summary`.
- **Forecast pages** (`/surf-spots/:id`, `/forecast/:id`, `/beach/:zone`)
  open in a WebView, in the "embedded" mode the web map's modal uses. The
  app sets `window.OpenSwellsApp` before the page loads; the page then shows
  its close button and leaves the favorite button to the app
  (`src/app/forecast.tsx`).
- **Sign-in**: the native Google SDK returns a Google ID token, which
  Firebase's Identity Toolkit REST API exchanges for a Firebase session in
  the website's project (`open-swells-89714`). The server's existing
  `requireAuth` verifies those Firebase ID tokens, so no server change was
  needed. The refresh token is kept in the Keychain / Android Keystore
  (`expo-secure-store`).

### Run it

You need [Bun](https://bun.sh), and for Android: Android Studio with an SDK
and an emulator (or a phone with USB debugging), JDK 17, and `ANDROID_HOME`
set. For iOS you need a Mac with Xcode. The app uses native modules (MapLibre,
Google Sign-In), so it runs as a **development build**, not in Expo Go.

1. **Start the Go server** with forecast data (see
   [app/README.md](../app/README.md)). It must be a build that includes this
   branch's `mobile_api.go`:

   ```sh
   cd app && go run ./server        # http://localhost:8081
   ```

2. **Install and run the app** (first run compiles the native app, a few
   minutes):

   ```sh
   cd mobile
   bun install
   bun run android                  # or: bun run ios (macOS)
   ```

   This builds and installs the dev client and starts Metro on port 8082 (the
   Go server has 8081). Later runs only need `bun start` while the dev build
   is installed; rebuild with `bun run android|ios` after native changes,
   including changes to `.env.local`'s iOS client ID.

### Run on an iPhone

Needs macOS with Xcode, CocoaPods (`brew install cocoapods`) and the iOS
device platform (Xcode → Settings → Components, or
`xcodebuild -downloadPlatform iOS`).

1. **Sign in to Xcode** (Xcode → Settings → Accounts) with your Apple ID. A
   free Personal Team is enough.
2. **Set the signing team** in `mobile/.env.local`:
   ```sh
   APPLE_TEAM_ID=ABCDE12345     # your team ID, shown in Xcode → Settings → Accounts
   ```
   `app.config.ts` passes it to the Xcode project as the development team.
   If you change it, regenerate the native project (`bun run prebuild`) so
   `ios/` picks it up.
3. **Prepare the phone**: connect it by USB and unlock it, tap "Trust This
   Computer", and turn on Developer Mode (Settings → Privacy & Security →
   Developer Mode; the phone restarts). The first build registers the phone
   with your team, and Xcode can't make a provisioning profile until a phone
   is connected.
4. **Build and run** (keep the Go server running, as above):
   ```sh
   cd mobile
   bun run ios --device         # pick the iPhone from the list
   ```
5. **Trust the developer** on first launch: Settings → General → VPN &
   Device Management → your Apple ID → Trust.

The phone and the Mac must be on the same Wi-Fi. With a Personal Team the
install expires after 7 days; run `bun run ios --device` again to renew it.
If Xcode says the bundle ID `com.openswells.app` isn't available to your
team, another account has registered it. Change `ios.bundleIdentifier` in
`app.config.ts` locally, then run `bun run prebuild`.

**Which server does the app use?** In development it uses the computer
running Metro, port 8081 (`src/lib/config.ts`), so emulators and phones on the
same Wi-Fi work without setup. A phone needs your firewall to allow port
8081. To point somewhere else, set `EXPO_PUBLIC_API_URL` in
`mobile/.env.local` and restart Metro. Release builds use
`https://openswells.com`. Production won't have the new `/api/spot-report`,
`/api/buoy-report` and `/api/favorites/summary` routes until this branch is
deployed, so test against a local server.

### Sign in with Google (optional for trying the map)

The map and forecasts work signed out. To test sign-in and favorites:

1. **Server**: run it with Firebase credentials (`/etc/open-swells/firebase.json`
   or `FIREBASE_CREDENTIALS`); without them the favorites routes return 503.
2. **OAuth clients**, in Google Cloud console → APIs & Services → Credentials
   for the Firebase project:
   - **Web client ID**: Firebase console → Authentication → Sign-in method →
     Google → Web SDK configuration. This is the token audience Firebase
     accepts.
   - **Android client**: type Android, package `com.openswells.app`, SHA-1 of
     the signing key. For the debug build, after the first `bun run android`:
     ```sh
     keytool -list -v -keystore android/app/debug.keystore \
       -alias androiddebugkey -storepass android -keypass android | grep SHA1
     ```
     (A Play Store build needs Play App Signing's SHA-1 as well.)
   - **iOS client**: type iOS, bundle ID `com.openswells.app`.
3. Copy `.env.example` to `.env.local` and fill in
   `EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID` and `EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID`.
   Rebuild (`bun run android|ios`): the iOS client ID also registers the URL
   scheme Google redirects to.

If the token exchange fails with an API-key error, the website's Firebase
Web API key is restricted to HTTP referrers. Either allow the Identity Toolkit
and Token Service APIs for app use, or create an unrestricted (or
app-restricted) key and set `EXPO_PUBLIC_FIREBASE_API_KEY`.

### Try it out

- **Map**: the heatmap appears at the current hour. Drag the timeline and
  press play; frames step about twice a second once they download. Zoom
  toward California for the NWPS nearshore detail. Tap a cluster to zoom in,
  then a spot (orange), buoy (navy) or NWS beach (green) for its card;
  "View forecast" opens the full page. The search bar finds spots by name or
  region and buoys by name or station ID. The ⓘ button shows the legend.
- **Favorites**: sign in from the Account tab (or tap a star while signed
  out). Star places on the map or in a forecast page's header; they show up
  on the Favorites tab with their outlook, and as stars on the map. "Add"
  searches; the map button jumps to the place on the map.
- **Account**: switch units. The map cards, favorites and forecast pages
  (on their next open) follow.

### Checks

```sh
bun test            # unit tests: style ordering, run metadata, frame URLs, units, search
bun run typecheck
bun run lint
bun run doctor      # expo-doctor: SDK/dependency compatibility
```

### Shipping later

Nothing here is deployed. When you want store builds:
[`eas.json`](eas.json) has development, preview and production profiles.
`bunx eas-cli build --profile production --platform all`, then
`bunx eas-cli submit`. Set the `EXPO_PUBLIC_*` variables in the EAS project's
environment, and add the production Android SHA-1 to the Android OAuth client.

### Not ported yet

The web map's animated swell-flow particles (a custom WebGL layer), tide
station markers, the tap-for-swell-readout popup, the contour fallback for
runs without heatmaps, and hillshade relief (the web clamps the seafloor in a
custom tile protocol that native MapLibre lacks).

### Layout

```
src/app/                 routes (Expo Router)
  _layout.tsx            providers + root stack (tabs, forecast sheet)
  (tabs)/_layout.tsx     native bottom tabs
  (tabs)/index.tsx       Map
  (tabs)/favorites.tsx   Favorites
  (tabs)/account.tsx     Account
  forecast.tsx           forecast page in a WebView (modal)
src/components/          map, timeline, cards, search, legend
src/lib/                 API client, auth, favorites, units, map style, frame cache
test/                    bun tests
```
