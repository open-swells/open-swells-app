# Logos

![Style sheet](sheets/style-sheet.png)

## Black and white

Each file comes in two versions: `-black` for light backgrounds and `-white`
for dark ones. The white version is a full inversion, so the land stays solid.
Backgrounds are transparent and the lettering is outlined, so no fonts are
needed.

| File | Use |
| --- | --- |
| `openswells-{black,white}.svg` | Square and wordmark |
| `openswells-research-{black,white}.svg` | OpenSwells Research |
| `openswells-mark-{black,white}.svg` | Square alone, 48px and up |
| `openswells-mark-small-{black,white}.svg` | Pixel version, 32px and under. Sharpest at 32px and its multiples |

The full-color square is `openswells-mark-color.svg`, the site's icon before
the black and white set.

These are reference files. The app does not embed or serve them; the logos the
site uses are in `app/web/static/`.

`readme/` has the logo with a small clear margin, for the repository README, so
viewers that round image corners do not clip the square.

`png/` has the same logos as transparent PNGs, 1024px tall (32px for the pixel
version).

## Patterns

`patterns/` has a black tile of each pattern, listed from storm to shore:
`pinprick`, `reversed-dots`, `diagonal`, `halftone`, `swell-lines`, `stipple`,
`hatch`, `fine-stipple`, and `solid`, which is only for land. They are swatches
and do not repeat seamlessly.

## Fonts

| Font | Use |
| --- | --- |
| Familjen Grotesk Bold | Wordmark |
| Newsreader Regular | The word "Research" |
| Inter | Headlines and interface |
| JetBrains Mono | Data and labels |

The color palette is on the style sheet. The site's own values live in
[`theme.css`](../app/web/static/theme.css).

## Sizes

| On white | On black |
| --- | --- |
| ![Sizes on white](sheets/small-sizes-on-white.png) | ![Sizes on black](sheets/small-sizes-on-black.png) |

The name and logos are covered by the [trademark policy](../TRADEMARKS.md),
not the code license.
