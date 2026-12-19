---
name: ola
description: Smooth changing numeric targets with Ola for pointer movement, gauges,
  and interactive graphics.
---

# ola

Keep one `Ola({ x: 0, y: 0 })` instance for the lifetime of the animation. Call `.set({ x, y })` when a target changes and read `.x` and `.y` inside your drawing loop. Retarget the same instance during motion. Cancel the drawing loop when the component unmounts.

Consult the [upstream overview](references/upstream.md) for usage and the [pinned source example or API](https://github.com/franciscop/ola/blob/b269059c570405421acfcc55c84b3347cbeb0674/ola.test.js) for exact signatures.
