# Elgato Marketplace Listing: Orbtile (Stream Deck Plugin)

## Official Elgato Requirements Referenced

- Submitting products & asset dimensions: https://docs.elgato.com/maker-console/submitting-products
- Product naming, description, and media guidelines: https://docs.elgato.com/guidelines/products
- Branding guidelines: https://docs.elgato.com/guidelines/branding
- Stream Deck plugin guidelines: https://docs.elgato.com/guidelines/stream-deck/plugins
- Stream Deck SDK plugin style guide: https://docs.elgato.com/streamdeck/sdk/style-guide/plugin-guidelines
- Stream Deck SDK manifest reference: https://docs.elgato.com/streamdeck/sdk/references/manifest
- Packaging, DRM signing, and distribution: https://docs.elgato.com/streamdeck/sdk/introduction/distribution
- CLI validation & packaging reference: https://docs.elgato.com/streamdeck/cli/commands/validate and https://docs.elgato.com/streamdeck/cli/commands/pack

---

## Maker Console Metadata

- **Product Type:** Stream Deck -> Plugins
- **Primary Category:** Development
- **Suggested Tags / Keywords:** `AI`, `coding`, `developer`, `Claude Code`, `Codex`, `productivity`, `sessions`, `approvals`, `terminal`
- **Product Name:** `Orbtile`
  - *Alternative if Elgato asks for a descriptive subtitle:* `Orbtile for AI Agents`
- **Plugin UUID (manifest):** `com.orbtile.streamdeck`
- **Initial Version:** `1.0.0.0`
- **Price:** Free
- **Website URL:** `https://orbtile.com`
- **Support URL:** `https://orbtile.com/guide`
- **Supported Platforms:** Mac and Windows

---

## Marketplace Description

Orbtile turns your Elgato Stream Deck into a live status pad for AI coding agents. Watch Claude Code, Codex, ZCode, Kimi Code and Antigravity desktop app sessions on your keys, next to your usual Stream Deck actions. It needs the Orbtile app on your Mac or Windows PC.

Features:
- Live session keys: each key shows one session and its state, such as Thinking, Tool, Writing, Question, Waiting or Done.
- Tap or hold: tap a key to open its window, or hold it for focus view, then hold Allow to approve or tap Deny. Approving needs six or more Orbtile keys and an agent that supports it.
- Your layout or ours: mix Orbtile keys with your own actions, or load the Orbtile profile for Stream Deck (15 keys), Stream Deck Mini, Stream Deck XL, Stream Deck +, Stream Deck Neo or Stream Deck + XL. It uses the keys, not dials or touch strips.

Actions:
- Session Slot: one live session, assigned automatically or pinned.
- Orbtile Hub & Pager: counts waiting agents and pages through your sessions.
- Switch to Orbtile Pad: loads the Orbtile profile.

Requirements:
- Stream Deck app 7.1 or later.
- Orbtile 1.3.0 or later on the Mac, or 1.4.3 or later on Windows.
- In Orbtile, open Settings > Keypad and set Stream Deck mode to Stream Deck.
- The plugin is free. Orbtile has a 10-day free trial; after that it needs a licence or an Orbtile Away subscription.

AI coding tools helped write this plugin, its description and its images. The Orbtile team designed and directed it.

---

## Release Notes (Version 1.0.0.0)

Initial release of the Orbtile plugin for Elgato Stream Deck:
- Live session keys for Claude Code, Codex, ZCode, Kimi Code, the Antigravity desktop app and agents connected through Orbtile's adapter API.
- Focus view: approve, deny or answer from the keys on layouts with at least six Orbtile keys, with agents that support it.
- Three actions, and Orbtile profiles for six Stream Deck models.

---

## Marketplace Listing Visual Assets

All images below are prepared to Elgato Maker Console's documented pixel dimensions (PNG, static):

| Asset | File Path | Required Size | Notes |
| --- | --- | --- | --- |
| App Icon | `marketplace/app-icon-288x288.png` | `288 x 288 px` PNG | Official Orbtile brand mark on dark background |
| Thumbnail | `marketplace/thumbnail-1920x960.png` | `1920 x 960 px` PNG | Hero banner with rendered 15-key Stream Deck pad |
| Gallery 1 | `marketplace/gallery-1-live-grid-1920x960.png` | `1920 x 960 px` PNG | 15-key live session grid with waiting, running, and hub tiles |
| Gallery 2 | `marketplace/gallery-2-focus-approve-1920x960.png` | `1920 x 960 px` PNG | Focus view with pending permission summary, hold Allow, and tap Deny |
| Gallery 3 | `marketplace/gallery-3-profiles-modes-1920x960.png` | `1920 x 960 px` PNG | Mixed-key mode and bundled profiles for six Stream Deck models |

In-bundle plugin icons (`com.orbtile.streamdeck.sdPlugin/imgs/`):
- Plugin icon: `256x256` & `512x512` PNG (`imgs/plugin/marketplace.png`, `marketplace@2x.png`)
- Category icon: `28x28` white `#FFFFFF` SVG (`imgs/plugin/category-icon.svg`)
- Action list icons: `20x20` white `#FFFFFF` SVG (`imgs/actions/{session,hub,pad}-icon.svg`)
- Default key icons: `72x72` & `144x144` PNG (`imgs/actions/{session,hub,pad}-key{,@2x}.png`)
