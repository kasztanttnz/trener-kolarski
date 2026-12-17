#!/usr/bin/env bash
# Restart the background service (after changing the code on this Mac). Data is not touched.
launchctl kickstart -k "gui/$(id -u)/pl.trener.coach" && echo "Trener uruchomiony ponownie."
