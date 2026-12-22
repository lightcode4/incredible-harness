# Code Signing & Notarization Guide

LightCode4's GitHub Actions release workflows automatically sign and notarize desktop installers whenever signing secrets are configured in repository settings, and fall back cleanly to unsigned builds when those secrets are omitted.

## macOS (Developer ID + Apple Notarization)

To eliminate macOS Gatekeeper warnings ("app is damaged" / "unidentified developer") for external users, add the following repository secrets in **Settings -> Secrets and variables -> Actions**:

| Secret | Description |
| --- | --- |
| `CSC_LINK` | Base64-encoded `.p12` export of your **Developer ID Application** certificate (`base64 -i cert.p12 \| pbcopy`). |
| `CSC_KEY_PASSWORD` | Password used when exporting the `.p12` certificate. |
| `APPLE_ID` | Apple ID email registered to your Apple Developer Program team. |
| `APPLE_APP_SPECIFIC_PASSWORD` | App-specific password created at [appleid.apple.com](https://appleid.apple.com) under Sign-In & Security. |
| `APPLE_TEAM_ID` | 10-character Apple Developer Team ID. |

### Entitlements & Hardened Runtime

`desktop/package.json` enables `hardenedRuntime: true` and applies `desktop/build/entitlements.mac.plist` (both top-level and inherited for the bundled Bun engine):

- `com.apple.security.cs.allow-jit`
- `com.apple.security.cs.allow-unsigned-executable-memory`
- `com.apple.security.cs.disable-library-validation`
- `com.apple.security.device.audio-input`

## Windows (Authenticode EV / OV Certificate)

To eliminate Windows SmartScreen warnings on `LightCode4-Setup-*.exe`, add the following repository secrets:

| Secret | Description |
| --- | --- |
| `WIN_CSC_LINK` | Base64-encoded `.pfx` / `.p12` Authenticode code-signing certificate. |
| `WIN_CSC_KEY_PASSWORD` | Export password for the `.pfx` / `.p12` file. |

## Unsigned Fallback Behavior

When `CSC_LINK` (macOS) or `WIN_CSC_LINK` (Windows) is empty, CI sets `CSC_IDENTITY_AUTO_DISCOVERY=false` so `electron-builder` completes cleanly without failing on missing certificates.
