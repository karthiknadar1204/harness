---
name: shifty
description: Tween plain JavaScript values with Shifty for custom renderers and sequenced
  animation.
---

# shifty

Supply the starting and ending state and a render callback to `tween()`. Put drawing logic in the callback. Use a `Tweenable` instance when the caller must pause or stop playback. Keep a handle to it so a removed element cannot keep receiving render updates.

Consult the [upstream overview](references/upstream.md) for usage and the [pinned source example or API](https://github.com/jeremyckahn/shifty/blob/cfef1157a8f9278e7ca4d4e5723c53faad8ed31e/src/index.ts) for exact signatures.
