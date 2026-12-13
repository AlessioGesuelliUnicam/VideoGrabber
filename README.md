# Video Grabber

Estensione Chrome personale per scaricare i video delle pagine, con un host locale su macOS che usa **ffmpeg** e **yt-dlp**.

## Installazione (una volta sola)

1. Sposta la cartella `VideoGrabber` in un posto definitivo, ad esempio `~/Applications/VideoGrabber`.
   Chrome carica l'estensione da lì, quindi poi non va più spostata.
2. Apri il Terminale nella cartella ed esegui:
   ```bash
   bash install.sh
   ```
   Lo script installa ffmpeg e yt-dlp con Homebrew se mancano, copia l'host in `~/.local/share/videograbber`, lo registra in Chrome (e negli altri browser Chromium che trova) e lo prova.
3. In Chrome apri `chrome://extensions`, attiva **Modalità sviluppatore** e scegli **Carica estensione non pacchettizzata**. Seleziona la cartella `VideoGrabber/extension`.
4. Fissa l'icona nella barra degli strumenti.

Nel popup, il pallino verde **host ok** conferma che tutto è collegato.

## Uso

- **Video in questa pagina**: avvia il video, poi apri il popup. Il numero sull'icona indica quanti video sono stati rilevati.
  - `MP4/WEBM`: file diretto
  - `HLS`: streaming .m3u8, con scelta della qualità (l'audio separato viene unito in automatico)
    Scaricato con più connessioni in parallelo (yt-dlp) e unito con ffmpeg. Se non funziona, riprova da solo con il metodo classico di ffmpeg.
    Con **Automatico** (impostazione predefinita) parte da 16 connessioni e le dimezza quando il server inizia a rifiutare (HTTP 429/403). Per ogni sito ricorda il valore che ha funzionato e la volta successiva riparte dal doppio, così torna a salire se il server lo permette.
  - `DASH`: .mpd, scaricato alla qualità migliore
  - `LIVE`: diretta, registra finché non premi **Annulla** e il file viene salvato
  - `DRM`: protetto, non scaricabile
- **Tutta la pagina con yt-dlp**: per YouTube e per i siti in cui il video non compare nell'elenco.
- **Audio**: estrae solo l'audio (m4a; se il codec non lo consente, mp3).

I file vanno in `~/Downloads`, oppure nella cartella impostata in *Impostazioni*.

## Come funziona

```
popup ──► service worker (background.js)
              │  rileva i media con webRequest
              │  analizza le playlist m3u8/mpd
              ▼
        chrome.runtime.connectNative("com.alessio.videograbber")
              │  JSON su stdin/stdout
              ▼
        videograbber_host.py ──► ffmpeg (HLS/DASH/mp4, stream copy)
                              └─► yt-dlp (pagine intere)
```

Al download, l'estensione passa all'host anche `Referer`, `User-Agent` e i cookie del sito, così funzionano anche i video che li richiedono.

## Stop del Mac

Durante ogni download l'host avvia `caffeinate`, così il Mac non va in stop finché il download non finisce. Lo schermo invece può spegnersi e la sessione bloccarsi.
- Collegato all'alimentatore: il download continua anche con il coperchio chiuso, purché ci sia un monitor esterno. Senza monitor esterno, chiudere il coperchio manda comunque il Mac in stop.
- A batteria: il Mac resta sveglio per inattività, ma se chiudi il coperchio va in stop.

Chrome deve restare aperto, perché l'host è un suo processo figlio. Puoi chiudere tutte le finestre, ma non uscire con ⌘Q.

## Manutenzione

- **Aggiornare yt-dlp** (da fare se YouTube smette di funzionare): `brew upgrade yt-dlp`
- **Log dell'host**: `~/Library/Logs/VideoGrabber/host.log`
- **Dopo aver modificato il codice**:
  - estensione: pulsante ↻ su `chrome://extensions`
  - host: rilancia `bash install.sh`
- **Disinstallare**: `bash uninstall.sh`

## Problemi comuni

| Sintomo | Causa / soluzione |
|---|---|
| "host non attivo" | `install.sh` non eseguito, oppure l'ID dell'estensione su `chrome://extensions` è diverso da `iehdlajlnmbecoocpoidjghbdmdngmbc` |
| Nessun video rilevato | Avvia la riproduzione e riapri il popup. Alcuni siti caricano il video solo dopo il play |
| Errore 403 | Il sito usa link a scadenza: ricarica la pagina, avvia il video e riprova subito |
| YouTube "Sign in to confirm" | Attiva *usa i cookie di Chrome* nelle impostazioni |
| Il file .mkv non si apre con QuickTime | Il codec non è compatibile con mp4: usa IINA o VLC |
