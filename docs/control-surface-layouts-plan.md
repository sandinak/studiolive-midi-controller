# Control Surface Layouts: Plan

**Status:** Proposal. Nothing here is implemented yet.
**Branch it builds on:** `feat/control-surfaces`, the automapped default layout.

**Goal:** you can assign any control on a Mackie surface to something specific, the
assignments save as a layout in your profile, and the layout loads by itself whenever
that surface is plugged in. Anything you have not assigned keeps the default.

---

## 1. Where we start

The default layout already does:

- faders, mutes, solos and V-Pots follow the strips across the console;
- layer buttons pick inputs, aux mixes, FX, subgroups, FX returns or DCAs, and the
  bank buttons move through them;
- Logic gets select, rec, transport and any button the console doesn't use. The
  faders and master can go to either side, set per group in the MIDI panel and saved
  in the profile.

What is missing is the per-control level: "this fader is always aux 3", "this button
recalls scene 2", "these eight strips are my vocal mix".

## 2. What a layout holds

A layout is per **surface type** (P1-M, X-Touch, FaderPort 2...) and lives in the
profile next to the existing MIDI mappings. It has three parts.

### 2.1 Custom layers

A custom layer is a named, ordered list of channels of any type, picked by a button
or added after the built-in layers. Examples:

- "Band": Vox 1, Vox 2, Guitar, Bass, Keys, DCA Drums, FX Verb, Main;
- "Monitors": Aux 1 to 6.

Two variants matter for live use.

- **Mix layer:** the faders are the channels' main levels. This is like the built-in
  layers, but with your choice of channels and order.
- **Sends on fader:** pick an aux or FX mix, and the faders become each channel's
  *send* into it. This lets the surface run a monitor mix. The library supports it:
  a channel address can name a mix (`MixSelector`).

The layer's name goes on the two-letter display, or the P1-M's screen. Its channel
names and colours go on the scribble strips, as now.

### 2.2 Pinned controls

A pinned control is one specific control fixed to one target, whatever layer or bank
the rest of the surface is on. Examples:

- the master fader always runs Aux 1 (the drummer's mix) instead of Main;
- strip 8's fader always runs DCA 1;
- a knob always runs Ch 1 gain.

Targets are the same actions MIDI mappings already have: volume, mute, solo, pan,
gain, mute group, and the channel switches (phantom, polarity, gate, comp, EQ...).
Range limits work as they do in mappings, e.g. gain held to 20–45 dB.

Motors, LEDs and rings on a pinned control follow its target, so a pinned fader
moves when someone changes Aux 1 at the console.

### 2.3 Button actions

Any button can be set to:

- one of the 2.2 targets (toggle mute group 2, phantom on Ch 3...);
- **recall a scene**: the library has `recallProjectScene`. Recalling a scene by
  accident is costly, so this needs a guard, such as a press-and-hold or a confirm
  in the app;
- **jump to a layer**, built-in or custom;
- **send to Logic**, or **do nothing**: per-control ownership that refines the group
  table.

## 3. How you make one: Learn from the surface

This reuses the app's MIDI Learn rather than adding a new editor.

1. In **Edit** mode, right-click a fader, mute, solo or a mute group, as you do today.
   The menu gets **Assign to surface control**.
2. Touch or press the control on the surface. The bridge reports *which control* it is
   ("X-Touch: strip 3 fader", "P1-M: grid page 2, button 5"), not raw MIDI. The
   binding therefore keeps working whatever bank you are on.
3. The assignment appears in a new **Surface layout** list in the MIDI panel. There
   you can rename it, change it, or set its range, the same way as in the mapping
   editor.

Custom layers get a small editor in the same panel: pick channels from a list, drag
to order, choose *Mix* or *Sends to…*, and give the layer a name and a button.

Learn has to come from the surface bridge, not the ordinary MIDI listener, because
automapped surfaces are owned by the bridge. The bridge raises "control touched"
events while Learn is active, and swallows them so they don't also move the mix.

## 4. Saving and loading

- **Stored in the profile:** `surfaceLayouts: { [surfaceType]: Layout }`, beside
  `mappings`, `controlSurfaces` and `surfaceAssignment`. It saves with the profile and
  is part of profile export, import and backup.
- **Loaded automatically:** when a profile loads, its layouts are applied to any
  surfaces already attached; when a surface is plugged in, the active profile's layout
  for its type is applied. No layout means the default.
- **Labels follow the layout:**
  - the P1-M's grid buttons are relabelled with your names, through the same write the
    bridge already does on attach;
  - the X-Touch scribble strips show pinned targets' names;
  - layer names go on the 7-segment display.
- **Reset to default** per surface type, in the panel.

## 5. Phases

Each phase is usable on its own and gets its own hardware pass, run on your go.

1. **Custom layers (mix and sends on fader).** This is the biggest win for live use,
   and the work is mostly in the controller.
   - Data model and profile save/load.
   - Layer editor in the MIDI panel.
   - Layer buttons per surface.
   - Monitor mixing from the surface.
2. **Pinned controls and Learn from the surface.**
   - The bridge's Learn events.
   - Context-menu entry and the Surface layout list.
   - Feedback for pinned targets (motors, LEDs, rings).
3. **Button actions.** Scene recall with its guard, layer jumps, per-control Logic or
   nothing, and P1-M labels from the layout.
4. **Polish.**
   - Warnings when a control is bound twice.
   - A per-unit override for two surfaces of the same type.
   - Docs, help page, changelog.

## 6. Questions for you

1. **Per surface type, or per physical unit?** Per type is simpler and covers one
   X-Touch. Two identical X-Touches would need per-unit, which is the phase 4
   override.
2. **Layouts per profile, or a shared library** that several profiles can use?
   Per-profile follows the app's current model, where a profile is a show or venue.
3. **Scene recall:** do you want it on a surface button, and is press-and-hold the
   right guard?
4. **Sends on fader in phase 1:** is monitor mixing from the surface the priority?
   This plan assumes yes.
5. **Logic in custom layers:** should a custom layer be able to hold Logic tracks,
   i.e. strips handed to Logic inside your layer? This plan assumes no. Logic keeps
   its own banking when it owns the strips.
