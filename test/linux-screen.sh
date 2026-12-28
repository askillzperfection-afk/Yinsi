#!/bin/bash
# Gives a Linux computer without a screen one that nobody sees, with a small
# window manager: without one there is no screen to share. For GitHub's test
# computers (.github/workflows/tests.yml); it installs things, so not for yours.
set -e
sudo apt-get update -qq
sudo apt-get install -y -qq --no-install-recommends xvfb openbox lsof procps xdg-utils \
  libasound2t64 libgbm1 libgtk-3-0t64 libnotify4 libnss3 libsecret-1-0 libxss1 libxtst6

# Newer Ubuntus let Chromium build the closed-off space for its pages only
# through this helper, and only if it belongs to the system.
helper=node_modules/electron/dist/chrome-sandbox
sudo chown root:root "$helper"
sudo chmod 4755 "$helper"

ready=$(mktemp)
nohup Xvfb :77 -screen 0 2700x1000x24 -nolisten tcp -displayfd 3 3>"$ready" >/dev/null 2>&1 &
for _ in $(seq 100); do [ -s "$ready" ] && break; sleep 0.1; done
[ -s "$ready" ] # it says so once it is there; else it ends here
DISPLAY=:77 nohup openbox >/dev/null 2>&1 &
printf 'DISPLAY=:77\nXDG_SESSION_TYPE=x11\n' >> "$GITHUB_ENV" # for the steps that follow
