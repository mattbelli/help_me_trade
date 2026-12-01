import assert from 'node:assert/strict';
import test from 'node:test';
import plugin from '../plugins/with-ios-scene.js';

const legacy = `class AppDelegate: ExpoAppDelegate {
  var window: UIWindow?
  func application() {
    reactNativeFactory = factory
#if os(iOS) || os(tvOS)
    window = UIWindow(frame: UIScreen.main.bounds)
    factory.startReactNative(
      withModuleName: "main",
      in: window,
      launchOptions: launchOptions)
#endif
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }
  // Keep existing linking and notification delegates here.
}
`;

test('prebuild moves startup into one scene and preserves the app delegate', () => {
  const output = plugin.migrateAppDelegate(legacy);
  const [delegate, scene] = output.split('class SceneDelegate:');
  assert.ok(!delegate.includes('factory.startReactNative'));
  assert.ok(delegate.includes('reactNativeFactory = factory'));
  assert.ok(delegate.includes('reactNativeLaunchOptions = launchOptions'));
  assert.ok(delegate.includes('return super.application'));
  assert.ok(delegate.includes('// Keep existing linking and notification delegates here.'));
  assert.ok(scene.includes('UIWindow(windowScene: windowScene)'));
  assert.equal(output.match(/factory.startReactNative/g).length, 1);
  assert.equal(plugin.migrateAppDelegate(output), output);
});

test('unknown native templates fail visibly instead of silently dropping startup', () => {
  assert.throws(() => plugin.migrateAppDelegate('class CustomAppDelegate {}'));
  assert.throws(() => plugin.migratePodfile('platform :ios, "16.4"'));
});

test('pod floor migration preserves existing hooks and is repeatable', () => {
  const original = 'target "App" do\n  post_install do |installer|\n    react_native_post_install(installer)\n  end\nend\n';
  const output = plugin.migratePodfile(original);
  assert.ok(output.includes('react_native_post_install(installer)'));
  assert.ok(output.includes("Gem::Version.new('16.4')"));
  assert.equal(plugin.migratePodfile(output), output);
});

test('scene manifest selects the generated single-window delegate', () => {
  assert.equal(plugin.manifest.UIApplicationSupportsMultipleScenes, false);
  assert.equal(
    plugin.manifest.UISceneConfigurations.UIWindowSceneSessionRoleApplication[0].UISceneDelegateClassName,
    '$(PRODUCT_MODULE_NAME).SceneDelegate',
  );
});
