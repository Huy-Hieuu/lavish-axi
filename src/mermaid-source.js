import crypto from "node:crypto";

import { parse, serializeOuter } from "parse5";

import { extractDiagramDesignModel, isDiagramSvg } from "./diagram-design-model.js";
import { libraryIconSignature } from "./whiteboard-libraries.js";

// Server-side extraction of editable diagram sources from raw artifact HTML.
//
// Two kinds of diagram become whiteboards. Mermaid: the design snippet
// (`lavish-axi design`) renders elements with class="mermaid" via
// `mermaid.run(...)`, replacing each element's text content with a rendered
// SVG in the live DOM. diagram-design: an inline `<svg data-lavish-diagram>`
// that marks its nodes, edges, and zones (see diagram-design-model.js). The
// artifact file on disk still holds the original sources, so the server - which
// already reads the file for every artifact route - is the authoritative place
// to recover them. Diagrams are identified by their position among both kinds
// in document order, matching
// `document.querySelectorAll(".mermaid, svg[data-lavish-diagram]")` in the browser.

// Decode the entity forms that matter for Mermaid syntax (`--&gt;`, `&quot;...`).
// Numeric references are included so authored `&#39;` quotes survive.
export function decodeHtmlEntities(text) {
  return String(text)
    .replace(/&#(\d+);/g, (_, code) => safeFromCodePoint(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, code) => safeFromCodePoint(Number.parseInt(code, 16)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function safeFromCodePoint(code) {
  return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
}

function hasMermaidClass(value) {
  return value.split(/[\t\n\f\r ]+/).includes("mermaid");
}

function elementHasMermaidClass(node) {
  const classAttribute = Array.isArray(node.attrs)
    ? node.attrs.find((attribute) => attribute.name.toLowerCase() === "class")
    : null;
  return Boolean(classAttribute && hasMermaidClass(classAttribute.value));
}

function textContent(node) {
  if (node.nodeName === "#text") return String(node.value || "");
  // Mermaid treats <br/> inside a quoted label as a meaningful line break.
  // parse5 represents it as an empty element, so a plain text-content walk
  // would silently join the text on either side ("OBJECTIVE:do the thing").
  if (node.tagName === "br") return "<br/>";
  return Array.isArray(node.childNodes) ? node.childNodes.map(textContent).join("") : "";
}

// Extract diagram sources from raw artifact HTML in document order. Returns
// `[{ index, kind, source }]` where `index` matches the element's position
// among diagram elements (the browser-side `diagramIndex`). A diagram-design
// entry's `source` is the <svg> markup (its staleness identity) and it also
// carries the `model` the whiteboard converts.
export function extractDiagramSources(html) {
  const sources = [];

  function visit(node) {
    if (!Array.isArray(node.childNodes)) return;
    for (const child of node.childNodes) {
      if (child.tagName && elementHasMermaidClass(child)) {
        sources.push({
          index: sources.length,
          kind: "mermaid",
          source: normalizeMermaidSource(textContent(child)),
        });
      } else if (isDiagramSvg(child)) {
        sources.push({
          index: sources.length,
          kind: "diagram-design",
          source: normalizeMermaidSource(serializeOuter(child)),
          model: extractDiagramDesignModel(child),
        });
      }
      visit(child);
    }
  }

  visit(parse(String(html || "")));
  return sources;
}

// Trim outer blank lines but preserve inner indentation - Mermaid cares about
// line structure, and the hash must be stable across incidental whitespace at
// the edges of the HTML element.
export function normalizeMermaidSource(source) {
  return String(source || "")
    .replace(/^[ \t]*\r?\n/, "")
    .trimEnd();
}

// Stable identity for "did the underlying diagram change" staleness checks.
export function mermaidSourceHash(source) {
  return crypto.createHash("sha256").update(normalizeMermaidSource(source)).digest("hex").slice(0, 16);
}

// The whiteboard's staleness hash. A diagram with `%% lavish-icon` lines also
// depends on the library items they name, so a changed item re-converts an
// unmodified scene; every other diagram keeps its plain source hash.
export function whiteboardSourceHash(source, libraries) {
  const signature = libraryIconSignature(source, libraries);
  if (!signature) return mermaidSourceHash(source);
  return crypto
    .createHash("sha256")
    .update(`${normalizeMermaidSource(source)}\n${signature}`)
    .digest("hex")
    .slice(0, 16);
}
