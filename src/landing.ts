/**
 * Styling adapted from The Monospace Web by Oskar Wickström (MIT License)
 * https://github.com/owickstrom/the-monospace-web
 */
export const LANDING_CSS = `html, body, div, span, h1, h2, h3, p, pre, a, code, em, strong, table, tbody, thead, tr, th, td, footer, time {
  padding: 0;
  border: 0;
  font-size: 100%;
  font: inherit;
  vertical-align: baseline;
}
footer { display: block; }
table { border-collapse: collapse; border-spacing: 0; }

:root {
  --font-family: "JetBrains Mono", monospace;
  --line-height: 1.20rem;
  --border-thickness: 2px;
  --text-color: #000;
  --text-color-alt: #666;
  --background-color: #fff;
  --background-color-alt: #eee;
  --font-weight-normal: 500;
  --font-weight-medium: 600;
  --font-weight-bold: 800;

  font-family: var(--font-family);
  font-optical-sizing: auto;
  font-weight: var(--font-weight-normal);
  font-style: normal;
  font-variant-numeric: tabular-nums lining-nums;
  font-size: 16px;
}

@media (prefers-color-scheme: dark) {
  :root {
    --text-color: #fff;
    --text-color-alt: #aaa;
    --background-color: #000;
    --background-color-alt: #111;
  }
}

* { box-sizing: border-box; }
* + * { margin-top: var(--line-height); }

html {
  display: flex;
  width: 100%;
  margin: 0;
  padding: 0;
  flex-direction: column;
  align-items: center;
  background: var(--background-color);
  color: var(--text-color);
}

body {
  position: relative;
  width: 100%;
  margin: 0;
  padding: var(--line-height) 2ch;
  max-width: calc(min(80ch, round(down, 100%, 1ch)));
  line-height: var(--line-height);
  overflow-x: hidden;
}
body.wide { max-width: calc(min(116ch, round(down, 100%, 1ch))); }

@media screen and (max-width: 480px) {
  :root { font-size: 14px; }
  body { padding: var(--line-height) 1ch; }
}

h1, h2 {
  font-weight: var(--font-weight-bold);
  margin: calc(var(--line-height) * 2) 0 var(--line-height);
  line-height: var(--line-height);
  text-transform: uppercase;
}
h1 {
  font-size: 2rem;
  line-height: calc(2 * var(--line-height));
  margin-bottom: calc(var(--line-height) * 2);
}
h2 { font-size: 1rem; }

a { text-decoration-thickness: var(--border-thickness); }
a:link, a:visited { color: var(--text-color); }

p {
  margin-bottom: var(--line-height);
  word-break: break-word;
  word-wrap: break-word;
}
em { font-style: italic; }
strong { font-weight: var(--font-weight-bold); }
pre, code { font-family: var(--font-family); }
code { font-weight: var(--font-weight-medium); }
pre {
  white-space: pre;
  overflow-x: auto;
  margin: var(--line-height) 0;
  padding: calc(var(--line-height) / 2) 1ch;
  background: var(--background-color-alt);
  border: var(--border-thickness) solid var(--text-color);
}

table {
  position: relative;
  top: calc(var(--line-height) / 2);
  width: calc(round(down, 100%, 1ch));
  border-collapse: collapse;
  margin: 0 0 calc(var(--line-height) * 2);
}
th, td {
  border: var(--border-thickness) solid var(--text-color);
  padding:
    calc((var(--line-height) / 2))
    calc(1ch - var(--border-thickness) / 2)
    calc((var(--line-height) / 2) - (var(--border-thickness)));
  line-height: var(--line-height);
  vertical-align: top;
  text-align: left;
}
table tbody tr:first-child > * {
  padding-top: calc((var(--line-height) / 2) - var(--border-thickness));
}
th { font-weight: 700; }
.width-min { width: 0%; }
.width-auto { width: 100%; }

.header { margin-bottom: calc(var(--line-height) * 2); }
.header h1 { margin: 0; }
.header tr td:last-child { text-align: right; }
.subtitle { display: block; margin-top: 0; color: var(--text-color-alt); }
.nowrap { white-space: pre; }
.muted { color: var(--text-color-alt); }
.notice {
  padding: calc(var(--line-height) / 2) 1ch;
  border: var(--border-thickness) solid var(--text-color);
  background: var(--background-color-alt);
}
.admin-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 1ch 2ch;
  align-items: center;
  margin: 0 0 var(--line-height);
}
.admin-bar > *, .inline-form, .inline-form > * { margin-top: 0; }
.inline-form {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 1ch;
  align-items: center;
  margin: 0;
}
input[type="text"], button {
  font: inherit;
  color: var(--text-color);
  background: var(--background-color);
  border: var(--border-thickness) solid var(--text-color);
  padding: 0.15rem 0.75ch;
  line-height: var(--line-height);
}
input[type="text"] { min-width: 24ch; }
button { cursor: pointer; font-weight: var(--font-weight-medium); }
button:hover { background: var(--background-color-alt); }
.btn-sm { padding: 0 0.6ch; font-size: 0.9em; }

.icon {
  display: inline-block;
  width: 1em;
  height: 1em;
  margin: 0 0.4ch 0 0;
  vertical-align: -0.15em;
  fill: currentColor;
}

.copy-box {
  display: flex;
  align-items: center;
  margin: var(--line-height) 0;
  background: var(--background-color-alt);
  border: var(--border-thickness) solid var(--text-color);
}
.copy-box pre { flex: 1; min-width: 0; margin: 0; border: 0; }
.copy-box button {
  flex: none;
  min-width: 2.75rem;
  min-height: 2.75rem;
  margin: 0;
  border: 0;
  background: inherit;
  touch-action: manipulation;
  anchor-name: --copy;
}
.copy-box button:hover { background: var(--background-color); }
.copy-box button:focus-visible { outline: var(--border-thickness) solid var(--text-color); outline-offset: -0.4rem; }
.copy-box .icon { margin: 0; }
.copy-box [popover] {
  margin: auto;
  padding: 0 1ch;
  border: 0;
  background: var(--text-color);
  color: var(--background-color);
  font-weight: var(--font-weight-medium);
  line-height: var(--line-height);
  pointer-events: none;
}
.copy-box [popover]:popover-open { display: flex; align-items: center; justify-content: center; }
@supports (position-area: center) {
  .copy-box [popover] {
    position-anchor: --copy;
    position-area: center span-left;
    justify-self: end;
    margin: 0;
    height: anchor-size(height);
  }
}

footer {
  margin-top: calc(var(--line-height) * 2);
  padding-top: var(--line-height);
  border-top: var(--border-thickness) solid var(--text-color);
  color: var(--text-color-alt);
}
footer p { margin: 0; }
footer a:link, footer a:visited { color: inherit; }
`;

const GITHUB_ICON = `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/></svg>`;

export const COPY_JS = `for (const b of document.querySelectorAll(".copy-box button"))
  b.addEventListener("click", () => {
    navigator.clipboard.writeText(b.previousElementSibling.textContent);
    clearTimeout(b.t);
    b.t = setTimeout(() => b.popoverTargetElement.hidePopover(), 2000);
  });
`;

export const LANDING_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>IETF MCP — Fast, minimal MCP server for IETF public data</title>
  <meta name="description" content="Access all IETF public data (mailing lists, Internet-Drafts, RFCs, GitHub, meetings) from Claude, ChatGPT, Codex, and other MCP clients.">
  <link rel="canonical" href="https://ietf-mcp.thibmeu.com/">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="IETF MCP">
  <meta property="og:url" content="https://ietf-mcp.thibmeu.com/">
  <meta property="og:title" content="IETF MCP — Fast, minimal MCP server for IETF public data">
  <meta property="og:description" content="Access all IETF public data (mailing lists, Internet-Drafts, RFCs, GitHub, meetings) via https://ietf-mcp.thibmeu.com/mcp.">
  <meta property="og:image" content="https://ietf-mcp.thibmeu.com/og.png">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:image:type" content="image/png">
  <meta property="og:image:alt" content="IETF MCP — A fast and minimal MCP server for IETF content (https://ietf-mcp.thibmeu.com/mcp)">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="IETF MCP — Fast, minimal MCP server for IETF public data">
  <meta name="twitter:description" content="Access all IETF public data (mailing lists, Internet-Drafts, RFCs, GitHub, meetings) via https://ietf-mcp.thibmeu.com/mcp.">
  <meta name="twitter:image" content="https://ietf-mcp.thibmeu.com/og.png">
  <meta name="twitter:image:alt" content="IETF MCP — A fast and minimal MCP server for IETF content (https://ietf-mcp.thibmeu.com/mcp)">
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:ital,wght@0,500;0,600;0,700;0,800;1,500&amp;display=swap">
  <link rel="stylesheet" href="/style.css">
  <script src="/copy.js" defer></script>
</head>
<body>
<table class="header">
  <tr>
    <td colspan="2" rowspan="2" class="width-auto">
      <h1 class="title">IETF MCP</h1>
      <span class="subtitle">A fast and minimal MCP server for IETF content</span>
    </td>
    <th>Version</th>
    <td class="width-min">v0.1.2</td>
  </tr>
  <tr>
    <th>Updated</th>
    <td class="width-min"><time class="nowrap">2026-12-06</time></td>
  </tr>
  <tr>
    <th class="width-min">GitHub</th>
    <td class="width-auto"><a href="https://github.com/thibmeu/ietf-mcp-worker">${GITHUB_ICON}thibmeu/ietf-mcp-worker</a></td>
    <th class="width-min">License</th>
    <td>MIT</td>
  </tr>
</table>

<p>Access all IETF public data (mailing, documents, RFCs, GitHub, meetings).</p>

<h2>Configure</h2>
<div class="copy-box">
  <pre><code>https://ietf-mcp.thibmeu.com/mcp</code></pre>
  <button type="button" popovertarget="copied" popovertargetaction="show" aria-label="Copy URL" title="Copy"><svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M0 6.75C0 5.784.784 5 1.75 5h1.5a.75.75 0 0 1 0 1.5h-1.5a.25.25 0 0 0-.25.25v7.5c0 .138.112.25.25.25h7.5a.25.25 0 0 0 .25-.25v-1.5a.75.75 0 0 1 1.5 0v1.5A1.75 1.75 0 0 1 9.25 16h-7.5A1.75 1.75 0 0 1 0 14.25Z"/><path d="M5 1.75C5 .784 5.784 0 6.75 0h7.5C15.216 0 16 .784 16 1.75v7.5A1.75 1.75 0 0 1 14.25 11h-7.5A1.75 1.75 0 0 1 5 9.25Zm1.75-.25a.25.25 0 0 0-.25.25v7.5c0 .138.112.25.25.25h7.5a.25.25 0 0 0 .25-.25v-7.5a.25.25 0 0 0-.25-.25Z"/></svg></button>
  <span id="copied" popover role="status">Copied</span>
</div>
<p>
  <a href="https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp">Claude</a> &middot;
  <a href="https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt">ChatGPT</a> &middot;
  <a href="https://code.claude.com/docs/en/mcp">Claude Code</a> &middot;
  <a href="https://developers.openai.com/codex/mcp">Codex</a> &middot;
  <a href="https://opencode.ai/docs/mcp-servers/">OpenCode</a> &middot;
  <a href="https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md">Pi</a> &middot;
  <a href="https://antigravity.google/docs/mcp/">Antigravity</a>
</p>
<p class="muted"><em>Or ask an AI agent.</em></p>

<footer>
  <p>design: <a href="https://owickstrom.github.io/the-monospace-web/">The Monospace Web</a></p>
</footer>
</body>
</html>
`;

export const LANDING_MD = `# IETF MCP

A fast and minimal MCP server for IETF content.
Access all IETF public data (mailing lists, Internet-Drafts, RFCs, GitHub, meetings).

- Endpoint: https://ietf-mcp.thibmeu.com/mcp (Streamable HTTP, public read, no auth)
- Source: https://github.com/thibmeu/ietf-mcp-worker (v0.1.2, MIT)

## Configure

- Claude Code: \`claude mcp add --transport http ietf https://ietf-mcp.thibmeu.com/mcp\`
- Codex: \`codex mcp add ietf --url https://ietf-mcp.thibmeu.com/mcp\`
- OpenCode: \`opencode mcp add ietf --global --url https://ietf-mcp.thibmeu.com/mcp\`
- Pi: \`pi mcp add ietf --url https://ietf-mcp.thibmeu.com/mcp\`
- Antigravity: \`agy mcp add ietf https://ietf-mcp.thibmeu.com/mcp\`
- Claude / ChatGPT: add \`https://ietf-mcp.thibmeu.com/mcp\` as a custom remote MCP connector.
`;
