# Rabbit Vinyl Cutter Web Driver

A browser-based, zero-install driver for the Rabbit vinyl cutter and other HPGL / G-code cutters and plotters. It talks to the machine over USB with the Web Serial API (Chrome or Edge on desktop).

## What it does

**Multi-colour vinyl**
- Every colour in an SVG becomes a **colour layer**. Layers can be renamed, re-ordered, skipped, recoloured, or merged (pick another layer's colour in the swatch, or use **Merge similar** for traced artwork with near-duplicate colours).
- **Colour by colour** cutting: the driver cuts one layer, then asks you to load the next colour's vinyl before it continues. **All in one go** sends everything as one job.
- **Registration marks** (same position on every layer) help you line the layers up, and a **weed border** goes around the whole design.
- Cut or export a single layer straight from its row.

**Export**
- `.plt` (HPGL), `.gcode` or `.svg`, either all layers in one file or one file per colour. Exports use the same settings as a real cut (mirror, rotation, order, marks).

**Trace & Fill** (from PlotterFill)
- **Trace image:** turn a PNG/JPG into cut outlines. "One colour" uses a brightness threshold. "Multi-colour" detects the colours automatically (or uses a set number) and makes one layer per colour. The background is left out automatically.
- **Contour fill:** fill images or selected shapes with concentric pen lines for pen plotters. It uses pen profiles (tip size and line spacing, built-in or saved), adds centre lines for parts thinner than the pen, and the fill preview shows the real ink width.
- Detail, smoothing, simplify, min length and despeckle controls, with a live preview.

**Import**
- SVG: fill and stroke colours from attributes, inline styles, `<style>` CSS classes (Illustrator, Inkscape, Figma), gradients, `<use>`/`<symbol>`, nested transforms, real units (mm, cm, in, pt, px), and compact path data. Hidden and unpainted shapes are skipped. Text that isn't converted to outlines is reported.
- G-code (including arcs, inches, Z pen moves) and HPGL/PLT (pen numbers become colours).

**Cutting**
- **Smart order**: cuts the insides of letters and shapes before their outlines (so the vinyl doesn't shift), and keeps blade travel short.
- Optional **overcut** to close shapes cleanly, **mirror** for heat-transfer vinyl, and HPGL speed/force (`VS`/`FS`).
- **Pause / Resume** continues from where it stopped. Data is only ever split between whole commands, and the blade is lifted while paused.
- Optional "wait for ok" streaming for GRBL-style G-code machines, and a safety throttle for cutters that overflow their buffers.

**Editor**
- Move, corner-drag to scale, set exact size and position, rotate, flip, centre, fit to material, duplicate, group, ungroup into shapes, split by colour, and undo/redo.
- The fill preview shows the finished vinyl, and the travel preview shows the cut order. An orange target marks the machine's 0,0.
- Settings are remembered between visits.

## Keyboard shortcuts

| Keys | Action |
|---|---|
| Drag / Shift+click | move / add to selection |
| Space+drag, middle or right drag | pan |
| Wheel, `F` | zoom, fit view |
| Arrows (Shift = 10 mm, Alt = 0.1 mm) | nudge |
| Ctrl+D / Ctrl+G / Ctrl+Shift+G | duplicate / group / ungroup |
| Ctrl+Z / Ctrl+Shift+Z | undo / redo |
| Delete | delete selection |

## Notes

- **SVG size:** unitless SVG sizes are read as millimetres (1 unit = 1 mm), the same as the old driver. If your files come out the wrong size, switch to 96 DPI (Inkscape, Figma, web) or 72 DPI (Illustrator) under **Machine → SVG import**. SVGs with real units like `mm` or `in` are always sized correctly.
- **Orientation:** with "Rotate output 90°" on (the default), a design at the same position gets exactly the same HPGL coordinates as it did in the previous version of this driver.
- Pressing **Stop** lifts the blade and sends the machine home, but the cutter will still finish whatever is already in its own buffer.

## Running locally

```bash
npm start        # serves the folder with `npx serve .`
```

Or double-click `start.bat` on Windows, then open the printed URL (usually http://localhost:3000). Web Serial needs `localhost` or HTTPS.

## Deploying (Vercel)

It's a static site: import the repo into Vercel with Framework Preset **Other**, and leave Build Command and Output Directory blank. Vercel serves it over HTTPS, which Web Serial requires.

## Files

- `index.html`, `style.css`, `main.js`: UI
- `core.js`: design model, colour layers, cut ordering, HPGL / G-code / SVG output, G-code and HPGL import
- `serial.js`: Web Serial connection and job streaming (pause/resume/stop)
- `svg-worker.js`: SVG parsing in a Web Worker
- `trace-ui.js`, `trace-worker.js`: Trace & Fill dialog, and the tracing/fill engine (distance field, contours, centre lines)
- `svg-to-gcode.js`, `hpgl-converter.js`: older converters, no longer used by the app
