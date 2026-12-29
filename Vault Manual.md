---
type: doc
---

# Vault Manual

Obsidian configuration engineered to match `solarized-osaka.nvim` (vivid + `snacks.dashboard` + `lualine` + `tabline`), Ghostty (`Solarized Dark - Vivid`), and tmux.

## Aesthetic Architecture

- **Theme**: `.obsidian/themes/Solarized Osaka Vivid/theme.css`
  - Canvas (`base04`): `#001419`
  - Active Line / Statusline (`base03`): `#002c38`
  - Titlebar (`tmux`): `#061d26`
  - Panel / Code Surface (`AgyInputNormal`): `#001a21`
  - Hairline Borders (`base02`): `#063540`
  - Accents: cyan `#34c5b9`, yellow `#dba500`, orange `#fb724a`, blue `#5aaefa`, green `#a2bb00`, magenta `#fe67a8`, violet `#9498ea`, red `#ff6c6a`
  - Inline code: `#dba500` on `#2c3300` (matches `@markup.raw.markdown_inline`)
- **Modular Snippets** (toggle in *Settings -> Appearance -> CSS snippets*):
  - `01-nvim-cursorline-gutter`: `LineNr` (`#664c00`), `CursorLineNr` (`#fb724a`), active line highlight, `MatchParen`
  - `02-minimal-chrome`: hover-only inactive tab close icons, `1px` resize handles, subtle unfocused pane dim (`NormalNC`)
  - `03-dashboard`: two-pane `s h e w i s e r` / `w o r k s p a c e` layout for [[Home]]

## Editor & Vim Defaults

Configured in `.obsidian/app.json` and `.obsidian/appearance.json`:

- `vimMode: true` with Solarized Osaka block cursor override (replaces Obsidian's default green cursor)
- `showLineNumber: true`, `showIndentGuide: true`, `tabSize: 2`, `useTab: false`
- `foldHeading: true`, `foldIndent: true`, `readableLineLength: true`
- `showRibbon: false`, monospace-first typography (`PlemolJP Console NF`, `JetBrainsMono Nerd Font`, `SF Mono`, `Menlo`)

## Keymaps

| Action | Shortcut | Neovim Equivalent |
| --- | --- | --- |
| Quick switcher | `Cmd P` | `;f` / `<leader>f` |
| Command palette | `Cmd Shift P` | `:` |
| Global search | `Cmd Shift F` | `;r` |
| Toggle left sidebar | `Cmd E` | `Space e` |
| Toggle right sidebar | `Cmd Shift E` | — |
| Split vertical / horizontal | `Cmd \` / `Cmd Shift \` | `sv` / `ss` |
| Focus split pane | `Cmd Ctrl H/J/K/L` | `sh/sj/sk/sl` |
| Next / previous tab | `Cmd Shift ]` / `Cmd Shift [` | `<Tab>` / `<S-Tab>` |
| Toggle reading / edit | `Cmd Shift M` | — |
| Toggle fold | `Cmd Alt Z` | `za` |
| Today's daily note | `Cmd Shift D` | — |
| Insert template | `Cmd Alt T` | — |
| Graph view | `Cmd G` | — |
| Open Nexus AI sidebar | `Cmd Shift A` | `:Agy` |
| Ask AI about current note | `Cmd Alt A` | `<leader>ac` |
| Ask AI about selection | `Cmd Alt K` | `<C-k>` |
| Switch AI provider (`agy` / Ollama / API) | Command palette or bottom badge | — |

## Reversible Changes

- Theme and snippets live strictly inside `.obsidian/themes/Solarized Osaka Vivid/` and `.obsidian/snippets/`.
- Disable any snippet individually under *Settings -> Appearance*, or switch theme back to default without touching any notes.
- Community plugins (`shewiser-nexus` and `brocode-arena`) can be toggled independently in *Settings -> Community plugins*.
