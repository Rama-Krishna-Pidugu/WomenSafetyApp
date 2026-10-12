// Registers FakeCallTileService in the manifest. The class itself is the Kotlin implementation in
// custom-android-files/FakeCallTileService.kt, copied by withSafetyFeatures.
const { withAndroidManifest, withDangerousMod } = require("@expo/config-plugins");
const fs = require("fs");
const path = require("path");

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

// Copies the bundled fake-call voice clips (assets/fakecall/fc_voice_*.wav) into res/raw so
// FakeCallActivity can play them natively with the app closed.
function withFakeCallVoiceClips(config) {
  return withDangerousMod(config, [
    "android",
    async (config) => {
      const root = config.modRequest.projectRoot;
      const srcDir = path.join(root, "assets", "fakecall");
      const destDir = path.join(root, "android", "app", "src", "main", "res", "raw");
      if (!fs.existsSync(srcDir)) return config;
      fs.mkdirSync(destDir, { recursive: true });
      for (const file of fs.readdirSync(srcDir)) {
        if (/^(fc_voice_[a-z]+|ringtone_[a-z]+)\.(wav|ogg|mp3)$/.test(file)) {
          fs.copyFileSync(path.join(srcDir, file), path.join(destDir, file));
        }
      }
      return config;
    },
  ]);
}

module.exports = function withFakeCallTile(config) {
  config = withFakeCallTileManifest(config);
  config = withFakeCallVoiceClips(config);
  return config;
};
