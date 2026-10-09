// Registers FakeCallTileService in the manifest. The class itself is the Kotlin implementation in
// custom-android-files/FakeCallTileService.kt, copied by withSafetyFeatures.
const { withAndroidManifest } = require("@expo/config-plugins");

function withFakeCallTileManifest(config) {
  return withAndroidManifest(config, (config) => {
    const mainApplication = config.modResults.manifest.application[0];
    
    if (!mainApplication.service) {
      mainApplication.service = [];
    }

    const hasService = mainApplication.service.some(
      (s) => s.$["android:name"] === ".FakeCallTileService"
    );

    if (!hasService) {
      mainApplication.service.push({
        $: {
          "android:name": ".FakeCallTileService",
          "android:label": "Fake Call",
          "android:icon": "@mipmap/ic_launcher",
          "android:permission": "android.permission.BIND_QUICK_SETTINGS_TILE",
          "android:exported": "true",
        },
        "intent-filter": [
          {
            action: [
              {
                $: {
                  "android:name": "android.service.quicksettings.action.QS_TILE",
                },
              },
            ],
          },
        ],
      });
    }

    return config;
  });
}

module.exports = function withFakeCallTile(config) {
  config = withFakeCallTileManifest(config);
  return config;
};
