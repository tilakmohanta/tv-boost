# 📺 TV Boost

Speed up and remote-control an **Android / Google TV** from an Android phone.

**👉 Get it: https://tv-boost.vercel.app**. Install Termux, then paste:

```bash
curl -fsSL https://tv-boost.vercel.app/install.sh | bash
```

- **Boost**: closes background apps, frees memory and clears app caches
- **Snappier menus**: turns down Android's menu animations (the biggest easy speed-up)
- **Memory hogs**: see what's eating RAM and stop it
- **Turn off unused apps**: disables preinstalled apps (reversible; core system apps are locked)
- **Remote**: D-pad, volume, playback, typing text, launching apps
- **Health**: free memory, storage, CPU load, uptime

## How it works

```
Android phone ─────────── same Wi-Fi ───────────► Android TV
 ├─ Termux: bridge/server.js  ──adb──►  (Developer options → USB/Network debugging)
 └─ Chrome: PWA at http://localhost:8765
```

Browsers can't speak ADB, so a tiny zero-dependency Node bridge runs in **Termux**
on the phone and serves the PWA on `localhost`. It only listens on 127.0.0.1, so no
other device on the network can use it. API calls need a custom header and a
localhost `Host`, which stops other websites and DNS-rebinding attacks from reaching it.

## Sharing with a friend

1. Build the installer: `npm run build`. This writes **`dist/install.sh`**, one file with the whole app inside.
2. Deploy: `vercel deploy --prod` builds it and serves `/install.sh` plus the landing page in `site/`.
3. Send your friend these steps:

> **On your phone**
> 1. Install **Termux** from the Google Play Store (https://play.google.com/store/apps/details?id=com.termux).
> 2. Open Termux and paste: `curl -fsSL https://tv-boost.vercel.app/install.sh | bash`
> 3. Chrome opens TV Boost. Tap ⋮ → **Add to Home screen** to install it.
>
> **On the TV (one time)**: Settings → System → About → press OK on *Android TV OS build*
> 7 times → back to Developer options → turn on **USB debugging** (and **Network debugging**
> if listed). In the app tap **Find my TV**, then press **Allow** on the TV.
>
> **Next time**: open Termux (it starts TV Boost automatically), then tap the TV Boost icon.

## Run locally (macOS / Linux / Windows)

```bash
brew install android-platform-tools   # or install Android platform-tools another way
npm start                             # opens http://localhost:8765
```

`ADB_PATH=/path/to/adb` and `PORT=9000` are supported; `--no-open` skips launching a browser.

## Undoing changes

- Animations: Boost tab → **Normal**
- Turned-off apps: Boost tab → filter **Turned off** → **Turn on**
- Disable debugging on the TV: Developer options → turn off USB/Network debugging

## License

[MIT](LICENSE) © 2026 Tilak Mohanta
