#!/bin/bash
# Video Grabber — rimuove il Native Messaging Host (non tocca ffmpeg/yt-dlp né i video scaricati)
set -uo pipefail
HOST_NAME="com.alessio.videograbber"
AS="$HOME/Library/Application Support"

find "$AS" -maxdepth 4 -path "*NativeMessagingHosts/$HOST_NAME.json" -print -delete 2>/dev/null
rm -rf "$HOME/.local/share/videograbber" && echo "Rimosso $HOME/.local/share/videograbber"
echo "Ora rimuovi l'estensione da chrome://extensions."
echo "Se vuoi togliere anche gli strumenti: brew uninstall yt-dlp ffmpeg"
