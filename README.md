# Fader Bridge 1.3.0

Mix LUNA from your Softube Console 1 Fader Mk III. Fader Bridge inserts Console 1 on your tracks automatically, puts Main Out on fader 10, flips the phase in LUNA and gives you start, stop and jog on the Fader.

By Jaro Plichta, Plichta Audio. Support: support@plichtaaudio.com

Unofficial: not made or endorsed by Softube or Universal Audio.

![Fader Bridge window](screenshot.png)

## What it needs

- LUNA 3.1.2 or later
- Softube Console 1 Fader Mk III with Console 1 System installed and activated
- Softube On-Screen Display running

## Install

1. Download `Fader-Bridge.lunaaddon` from the latest release, double-click it and confirm in LUNA.
2. In LUNA > Settings > Controllers, turn the Fader off.
3. Open **Add Ons > Fader Bridge** and leave its window open, also when you quit LUNA. LUNA then opens
   it again by itself the next time, for every session. If you close the window, Fader Bridge works
   until you quit, but does not start the next time until you open it. To get it out of the way, use
   **Hide Floating Windows** in LUNA.

## Updating

After installing a new version, quit LUNA completely (Cmd + Q) once and open it again. LUNA can keep
the old version running until then. If you used the transport on Main with 1.1.3 or earlier, check
Main's pan: those versions could leave it to one side.

## Console 1 mode (10 faders, names, colors, meters)

Set the Fader to Console 1 (Shift + Settings). Softube's plug-in must be on every track the Fader
controls. Fader Bridge puts it there.

- **Insert Console 1 on all tracks** adds the VST3 after the last insert, skips tracks that have it,
  and is one undo step.
- **Automatically** does the same for new tracks, or also whenever a session opens.
- **Main Out > on the last fader of page 1** moves Main in LUNA's track order so that it lands on
  fader 10 and stays there when tracks are hidden, shown, added or deleted. Turn on Softube's Compact
  Mode for this (Shift + Display Mode). With fewer than nine other channels, silent buses named EMPTY
  hold the free places; they are hidden in LUNA and deleted when no longer needed.
- **Main Out > on the last fader of every page** also adds a silent bus (MAIN p2, MAIN p3, ...) for
  each further page, tied to Main's level, with the transport on it too. It has no
  meter. Choosing another option deletes the buses.
- **Shift + Solo flips the phase in LUNA** instead of in the plug-in.
- **Transport from the Fader > on Main Out**: press Select on Main. The buttons above the red knob
  are now the transport.
  - Mute (Cancel): start, and again to stop. Leave about a second between presses.
    On Main, playback starts about half a second after the press: Console 1 repeats the mute then,
    and this keeps it out of the sound. On the MAIN p2, p3 ... and TRANSPORT buses it starts at once.
    After a stop Main stays muted for about a second and a half, so that the end is clean. Press
    again in that time and it starts at once.
  - Knob: move the playhead. Hold it at its end to keep going; let go to stop.
  - Two short taps on the knob, without turning it, switch it between moving the playhead and going
    from marker to marker. One turn then goes to the next marker, or back to the previous one.
    **Knob** in the window turns the taps off and keeps it on one of the two.
  - Main's own mute and pan are not available while this is on. Its pan always
    returns to the middle.

## Hidden tracks

**Hiding a track in LUNA also mutes it.** It leaves the Fader, in both modes. This applies to tracks
that are already hidden when Fader Bridge starts, too, and there is no setting for it. In Console 1 mode the plug-in
also comes off the track, because the Fader shows every track that has it. Show the track again and
the plug-in returns with its settings; the track is unmuted if it was not muted before you hid it.
To close the gap a hidden track leaves on the Fader, turn on Softube's Compact Mode (Shift + Display
Mode). The settings are kept in the project. Automation of Console 1's own parameters is not. Hidden buses
leave the Fader but are not muted. Fader Bridge has to be running for this.

## Generic MCU mode (8 faders, no plug-in)

Set the Fader to Generic MCU. Volume, pan, sends 1-5, solo, mute, select, names, values and meters
work without any plug-in. The mode has no track colors and leaves faders 9 and 10 unused; both are
limits of the mode itself. Up to four units are supported.

## Not possible

- Transport on the right-hand buttons with any track selected: in Console 1 mode the Fader sends
  nothing that tells those buttons from the ones above the faders.
- Solo (OK) as start: Console 1 passes no solo on for Main.

## Tested

One Console 1 Fader Mk III on macOS. Several units, and sends in Generic MCU mode, are tested in
simulation only.

## License

MIT, see LICENSE. Copyright (c) 2026 Jaro Plichta, Plichta Audio.

`vendor/luna.global.js` is Universal Audio's LUNA Builder SDK, under Apache 2.0 (see vendor/LICENSE and vendor/NOTICE).
