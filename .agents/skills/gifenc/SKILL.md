---
name: gifenc
description: Encode RGBA frames as indexed animated GIF files with gifenc.
---

# gifenc

Convert each RGBA buffer to a palette with `quantize` and an index buffer with `applyPalette`. Supply that palette when calling `writeFrame`, with dimensions and delay. Finish the encoder before reading the bytes. Reuse a palette for frames where consistent colors matter.

Consult the [upstream overview](references/upstream.md) for usage and the [pinned source example or API](https://github.com/mattdesl/gifenc/blob/27db5b982dba701ca440b55ea36fad3999040973/types.d.ts) for exact signatures.
