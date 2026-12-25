# IMAGEX — Native iOS Wrapper (`ios-wrapper/`)

> **pt-BR:** Scaffold nativo iOS baseado em **Capacitor + Swift** que carrega exatamente a mesma UI de `../frontend-mobile-preview/dist` (sem tela offline separada) e adiciona downloads em segundo plano reais via `URLSessionConfiguration.background(withIdentifier:)`, com suporte a `Range 206`, retomada automática mesmo com a tela bloqueada ou o app encerrado pelo iOS, e notificações locais via `UNUserNotificationCenter` (respeitando `discreetLockScreen`).
>
> **en-US:** Native iOS **Capacitor + Swift** wrapper scaffold that loads the exact same UI from `../frontend-mobile-preview/dist` (no separate offline fallback screen) and adds true background downloads via `URLSessionConfiguration.background(withIdentifier:)`, with HTTP `Range 206` resume, background relaunch handling even while locked or terminated by iOS, and local notifications via `UNUserNotificationCenter` (honoring `discreetLockScreen`).

---

## Nota de Ambiente / Environment Note

- **pt-BR:** Compilar, assinar e empacotar projetos Swift / Xcode exige **macOS com Xcode**. Este scaffold foi criado no repositório sem build Xcode local em Windows.
- **en-US:** Compiling, signing, and archiving Swift / Xcode projects requires **macOS with Xcode**. This scaffold cannot be compiled or signed on Windows.

---

## 1. Pré-requisitos / Prerequisites

- macOS with **Xcode 15+** (or 16+) and Xcode Command Line Tools
- **Node.js 20+** and `npm`
- **CocoaPods** (`sudo gem install cocoapods` or `brew install cocoapods`)
- Valid **Apple Developer** team (free Personal Team works for 7-day device testing; paid account required for APNs/production distribution)

---

## 2. Instalação e Sync / Setup & Sync

```bash
# 1. Build the shared IMAGEX web bundle
npm --prefix ../frontend-mobile-preview run build

# 2. Install Capacitor wrapper dependencies
cd ios-wrapper
npm install

# 3. Generate the native ios/ Xcode project (first time only)
npx cap add ios

# 4. Sync web assets + plugins into the Xcode project
npx cap sync ios

# 5. Open in Xcode
npx cap open ios
```

> **pt-BR / en-US:** Os arquivos Swift de referência deste diretório ficam em:
> - `ios/App/App/BackgroundDownloadPlugin.swift`
> - `ios/App/App/AppDelegate.swift`
>
> Após `npx cap add ios`, confirme que `BackgroundDownloadPlugin.swift` está incluído no target **App** do Xcode (Build Phases → Compile Sources) e que `AppDelegate.swift` contém o hook `handleEventsForBackgroundURLSession`.

### Registro do plugin no Capacitor 6 / Capacitor 6 Plugin Registration

- **pt-BR:** Em projetos Capacitor 6, adicione `ImageXBackgroundDownloadPlugin` à lista de plugins registrados (por exemplo via `bridge?.registerPluginInstance(BackgroundDownloadPlugin())` em uma subclasse `CAPBridgeViewController` ou em `packageClassList` no `capacitor.config.json` gerado pelo `cap sync`).
- **en-US:** On Capacitor 6, register `BackgroundDownloadPlugin` with the bridge (either via `bridge?.registerPluginInstance(BackgroundDownloadPlugin())` in a `CAPBridgeViewController` subclass or by listing it in `packageClassList` inside the synced `capacitor.config.json`).

---

## 3. Background Modes & Capabilities (Xcode)

No target **App** → **Signing & Capabilities**:

1. **Signing:** Select your Apple Developer Team and set a unique Bundle Identifier (matching `appId` in `capacitor.config.ts`, e.g. `com.imagex.app`).
2. **+ Capability → Background Modes:**
   - ✅ **Background fetch**
   - ✅ **Background processing**
   - ✅ **Remote notifications** (if pairing with APNs)
3. **+ Capability → Push Notifications** (required for APNs remote push; local `UNUserNotificationCenter` notifications work without APNs).

---

## 4. APNs & Local Notifications

- **pt-BR:** O plugin `BackgroundDownloadPlugin.swift` despacha notificações locais via `UNUserNotificationCenter` quando uma playlist conclui (ou falha). Quando `discreetLockScreen: true`, títulos e nomes de playlists são mascarados na tela bloqueada.
- **en-US:** `BackgroundDownloadPlugin.swift` posts local notifications via `UNUserNotificationCenter` when playlists complete (or fail). When `discreetLockScreen: true`, playlist names and item titles are masked on the lock screen.
- For server-initiated **APNs** pushes alongside local notifications, generate an `.p8` Auth Key in Apple Developer Portal and configure your Key ID / Team ID on the server backend.

---

## 5. Servidor Local HTTPS / LAN Configuration

- **pt-BR:** Por padrão, `capacitor.config.ts` empacota `../frontend-mobile-preview/dist` dentro do app e o usuário aponta `serverBaseUrl` para o servidor IMAGEX (preferencialmente **HTTPS** com certificado confiável ou Tailscale HTTPS / Cloudflare Tunnel / mkcert). Para uso temporário em LAN HTTP local durante desenvolvimento, configure `NSAppTransportSecurity` → `NSExceptionDomains` apenas para o host/IP da LAN no `Info.plist` (nunca deixe `NSAllowsArbitraryLoads` ativo em produção).
- **en-US:** By default, `capacitor.config.ts` bundles `../frontend-mobile-preview/dist` directly and the client passes `serverBaseUrl` pointing at your IMAGEX backend (strongly prefer **HTTPS** via Tailscale HTTPS, Cloudflare Tunnel, or mkcert). For temporary local LAN HTTP testing, restrict `NSAppTransportSecurity` → `NSExceptionDomains` to your specific LAN IP/hostname in `Info.plist` (never ship `NSAllowsArbitraryLoads` in production).

---

## 6. Checklist de Paridade em iPhone Físico / Physical iPhone Host-Parity Checklist

- [ ] App installs and launches cleanly from Xcode onto a physical iPhone running the **exact same** IMAGEX UI (`../frontend-mobile-preview/dist`).
- [ ] `requestNotificationPermission()` prompts once and reflects granted status in iOS Settings.
- [ ] Enqueueing a playlist triggers `POST /api/profile-hub/timeline/resolve-offline-video` followed by `GET /api/profile-hub/timeline/offline-mp4` via the background `URLSession`.
- [ ] Locking the screen immediately after starting a playlist download allows the download to finish in the background and fires the `UNUserNotificationCenter` completion alert.
- [ ] Swiping the app closed mid-download allows iOS to wake `AppDelegate.application(_:handleEventsForBackgroundURLSession:completionHandler:)` when the `URLSession` finishes.
- [ ] Toggling Airplane Mode mid-transfer and restoring connectivity resumes via `resumeData` or HTTP `Range: bytes=<offset>-` (`206 Partial Content`) with matching final MP4 size.
- [ ] Enabling `discreetLockScreen: true` hides sensitive playlist/video titles on the iOS Lock Screen notification.
- [ ] `listCompletedManifest()` returns persisted metadata from `Application Support/ImageXOffline/manifest.json` after app restart, and `removeOfflineItem()` deletes both the MP4 file and manifest entry.
- [ ] Verify iOS Backup Exclusion (`isExcludedFromBackup = true`) keeps `Application Support/ImageXOffline/` out of iCloud backups.
