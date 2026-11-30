# Site icons

All browser and app icons are derived from the profile avatar,
`public/images/avatar.webp` (512x512, opaque cream background).

- `public/favicon*`, `apple-*`, `android-*`, `ms-*`, and `web-app-manifest-*`:
  size-specific exports. Maskable `web-app-manifest-*` icons have extra
  safe-area padding filled with the avatar's background colour.
- `public/images/logo.png` and `logo-thin.webp`: 512px copies kept for legacy URLs.

After replacing the avatar, regenerate exports from the repository root with:

```sh
node scripts/branding/generate.mjs
node scripts/branding/verify-ico.mjs
```

If the new avatar has a different background colour, update `background` in
`generate.mjs` so the maskable padding matches.

The ICO verifier checks directory field bytes, payload bounds, and decoding of all
three PNG images. Each directory entry starts with four one-byte fields, followed
by the two-byte planes field at offset `+4` and the two-byte bit-count field at
`+6`. The image length starts at `+8`; writing the bit count at `+7` would corrupt
that length. See Microsoft's [ICO format description](https://devblogs.microsoft.com/oldnewthing/20101018-00/?p=12513).
