<!-- # LUME -->

# <a href="//lume.io"><img src="./logo.svg" width="200" alt="LUME" title="LUME" /></a>

#### **A toolkit that simplifies the creation of rich and interactive 2D or 3D experiences.**

<h3>
  <a href="//lume.io">Home</a>&nbsp;&nbsp;·&nbsp;
  <a href="//docs.lume.io">Documentation</a>&nbsp;&nbsp;·&nbsp;
  <a href="//docs.lume.io/examples/hello-world/">Examples</a>&nbsp;&nbsp;·&nbsp;
  <a href="//lume.community">Forum</a>&nbsp;&nbsp;·&nbsp;
  <a href="//discord.gg/PgeyevP">Chat</a>&nbsp;&nbsp;·&nbsp;
  <a href="//github.com/lume/lume">Source</a>
</h3>

### `npm install lume`

## Features

LUME is composed of several packages that can be used individually, or
together as a whole:

### [`lume`](https://github.com/lume/lume/blob/6336e365f1c02af6316017bcd6d7f79bd2efe13b/README.md) - HTML elements for rich graphics

HTML elements for easily defining rich and interactive 2D or 3D applications
powered by CSS3D, WebGL, or a combination of both.

This package uses and re-exports features from the below packages.

### [`@lume/element`](https://github.com/lume/element) - System for defining HTML elements

This is a web component system that allows you to create new, fast, and
performant HTML elements in a simple way. It provides the foundation for
LUME's HTML elements, and a standard pattern for building new elements that
extend the features of LUME.

### [`element-behaviors`](https://github.com/lume/element-behaviors) - Mix functionalities onto HTML elements

This allows you to augment HTML elements with features called "behaviors"
that are similar to custom elements: each behavior is defined as a `class`
that has the same lifecycle methods as custom elements. The difference is
that an unlimited number of behaviors can be associated with an element.

### [`glas`](https://github.com/lume/glas) - WebGL engine written in AssemblyScript (WIP)

This is a WebGL engine with the consistent performance of WebAssembly, written
in [AssemblyScript](http://assemblyscript.org/) (a TypeScript-to-WebAssembly compiler).

## LUMECraft

LUMECraft is a collection of applications made with LUME, showing what LUME can do, and serving as forkable starting points for further customization.

### [`first-person-shooter`](https://github.com/LUMECraft/first-person-shooter) - First-person shooter game

A first-person shooter game foundation made with LUME, Solid.js, and Meteor.

## Getting involved

There are various ways to get involved!

- Visit the [documentation](https://docs.lume.io) and make something awesome!
- Submit fixes or new features to any packages or the website! See the
  [contributing](https://github.com/lume/lume/blob/6336e365f1c02af6316017bcd6d7f79bd2efe13b/CONTRIBUTING.md) guide.
- Discuss LUME, get help, or help others in the [forums](https://lume.community) or
  on our Discord [chat server](https://discord.gg/PgeyevP).

## Status

[![tests](https://github.com/lume/lume/actions/workflows/tests.yml/badge.svg)](https://github.com/lume/lume/actions/workflows/tests.yml)
