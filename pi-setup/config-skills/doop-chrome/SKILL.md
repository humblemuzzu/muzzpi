---
name: doop-chrome
description: "drive Doop (self-hosted design canvas via CLI and MCP) and the isolated Chrome DevTools MCP (v1.17.0): every verified command, flag, JSON shape, HTML/component/token gotcha, starter helper, and website extraction workflow. load before the first doop or mcp__chrome_devtools call."
---

# Doop + Chrome DevTools MCP

Live-verified reference for driving the self-hosted **Doop** canvas (`http://localhost:4400`, Docker Compose stack at `~/Documents/Code stuff/Open Source/doop`) and **Chrome DevTools MCP v1.17.0** (`chrome-devtools`, codemode-only). Every command, flag, schema, and gotcha below was tested against the real running tools on macOS.

---

## 0. Preflight (every session)

1. **Check Doop is running:** `curl -sf http://localhost:4400/healthz` returns `{"ok":true}`. Both containers (`doop-db-1`, `doop-doop-1`) use `restart: unless-stopped`, so they start whenever Docker Desktop is open. If unreachable, run `open -a Docker`, wait ~10 s, and re-check `/healthz`.
2. **Use the `doop` CLI** (`~/.local/bin/doop`) for repository work: frames become local HTML files edited with normal `read`/`edit`/`grep`, pushes carry ETag/`If-Match` conflict protection, and screenshots save to disk as paths instead of base64 blobs.
3. **Read the Doop guide once per session:** `doop guide` (CLI workflow) or `doop call get_guide` (full playbook).
4. **Chrome DevTools MCP is codemode-only:** call flat functions `tools.mcp__chrome_devtools__<name>(args)`. There is **no** `tools.mcp__chrome_devtools__` namespace object — referencing it throws `TypeError`.
5. **Codemode basics:** no `setTimeout` in the script body (put waits inside Chrome's `evaluate_script`). Persist values with `store(k,v)` and `load(k)`. Never print raw DOM/HTML dumps — parse or slice inside the script.
6. **Check errors properly:** Doop CLI exits with typed codes (`0` ok, `1` failed, `2` usage, `3` conflict, `4` not signed in, `5` not found, `6` wait timeout). Chrome MCP returns `isError: true` — **never check `text.startsWith("Error: ")`**, because active emulation prepends `Emulating viewport: …` banner lines before `Error: …`.

---

## 1. Doop CLI: complete live-verified reference

Auth lives in `~/.config/doop/credentials.json` (mode `0600`) pointed at `http://localhost:4400`. Override with `DOOP_API_KEY`, `DOOP_SERVER`, or `DOOP_AGENT_NAME`.

**JSON envelope:** with `--json`, every Doop CLI command wraps its payload in `{"ok": true, "data": { ... }}` (read `data.canvas`, `data.assets[0].url`, `data.frames`, `data.files`, etc.).

### Every command and flag
| Command | Exact syntax & verified behavior |
|---|---|
| `login` | `doop login [--server <url>] [--key <dpk_…> \| --device \| --no-browser]` |
| `logout` / `whoami` | Forget key / print account, server, and linked canvas |
| `canvases` | List canvases accessible to this key |
| `link` | `doop link <id\|name\|url> [--dir designs]` or `doop link --create "<name>"` (writes `.doop/config.json`) |
| `init` | `doop init [--skill]` — add a Doop block to `AGENTS.md` |
| `guide` | `doop guide [components\|images\|prototypes\|redesigns\|comments-and-agents\|export\|imported-frames]` |
| `frames` | `doop frames [--ready]` — includes auto-created `Components` page mains |
| `pull` | `doop pull [frame\|file…] [--all \| --ready] [--expand] [--force]` |
| `push` | `doop push [file…] [--name "Hero"] [--width W --height H] [--page P] [--force]` (new file = new frame; unchanged files are skipped; exit `3` on canvas conflict) |
| `diff` | `doop diff [file…]` — compare local files against canvas |
| `screenshot` | `doop screenshot <frame\|file> [-o file.jpg] [--scale 2] [--delay-ms 1500]` (frames → `.doop/shots/<slug>.jpg`; component files → `.doop/shots/<slug>.png`) |
| `expand` | `doop expand <frame\|file>… [-o file.html]` — writes `.doop/expanded/<slug>.html` with all `<doop-use>` and tokens inlined (read-only) |
| `inspect` | `doop inspect <frame\|file> [--selector <css>]… [--fail-on-problems]` — returns `design`, `elements`, `problems` (e.g. `off-frame` with exact px overflow); `--fail-on-problems` exits `1` |
| `export` | `doop export <frame\|file>… \| --all [--format png\|jpg\|pdf] [--scale 2] [--quality 90] [-o dir\|file]` (PNG/JPG write `<dir>/<slug>.<ext>`; PDF writes `<file>`) |
| `tokens` | `doop tokens pull [--format json\|css\|tailwind\|markdown] [-o file]` · `doop tokens push <tokens.json> [--prune]` |
| `asset` | `doop asset upload <file\|url>…` — returns `data.assets[0].url` (`http://localhost:4400/a/<id>.<ext>`) |
| `import` | `doop import jsx <file.jsx>… [--name "Hero"] [--width W --height H] [--page P] [-o dir]` |
| `wait` | `doop wait [--feedback] [--comments] [--frame <frame>] [--timeout 30m] [--interval 5s]` (exits `6` on timeout) |
| `status` | `doop status "<one line>"` / `doop status ""` to clear |
| `tools` | `doop tools [name]` — list all 88 MCP tools or inspect one schema |
| `call` | `doop call <tool> [key=text…] [key:=json…] [key@=file…] ['{"json":"object"}'] [-] [-o file]` (`canvas_id` and `agent_name` auto-filled) |

Key distinction in `doop call`: `key=text` is always a string; `key:=1440`, `key:=true`, or `key:=["a"]` is parsed JSON; `key@=file.html` loads a file's contents; `-` reads JSON from stdin; `-o file` writes output to disk.

### Standard loop
```bash
doop link --create "My Design"
doop tokens push tokens.json
doop status "Building landing page"
# write designs/hero.html
doop push designs/hero.html --width 1440 --height 900
doop screenshot designs/hero.html     # open and visually inspect the JPEG
doop inspect designs/hero.html        # check off-frame / clipped / overlap
doop status ""
```

---

## 2. Doop components, tokens, HTML/CSS & schema traps (all live-verified)

1. **Component props use `data-doop-prop`, NOT `{{prop}}`.**
   - Wrong: `<span class="pill">{{label}}</span>` (Doop treats `{{label}}` as literal text and infers a prop named after the component).
   - Right (`designs/components/chip.html`): `<span class="chip" data-doop-prop="label">New</span>`.
   - **`props` in `.json` is an array, not an object map:**
     ```json
     { "name": "Chip", "description": "Status chip", "props": [{ "name": "label", "type": "text" }] }
     ```
   - After pushing a component, Doop rewrites the files (adding `data-doop-part="…"`). **Re-read the rewritten files before your next edit.**
   - Place instances in frames with `<doop-use component="Chip" label="Live"></doop-use>`. Raw `.html` files will not render `<doop-use>` in a browser — use `doop screenshot` or `doop expand`.
2. **Always set explicit `width` and `height` on the root wrapper** when children use `position: absolute` or `overflow: clip`/`hidden`. Missing root dimensions collapse absolute layouts to `0×0` and screenshot blank white.
3. **Unlocked local limits (patched via `apply-local-patches.py`, documented in gitignored `DOOP-LOCAL.md`):** `5000` tokens/canvas (20 themes; `create_tokens` accepts max 200/batch), `2000` components, `300` pages/canvas, `200` frames/PDF, `50 MB` assets, `10 MB` frame HTML, `6×` export scale, `1000` uploads/min, local Ollama/webhook hosts allowed, warm 1 h canvas cache & 10 m Chromium idle. Keep palettes in canvas tokens, never on a frame's `:root`.
4. **Themes:** use `set_token_themes` and `data-doop-theme` on frames instead of copying frames with hardcoded colors.
5. **Google Fonts:** add `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=...&display=swap">` in `<head>` (Doop's Chromium allows `fonts.googleapis.com` and `fonts.gstatic.com`). List every weight and italic actually used (`300;400;500;600;700;800;900`) so Chromium never synthesizes/substitutes.
6. **Assets:** upload via `doop asset upload <file>` (local Compose sets `MCP_UPLOADS_PER_MIN=1000`; upstream default is `15`). Never embed large base64 `data:` URIs.
7. **`set_guidelines` schema:** requires `name` (lowercase slug: `a-z`, `0-9`, hyphens — `"smoke-guide"`, never `"Smoke Guide"`) and `markdown` (not `title`/`content`).
8. **`delete_canvas` schema:** requires `name="<exact canvas name>"` (not `confirm:=true`).
9. **Raw HTTP MCP (`http://localhost:4400/mcp`):** requires `agent_name` on every write tool call (missing `agent_name` returns `-32602`). `doop call` fills `canvas_id` and `agent_name` automatically.
10. **Conflicts (exit `3`):** someone edited the frame on the canvas since your pull. Run `doop diff <file>` first; then `doop pull <file> --force` (keep canvas) or `doop push <file> --force` (keep local).
11. **Preserve `data-doop-*` attributes** in pulled HTML — comments, links, and prototype wiring depend on them.
12. **Frame size limit:** `/api/v1/canvases/:id/frames` accepts up to 10 MB per frame. For bulk creation/updates, direct `POST /api/v1/canvases/:id/frames` and `PUT /api/v1/frames/:id/html` are fastest.
13. **Human feedback first:** any output line starting with `HUMAN FEEDBACK` is a live request from the user on the canvas — handle it before continuing.

---

## 3. Doop MCP tools (88 live tools)

Use via `doop call <tool> …` (CLI-only — no Doop MCP entry is configured in `mcp.json`; the server's HTTP `/mcp` endpoint is still reachable directly if ever needed).

- **Canvases & pages:** `list_canvases`, `list_folders`, `create_folder`, `update_folder`, `delete_folder`, `create_canvas`, `update_canvas`, `duplicate_canvas`, `move_canvas`, `delete_canvas`, `get_canvas` (`view:"pages"|"layout"`), `create_canvas_page`, `set_canvas_pages` (requires `expectedPages`), `set_page_background`, `set_canvas_thumbnail`, `get_profile`, `get_guide`.
- **Frames & history:** `create_frame`, `get_frame`, `set_frame_html`, `append_frame_html`, `edit_frame_html`, `update_frame`, `set_frame_approval`, `list_frame_versions`, `restore_frame_version`, `delete_frame`, `get_frame_screenshot`, `inspect_frame`, `export_frame`, `export_layer`.
- **Tokens & memory:** `get_tokens`, `create_tokens`, `set_tokens`, `set_token_themes`, `list_guidelines`, `get_guidelines`, `set_guidelines`, `save_decision`.
- **Components & libraries:** `list_components`, `get_component`, `create_component`, `create_components`, `update_component`, `delete_component`, `restore_component`, `restore_component_version`, `insert_instance`, `update_instances`, `get_component_preview`, `import_component`, `sync_component`, `publish_library`, `update_library_everywhere`.
- **Assets, fonts & inspiration:** `upload_asset`, `upload_font`, `generate_image`, `search_images`, `list_backgrounds`, `search_icons`, `search_logos`, `search_inspiration`.
- **Collaboration & prototypes:** `set_status`, `get_comments`, `reply_to_comment`, `resolve_comment`, `get_feedback`, `get_prototype`, `set_prototype_start`.
- **Integrations & web:** `view_website`, `import_webpage`, `list_linear_issues`, `get_linear_issue`, `list_posthog_pages`, `get_page_insights`, `list_storybook_components`, `import_storybook`, `sync_storybook`, `take_repo_cards`, `read_repo_files`, `finish_repo_card`, `create_webhook`, `list_webhooks`, `test_webhook`, `delete_webhook`, `report_issue`, `share_feedback`.

---

## 4. Chrome DevTools MCP (v1.17.0, 38 tools)

**Copy-paste starter helpers** (tested live in codemode — flat tool calls only!):
```js
const isErr = r => r?.isError === true;
const evalJson = async (pageId, fn, opts = {}) => {
  const r = await tools.mcp__chrome_devtools__evaluate_script({ pageId, function: fn, waitForStableDom: false, ...opts });
  if (isErr(r)) throw new Error(r.content[0].text);
  const t = r.content[0].text;
  return JSON.parse(t.replace(/^[\s\S]*?```json\n/, "").replace(/```[\s\S]*$/, ""));
};
const openTab = async (url, match, viewport = "1440x900x1") => {
  await tools.mcp__chrome_devtools__new_page({ url, background: true });
  const lp = (await tools.mcp__chrome_devtools__list_pages({})).content[0].text;
  const pid = +[...lp.matchAll(new RegExp(`(\\d+): .*${match}`, "gi"))].pop()[1];
  await tools.mcp__chrome_devtools__emulate({ pageId: pid, viewport });
  return pid;
};
```
**Always read `pageId` from `list_pages`** (IDs increment with each tab). The last tab stays open (`about:blank`). **Always close tabs you open.**

### Verified macOS / 1.17.0 gotchas
- **`resize_page(1440, 900)` silently clamps to `1200×863` on macOS.** Use `emulate({ pageId, viewport: "1440x900x1" })` (or `"1440x900x2"` for Retina; `"390x844x2,mobile,touch"` for mobile).
- **`emulate` replaces ALL settings EXCEPT `extraHttpHeaders`.** Pass `viewport`, `colorScheme`, `prefersReducedMotion`, `forcedColors`, `prefersContrast`, `networkConditions`, `cpuThrottlingRate`, `geolocation`, and `userAgent` together in one call.
- **Active emulation prepends banner lines to every response**, including errors. Check `isError === true`, never `startsWith("Error: ")`.
- **Workspace root path restriction:** `filePath`, `requestFilePath`, `responseFilePath`, and `sourcePath` reject `/tmp/...` with `isError: true`. Paths inside workspace roots (e.g. `.scratch/test.heapsnapshot`) work. Otherwise return data inline and save via bash/`tools.write`.
- **Snapshot format:** `<input type="file">` prints as `button "Choose file"` (lowercase `f`). Plain text nodes print as `uid=4_7 "DragMe"` (no `StaticText` prefix).
- **Native `<select>` on macOS:** `press_key` `ArrowDown`/`Enter` does not operate `<select>`. Use `fill()` on the combobox or click the option.
- **`file://` URLs work** for testing local HTML fixtures directly.
- **`set_logpoints` runs BEFORE the target line executes.** Never reference a `const`/`let` declared on that same line (hits Temporal Dead Zone and logs an empty `[error]`) — place the logpoint on the **next** executable line. Wrap objects in `JSON.stringify(v)`.
- **`performance_analyze_insight` `insightSetId`** is the heading printed in `Available insight sets` (e.g. `## insight set id: NAVIGATION_0` → pass `"NAVIGATION_0"`), **not** the numeric microsecond trace timestamp.
- **`handle_dialog` workflow:** clicking an element that opens `alert`/`confirm`/`prompt` returns `# Open dialog … Call handle_dialog to handle it`. Call `handle_dialog({ pageId, action: "accept"|"dismiss", promptText? })` right after.

### Pages and navigation
| tool | args |
|---|---|
| `new_page` | `{url, background?, timeout?, isolatedContext?}` (`isolatedContext` isolates cookies/storage) |
| `list_pages` | `{}` |
| `select_page` | `{pageId, bringToFront?}` |
| `navigate_page` | `{pageId, type?:"url"\|"back"\|"forward"\|"reload", url?, ignoreCache?, handleBeforeUnload?:"accept"\|"dismiss", initScript?, timeout?}` |
| `close_page` | `{pageId}` |
| `resize_page` | `{pageId, width, height}` (clamped on macOS — prefer `emulate.viewport`) |
| `emulate` | `{pageId, viewport?, colorScheme?:"dark"\|"light"\|"auto", forcedColors?, prefersContrast?, prefersReducedMotion?, networkConditions?:"Offline"\|"Slow 3G"\|"Fast 3G"\|"Slow 4G"\|"Fast 4G", cpuThrottlingRate?, geolocation?:"lat,lon", userAgent?, extraHttpHeaders?:"{...}"}` |
| `wait_for` | `{pageId, text:[…], timeout?, visible?}` (case-sensitive substring; matches hidden text unless `visible:true`) |

### Inspect
| tool | args | notes |
|---|---|---|
| `evaluate_script` | `{pageId, function? \| sourcePath?, format?:"function"\|"script", args?:[uid], waitForStableDom?, dialogAction?, filePath?}` | `waitForStableDom:false` for fast read-only checks. Return JSON-serialisable values; put sleeps inside |
| `take_snapshot` | `{pageId, verbose?, filePath?}` | Fresh `uid` per snapshot — never reuse stale UIDs after navigation |
| `get_css_styles` | `{pageId, uid, pageSize?, pageIdx?, computedProperties?:[…]}` | Paginated (10 rules/page, 0-based `pageIdx`). Winning rules untagged; losing rules `[overloaded]`; `var()` values show resolved inline comments |
| `take_screenshot` | `{pageId, fullPage?, uid?, format?:"png"\|"jpeg"\|"webp", quality?, omitBackground?, filePath?}` | `fullPage:true` incompatible with `uid`. `omitBackground:true` PNG/WebP only |
| `list_network_requests` | `{pageId, resourceTypes?:["font","image","stylesheet",…], pageSize?, pageIdx?, includePreservedRequests?}` | `pageIdx` ignored without `pageSize` |
| `get_network_request` | `{pageId, reqid?, requestFilePath?, responseFilePath?}` | Headers (including Cookie/Set-Cookie) and body |
| `list_console_messages` / `get_console_message` | `{pageId, types?:[…,"issue"], pageSize?, pageIdx?, includePreservedMessages?, includeStackTraces?}` / `{pageId, msgid}` | `includeStackTraces:true` for stack traces |
| `set_logpoints` | `{pageId, logpoints:["<url>:<line>[:<col>] <expr>"]}` | Replaces the **whole** list (`[]` clears). Source-map aware; survives reloads |

### Interact (uids from `take_snapshot`)
`click {pageId, uid, dblClick?, includeSnapshot?}` · `hover {pageId, uid, includeSnapshot?}` · `fill {pageId, uid, value, includeSnapshot?}` (`"true"`/`"false"` for checkboxes/toggles/radios) · `fill_form {pageId, elements:[{uid,value}], includeSnapshot?}` (**prefer over multiple `fill` calls**) · `type_text {pageId, text, submitKey?}` · `press_key {pageId, key, includeSnapshot?}` · `drag {pageId, from_uid, to_uid, includeSnapshot?}` · `upload_file {pageId, uid, filePaths, includeSnapshot?}` (file input or trigger button) · `handle_dialog {pageId, action:"accept"\|"dismiss", promptText?}`.

### Audit and record
`lighthouse_audit {pageId, device?:"desktop"\|"mobile", mode?:"navigation"\|"snapshot", outputDirPath?}` (~2 s snapshot / ~10 s navigation; scores Accessibility, Best Practices, SEO, and **Agentic Browsing**) · `performance_start_trace {pageId, reload?, autoStop?, ignoreCache?, filePath?}` → `performance_stop_trace {pageId, filePath?}` → `performance_analyze_insight {pageId, insightSetId:"NAVIGATION_0", insightName}` · `performance_analyze_custom_track {pageId, trackName, trackGroup?, min?, max?, pageSize?, pageIdx?}` · `take_heapsnapshot {pageId, filePath}` (workspace path only) · `screencast_start {pageId, filePath?, browserWindow?}` (`.mp4`, temp path if omitted) → `screencast_stop {pageId}` · DevTools UI & comments: `open_devtools {pageId}` (call first before comments!), `reveal_in_devtools {pageId, panelName?, uid?, reqid?}`, `get_devtools_comments {pageId, timeout?, includeTransmitted?}`, `resolve_devtools_comment {pageId, threadId, replyText?}`.

**Built-in alternative:** the normal `screenshot` tool with `target:"https://url"` renders a whole page in a fresh logged-out browser as 2000px slices (~25–35k tokens). Use once per site; use `take_screenshot` for the rest.

---

## 5. Website design extraction (Chrome)

Remove overlays first inside `evaluate_script`:
`document.querySelectorAll('#CybotCookiebotDialog,#CybotCookiebotDialogBodyUnderlay,[role=dialog],[class*=cookie]').forEach(e=>e.remove())`.

**A. Tokens and usage census** (run first on home):
```js
async () => { await new Promise(r=>setTimeout(r,2500));
 const vars={}; for(const sh of document.styleSheets){try{for(const r of sh.cssRules){const s=r.selectorText||'';
  if(/:root|^html$|\.dark|^body$/.test(s)) for(const p of r.style) if(p.startsWith('--')) vars[s.slice(0,14)+' '+p]=r.style.getPropertyValue(p).trim().slice(0,90);}}catch(e){}}
 const fonts={},colors={},bgs={},radii={},shadows={},sizes={};
 document.querySelectorAll('body *').forEach(el=>{const c=getComputedStyle(el);
  const k=c.fontFamily.slice(0,70)+' | '+c.fontWeight; fonts[k]=(fonts[k]||0)+1; colors[c.color]=(colors[c.color]||0)+1;
  if(c.backgroundColor!=='rgba(0, 0, 0, 0)') bgs[c.backgroundColor]=(bgs[c.backgroundColor]||0)+1;
  if(c.backgroundImage.includes('gradient')) bgs['G:'+c.backgroundImage.slice(0,200)]=1;
  if(c.borderRadius!=='0px') radii[c.borderRadius]=(radii[c.borderRadius]||0)+1;
  if(c.boxShadow!=='none') shadows[c.boxShadow.slice(0,140)]=1;
  if([...el.childNodes].some(n=>n.nodeType===3&&n.textContent.trim())){const s=c.fontFamily.split(',')[0]+' '+c.fontSize+'/'+c.lineHeight+' w'+c.fontWeight+' ls'+c.letterSpacing+' '+c.textTransform+(c.fontStyle==='italic'?' ital':'');
   (sizes[s]=sizes[s]||[]).length<2 && sizes[s].push(el.textContent.trim().slice(0,40));}});
 return {title:document.title,vars,fonts,colors,bgs,radii,shadows,sizes,fontFaces:[...new Set([...document.fonts].map(f=>f.family+' '+f.weight+' '+f.style))]}; }
```

**B. Named Tailwind palette** (replace `PFX` with the brand prefix):
```js
() => { const o={}; for(const sh of document.styleSheets){try{for(const r of sh.cssRules){const m=(r.selectorText||'').match(/(?:bg|text|border|fill)-(PFX-[a-z0-9-]+)/);
 if(m){const s=r.style; const v=s.backgroundColor||s.color||s.borderColor||s.fill; if(v) o[m[1]]=v;}}}catch(e){}} return o; }
```
**C. Font files:** loop `CSSFontFaceRule` (`font-family | src | weight style`) or `list_network_requests` with `resourceTypes:["font"]`.
**D. Motion:** count `transitionTimingFunction`/`transitionDuration`; grep vars for `--ease`, `--duration`, `--shadow`, `--radius`, `--text-`, `--tracking`, `--leading`, `--breakpoint`, `--container`.
**E. Assets:** `[...document.images].map(i=>i.alt+' :: '+(i.currentSrc||i.src))`. Decode `/_next/image?url=` via `new URL(src).searchParams.get('url')`.
**F. Component specs (leaf + parent):**
```js
() => { const pick=el=>{if(!el)return null;const c=getComputedStyle(el),b=el.getBoundingClientRect();
 return {tag:el.tagName,cls:(typeof el.className==='string'?el.className:'').slice(0,100),h:Math.round(b.height),w:Math.round(b.width),pad:c.padding,bg:c.backgroundColor,color:c.color,border:c.border,radius:c.borderRadius,font:c.fontFamily.split(',')[0]+' '+c.fontSize+'/'+c.lineHeight+' '+c.fontWeight,ls:c.letterSpacing,tf:c.textTransform,shadow:c.boxShadow.slice(0,80)};};
 const find=t=>[...document.querySelectorAll('a,button,span,div,p')].filter(e=>e.children.length===0&&e.textContent.trim().toLowerCase()===t);
 const o={}; for(const t of ['start for free','login','learn more']){const e=find(t)[0]; o[t]=[pick(e),pick(e?.parentElement)];} return o; }
```
**G. Icons:** `viewBox="0 0 256 256"` with `6,6` arcs = Phosphor Light (`https://unpkg.com/@phosphor-icons/core@2.1.1/assets/light/<name>-light.svg`). `svg-inline--fa` = Font Awesome. Custom glyphs: grab `outerHTML`.
**H. Routes:** read from `footer a[href]`. Never guess.
**I. Trust computed style over your eyes.** Check before writing any value.

---

## 6. Assets and custom fonts

```bash
mkdir -p /tmp/<brand> && cd /tmp/<brand>
curl -s -A "Mozilla/5.0" -o logo.svg "<url>"; file -b logo.svg
sips -s format jpeg x.webp --out x.jpg
sips -g pixelWidth -g pixelHeight x.jpg
grep -o 'fill="[^"]*"' logo.svg | sort | uniq -c
```
- **Identify anonymous `.woff2`:** `python3 -c "from fontTools.ttLib import TTFont as T;import glob;[print(f,T(f)['name'].getDebugName(4),T(f)['OS/2'].usWeightClass) for f in glob.glob('*.woff2')]"`
- **Commercial/self-hosted font unavailable on Google Fonts:** upload with `doop call upload_font`, or render display lines as kerned SVG outlines (requires `fontTools`, never install fonts onto the Mac):
  ```bash
  python3 ~/.config/agents/skills/doop-chrome/scripts/render_font.py /tmp/<brand>/jobs.json /tmp/<brand>/out
  ```
  Upload each SVG via `doop asset upload` and embed the returned URL.

---

## 7. Brand board recipe (site → Doop)

1. Extract census (5A), palette (5B), fonts (5C), motion (5D), assets (5E), component specs (5F), and icons (5G). One full-page screenshot on home, then 3–4 inner pages.
2. `doop link --create "<Brand> — Brand System"`, then `doop tokens push tokens.json` (prefix `--brand-*` if multiple brands share one canvas; local cap is 5000 native tokens).
3. Upload downloaded images/SVGs once via `doop asset upload` and reuse the returned `http://localhost:4400/a/...` URLs.
4. Build 1440px-wide frames (`designs/00-cover.html` … `09-voice.html`), explicit root `width`/`height` for absolute layouts, Google Fonts `<link>` with exact weights:
   `00 Cover` · `01 Logo` · `02 Color` · `03 Type` · `04 Icons & ornaments` · `05 Mascot / illustration` · `06 Photography / product` · `07 Components` · `08 Layout / shape / motion` · `09 Voice`.
5. Push with `doop push`, run `doop screenshot` and visually inspect every frame, run `doop inspect --fail-on-problems`. Confirm zero `/tmp/` or temporary URLs remain, close Chrome tabs, and clear `doop status ""`.

**Truth rule:** every hex, size, and quote comes from the site. Label anything inferred. Never invent a swatch to fill a row.
