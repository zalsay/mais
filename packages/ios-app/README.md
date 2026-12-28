# Mais iOS

Mais uses SwiftUI for account, main Bot chat, workspace sessions and interaction cards. The Expo entry mounts the local `MaisNative` module. The default Hub is `https://i.meetlife.com.cn:3000/mais-api/`.

## Local build

Install dependencies from the repository root, then run Expo from this package. Use Xcode with an iOS Simulator runtime installed.

```sh
pnpm --filter @dsh-hub/ios-app... install --frozen-lockfile
cd packages/ios-app
pnpm exec expo run:ios --configuration Release
```

For a compile-only check with Xcode and CocoaPods, create an unsigned device build.

```sh
pnpm exec expo prebuild --platform ios --no-install
cd ios
pod install
xcodebuild -workspace Mais.xcworkspace -scheme Mais -configuration Release \
  -destination 'generic/platform=iOS' CODE_SIGNING_ALLOWED=NO build
```

The generated `ios/` directory is ignored. Edit the Swift module under `modules/mais-native/ios/` and Expo settings in `app.json`.

## Internal distribution

Link the Expo project, confirm the Bundle ID against the Apple Developer team, then register the test iPhone. Review the source archive before uploading. The `preview` profile embeds the Expo bundle and uses Apple Ad Hoc signing for registered devices.

```sh
pnpm dlx eas-cli init
pnpm dlx eas-cli device:create
pnpm dlx eas-cli build:inspect --platform ios --profile preview --stage archive --output "$(mktemp -d)/archive"
pnpm dlx eas-cli build --platform ios --profile preview
```

Install from the EAS build link and launch Mais from its icon. Use an existing Hub test account with a main Bot assignment and at least one node. Spot-check two text turns, opening a node session, one approval or question, and account logout.

## iOS notifications

Enable Push Notifications for App ID `com.meetlife.mais` in the Apple Developer team, issue an APNs authentication key, and refresh the provisioning profile. Expo EAS `preview` enables the production APNs entitlement. For the Xcode development profile, run `MAIS_APNS_ENVIRONMENT=development pnpm exec expo prebuild --platform ios --no-install` from this package before building. The Hub's APNs environment must match the installed build's signing environment.

Set the Hub's optional `apns` configuration to enable delivery.

```json
{
  "apns": {
    "environment": "sandbox",
    "teamId": "YOURTEAMID",
    "keyId": "YOURKEYID1",
    "keyFile": "/var/lib/mais/private/AuthKey_YOURKEYID1.p8",
    "stateFile": "/var/lib/mais/private/ios-push.sqlite"
  }
}
```

Use a sandbox signed build with `sandbox`, and the EAS preview build with `production`. Store the APNs key outside the repository with permission `0600`. Hub associates device registration with the personal login session and removes it on logout or expiry. The lock screen shows generic reply and Todo alerts. Tapping opens the corresponding tab.

After enabling both sides, install the signed app, log in and allow notifications. Send a Bot prompt and lock the phone before it completes. Then exit the app and have Mais Bot create a new confirmation Todo. Verify both alerts arrive and open the matching page when tapped.
