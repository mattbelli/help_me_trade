// SDK 56's generated AppDelegate predates iOS 27's required scene lifecycle.
// Keep this migration reproducible when Expo regenerates the ignored ios/ tree.
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { withAppDelegate, withInfoPlist, withPodfile } = require('expo/config-plugins');

const manifest = {
  UIApplicationSupportsMultipleScenes: false,
  UISceneConfigurations: {
    UIWindowSceneSessionRoleApplication: [{
      UISceneConfigurationName: 'Default Configuration',
      UISceneDelegateClassName: '$(PRODUCT_MODULE_NAME).SceneDelegate',
    }],
  },
};

function migrateAppDelegate(source) {
  if (source.includes('class SceneDelegate:')) return source;
  const startup = /#if os\(iOS\) \|\| os\(tvOS\)\s+window = UIWindow\(frame: UIScreen\.main\.bounds\)[\s\S]*?launchOptions: launchOptions\)\s*#endif/;
  if (!startup.test(source) || !source.includes('  var window: UIWindow?')) {
    throw new Error('Review the iOS scene migration: Expo AppDelegate template has changed.');
  }
  return source
    .replace('  var window: UIWindow?', '  var window: UIWindow?\n  var reactNativeLaunchOptions: [UIApplication.LaunchOptionsKey: Any]?')
    .replace(startup, '    reactNativeLaunchOptions = launchOptions')
    + '\n' + readFileSync(join(__dirname, 'SceneDelegate.swift'), 'utf8');
}

function migratePodfile(source) {
  if (source.includes('# HMT: Xcode 27 pod deployment floor')) return source;
  const hook = '  post_install do |installer|';
  if (!source.includes(hook)) throw new Error('Expo Podfile post_install hook is missing.');
  return source.replace(hook, `${hook}
    # HMT: Xcode 27 pod deployment floor (matches the app's SDK 56 minimum).
    installer.pods_project.targets.each do |target|
      target.build_configurations.each do |configuration|
        if Gem::Version.new(configuration.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] || '0') < Gem::Version.new('16.4')
          configuration.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = '16.4'
        end
      end
    end
`);
}

module.exports = function withIosScene(config) {
  config = withInfoPlist(config, mod => {
    mod.modResults.UIApplicationSceneManifest = manifest;
    return mod;
  });
  config = withAppDelegate(config, mod => {
    mod.modResults.contents = migrateAppDelegate(mod.modResults.contents);
    return mod;
  });
  return withPodfile(config, mod => {
    mod.modResults.contents = migratePodfile(mod.modResults.contents);
    return mod;
  });
};
module.exports.migrateAppDelegate = migrateAppDelegate;
module.exports.migratePodfile = migratePodfile;
module.exports.manifest = manifest;
