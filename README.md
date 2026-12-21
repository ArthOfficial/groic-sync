# Groic Sync — Listen Together (PWA + Android Background App)

A fast, lightweight synchronized YouTube listening room built with **Node.js + Express + Socket.IO + Vanilla ES Modules** and paired with a **native Kotlin Android wrapper** for true screen-off background playback.

## Features

- **In-App YouTube Search & Direct Links**: Search YouTube directly inside the room (no YouTube API key required) or paste any YouTube / YouTube Music / Shorts link.
- **Synchronized Playback Across Devices**: Authoritative server clock offset calibration (`clock:ping`), anti-echo locking, automatic drift correction, and one-tap mobile audio unlock so both phones stay on the exact same second.
- **Flexible Room Controls**: Host-only controls by default (guests can still send song suggestions to the host's inbox), with a one-tap toggle to let **Everyone** control playback & queue.
- **Shared Queue, Repeat & History**: Play now, add to queue, reorder, loop track/queue, previous/next history, and auto-advance.
- **Live Room Chat & Floating Reactions**: Real-time chat, system updates, and live emoji reactions (`🔥`, `❤️`, `🙌`, `😭`, `⚡`, `🎵`).
- **Mobile-Native PWA + True Android Background Playback**:
  - Web PWA with Media Session lockscreen metadata/controls, Compact Audio view, Screen Wake Lock, and `100dvh` / safe-area mobile ergonomics.
  - Native Android Kotlin wrapper (`android/`) using `BackgroundWebView` + `PlaybackForegroundService` (`MediaStyle` lockscreen notification + partial `WakeLock`) so YouTube audio keeps playing even when the screen is off or you switch apps.

## Quick Start (PC + Phone on Same Wi-Fi)

```bash
npm install
npm start
```

The server prints both your `localhost` URL and your Wi-Fi LAN URL (e.g. `http://192.168.1.5:3000`). Open the LAN URL on your phone to test two devices together immediately.

## Free Cloud Hosting (Play Together Anywhere)

### Render (1-Click Blueprint)
1. Push this repo to GitHub.
2. In [Render](https://render.com), click **New + -> Blueprint** and select this repository (`render.yaml` is already configured).
3. Once live, share the Render URL (`https://your-app.onrender.com`) or enter it inside the Android APK.

### Docker / Railway / Fly.io
A production `Dockerfile` is included in the root directory.

## Building the Android APK (Background Support)

You don't need Android Studio locally:
1. Push this repository to GitHub.
2. Open the **Actions** tab -> **Build Android APK** -> **Run workflow** (optionally enter your hosted Render URL as `server_url`, or leave blank to enter/change the URL inside the app anytime).
3. Download the `groic-android-debug-apk` artifact and install `app-debug.apk` on your Android phone.

> **Tip:** Inside the Android app, tap the `Android Background Ready` pill on the home screen anytime to switch between your local Wi-Fi server and your cloud URL.

## Run Tests

```bash
npm test
```
