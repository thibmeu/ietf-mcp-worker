export const LANDING_CSS = `:root {
  --font: ui-monospace, "SFMono-Regular", Menlo, Monaco, Consolas, "Liberation Mono", monospace;
  --line-height: 1.4rem;
  --border: 2px;
  --bg: #ffffff;
  --bg-alt: #f2f2f2;
  --fg: #111111;
  --fg-alt: #555555;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #111111;
    --bg-alt: #1c1c1c;
    --fg: #eeeeee;
    --fg-alt: #aaaaaa;
  }
}
* { box-sizing: border-box; }
html {
  font-family: var(--font);
  font-size: 15px;
  line-height: var(--line-height);
  background: var(--bg);
  color: var(--fg);
  -webkit-text-size-adjust: 100%;
}
body {
  max-width: 78ch;
  margin: 0 auto;
  padding: calc(var(--line-height) * 1.5) 2ch calc(var(--line-height) * 2);
}
h1, h2, h3 {
  font-size: 1rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  margin: calc(var(--line-height) * 1.5) 0 calc(var(--line-height) * 0.5);
}
h1 { font-size: 1.35rem; margin: 0; text-transform: none; letter-spacing: 0; }
p, ul, pre, table { margin: 0 0 var(--line-height); }
ul { padding-left: 2.5ch; }
li { margin-bottom: 0.35rem; }
a { color: inherit; text-underline-offset: 2px; }
a:hover { background: var(--fg); color: var(--bg); text-decoration: none; }
code, pre { font-family: var(--font); font-size: 0.95em; }
code { background: var(--bg-alt); padding: 0.05rem 0.35ch; }
pre {
  background: var(--bg-alt);
  border: var(--border) solid var(--fg);
  padding: 0.7rem 1.2ch;
  overflow-x: auto;
}
pre code { background: none; padding: 0; }
table {
  width: 100%;
  border-collapse: collapse;
  border: var(--border) solid var(--fg);
}
th, td {
  border: 1px solid var(--fg);
  padding: 0.45rem 1ch;
  text-align: left;
  vertical-align: top;
}
th { background: var(--bg-alt); text-transform: uppercase; font-size: 0.85rem; }
.header td { border: var(--border) solid var(--fg); padding: 0.6rem 1.2ch; }
.subtitle { display: block; color: var(--fg-alt); margin-top: 0.25rem; }
.label { color: var(--fg-alt); text-transform: uppercase; font-size: 0.8rem; display: block; }
.scroll { overflow-x: auto; }
footer {
  margin-top: calc(var(--line-height) * 2);
  padding-top: var(--line-height);
  border-top: var(--border) solid var(--fg);
  color: var(--fg-alt);
  font-size: 0.9rem;
}
footer p { margin: 0; }
`;

export const LANDING_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>ietf-mcp-worker — Shared IETF Research MCP</title>
  <link rel="stylesheet" href="/style.css">
</head>
<body>
  <table class="header">
    <tr>
      <td colspan="2">
        <h1>ietf-mcp-worker</h1>
        <span class="subtitle">Shared IETF/IRTF research MCP server on Cloudflare Workers</span>
      </td>
    </tr>
    <tr>
      <td>
        <span class="label">Endpoint (default)</span>
        <code>https://ietf-mcp.thibmeu.com/mcp</code>
      </td>
      <td>
        <span class="label">Transport &amp; Auth</span>
        Streamable HTTP · public read, no auth
      </td>
    </tr>
    <tr>
      <td>
        <span class="label">Classic Endpoint</span>
        <code>https://ietf-mcp.thibmeu.com/mcp/classic</code>
      </td>
      <td>
        <span class="label">Source</span>
        <a href="https://github.com/thibmeu/ietf-mcp-worker">github.com/thibmeu/ietf-mcp-worker</a>
      </td>
    </tr>
  </table>

  <h2>What it is</h2>
  <p>
    A shared Model Context Protocol (MCP) server for researching and participating in IETF and IRTF efforts.
    Public readers share gathered corpora, upstream fetches, and embeddings across charters, Internet-Drafts,
    RFCs, mailing lists, GitHub issues/PRs, and meeting records, alongside live Datatracker lookups.
  </p>
  <ul>
    <li><strong><code>/mcp</code></strong> — Hybrid mode (default): 16 core direct tools (including <code>meeting_agenda</code>, <code>get_group_info</code>, and <code>format_ietf_comments</code>) plus <code>search</code> and sandboxed JavaScript <code>execute</code> for multi-step queries.</li>
    <li><strong><code>/mcp/classic</code></strong> — All direct tools without Code Mode.</li>
    <li><strong>Participation ready</strong> — Built-in IETF interpretation/participation norms, official agenda links, mailing list subscribe links, and <a href="https://github.com/mnot/ietf-comments">mnot/ietf-comments</a> review formatting.</li>
  </ul>

  <h2>Configure</h2>
  <p><strong>Web apps (remote MCP connector, no auth):</strong></p>
  <ul>
    <li><strong>ChatGPT</strong> — Enable Developer Mode and add <code>https://ietf-mcp.thibmeu.com/mcp</code> as a custom MCP server.</li>
    <li><strong>Claude (web &amp; Desktop)</strong> — Open Settings &rarr; Connectors &rarr; Add custom connector and enter <code>https://ietf-mcp.thibmeu.com/mcp</code>.</li>
  </ul>

  <p><strong>Local CLI &amp; coding agents:</strong></p>
  <div class="scroll">
    <table>
      <thead>
        <tr><th>Client</th><th>Command</th></tr>
      </thead>
      <tbody>
        <tr><td>Claude Code</td><td><code>claude mcp add --transport http ietf https://ietf-mcp.thibmeu.com/mcp</code></td></tr>
        <tr><td>Codex</td><td><code>codex mcp add ietf --url https://ietf-mcp.thibmeu.com/mcp</code></td></tr>
        <tr><td>OpenCode</td><td><code>opencode mcp add ietf --global --url https://ietf-mcp.thibmeu.com/mcp</code></td></tr>
        <tr><td>Pi</td><td><code>pi mcp add ietf --url https://ietf-mcp.thibmeu.com/mcp</code></td></tr>
        <tr><td>Antigravity</td><td><code>agy mcp add ietf https://ietf-mcp.thibmeu.com/mcp</code></td></tr>
      </tbody>
    </table>
  </div>

  <h2>Participating in the IETF</h2>
  <ul>
    <li>Creating a new Internet-Draft? Scaffold with <a href="https://github.com/martinthomson/i-d-template">martinthomson/i-d-template</a>; aim a <code>-00</code> draft at sharing a concrete problem and direction.</li>
    <li>Reviewing a draft? Use <code>format_ietf_comments</code> for validated <a href="https://github.com/mnot/ietf-comments">mnot/ietf-comments</a> Markdown (<code>Discuss</code> / <code>Comments</code> / <code>Nits</code>).</li>
    <li>Attending a meeting or joining a list? Use <code>meeting_agenda</code> for the official Datatracker agenda link and <code>get_group_info</code> for clickable mailing list subscribe links.</li>
  </ul>

  <footer>
    <p>
      <a href="https://github.com/thibmeu/ietf-mcp-worker">GitHub</a> &middot;
      <a href="https://github.com/thibmeu/ietf-mcp-worker/issues">Issues</a> &middot;
      MIT license (vendored skills CC-BY-4.0) &middot;
      style inspired by <a href="https://owickstrom.github.io/the-monospace-web/">The Monospace Web</a>
    </p>
  </footer>
</body>
</html>
`;
