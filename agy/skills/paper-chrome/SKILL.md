---
name: paper-chrome
description: >-
  Use this skill whenever working with the Paper design MCP (`paper`) or
  combining Paper with Chrome DevTools (`chrome-devtools`) to read, build, edit,
  or export Paper designs, extract tokens/fonts/assets from live websites, or
  assemble brand boards. Load before the first Paper MCP call in a session.
---

# Paper Design + Chrome DevTools MCP

Reference and workflow for driving the local Paper Desktop MCP (`paper`, stdio
relay at `~/.paper/bin/paper mcp`) and Chrome DevTools MCP (`chrome-devtools`)
in Antigravity. Everything below is verified against Paper Desktop's live tool
schemas and Antigravity's MCP runtime.

---

## 0. Preflight (every session)

1. **Antigravity lazy-loads MCP schemas.** Call tools via `call_mcp_tool` with
   `ServerName: "paper"` (or `"chrome-devtools"`). If you need an uncommon
   parameter, read its cached schema in
   `~/.gemini/antigravity-cli/mcp/<server>/<tool>.json` first.
2. **Screenshots offload to disk.** `get_screenshot`, `get_fill_image`, and
   Chrome's `take_screenshot` return `[Resource offloaded to file:///.../media_0.jpg]`
   instead of displaying inline. **Always call `read_file` on that path** so you
   actually see and inspect the image.
3. **Paper Desktop must be running.** Because `paper` runs over the local stdio
   relay (`~/.paper/bin/paper mcp`), all 41 tools appear even when Paper Desktop
   is closed. If a tool call fails because Desktop is closed or unreachable, run
   `open -a Paper`, wait ~8 s, retry, and call `open_file`. On stale long-session
   errors, ask the user to run `/mcp` and restart `paper`.
4. **Load the Paper guide once per session.**
   Call `get_guide` with `{ "topic": "paper-mcp-instructions" }`.
   Other topics: `"image-generation"` (required before any `paper-gen://` URL),
   `"mobile-status-bar"` (paste-ready mobile status bar markup), `"figma-import"`.
5. **Protect existing work.** Never edit or delete the user's existing designs
   unless asked. For experiments or new explorations, create a new file
   (`create_file` + `open_file`) or a new page (`create_page`).
6. **Web reading vs Chrome.** Use the `crawl` CLI for reading public pages and
   docs. Use `chrome-devtools` MCP only when you need live DOM/CSS inspection,
   computed styles, network font/asset URLs, visual screenshots, or interactive
   browser checks.

---

## 1. Paper MCP concepts and gotchas

- **IDs:** file `01M9…` (26 chars), page `Pa1` / `p-2-0`, nodes `a1` / `1YK-0`.
  Artboard = a top-level frame on a page. **Never show raw node IDs to the user**
  — refer to layers by name or role ("Hero section", "Pricing card").
- **Always pass `fileId`.** Only `get_basic_info` and `get_selection` default to
  the active file. Tools that accept `pageId` default to the page the user is
  viewing; pass `pageId` explicitly to work on another page without pulling their
  view away.
- **File header & token drift:** Every file-scoped tool returns
  `{"file":{"id","name"},"contentHash":{"tokens":"…"}}`. If `contentHash.tokens`
  changes mid-session, someone edited tokens in Paper — re-read with `get_tokens`.
- **Batch array params (common trap):** `get_tree_summary`, `get_children`,
  `get_node_info`, and `get_computed_styles` all take **`nodeIds: [...]` (array)**,
  not `nodeId`.
- **`set_text_content` uses `html`, not `textContent`:**
  `updates: [{ "nodeId": "…", "html": "…" }]`.
- **`update_styles` overwrites inline `<span>` styles on Text nodes.** When
  patching a Text node that contains styled spans, run `update_styles` **first**,
  then `set_text_content` (with the span markup) second.
- **`find_nodes` `textValue` is whole-string anchored.** Wrap substrings in `*`
  wildcards (e.g. `"*pricing*"`), or it only matches nodes whose entire text
  equals the string.

---

## 2. Paper MCP: all 41 tools

### Files, folders, and pages
| Tool | Key arguments | Notes |
|---|---|---|
| `list_resources` | `{ parentId?, includeArchived?, limit? }` | Open files listed first (`open: true`, `active: true`). |
| `create_file` | `{ name?, parentId?, cloneFileId? }` | Returns `fileId`. **Not open yet** — call `open_file` next. |
| `open_file` | `{ fileId, pageId? }` | Accepts bare ID or `/file/<id>` URL. Returns `get_basic_info`. |
| `create_folder` | `{ name?, parentId? }` | Creates a folder in the file browser. |
| `rename_resource` | `{ resourceId, name }` | Renames a file or folder (max 500 chars). |
| `move_resources` | `{ parentId, resourceIds:[…] }` | Moves files/folders within the same space (team or drafts). |
| `archive_resources` | `{ resourceIds:[…] }` | Archives files/folders (and descendants). |
| `unarchive_resources` | `{ resourceIds:[…] }` | Restores archived files/folders. |
| `create_page` | `{ fileId, name?, icon? }` | Icons: `arrow`, `padlock`, `check`, `cross`, `info`, `question`, `design`, `vector`, `images`, `table`, `presentation`, `blueprint`, `swatches`, `bar-chart`, `line-chart`, `pie-chart`, `paper`. |
| `update_pages` | `{ fileId, updates:[{ pageId, name?, icon? }] }` | `icon: null` resets icon. Cannot switch the user's active page. |
| `arrange_pages` | `{ fileId, order:[pageId \| { type:"divider" }], removeDividerIds? }` | Must list **every** page or the call is rejected. |

### Read and inspect
| Tool | Key arguments | Notes |
|---|---|---|
| `get_basic_info` | `{ fileId?, pageId? }` | Artboards (id, name, worldX/Y, w/h), pages, fonts, tokens. |
| `get_selection` | `{ fileId? }` | Currently selected nodes. Call first when the user says "this". |
| `get_tree_summary` | `{ fileId, nodeIds:[…], depth? }` | **Cheapest way to find node IDs.** Indented hierarchy with dimensions. |
| `get_children` | `{ fileId, nodeIds:[…] }` | Direct children with counts and world/relative coordinates. |
| `get_node_info` | `{ fileId, nodeIds:[…] }` | Size, visibility, parent, children IDs, text, image-gen status. |
| `get_computed_styles` | `{ fileId, nodeIds:[…] }` | Exact computed CSS plus SVG fill/stroke. Batchable. |
| `get_jsx` | `{ fileId, nodeId, format?:"inline-styles"\|"tailwind", includeNodeIds?, includeRootPositioning? }` | For codebase export, pass `includeNodeIds: false`. |
| `get_fill_image` | `{ fileId, nodeId }` | Original-resolution raster fill. Offloads to file — inspect with `read_file`. |
| `get_screenshot` | `{ fileId, nodeId, scale?, region?:{ x, y, width, height } }` | Scale `0.5` whole board, `1` default, `2` fine detail. Use `region` for full-res crops of large frames. Offloads to file — inspect with `read_file`. |
| `find_nodes` | `{ fileId, textValue?, filters?:[{ styleName?, styleValue? }], pageId?, nodeId? }` | Searches all pages by default. Wildcard `*` required for substring `textValue`. Literal color filters also match token-bound nodes. |

### Write and edit
| Tool | Key arguments | Notes |
|---|---|---|
| `create_artboard` | `{ fileId, pageId?, name, styles:{ width, height, … } }` | Defaults to desktop `1440px × 900px`, tablet `768px × 1024px`, mobile `390px × 844px`. Use `height: "fit-content"` for long boards. |
| `write_html` | `{ fileId, targetNodeId, mode:"insert-children"\|"replace", html }` | One visual group per call (~15 lines max). Rules in §3. |
| `update_styles` | `{ fileId, updates:[{ nodeIds:[…], styles:{ camelCase } }] }` | Batch. Accepts `var(--token)`. `left`/`top` moves artboards on the canvas (keep 80px+ gap). Overwrites Text node inline spans. |
| `set_text_content` | `{ fileId, updates:[{ nodeId, html }] }` | Text nodes only. Supports inline `<span>` rich text. Preserves ID and layout. |
| `rename_nodes` | `{ fileId, updates:[{ nodeId, name }] }` | Layer names, truncated past 50 chars. |
| `duplicate_nodes` | `{ fileId, nodes:[{ id, parentId? }] }` | Deep clone. Returns `descendantIdMap` so you can immediately call `update_styles` / `set_text_content` on cloned children without re-querying the tree. |
| `move_nodes` | `{ fileId, moves:[{ nodeId, before\|after: siblingId } \| { nodeId, parentId, index? }] }` | Preserves node IDs. `parentId: "root"` targets the page root. Can move across pages. |
| `delete_nodes` | `{ fileId, nodeIds:[…] }` | Deletes descendants too. Verify parent with `get_node_info` first. User cannot undo MCP deletes. |
| `finish_working_on_nodes` | `{ fileId, nodeIds?:[…] }` | **Mandatory** when done. Omit `nodeIds` to release all working indicators. |

### Tokens, fonts, guides, comments, and export
| Tool | Key arguments | Notes |
|---|---|---|
| `get_tokens` | `{ fileId, format?:"json"\|"css"\|"tailwind", namePattern?, types? }` | Lists all file tokens. |
| `create_tokens` | `{ fileId, tokens:[{ type, name:"--x", value, description? }] }` | Types: `color`, `fontFamily`, `fontSize`, `fontWeight`, `letterSpacing`, `lineHeight`, `opacity`, `radius`, `spacing`, `breakpoint`, `container`. Sizes as `"8px"`, weight as number (`400`), aliases as `"var(--y)"`. Define semantic → neutral → primary → secondary → accent. |
| `set_tokens` | `{ fileId, tokens:[{ name, newName?, value?, delete?, description? }] }` | Rename, update, or delete tokens sequentially. |
| `get_font_family_info` | `{ fileId, familyNames:[…] }` | **Call before first typography edit in a session.** Covers local + Google fonts + `Paper Mono`. Returns `fontsPerFamily[name]` with `axes` and `weights`. Missing family = not usable (see §6). |
| `get_guide` | `{ topic }` | `"paper-mcp-instructions"`, `"image-generation"`, `"mobile-status-bar"`, `"figma-import"`. |
| `list_comment_threads` | `{ fileId, status?:"open"\|"resolved"\|"all", pageId?, nodeId?, search?, limit?, … }` | Compact list of pinned comment threads. |
| `get_comment_thread` | `{ fileId, commentThreadId }` | Full thread messages, reactions, and attachment URLs. |
| `list_comment_thread_authors` | `{ fileId, pageId? }` | Resolve author names to `userId`. |
| `set_comment_thread_status` | `{ fileId, commentThreadId, status:"open"\|"resolved" }` | Resolve once feedback is addressed. |
| `export` | `{ fileId, nodes:"nodes-with-exports-only" \| { [nodeId]: [{ format, scale, … }] }, pageId?, type?:"image"\|"video" }` | Formats: `png`, `jpg`, `webp`, `avif`, `svg` (SVG nodes only), `pdf`, `mp4`, `webm`. Scale: `"1x"`, `"2x"`, `"1440p"`, `"512w"`, `"512h"`. Don't override defaults unless asked. |
| `export_combined_pdf` | `{ fileId, nodeIds:[…] }` | Desktop only. One multi-page PDF ordered top-to-bottom, left-to-right. |

---

## 3. Paper HTML & CSS rules (`write_html`)

Works cleanly:
- Inline `style=""` only (CSS classes and `<style>` blocks are ignored); flexbox,
  `gap`, `padding`, `position: absolute` (decorative/overlapping only — never
  cover the whole artboard), `transform: rotate()`, `box-shadow`,
  `hex`/`rgba`/`hsl`/`oklch`/`color-mix(in srgb, var(--color-ink) 12%, transparent)`,
  `overflow: hidden`, `white-space: pre` or `<pre>` for code blocks.
- Layer attributes: `layer-name="…"`, `data-paper-locked`, `hidden`.
- **Rich text spans:** Inline `<span style="…">` works inside a single Text node
  for `color`, `background-color`/`background-image` with `background-clip: text`,
  `font-family`, `font-weight`, `font-style`, `font-size`, `letter-spacing`,
  `line-height`, `text-transform`, `text-decoration`, and `-webkit-text-stroke`.
  Per-span background highlights are **not** supported.
- **Local images:** `<img src="paper-asset:///abs/path.png|jpg|svg" style="width;height;object-fit:cover">`.
  Paper uploads rasters to cloud storage (`app.paper.design/file-assets/<fileId>/…`)
  and imports local SVGs as editable vector nodes, so deleting local temp files
  later is safe.
- **Inline `<svg>`** imports as editable vector layers. SVGs support `var(--token)`
  in `fill` and `stroke`.
- **Clone existing nodes:** `<x-paper-clone node-id="ID" style="…" />` inside
  `write_html` saves tokens and keeps icons/components consistent.
- **Typography units:** `px` for `font-size`, `em` for `letter-spacing`, `px` for
  `line-height`. Quote multi-word font names (`font-family: 'Instrument Serif'`).
- **AI image generation:** `paper-gen://` URLs ONLY when explicitly asked by the
  user (read `get_guide({ topic: "image-generation" })` first; counts against usage).

Fails or is forbidden:
- `background-image: url(paper-asset://…)` renders **"Missing image"**. Use an
  absolutely positioned `<img>` instead.
- `margin` (use `gap`, `padding`, or a spacer `<div>`), `display: grid`, `<table>`,
  `display: inline` containers.
- Emoji as icons (use SVG or images).
- Fixed-width text inside a flex row overflows silently. Compute available width:
  `contentW − fixedColumns − gap × (n − 1)`.
- An n-up grid without orphan tiles needs cell width `(contentW − gap × (n − 1)) / n`.

Behaviour to expect:
- **Screenshots can lag behind newly uploaded rasters.** If an image frame looks
  blank right after `write_html`, re-shoot once before editing anything.
- **Repeated rows** (lists, navs, tables): always use fixed-width slots with
  `flex-shrink: 0` for icons and trailing actions so columns align vertically.

---

## 4. Paper workflow

1. **Preflight (§0):** `get_guide({ topic: "paper-mcp-instructions" })`, then
   `get_basic_info` (or `list_resources` → `open_file` / `create_file` + `open_file`).
2. **Fonts & tokens:** Reuse existing tokens and fonts from `get_basic_info`.
   Check any new font with `get_font_family_info`. When creating a new token set,
   follow Tailwind v4 namespaces (`--color-*`, `--spacing-*`, `--radius-*`,
   `--text-*`, `--font-*`, `--font-weight-*`, `--tracking-*`, `--leading-*`,
   `--opacity-*`, `--breakpoint-*`, `--container-*`).
3. **Design brief (new designs):** Post a short brief in chat (mood candidates,
   chosen mood, 5–6 hex palette with roles, type scale, one-sentence direction)
   **before** calling `create_artboard` or `write_html`.
4. **Build incrementally:** Create the artboard, then add **one visual group per
   `write_html` call** (~15 lines max) so the user watches it appear live. Use
   `duplicate_nodes` + `update_styles` + `set_text_content` for repeated cards.
5. **Visual checkpoints:** After each meaningful section, call `get_screenshot`
   and **read the offloaded image with `read_file`**. Check:
   - spacing rhythm & overflow/clipping (switch clipped artboards to `height: "fit-content"`)
   - typography hierarchy & contrast (light tint on dark panels, never `#777`)
   - vertical lane alignment on repeated rows
   - no orphan grid tiles
6. **Patch, never nuke:** Find exact IDs with `get_tree_summary` and fix via
   `update_styles`, `set_text_content`, or `move_nodes`. Never delete and rebuild
   a whole artboard for a small fix.
7. **Position artboards:** Space multiple artboards with `update_styles`
   (`left`, `top`), keeping at least 80px–100px between them.
8. **Code export (Paper → codebase):** Always read exact CSS/structure from
   `get_jsx({ includeNodeIds: false })`, `get_computed_styles`, and `get_fill_image`
   — never eyeball sizes or colors from screenshots.
9. **Wrap up:** Verify zero `paper-asset:` or `/tmp/` references remain in
   `get_jsx`, then call `finish_working_on_nodes`.

---

## 5. Chrome DevTools MCP (`chrome-devtools`)

Use this section when `chrome-devtools` MCP is connected in
`~/.gemini/config/mcp_config.json` (or when inspecting live sites to pull their
design system into Paper).

**Page model:** Every tool except `new_page` and `list_pages` needs `pageId`
(number). IDs increment with each new tab — call `list_pages` after `new_page`
and never hardcode a `pageId`. The last open tab cannot be closed.

**Errors:** Chrome failures usually return text starting with `"Error: "` rather
than throwing. Check the output.

### Pages and navigation
- `new_page` `{ url, background?, timeout?, isolatedContext? }`
- `list_pages` `{}`
- `select_page` `{ pageId, bringToFront? }`
- `navigate_page` `{ pageId, type?:"url"|"back"|"forward"|"reload", url?, ignoreCache?, initScript?, timeout? }`
- `close_page` `{ pageId }`
- `resize_page` `{ pageId, width, height }` — use `1440 × 900` for desktop specs.
- `emulate` `{ pageId, viewport?, colorScheme?:"dark"|"light", userAgent?, networkConditions?, cpuThrottlingRate?, geolocation?, prefersReducedMotion? }` — **each call replaces all emulation**, so pass all active overrides together.
- `wait_for` `{ pageId, text:[…], timeout?, visible? }` — pass `visible: true` to ignore hidden text.

### Inspect, interact, and audit
- `evaluate_script` `{ pageId, function:"async () => {…}", args?:[uid], waitForStableDom?, format?:"function"|"script" }` — **the workhorse.** Return JSON-serializable values; put sleeps (`await new Promise(r => setTimeout(r, 2500))`) inside the browser function.
- `take_snapshot` `{ pageId, verbose? }` — accessibility tree with `uid`s (valid only until the next snapshot/navigation).
- `get_css_styles` `{ pageId, uid, computedProperties?:[…] }` — resolved computed styles plus cascade for one fresh `uid`.
- `take_screenshot` `{ pageId, fullPage?, uid?, format?:"png"|"jpeg"|"webp", quality?, omitBackground? }` — 2× DPR. Use `fullPage: true, format: "jpeg", quality: 60` for long pages. Read the offloaded image with `read_file`.
- `list_network_requests` `{ pageId, resourceTypes?:["font","image","stylesheet",…], pageSize?, pageIdx? }` — fastest way to list every loaded font and image URL.
- `get_network_request` `{ pageId, reqid? }` · `list_console_messages` / `get_console_message` · `set_logpoints` `{ pageId, logpoints:[…] }`.
- Interact (with `uid` from `take_snapshot`, pass `includeSnapshot: true` when helpful): `click`, `hover`, `fill`, `fill_form`, `type_text`, `press_key`, `drag`, `upload_file`, `handle_dialog`.
- Audit: `lighthouse_audit`, `performance_start_trace` → `performance_stop_trace` → `performance_analyze_insight`, `take_heapsnapshot`, `screencast_start` / `stop`.
- File path args (`filePath`, etc.) only accept paths inside configured workspace roots (not `/tmp`). Return data inline and save via shell or `write_file`.

---

## 6. Website design extraction (Chrome `evaluate_script` recipes)

Dismiss cookie/modal overlays inside the same `evaluate_script` first:
```js
document.querySelectorAll('#CybotCookiebotDialog,#CybotCookiebotDialogBodyUnderlay,[role=dialog],[class*=cookie]').forEach(e => e.remove());
```

**A. Tokens and usage census (home page):**
```js
async () => {
  await new Promise(r => setTimeout(r, 2500));
  const vars = {};
  for (const sh of document.styleSheets) {
    try {
      for (const r of sh.cssRules) {
        const s = r.selectorText || '';
        if (/:root|^html$|\.dark|^body$/.test(s))
          for (const p of r.style)
            if (p.startsWith('--')) vars[s.slice(0, 14) + ' ' + p] = r.style.getPropertyValue(p).trim().slice(0, 90);
      }
    } catch {}
  }
  const fonts = {}, colors = {}, bgs = {}, radii = {}, shadows = {}, sizes = {};
  document.querySelectorAll('body *').forEach(el => {
    const c = getComputedStyle(el);
    const k = c.fontFamily.slice(0, 70) + ' | ' + c.fontWeight;
    fonts[k] = (fonts[k] || 0) + 1;
    colors[c.color] = (colors[c.color] || 0) + 1;
    if (c.backgroundColor !== 'rgba(0, 0, 0, 0)') bgs[c.backgroundColor] = (bgs[c.backgroundColor] || 0) + 1;
    if (c.backgroundImage.includes('gradient')) bgs['G:' + c.backgroundImage.slice(0, 200)] = 1;
    if (c.borderRadius !== '0px') radii[c.borderRadius] = (radii[c.borderRadius] || 0) + 1;
    if (c.boxShadow !== 'none') shadows[c.boxShadow.slice(0, 140)] = 1;
    if ([...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim())) {
      const s = c.fontFamily.split(',')[0] + ' ' + c.fontSize + '/' + c.lineHeight + ' w' + c.fontWeight + ' ls' + c.letterSpacing + ' ' + c.textTransform + (c.fontStyle === 'italic' ? ' ital' : '');
      (sizes[s] = sizes[s] || []).length < 2 && sizes[s].push(el.textContent.trim().slice(0, 40));
    }
  });
  return { title: document.title, vars, fonts, colors, bgs, radii, shadows, sizes, fontFaces: [...new Set([...document.fonts].map(f => f.family + ' ' + f.weight + ' ' + f.style))] };
}
```
Split into smaller returns if output is large. Ignore generic cookie-widget fonts.

**B. Named Tailwind palette** (replace `PFX` with the brand prefix):
```js
() => {
  const o = {};
  for (const sh of document.styleSheets) {
    try {
      for (const r of sh.cssRules) {
        const m = (r.selectorText || '').match(/(?:bg|text|border|fill)-(PFX-[a-z0-9-]+)/);
        if (m) { const s = r.style; const v = s.backgroundColor || s.color || s.borderColor || s.fill; if (v) o[m[1]] = v; }
      }
    } catch {}
  }
  return o;
}
```

**C. Fonts & motion:** Loop `CSSFontFaceRule` (or `list_network_requests` with `resourceTypes: ["font"]`). Count `transitionTimingFunction` / `transitionDuration` and inspect `--ease`, `--duration`, `--shadow`, `--radius`, `--text-`, `--tracking`, `--leading`, `--breakpoint`, `--container`. A `linear(0, …, 1.1084, …)` value is a spring curve.

**D. Assets & icons:** Read `[...document.images].map(i => i.alt + ' :: ' + (i.currentSrc || i.src))` and decode `/_next/image?url=` via `new URL(src).searchParams.get('url')`. Check `viewBox="0 0 256 256"` with `6,6` arcs (Phosphor Light: `unpkg.com/@phosphor-icons/core@2.1.1/assets/light/<name>-light.svg`) or `svg-inline--fa` (Font Awesome). Take real routes from `footer a[href]` — never guess routes.

**E. Component specs by visible text (leaf + parent):**
```js
() => {
  const pick = el => {
    if (!el) return null;
    const c = getComputedStyle(el), b = el.getBoundingClientRect();
    return { tag: el.tagName, cls: (typeof el.className === 'string' ? el.className : '').slice(0, 100), h: Math.round(b.height), w: Math.round(b.width), pad: c.padding, bg: c.backgroundColor, color: c.color, border: c.border, radius: c.borderRadius, font: c.fontFamily.split(',')[0] + ' ' + c.fontSize + '/' + c.lineHeight + ' ' + c.fontWeight, ls: c.letterSpacing, tf: c.textTransform, shadow: c.boxShadow.slice(0, 80) };
  };
  const find = t => [...document.querySelectorAll('a,button,span,div,p')].filter(e => e.children.length === 0 && e.textContent.trim().toLowerCase() === t);
  const o = {};
  for (const t of ['start for free', 'login', 'learn more']) { const e = find(t)[0]; o[t] = [pick(e), pick(e?.parentElement)]; }
  return o;
}
```
Always trust computed styles over your eyes.

---

## 7. Local assets and missing commercial fonts

```bash
mkdir -p /tmp/<brand> && cd /tmp/<brand>
curl -s -A "Mozilla/5.0" -o logo.svg "<url>"; file -b logo.svg
sips -s format jpeg x.webp --out x.jpg
sips -g pixelWidth -g pixelHeight x.jpg
grep -o 'fill="[^"]*"' logo.svg | sort | uniq -c
```

- **Identify an anonymous `.woff2`:**
  `python3 -c "from fontTools.ttLib import TTFont as T;import glob;[print(f,T(f)['name'].getDebugName(4),T(f)['OS/2'].usWeightClass) for f in glob.glob('*.woff2')]"`
- **Font unavailable in Paper (commercial/self-hosted):** Never install third-party
  fonts onto the user's Mac. Render display lines as kerned SVG outlines using the
  bundled script (requires `fontTools`):
  ```bash
  python3 ~/.gemini/config/skills/paper-chrome/scripts/render_font.py /tmp/<brand>/jobs.json /tmp/<brand>/out
  ```
  Each job entry: `{"name":"h1-a","text":"Headline","font":"/tmp/<brand>/x.woff2","size":84,"tracking":-0.025,"lineHeight":91,"color":"#14201E"}`.
  The script prints `[{"name","w","h"}]`; place each output with
  `<img src="paper-asset:///tmp/<brand>/out/h1-a.svg" style="width:Wpx;height:Hpx">`.
  Tell the user which lines are non-editable SVG outlines so they can buy/install
  the font or pick a free substitute.

---

## 8. Brand board recipe (site → Paper)

1. Extract census, palette, fonts, motion, assets, component specs, and icons via
   Chrome (§6); capture home + 3–4 inner pages with `take_screenshot`.
2. Download assets to `/tmp/<brand>/`, verify fonts with `get_font_family_info`,
   and render any unavailable display font lines with `render_font.py`.
3. Create a new file (or one page per brand) and create brand tokens (prefix
   `--brand-*` if several brands share a file).
4. Build 1440px-wide `fit-content` artboards (padding ~`96px 84px 112px`, gap
   64–72px), each with a brand-styled eyebrow, headline, summary, and rule:
   - `00 Cover` — logo, real hero line, hero art, key stats, primary colors
   - `01 Logo` — lockup, mark, 6 surfaces, construction + spec table, 4 misuses
   - `02 Color` — core, neutrals, accents + roles, ramps, semantic, dark mode
   - `03 Type` — family cards, weights, glyphs, measured scale, pairing
   - `04 Icons & ornaments` — product icons, named UI set, glyphs, social
   - `05 Mascot / illustration` — character, tones, poses, scenes, rules
   - `06 Photography / product` — collage, overlays, portraits, do/don't
   - `07 Components` — nav, buttons (light + dark with specs), tags, tabs, cards, pricing, footer (split `07`/`07b` if large)
   - `08 Layout / shape / motion` — grid, breakpoints, radii, elevation, drawn bezier/spring curves + durations
   - `09 Voice` — tagline, mission, pillars with real quotes, say/not-that, lexicon, proof points
5. **Truth rule:** Every hex, size, and quote comes from the site. Never invent
   swatches to pad a row; label anything inferred in your final reply.
6. **Final hygiene:** Check `get_jsx` across all artboards for zero remaining
   `paper-asset:` or `/tmp/` references, close any Chrome tabs you opened, and
   call `finish_working_on_nodes`.
