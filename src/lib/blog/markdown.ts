/**
 * Minimal, deterministic markdown → HTML renderer for blog posts.
 *
 * Secure by construction: ALL input is HTML-escaped before any markup is
 * emitted, so raw HTML in a post (including AI-drafted content) renders as
 * literal text instead of executing. Only http(s) link/image URLs survive;
 * anything else (javascript:, data:) renders as plain text.
 *
 * Supported syntax, the subset the blog actually needs:
 *   headings (# … ######), paragraphs, bold, italic, strikethrough,
 *   inline code, fenced code blocks, links, images (plus bare-URL
 *   autolinking), ordered/unordered lists, blockquotes, horizontal
 *   rules, and GFM pipe tables.
 *
 * Links are https (new tab) or a root-relative site path such as
 * /pricing (same tab). Protocol-relative URLs and path traversal stay text.
 */

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isSafeUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/**
 * A root-relative path on this site. `//host` is protocol-relative, and
 * `..` walks out of the path, so both stay unlinked.
 */
function isSitePath(url: string): boolean {
  return /^\/(?!\/)(?!.*\.\.)[A-Za-z0-9/_-]+$/.test(url);
}

function countChar(text: string, char: string): number {
  return text.split(char).length - 1;
}

/** Bold / italic / strikethrough on an escaped, HTML-free string. */
function renderEmphasis(text: string): string {
  return text
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>")
    .replace(/~~([^~]+)~~/g, "<del>$1</del>");
}

/** Inline markup on an ALREADY-ESCAPED line. */
function renderInline(escaped: string): string {
  let out = escaped;
  // Pull code spans out first so `**x**` inside backticks stays literal;
  // they are restored verbatim at the end.
  const codeSpans: string[] = [];
  out = out.replace(/`([^`]+)`/g, (_match, code: string) => {
    codeSpans.push(code);
    return `\u0001${codeSpans.length - 1}\u0001`;
  });
  // Every emitted HTML chunk is stashed behind a placeholder so later
  // passes (autolink, emphasis) can never rewrite inside a tag, a bare
  // URL in link text or an image alt stays plain text instead of nesting
  // an anchor or corrupting the attribute.
  const htmlChunks: string[] = [];
  const stash = (chunk: string): string => {
    htmlChunks.push(chunk);
    return `\u0002${htmlChunks.length - 1}\u0002`;
  };
  // Images before links (shared bracket syntax).
  out = out.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (match, alt: string, url: string) =>
    isSafeUrl(url) ? stash(`<img src="${url}" alt="${alt}" loading="lazy" />`) : match
  );
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (match, text: string, url: string) => {
    const label = renderEmphasis(text);
    if (isSafeUrl(url)) {
      return stash(
        `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`
      );
    }
    if (isSitePath(url)) {
      return stash(`<a href="${url}">${label}</a>`);
    }
    return match;
  });
  // Autolink bare URLs. Only when preceded by start-of-line or whitespace.
  // Trailing punctuation stays outside the anchor, except a closing ')'
  // that balances an opening one inside the URL (GFM's rule, so
  // Wikipedia-style /Foo_(bar) paths keep their full href).
  out = out.replace(/(^|\s)(https?:\/\/[^\s<\u0001\u0002]+)/g, (_match, pre: string, raw: string) => {
    let url = raw;
    let trail = "";
    for (;;) {
      const last = url[url.length - 1];
      if (".,;:!?".includes(last)) {
        trail = last + trail;
        url = url.slice(0, -1);
        continue;
      }
      if (last === ")" && countChar(url, ")") > countChar(url, "(")) {
        trail = last + trail;
        url = url.slice(0, -1);
        continue;
      }
      break;
    }
    return (
      pre +
      stash(`<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`) +
      trail
    );
  });
  out = renderEmphasis(out);
  out = out.replace(/\u0002(\d+)\u0002/g, (_match, index: string) => htmlChunks[Number(index)]);
  out = out.replace(/\u0001(\d+)\u0001/g, (_match, index: string) =>
    `<code>${codeSpans[Number(index)]}</code>`
  );
  return out;
}

/** A GFM table's header/body divider, e.g. `| --- | :---: |`. */
function isTableSeparator(escapedLine: string): boolean {
  const inner = escapedLine.trim().replace(/^\|/, "").replace(/\|$/, "");
  // split() always yields at least one cell; an empty cell fails the test.
  return inner.split("|").every((c) => /^\s*:?-{3,}:?\s*$/.test(c));
}

function splitTableRow(escapedLine: string): string[] {
  return escapedLine
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => renderInline(c.trim()));
}

/** Rows (already escaped) → `<table>`; requires a separator as row 2. */
function renderTable(rows: string[]): string {
  const header = splitTableRow(rows[0])
    .map((c) => `<th>${c}</th>`)
    .join("");
  const body = rows
    .slice(2)
    .map((r) => `<tr>${splitTableRow(r)
      .map((c) => `<td>${c}</td>`)
      .join("")}</tr>`)
    .join("");
  return `<table><thead><tr>${header}</tr></thead>${body ? `<tbody>${body}</tbody>` : ""}</table>`;
}

type ListState = { kind: "ul" | "ol"; items: string[] };

export function renderMarkdown(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const html: string[] = [];
  let paragraph: string[] = [];
  let list: ListState | null = null;
  let quote: string[] = [];
  let table: string[] = [];
  let codeBlock: string[] | null = null;
  let codeLang = "";

  const flushParagraph = () => {
    if (paragraph.length) {
      html.push(`<p>${renderInline(paragraph.join(" "))}</p>`);
      paragraph = [];
    }
  };
  const flushList = () => {
    if (list) {
      const items = list.items.map((i) => `<li>${renderInline(i)}</li>`).join("");
      html.push(`<${list.kind}>${items}</${list.kind}>`);
      list = null;
    }
  };
  const flushQuote = () => {
    if (quote.length) {
      html.push(`<blockquote><p>${renderInline(quote.join(" "))}</p></blockquote>`);
      quote = [];
    }
  };
  const flushTable = () => {
    if (!table.length) return;
    // A real GFM table needs a header row + separator; anything else
    // renders as ordinary paragraph text instead of being dropped.
    if (table.length >= 2 && isTableSeparator(table[1])) {
      html.push(renderTable(table));
    } else {
      html.push(`<p>${renderInline(table.join(" "))}</p>`);
    }
    table = [];
  };
  const flushAll = () => {
    flushParagraph();
    flushList();
    flushQuote();
    flushTable();
  };

  for (const rawLine of lines) {
    // Fenced code blocks swallow everything until the closing fence.
    const fence = rawLine.match(/^```(\S*)\s*$/);
    if (codeBlock !== null) {
      if (fence) {
        const cls = codeLang ? ` class="language-${escapeHtml(codeLang)}"` : "";
        html.push(`<pre><code${cls}>${codeBlock.join("\n")}</code></pre>`);
        codeBlock = null;
        codeLang = "";
      } else {
        codeBlock.push(escapeHtml(rawLine));
      }
      continue;
    }
    if (fence) {
      flushAll();
      codeBlock = [];
      codeLang = fence[1];
      continue;
    }

    const line = escapeHtml(rawLine.trimEnd());
    const trimmed = line.trim();

    if (!trimmed) {
      flushAll();
      continue;
    }

    const heading = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flushAll();
      const level = heading[1].length;
      html.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
      continue;
    }

    if (/^(-{3,}|\*{3,})$/.test(trimmed)) {
      flushAll();
      html.push("<hr />");
      continue;
    }

    // Table rows buffer until the block ends (any non-| line flushes).
    if (trimmed.startsWith("|")) {
      flushParagraph();
      flushList();
      flushQuote();
      table.push(trimmed);
      continue;
    }
    if (table.length) flushTable();

    const quoted = trimmed.match(/^&gt;\s?(.*)$/);
    if (quoted) {
      flushParagraph();
      flushList();
      quote.push(quoted[1]);
      continue;
    }

    const unordered = trimmed.match(/^[-*]\s+(.*)$/);
    if (unordered) {
      flushParagraph();
      flushQuote();
      if (!list || list.kind !== "ul") {
        flushList();
        list = { kind: "ul", items: [] };
      }
      list.items.push(unordered[1]);
      continue;
    }

    const ordered = trimmed.match(/^\d+\.\s+(.*)$/);
    if (ordered) {
      flushParagraph();
      flushQuote();
      if (!list || list.kind !== "ol") {
        flushList();
        list = { kind: "ol", items: [] };
      }
      list.items.push(ordered[1]);
      continue;
    }

    flushList();
    flushQuote();
    paragraph.push(trimmed);
  }

  // An unterminated fence still renders as a code block rather than
  // silently dropping content.
  if (codeBlock !== null) {
    const cls = codeLang ? ` class="language-${escapeHtml(codeLang)}"` : "";
    html.push(`<pre><code${cls}>${codeBlock.join("\n")}</code></pre>`);
  }
  flushAll();

  return html.join("\n");
}

/**
 * Markdown stripped to plain text (meta descriptions, RSS summaries).
 * Collapses whitespace; keeps link/image alt text.
 */
export function markdownToPlainText(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\|?[\s:|-]+\|?$/gm, " ")
    .replace(/[#>*`_~|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
