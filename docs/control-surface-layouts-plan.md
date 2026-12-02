# Control Surface Layouts: Plan

**Status:** Proposal. Nothing here is implemented yet.
**Revision 2.** Your answers to revision 1's questions are folded in; they are listed
in §7. The main change: a layer can mix Logic tracks and console channels, strip by
strip.
**Branch it builds on:** `feat/control-surfaces`, the automapped default layout.

**Goal:** one clean surface, labelled for the job in hand. Each control does exactly
what the layout says, whether that is a console channel, a Logic track or an action.
Layouts are kept in a shared library. A profile picks the layouts for its show, and
they load by themselves whenever the surface is plugged in. Anything not assigned
keeps the default.

---

## 1. Where we start

The default layout already does:

- faders, mutes, solos and V-Pots follow the strips across the console;
- layer buttons pick inputs, aux mixes, FX, subgroups, FX returns or DCAs, and the
  bank buttons move through them;
- Logic gets select, rec, transport and any button the console doesn't use. The
  faders and master can go to either side, set per group in the MIDI panel and saved
  in the profile.

What's missing is choosing, control by control, what each one does, with the
console and Logic mixed on one surface.

## 2. The target: your example

One layer on an 8-fader surface:

| Strip | Drives | Label |
|---|---|---|
| 1–5 | Logic tracks: the stems | the Logic track names |
| 6 | Console channels 15/16 (the linked pair carrying Logic's feed into the board) | "From Logic" |
| 7 | Console Subgroup: guitars | "Guitars" |
| 8 | Console: the whole band (a DCA, a subgroup, or Main) | "Band" |

Each strip's fader, mute, solo, select and V-Pot follow its target. The scribble
strips, or the P1-M's screen, show the labels. Motors and LEDs follow whichever
side owns the strip.

## 3. What a layout holds

### 3.1 Layers made of strips

A layer is a named list of strips. Each strip has one **target**:

- **A console channel** (input, aux, FX, subgroup, FX return, DCA, Main). The
  strip drives its main level, mute, solo and pan.
- **A console send:** a channel's send into an aux or FX mix (`MixSelector` in the
  library). A whole layer of these is "sends on fader", for monitor mixing.
- **A Logic track** (see §4).
- **Nothing:** the strip stays dark.

A layer can still be one of the built-ins ("all inputs, banked"). Custom layers sit
alongside them, each picked by a layer button.

The layer's name goes on the two-letter display, or the P1-M's screen. Strip labels
default to the target's name (the console channel name, or the Logic track name)
and can be overridden.

### 3.2 Pinned controls

A pinned control is one control fixed to one target on every layer, such as the
master fader on Aux 1 or a knob on Ch 1 gain. Targets are the console actions MIDI
mappings already have (volume, mute, solo, pan, gain, mute group, channel switches),
with ranges, plus Logic targets.

### 3.3 Button actions

Any button can be set to:

- one of the targets above;
- **recall a scene**, guarded by press-and-hold (decided);
- **jump to a layer**;
- **pass to Logic**: a Logic function such as transport or markers, as now;
- **nothing**.

## 4. Logic tracks on a strip

This is the hard part, because Mackie Control addresses Logic by *position*. Logic
drives its 8 strips from a bank window it moves itself, and has no message meaning
"strip 3 is track 12". There are two ways to put a chosen Logic track on a strip.
The plan uses both.

**A. Logic's Mackie strips, remapped.** The bridge already looks to Logic like a
Mackie Control. It can look like a Mackie Control plus extenders, so Logic drives
16, 24, … strips. The bridge then puts any of those strips on any physical strip.
For "faders 1–5 = stems", the stems are Logic's first five tracks (or any five in a
row), and the bridge maps them to physical strips 1–5.

- Logic supplies the names, levels, mutes, solos and meters itself, so labels and
  motors come for free.
- The bridge keeps Logic's bank fixed for that layer.
- **Limit:** the tracks must sit inside Logic's bank window (8 per virtual unit, up
  to 32 with three extenders). It suits stems, which you would group together anyway.

**B. Learned Logic controls.** For a track or parameter outside the window, the
bridge sends plain MIDI (a CC per control) on a second virtual port, *StudioLive
Bridge Assign*. You learn it once in Logic's **Controller Assignments**. Logic sends
the value back, so motors still follow. The label is yours, because Logic doesn't
name these.

**Recommendation:** A first, since it gives names and feedback without any setup in
Logic. B covers what A can't reach.

## 5. Library and profiles

- **The library is shared** across profiles and stored with the app's settings. It
  holds layouts per **surface type** (decided: by type, not per physical unit), and
  starts with the built-in defaults (today's behaviour) for each supported surface.
  Layouts can be duplicated, renamed, exported and imported.
- **The profile holds this instance's settings:** which library layout each surface
  type uses, plus per-show overrides such as different labels or a different channel
  on strip 7. It also keeps the existing Automap and console/Logic settings.
- **Loading:** when a profile loads, its choices apply to attached surfaces; when a
  surface is plugged in, the active profile's layout for its type applies. Without a
  choice, the default layout applies.
- **Labels follow the layout:** P1-M grid buttons are rewritten on attach as now,
  X-Touch scribble strips show the strip labels, and the layer name goes on the
  display.

## 6. How you make one

- **Learn from the surface.** In Edit mode, right-click a fader, mute, solo or mute
  group, choose **Assign to surface control**, and touch the control. The bridge
  reports the control ("X-Touch: strip 3 fader"), not raw MIDI, so the assignment
  holds whatever the bank.
- **Layer editor** in the MIDI panel. Pick the strip count from the surface type,
  then set each strip's target from a list:
  - console channels and sends, by name;
  - Logic strips by position (A), with the current Logic track name shown;
  - learned Logic controls (B).

  Set labels, give the layer a name and a button, and drag strips to reorder them.
- **Library view:** choose layouts for this profile, duplicate, rename, export,
  import, reset to default.

## 7. Decisions (from revision 1's questions)

1. **Per surface type.** No per-unit layouts.
2. **A shared library with defaults.** The profile manages this instance's settings.
3. **Scene recall on a surface button: yes,** with press-and-hold.
4. **Sends.** You want to control, from the app, the levels of what Logic sends to the
   mixer: the sends on Logic's channels that feed the board. This needs one more
   word from you (§9, question 1).
5. **Logic tracks in custom layers: yes,** mixed with console strips (§2, §4).

## 8. Phases

Each phase is usable on its own and gets its own hardware pass, run on your go.

1. **Library, profiles and console layers.** Data model (library plus profile
   choices and overrides), layer editor, layer buttons, console channel and send
   targets, labels on the P1-M and X-Touch.
2. **Logic strips in layers (A).** Bridge presents a Mackie Control plus extenders to
   Logic and remaps its strips onto physical strips; Logic bank held per layer. Your
   example layout works end to end here.
3. **Pinned controls, button actions and Learn from the surface.** Scene recall
   with press-and-hold, layer jumps, learned Logic controls (B).
4. **Polish.** Duplicate-binding warnings, export/import, docs, help page, changelog.

## 9. Still open

1. **Logic sends (§7.4):** is this sends on Logic tracks (e.g. a stem's send to the
   bus feeding the board), controlled from the surface? Logic's Mackie Control has a
   Sends view the bridge could expose on a layer. Or do you mean setting those send
   levels in Logic's own UI, with the app not involved?
2. **"Band" on strip 8:** a DCA, a subgroup, or Main?
