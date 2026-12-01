# Expo HAS CHANGED

Read the exact versioned docs at https://docs.expo.dev/versions/v56.0.0/ before writing any code.

## Build / device workflow

- Day-to-day: iterate on the **iOS Simulator** (`npx expo run:ios` / Debug is fine).
- Physical iPhone installs: always **Release**, not Debug/dev:

```bash
npx expo run:ios --device "Matt’s iPhone" --configuration Release
```

Release embeds the JS bundle (no Metro). Do not push Debug builds to the phone unless explicitly asked.

## Xcode 27 compatibility

- Keep `plugins/with-ios-scene.js` registered in `app.json`. It migrates the SDK 56
  AppDelegate to the required scene lifecycle, preserves link/lifecycle forwarding,
  and raises old resource-pod deployment targets to the app's iOS 16.4 minimum.
  `SceneDelegate.swift` is appended to the generated AppDelegate by the plugin.
- Keep `patches/expo-modules-jsi+56.0.10.patch`: the Swift compiler rejects the
  conditional C function pointer in the unpatched SDK. See
  [Expo #46663](https://github.com/expo/expo/issues/46663).
- An existing Pods project generated before this plugin may still need pod install;
  the equivalent one-build override is `xcodebuild ... IPHONEOS_DEPLOYMENT_TARGET=16.4`.
- Verify with `node --test tests/ios-scene.test.mjs` and a Release device launch.
  A successful `devicectl process launch` alone does not prove startup: check that
  the main `HelpMeTrade.app/HelpMeTrade` process remains alive afterward.

## Simulator troubleshooting

- Run `npx expo run:ios --device "iPhone 17 Pro"` for Debug development. Use
  `--configuration Release` for a standalone simulator install that embeds its bundle.
- Missing `facebook::react::Sealable` / `ShadowNode::getDebugName` at link time can mean a
  **Release React Native framework is being linked into Debug**. Check
  `ios/Pods/React-Core-prebuilt/.last_build_configuration` and the matching artifacts in
  `ios/Pods/ReactNativeCore-artifacts`. React Native's replacement script assumes Debug when
  the marker is missing upstream. Our `react-native+0.85.3.patch` restores the requested Core
  and Dependencies artifacts when the marker is missing (including after a pod reinstall).
- Keep `patches/expo-modules-autolinking+56.0.16.patch`: source-less prebuilt Expo pods can omit
  `DEBUG=1` even in Debug, causing Release frameworks to be embedded and an early native crash
  in `expo::ExpoViewProps`. The patch checks Xcode's `CONFIGURATION` too. After changing this
  patch, run `npx pod-install ios` to regenerate the selection scripts before rebuilding.
- `npm install` applies these patches through `postinstall`; verify their configuration selection
  with `node --test tests/native-config.test.mjs`.
- A launch crash in `dyld_sim` / `DyldSharedCache::getUUID` before app code can be a broken
  simulator runtime cache. Shut down the affected simulator, then use
  `xcrun simctl runtime dyld_shared_cache update <runtime-id> --force` and wait for completion
  before rebooting. This rebuilds generated caches; do not erase the simulator's app data.
