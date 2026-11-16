# GlobalStack brand kit

Everything a developer or designer needs to apply the GlobalStack identity. All SVGs have text converted to outlines, so nothing in this kit depends on fonts being installed.

## The identity in one paragraph

The mark is a globe whose left half is solid (reality) and whose right half is rendered in pixels that fade toward the edge (the emulation, still being drawn). The wordmark is `globalstack`, lowercase, in JetBrains Mono SemiBold, with the tagline `// emulate reality. breathe easy.` beneath it in JetBrains Mono Medium. Tone: developer-native, calm, precise.

## Colours

| Role | Dark mode | Light mode |
|---|---|---|
| Background | `#0B1118` | `#F4F6F8` |
| Primary (mark + wordmark) | `#E8EDF2` | `#0B1118` |
| Accent (pixels) | `#35E0C2` | `#14B899` |
| Muted (tagline, captions) | `#8A98A8` | `#5B6B7D` |

The accent is deliberately deeper in light mode. Do not use `#35E0C2` on white: it loses contrast.

## Typography

- Wordmark: JetBrains Mono SemiBold (600), lowercase, letter-spacing −0.035em
- Tagline / UI accents: JetBrains Mono Medium (500), letter-spacing +0.01em
- Fonts are in `fonts/`, licensed under the SIL Open Font License (see `fonts/OFL-JetBrainsMono.txt`). Free to use commercially and to self-host.

## What's in the kit

```
svg/
  mark-for-dark-bg.svg            light mark + teal pixels, transparent (use on dark surfaces)
  mark-for-light-bg.svg           dark mark + deep-teal pixels, transparent (use on light surfaces)
  mark-mono-black.svg             one-colour versions for print, embroidery, watermarks
  mark-mono-white.svg
  lockup-horizontal-for-dark-bg.svg / -for-light-bg.svg     mark + wordmark + tagline, side by side
  lockup-stacked-for-dark-bg.svg / -for-light-bg.svg        mark above wordmark, for square spaces
  wordmark-for-dark-bg.svg / -for-light-bg.svg              wordmark + tagline only
png/
  mark-*-256/512/1024.png         transparent PNGs of the mark
  lockup-*@2x.png                 lockups on their background colour, retina size
  lockup-*-transparent@2x.png     lockups with no background
  wordmark-*@2x.png
app-icon/
  app-icon-dark-1024-square.png   submit this to app stores (they apply their own corner mask)
  app-icon-dark-1024-rounded.png  pre-rounded version for marketing mockups
  app-icon-light-*                light-tile alternative
favicon/
  favicon.svg                     modern browsers; coarse pixels, no fade (crisper when tiny)
  favicon.ico                     16/32/48/64 in one file for legacy browsers
  favicon-16/32/48/64.png
  apple-touch-icon-180.png
social/
  og-image-dark-1200x630.png      default Open Graph / Twitter card image
  og-image-light-1200x630.png
fonts/                            JetBrains Mono TTFs + licence
```

## Rules of use

1. **Match the mark to the surface.** Use `*-for-dark-bg` on dark backgrounds and `*-for-light-bg` on light ones. Never the other way round.
2. **Clear space.** Keep a margin of at least the mark's width ÷ 4 on all sides of any lockup. Nothing else inside that margin.
3. **Minimum sizes.** Mark: 24 px. Horizontal lockup: 160 px wide. Below 24 px, use the favicon artwork (the simplified two-tone globe) instead of the full mark.
4. **Don't** stretch, rotate, recolour, add drop shadows or glows, outline the mark, or place it on busy photography without a solid panel behind it.
5. **Don't** rebuild the wordmark in a different typeface, change its case, or separate the tagline from its `//` prefix. The tagline is optional; the wordmark is not.
6. **Pixel fade is part of the mark.** The four pixel columns fade from 100% to 32% opacity. Keep that gradient; a flat pixel half is the favicon-only variant.

## Web implementation notes

- Prefer the SVGs. Inline them when you need the colours to follow a theme; the mark's primary shape can take `fill="currentColor"` and the pixels keep their explicit accent per mode.
- Switch marks with `@media (prefers-color-scheme: dark)` or your app's theme class.
- Favicon HTML:
  ```html
  <link rel="icon" href="/favicon.ico" sizes="any">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="apple-touch-icon" href="/apple-touch-icon-180.png">
  ```
- Self-host the fonts from `fonts/` or load `JetBrains Mono` from Google Fonts (weights 500, 600).

## Source

Ask the maintainers for the editable logo source if you need to revise the lockups.
