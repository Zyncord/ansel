# Plan: ansel als Mobile App (iOS + Android)

Stand: 2026-07-08
Basis: bestehender Electron-Desktop-Client + Node-Relay (`server/index.js`)
Tech-Stack-Entscheidung: **Capacitor** (Electron-Renderer wird in native Container eingebettet)
Scope v1: alles aus Desktop + Push-Notifications + Biometrie. Voice-Calls als v2.

---

## 1. Warum Capacitor (und nicht React Native / Flutter / nativ)

| | Capacitor | React Native | Flutter | Nativ (Kotlin/Swift) |
|---|---|---|---|---|
| Code-Wiederverwendung Desktop | ~90% | ~30% (Renderer neu) | 0% | 0% |
| Bundle-Größe | 30-50 MB | 20-30 MB | 15-25 MB | 10-20 MB |
| Native-UI | WebView (HTML/CSS) | echt | echt (custom-rendered) | echt |
| Push (FCM/APNs) | Plugin reicht | Plugin reicht | Plugin reicht | direkt |
| Crypto im Client | identisch zu Desktop | neu schreiben | neu schreiben | neu schreiben |
| Build-Maschine | Win/Mac/Linux | Win/Mac/Linux | Win/Mac/Linux | **iOS zwingt macOS** |
| Lernkurve | niedrig (du kennst HTML/JS) | mittel | hoch | hoch (zwei Sprachen) |
| App-Store-Review-Risiko | mittel | mittel | mittel | mittel |

**Entscheidung:** Capacitor, weil der Desktop-Client 1:1 weiterverwendet wird. `server/index.js` (Relay) bleibt unverändert, der `renderer/`-Code (HTML/CSS/JS, Crypto via TweetNaCl) wird 1:1 in die Mobile-App eingebettet. Du lernst nichts Neues, was du nicht schon kannst.

---

## 2. Architektur (was bleibt, was kommt neu)

```
┌─────────────────────────────────────────────────────────────┐
│ Desktop (Electron, vorhanden)                               │
│  renderer/* ─┐                                              │
│  electron/*  │                                              │
│  vault.dat   │  identisch                                   │
│              ↓                                               │
│         ┌──────────┐                                         │
│         │ Native   │  ← WebView zeigt renderer/              │
│         │ iOS/Android Container (Capacitor)                  │
│         └──────────┘                                         │
│              │  IPC für Native-Features                      │
│              ↓                                               │
│  Native-Plugins:                                             │
│   - Push (FCM/APNs)                                         │
│   - Biometrie (Keychain/Keystore)                            │
│   - Filesystem (für vault.dat + recovery.txt)                │
│   - Share-Sheet                                              │
│   - Status-Bar / Safe-Area                                   │
│   - Background-Fetch (Periodisches Aufwecken)                │
└─────────────────────────────────────────────────────────────┘
                  │
                  │  identisch
                  ↓
┌─────────────────────────────────────────────────────────────┐
│ Relay (server/index.js, vorhanden, unverändert)             │
│  POST /inbox, /group, /group/msg                             │
│  GET  /inbox, /group, /group/msg, /healthz, /team/avatars   │
│  WS   /ws (WebSocket-Routing)                               │
│  KEIN Push-Endpoint — Push wird vom Relay ausgelöst,        │
│  läuft aber als separater Worker (siehe 3.4)                 │
└─────────────────────────────────────────────────────────────┘
```

**Was angepasst wird:**
- `renderer/transport.js`: neben lokalem Server-Child (Electron) und WebSocket-Relay (Production) ein dritter Pfad: direkte Verbindung zum Relay. Im Mobile gibt's keinen lokalen Server, nur Relay.
- `renderer/crypto.js`: unverändert
- `renderer/vault.js` (oder wo der Vault-Code lebt): vom Electron-IPC aufs Native-Filesystem umgestellt
- `renderer/app.js`: Touch-Targets vergrößern, Bottom-Nav statt Sidebar, Mobile-Layout-Anpassungen
- `package.json`: Build-Skripte erweitern

**Was komplett neu ist:**
- `mobile/` (Capacitor-Projektverzeichnis)
- `mobile/ios/` (Xcode-Projekt, nach `npx cap add ios`)
- `mobile/android/` (Android-Studio-Projekt, nach `npx cap add android`)
- `server/push.js` (separater Worker, der Inbox-Änderungen beobachtet und FCM/APNs triggert)
- iOS-Apple-Developer-Account-Setup
- Android-Google-Play-Console-Setup
- App-Icons, Splash-Screens, Store-Listings

---

## 3. Voraussetzungen (was du heute noch nicht hast)

### 3.1 Hardware

| Was | Wofür | Kosten | Zwang? |
|---|---|---|---|
| Mac (jeder, M1+) | Xcode, iOS-Build, Sign | ~500 EUR (gebraucht Mac Mini M1) bis 1500 EUR (neu Mac Mini M4) | **iOS zwingt macOS** |
| Android-Handy (Test) | Live-Test | 0 (hast du wahrscheinlich) | empfohlen |
| iPhone (Test) | iOS-Live-Test | 0 (hast du wahrscheinlich) | empfohlen für iOS-Build |

**Workaround ohne Mac:** GitHub Actions bietet macOS-Runner. Für Open-Source-Public-Repos kostenlos, für private Repos ~$0.008/Minute (ein iOS-Build dauert ~5 Min, also ~$0.04 pro Build). Du kannst komplett auf Windows/Linux entwickeln und GitHub baut dir die `.ipa` für iOS. Brauchst keinen Mac. Der Mac wird nur Pflicht wenn du am iOS-Code selbst debuggen willst (Xcode).

### 3.2 Accounts

| Account | Kosten | Gültigkeit | Wofür |
|---|---|---|---|
| Apple Developer Program | **99 USD/Jahr** | jährlich | iOS-App signieren, App Store, TestFlight, APNs-Push |
| Google Play Console | **25 USD einmalig** | lebenslang | Android-Play-Store, FCM, Sign |
| Firebase-Projekt | 0 | kostenlos | FCM-Setup (Firebase Cloud Messaging) |
| Figma-Account (für Icons) | 0 | kostenlos | App-Icon-Design (alternativ: Fiverr) |

**Gesamtkosten Jahr 1: ~115 EUR** (Apple + Google)
**Jährlich ab Jahr 2: ~92 EUR** (nur Apple)

### 3.3 Software

```
Node 18+ (hast du)
Java 17+ (für Android-Build, OpenJDK reicht)
Android Studio (kostenlos, ~5 GB)
Xcode (nur auf macOS, 15+ GB)
Capacitor CLI: npm i -D @capacitor/cli
```

---

## 4. Schritte (Reihenfolge, mit Zeit-Schätzung)

### Phase 0: Repo-Vorbereitung (1 Tag)

```
1. Branch "mobile" anlegen
2. Capacitor hinzufügen:
     npm i @capacitor/core @capacitor/cli
     npx cap init "ansel" "im.ansel.app" --web-dir=renderer-build
3. Build-Skript für renderer/ hinzufügen (Vite oder simpler esbuild):
     renderer → renderer-build/ als statisches Bundle
4. Vite/esbuild-Config: target=es2019, kein Node-Polyfill
     (WebView hat WebCrypto + WebSocket nativ)
```

**Was passiert:** Der `renderer/`-Ordner wird zu einem statischen Web-Bundle, das Capacitor in einen WebView lädt. Keine Code-Änderung an Crypto/Transport notwendig — die WebCrypto-APIs sind in iOS/Android-WebViews voll unterstützt.

### Phase 1: Capacitor-Grundgerüst (3-5 Tage)

```
1. npx cap add ios
   → erstellt mobile/ios/ mit Xcode-Projekt
2. npx cap add android
   → erstellt mobile/android/ mit Gradle-Projekt
3. Beide Build-Pipelines testen:
   npm run build:mobile && npx cap sync && npx cap open ios / android
4. App startet, zeigt renderer/-UI im WebView, Relay-Verbindung
   funktioniert (vorausgesetzt ANSEL_RELAY_URL ist gesetzt)
5. Touch-Targets vergrößern (min 44x44 px für Apple HIG, 48x48 für Material)
6. Safe-Area / Notch / Status-Bar behandeln
7. Android-Back-Button: zwischen Views navigieren, nicht raus aus App
```

**Was schiefgehen kann:**
- `localStorage` / `sessionStorage` funktionieren in WebView, aber werden bei "Speicher freigeben" vom OS gelöscht. Vault gehört aufs richtige Filesystem.
- `<input type="file">` verhält sich je nach WebView-Version unterschiedlich → Capacitor-Plugin `@capacitor/filesystem` benutzen.
- Touch-Events für Drag-Selection müssen in CSS `touch-action: manipulation` haben, sonst scrollt die Page beim Tippen.

### Phase 2: Native-Plugins einbinden (1 Woche)

```
npm i @capacitor/preferences       # einfache Key-Value-Storage (klein)
npm i @capacitor/filesystem        # Dateien lesen/schreiben (vault.dat, recovery.txt)
npm i @capacitor/share             # Recovery-File sharen via OS-Share-Sheet
npm i @capacitor/push-notifications  # FCM/APNs-Bridge
npm i @capacitor/biometric         # Fingerabdruck/Gesicht
npm i @capacitor/app               # App-Launch, URL-Handling
npm i @capacitor/keep-awake        # Bildschirm wach halten (für lange Messages)
npm i @capacitor/background-fetch  # Periodisches Aufwecken (Fallback zu FCM)
```

**Vault-Storage-Migration:**
- Statt Electron-IPC `vaultRead`/`vaultWrite` (File auf Disk via Node-fs) → Capacitor-Filesystem
- Layout bleibt: `app.getPath('userData')/vault.dat` → auf Mobile: `Library/Caches/vault.dat` (iOS) bzw. `filesDir/vault.dat` (Android)
- iOS: iCloud-Backup für vault.dat ausschließen (Privacy!), sonst synced Apple den verschlüsselten Vault in die Cloud. Konfig in `Info.plist`.

**Biometrie:**
- Beim App-Start: Vault entschlüsseln nur nach erfolgreichem Biometrie-Check
- Wenn Biometrie nicht verfügbar (altes Gerät) oder User deaktiviert: PIN-Fallback (4-6 Ziffern)
- Wenn beides nicht da: Seed-Reentry (so wie heute)

### Phase 3: Push-Notifications (1-2 Wochen)

**Das ist der komplexeste Teil.** Zero-Knowledge-Messaging mit Push ist ein dreiteiliges Problem:

```
┌──────────┐   WS     ┌──────────┐   HTTPS   ┌──────────┐
│ Sender-  │────────→ │ Relay    │─────────→ │ FCM/APNs │
│ App      │          │ server/  │           │ (Google/ │
└──────────┘          │ index.js │           │  Apple)  │
                      └──────────┘           └────┬─────┘
                                                   │
                                                   ↓
                                            ┌──────────────┐
                                            │ Empfänger-   │
                                            │ App wacht auf│
                                            └──────────────┘
```

**Wichtig — was Apple/Google sehen:**
- FCM/APNs sehen: Geräte-Token (zufällig), Empfangszeitpunkt, App-Identifier
- FCM/APNs sehen NICHT: Inhalt (den verschlüsseln wir vorher)
- Google sammelt anonyme Push-Statistiken (Delivery-Rate). Apple sammelt das nicht.
- **Zero-Knowledge bleibt erhalten**, weil der Push-Payload verschlüsselt ist.

**Server-seitig (NEU): `server/push.js`**

Separater Worker-Prozess (nicht in `index.js`, weil der Relay keine fs-Calls hat). Verbindet sich zur gleichen Inbox im RAM wie der Relay. Eigentlich: einfacher ist es, FCM/APNs-Aufruf passiert **vom Relay selber**, in-memory-Map `<address> → {fcmToken, apnsToken, lastSeen}`.

Pseudocode:
```javascript
// server/index.js, neue Map:
const pushTokens = new Map(); // address -> { type, token, since }

app.post('/push/register', (req, res) => {
  const { address, type, token } = req.body;
  if (type !== 'fcm' && type !== 'apns') return res.status(400).end();
  pushTokens.set(address, { type, token, since: Date.now() });
  res.json({ ok: true });
});

// Beim erfolgreichen POST /inbox:
async function notifyPush(toAddress) {
  const sub = pushTokens.get(toAddress);
  if (!sub) return;
  if (sub.type === 'fcm') {
    await fetch('https://fcm.googleapis.com/fcm/send', {
      method: 'POST',
      headers: {
        'Authorization': 'key=' + process.env.ANSEL_FCM_SERVER_KEY,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        to: sub.token,
        priority: 'high',
        data: { ansel: 'wake', addr: toAddress }
        // KEIN "notification"-Feld! Sonst zeigt FCM eine Standard-Notification
        // mit "You have a new message" — das wäre ein Info-Leak.
      })
    });
  } else if (sub.type === 'apns') {
    // APNs über http2, deutlich komplizierter
    // (npm i @parse/node-apn)
  }
}
```

**Wichtige Designentscheidungen:**
- Wir nutzen den **Data-Message-Channel** (FCM `data` field, APNs `content-available: 1`), nicht den Notification-Channel. Sonst zeigt das OS eine Standard-Notification mit Text — der wäre nicht verschlüsselt.
- Wenn die App im Vordergrund ist, wird der Push über den WebSocket empfangen, nicht über FCM. FCM ist nur für Hintergrund.
- Throttling: nicht jeder Inbox-Write triggert einen Push. Bündeln in 5-Sekunden-Fenster, max 1 Push pro Minute pro Adresse.

**Datenschutz-Hinweis im App-Store-Listing:**
> "Push notifications are used to wake the app when a new message arrives. The notification payload is empty — it contains no message content. Google (FCM) and Apple (APNs) see only an opaque wake-up signal and your device token. Message content is end-to-end encrypted and never sent through FCM/APNs."

**Was du noch brauchst:**
- Firebase-Projekt anlegen, `google-services.json` (Android) und `GoogleService-Info.plist` (iOS) runterladen
- Apple-Developer-Account: APNs-Key erstellen (.p8-Datei, 10 Min gültig pro Push, Rotation alle 6 Monate)
- FCM-Server-Key (alt) ODER FCM-HTTP-v1-API (neu, OAuth2-Service-Account, komplizierter aber empfohlen)

### Phase 4: App-Store-Vorbereitung (1 Woche)

**Icons (1024x1024 Master, dann alle Größen daraus):**
- App-Icon: `a.` in cyan auf dunklem Grund, generiert wie `build/icon.ico` (haben wir schon)
- Adaptive-Icon (Android): Vordergrund + Hintergrund getrennt
- App-Store-Icon (iOS): 1024x1024 PNG, keine Transparenz, keine Alpha

**Splash-Screens:**
- Light/Dark-Variante
- iOS: `LaunchScreen.storyboard`
- Android: `colors.xml` + `styles.xml`

**Store-Listings (mehrsprachig, DE+EN mindestens):**
- Titel (max 30 Zeichen): "ansel"
- Untertitel (max 30 Zeichen): "E2E-encrypted chat"
- Kurzbeschreibung (max 80 Zeichen): "Zero-knowledge messenger. Server sees nothing."
- Vollbeschreibung (max 4000 Zeichen): Feature-Liste, Privacy-Versprechen, Download-Hinweis (User kann auch ohne App-Store runterladen)
- Screenshots: 6.7" iPhone, 6.5" iPhone, 12.9" iPad, Phone, 7" Tablet, 10" Tablet
- Promo-Video (optional): 15-30s Loop
- Datenschutz-URL: Link auf deine Privacy-Policy
- Support-URL: Link auf deine Website
- "App-Privacy"-Fragebogen (Pflicht seit 2020 in iOS, Pflicht in Android ab 2022):
  - "Sammelt die App Daten?" → "Nein"
  - Aber: FCM/APNs sammeln Geräte-Tokens. Das ist Drittanbieter-Datensammlung. Du musst das ehrlich angeben.
  - → "Ja, Geräte-Token, für Funktionalität (Push), verschlüsselt, geteilt mit Google/Apple"

**Code-Signing:**
- iOS: Du signierst mit deinem Apple-Developer-Zertifikat. Nicht zu verwechseln mit "Code-Signing-Cert" für Windows-EXE (anderes Produkt).
- Android: Play App Signing (Google managed den Signing-Key, du lädst nur einen Upload-Key hoch)
- → Kein extra Code-Signing-Cert nötig, anders als bei der Windows-EXE

**Altersfreigabe:**
- iOS: 4+ (keine problematischen Inhalte)
- Android: "Everyone" (PEGI 3 equivalent)

**Crypto-Export-Compliance (nur iOS, lästig):**
- Wenn deine App starke Krypto nutzt (haben wir), muss du jährlich einen "Self-Classification Report" an US-BIZ (Bureau of Industry and Security) schicken. Kostet nichts, ist 5 Min Formular.
- ODER du nutzt nur "standard cryptographic facilities" (was wir tun — TweetNaCl ist Standard) und gibst das in App-Store-Connect an. Dann fällt der Report weg.
- Apple fragt das im Review-Prozess ab, du klickst "App nutzt nur Standard-Krypto, kein CCATS nötig". Fertig.

### Phase 5: Review + Veröffentlichung (1-2 Wochen, meistens warten)

**Apple App Store Review:**
- Dauer: 1-7 Tage, meistens 2-3 Tage
- Ablehnungsgründe: fehlende Datenschutz-Info, fehlende Support-URL, "App ist nicht fertig" (zu wenig Content), falsche Altersfreigabe
- Bei Crypto-Messengern: gelegentlich Nachfragen zu Export-Compliance, Plausibilität der E2E-Versprechen
- **Realistisch: 1-2 Runden Review bis grün**

**Google Play Review:**
- Dauer: 1-3 Tage für neues Konto, sonst Stunden
- Strenger bei neueren Apps, neue Developer-Accounts werden genauer geprüft
- **Realistisch: 1 Runde, dann grün**

---

## 5. Zeitplan (Vollzeit, 1 Person = du)

| Phase | Dauer | Wochen |
|---|---|---|
| Phase 0: Repo-Vorbereitung | 1 Tag | W1-Tag 1 |
| Phase 1: Capacitor-Grundgerüst | 3-5 Tage | W1-Tag 2 bis W2 |
| Phase 2: Native-Plugins | 1 Woche | W3 |
| Phase 3: Push-Notifications | 1-2 Wochen | W4-W5 |
| Phase 4: App-Store-Vorbereitung | 1 Woche | W6 |
| Phase 5: Review | 1-2 Wochen (Wartezeit) | W7-W8 |
| **Total bis App-Store-Listing** | **6-8 Wochen Vollzeit** | |

**Wenn du Teilzeit arbeitest (10h/Woche):** 4-6 Monate
**Wenn du nur Android (kein iOS):** 4-5 Wochen (kein Mac, kein Apple-Review, kein Push-APNs-Setup)

---

## 6. Kosten-Zusammenfassung

### Minimal (nur Android)

| Posten | Kosten | Wann |
|---|---|---|
| Google Play Console | 25 USD | einmalig |
| Firebase | 0 | - |
| Server (dein vServer) | 0 | reicht erstmal |
| Developer-Zeit | 0 (oder deine Stunden) | 4-5 Wochen Vollzeit |
| **Gesamt Jahr 1** | **~23 EUR** | |
| **Gesamt Jahr 2+** | **0 EUR** | |

### Standard (Android + iOS)

| Posten | Kosten | Wann |
|---|---|---|
| Apple Developer Program | 99 USD/Jahr | jährlich |
| Google Play Console | 25 USD | einmalig |
| Mac-Hardware (optional) | 500-1500 EUR (gebraucht/neu) | einmalig |
| ODER GitHub Actions macOS-Runner | 0-5 EUR/Monat (je nach Build-Frequenz) | monatlich |
| Server (dein vServer) | 0 | reicht erstmal |
| **Gesamt Jahr 1 (ohne Mac)** | **~115 EUR** | |
| **Gesamt Jahr 1 (mit Mac)** | **~700-1700 EUR** | |
| **Gesamt Jahr 2+ (ohne Mac)** | **~92 EUR** | |

### Voll (Android + iOS + alles inkl. Voice)

Kommt in v2 (Voice-Calls). TURN-Server-Kosten fallen an:
- Self-hosted CoTURN auf deinem vServer: 0 EUR, aber VPS muss UDP für 10000+ erlauben (Hetzner geht, manche andere nicht)
- Managed TURN (Twilio/Metered): ~$0.0004/Minute, also 1000 Min/Monat = $0.40, 10k Min/Monat = $4

---

## 7. Risiken & Fallstricke

### 7.1 Technisch

- **WebView-Versionen variieren:** Android-WebView ist separat von Android-Version. Auf alten Geräten (Android 7 mit Chrome 70) fehlen manche Crypto-APIs. Lösung: `minSdkVersion = 26` (Android 8.0, ~95% Marktanteil). Für iOS: `deploymentTarget = 14.0` (ab iPhone 6s, ~98% Marktanteil).
- **Push-Token-Rotation:** Google/Apple rotieren Tokens unangekündigt. Du brauchst Token-Refresh-Logik im Client.
- **Battery-Optimization:** Manche Android-Hersteller (Xiaomi, Huawei, OnePlus) killen Apps aggressiv im Hintergrund. Capacitor kann das nicht umgehen. Workaround: User muss in Android-Settings die App von "Akku-Optimierung" ausnehmen. Anleitung in deine README.
- **iOS-Background-Limit:** iOS erlaubt Hintergrund-WS nur 30 Sekunden. WebSocket geht im Hintergrund nicht. → Push-Notifications sind Pflicht für iOS, kein Workaround.
- **App-Größe:** ~30-50 MB für Capacitor-Bundle. Reduzierbar auf ~15 MB durch Tree-Shaking + WebP statt PNG, aber nicht kritisch.

### 7.2 Store-Review

- **Apple lehnt häufig ab beim ersten Mal.** Meistens kosmetische Gründe (fehlende Privacy-URL, falsche Screenshots). Plane 1-2 Runden ein.
- **Google Play schickt jede App durch "Closed Testing"** Pflicht ab 2023. Du musst erst 14 Tage lang mit 20+ Testern testen, bevor du auf "Production" gehst. Du kannst die 20 Tester selbst sein (verschiedene Google-Accounts).
- **Datenschutz-Formulare sind nicht verhandelbar.** Falsche Angaben = Store-Ausschluss. Sei ehrlich über FCM/APNs-Tokens.
- **"Facial recognition" / "Biometric" triggert Extra-Reviews** in beiden Stores. Rechne 1-2 Tage extra.

### 7.3 Rechtlich

- **DSGVO:** Dein Server hostet in der EU? Dann OK. Dein Server ist in DE (Hetzner/Magichosting). Push über FCM bedeutet Datenübertragung in die USA. Brauchst du eine Datenschutz-Folgenabschätzung? Bei reinen "Wake-up-Signalen" (keine Inhalte): nein, weil keine personenbezogenen Daten an Google gehen, nur ein zufälliges Geräte-Token. Dokumentiere das in deiner Privacy-Policy.
- **Impressumspflicht (DE):** Wenn die App öffentlich im Store liegt, ja. Du brauchst ein Impressum. Im App-Store-Listing-Feld "Support-URL" oder in der App selbst (Menu → About → Impressum).
- **Crypto-Export (US):** Siehe oben. Bei Standard-Krypto kein Problem.
- **Hassrede, CSAM, etc.:** E2E-Messenger haben in der EU keine generelle Scan-Pflicht (Stand 2026). Du bist nicht haftbar für User-Inhalte, solange du nicht selbst hostest. Dokumentiere das in deiner ToS.

### 7.4 Datenschutz-Fall: Push-Notifications und "Zero Knowledge"

Das ist ein philosophisch-rechtliches Minenfeld. Stand 2026:

- **Apple/Google wollen Push-Compliance.** Apple akzeptiert Crypto-Messenger im Store (Signal, Threema, Wire sind alle dort).
- **Aber:** Du musst im Datenschutz-Formular **ehrlich** angeben, dass FCM/APNs genutzt werden.
- **"Zero Knowledge" bleibt erhalten**, weil der Push-Payload leer/verschlüsselt ist. Nur das Wake-up-Signal geht durch Google/Apple.
- **In deiner ToS/Privacy-Policy erklären:** "Push notifications are used solely to wake the app. The notification payload contains no message content. Device tokens are shared with Google (FCM) and Apple (APNs) to deliver the wake-up signal; this is required for push delivery and cannot be avoided."

---

## 8. Veröffentlichungs-Strategie (Soft-Launch)

**Tag 1:** App ist in beiden Stores. Du postest in:
- deinem Discord-Server
- Reddit: r/privacy, r/privacytoolsIO, r/de (für DE-Markt)
- Hacker News (Show HN)
- deiner Website (Download-Page hat jetzt Store-Links zusätzlich zur EXE)

**Tag 1-7:** Sammle Bug-Reports. iOS-Review-Fixes falls nötig.

**Tag 7+:** Öffentliches Marketing. Optional:
- ProductHunt-Launch (1 Tag, fokussiert, funktioniert für Privacy-Tools)
- Mastodon-Posts (Fedi-Community ist privacy-affin)
- Tutanota/ProtonMail-Blogs anschreiben für Review

---

## 9. Was du als Open-Source-Projekt zusätzlich tun kannst

- **F-Droid-Build** (Android, kostenlos): F-Droid hat einen "Reproducible-Build"-Prozess. Du pushst den Source, F-Droid baut und signiert. Taucht im F-Droid-Store auf. Privacy-Community-Liebling.
- **Reproducible Builds** für iOS: schwer, Apple-Zwang macht's fast unmöglich.
- **Direct-APK-Distribution** auf deiner Website: zusätzlich zum Play-Store. User können sich die `.apk` direkt laden. Sideloading auf Android: in Settings "Unbekannte Quellen" aktivieren, fertig.
- **Verifiable-Source-Binary-Match:** Du baust lokal, vergleichst SHA-256 mit dem was im Store liegt. Beweis dass die Store-Version = deine Source ist. Schwierig, weil Apple/Google strippen Debug-Info. Für Android via F-Droid machbar.

---

## 10. Entscheidungs-Checkliste bevor du startest

Bevor du Phase 0 beginnst, brauchst du Antworten auf:

- [ ] **Apple-Hardware:** Hast du einen Mac? Wenn nein: kaufst du einen, oder nutzt du GitHub Actions macOS-Runner? (Empfehlung: GitHub Actions, günstiger für den Einstieg)
- [ ] **iOS-Push:** Willst du APNs aktivieren? (Empfehlung: ja, sonst ist iOS-UX miserabel)
- [ ] **F-Droid:** Willst du auf F-Droid listen? (Empfehlung: ja, ~3h extra Arbeit, +Privacy-Cred)
- [ ] **Volltext-Suche in Chats:** v1 oder v2? (v2 empfohlen, kompliziert wegen E2E)
- [ ] **Voice-Calls:** Bestätigt v2.
- [ ] **Domain für Privacy-Policy:** Hast du eine separate URL dafür? (Empfehlung: `ansel-chat.xyz/privacy` und `/imprint`)
- [ ] **Impressum:** Hast du eines? (Pflicht in DE für öffentliche Angebote)
- [ ] **ToS:** Brauchst du? (Empfohlen, kurz, 1 Seite: "Was die App ist, was nicht, Haftungsausschluss")

---

## 11. Out-of-Scope (für später)

- **Voice-Calls (WebRTC + DTLS-SRTP):** 4-6 Wochen extra, TURN-Server, Signaling-Änderung am Relay
- **Video-Calls:** +2-3 Wochen
- **Story/Status (Signal-Stories):** +1 Woche
- **Sticker-Packs:** +1 Woche
- **Multi-Device-Sync (verschlüsselt, ohne Server):** +3 Wochen, komplexes Cryptography-Problem
- **Desktop-Voice-Calls:** würde Electron auf WebRTC umstellen, +1-2 Wochen
- **E2E-Backup zu Cloud (iCloud/Google-Drive encrypted):** +2 Wochen, eigenes Crypto-Design
- **iPad-spezifisches Layout (Split-View):** +1 Woche
- **Wear-OS / Apple-Watch-Companion:** je +2 Wochen, separater Store-Submit

---

## 12. Sofort-Maßnahmen (was du heute schon machen kannst)

1. **Apple-Developer-Account kaufen** (https://developer.apple.com/programs/enroll/): 99 USD, Freigabe dauert 24-48h. Nicht erst machen wenn du schon in Phase 4 bist, sonst wartest du.
2. **Google-Play-Console-Account** (https://play.google.com/console): 25 USD, sofort aktiv.
3. **Firebase-Projekt anlegen** (https://console.firebase.google.com): 0, sofort aktiv. FCM-Key generieren.
4. **Privacy-Policy schreiben** (1 Seite): was die App speichert (lokal, verschlüsselt), was sie nicht speichert (Server, Logs), Push-Hinweis, Impressum, Kontakt.
5. **App-Icon finalisieren:** das "a."-Mark aus `build/icon.png` hast du schon. Davon ableiten: Android-Adaptive-Icon (Vordergrund + Hintergrund getrennt), iOS-1024x1024 (ohne Alpha), Push-Notification-Icon (weiß auf transparent, Android).

**Sobald das steht, kann Phase 0 losgehen.**

---

## 13. Wenn du nur Android willst (Realitäts-Check)

Wenn du auf iOS komplett verzichtest:

| | Nur Android | Android + iOS |
|---|---|---|
| Total Aufwand | 4-5 Wochen Vollzeit | 6-8 Wochen Vollzeit |
| Kosten Jahr 1 | 23 EUR | 115 EUR (+Mac wenn gewünscht) |
| Kosten Jahr 2+ | 0 | 92 EUR |
| User-Reichweite DE/EU | ~70% | ~99% |
| Push-Setup | FCM (einfach) | FCM + APNs (komplexer) |
| Review | Google (1-3 Tage) | Apple + Google (parallel) |
| Mac-Hardware nötig | nein | empfohlen |

**Realistische Einschätzung:** Wenn du jüngere Zielgruppe hast (16-30), ist Android ~85% deines Marktes in DE. iOS wird wichtiger wenn du ältere Zielgruppe (30+, Geschäftskunden) erreichen willst. Für "privacy-fokussierte Tech-User" (dein Discord-Server?) ist es wahrscheinlich 50/50 Android/iOS.

**Mein Vorschlag:** Fang mit Android an, bring es in 4-5 Wochen in den Play Store. Sammle User-Feedback. Wenn die Android-Version stabil ist und du Bock hast, baue iOS. Das verteilt das Risiko: Wenn iOS-Review zur Hölle wird, hast du wenigstens Android am Start.

---

## 14. Was ich (Claude) für dich machen kann

- **Capacitor-Setup** in einem Branch, Build-Pipeline testen
- **Phase 1-2 Implementierung** (Renderer auf Mobile portieren, Native-Plugins einbinden)
- **Push-Backend** in `server/index.js` einbauen (FCM, optional APNs)
- **App-Icon-Varianten** generieren (alle Größen aus dem Master)
- **Store-Listings** schreiben (DE/EN)
- **Privacy-Policy + Impressum** draften
- **Build-Automatisierung** via GitHub Actions (iOS + Android, signiert, Artefakt-Upload)
- **TestFlight + Closed-Testing-Setup** mit deinen 20 Testern

Was ich nicht kann:
- **Apple-Account aktivieren** (brauchst du, 99 USD zahlen)
- **Google-Console aktivieren** (brauchst du, 25 USD zahlen)
- **App-Store-Review überstehen** (kannst nur du reviewen lassen, ich kann nicht einreichen)
- **Rechtliche ToS/Impressum finalisieren** (bin kein Anwalt, Draft ja, final nein)

---

**Wenn du grünes Licht gibst, fang ich mit Phase 0 an. Sage Bescheid welche Plattform-Reihenfolge du willst: nur Android, oder beides parallel, oder beides sequentiell (Android zuerst, iOS später).**
