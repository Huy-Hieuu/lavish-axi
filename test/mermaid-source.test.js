import assert from "node:assert/strict";
import test from "node:test";

import {
  decodeHtmlEntities,
  extractDiagramSources,
  mermaidSourceHash,
  normalizeMermaidSource,
} from "../src/mermaid-source.js";

test("extractDiagramSources finds .mermaid elements in document order", () => {
  const html = `<html><body>
    <pre class="mermaid">flowchart TD
  A --> B</pre>
    <p>prose</p>
    <div class="mermaid">sequenceDiagram
  A->>B: hi</div>
  </body></html>`;
  const sources = extractDiagramSources(html);
  assert.equal(sources.length, 2);
  assert.equal(sources[0].index, 0);
  assert.equal(sources[0].source, "flowchart TD\n  A --> B");
  assert.equal(sources[1].index, 1);
  assert.equal(sources[1].source, "sequenceDiagram\n  A->>B: hi");
});

test("extractDiagramSources decodes HTML entities in diagram text", () => {
  const html = `<pre class="mermaid">flowchart LR
  A --&gt; B{&quot;ok?&quot;}
  B --&gt; C[&amp;done&#39;]</pre>`;
  const [diagram] = extractDiagramSources(html);
  assert.equal(diagram.source, `flowchart LR\n  A --> B{"ok?"}\n  B --> C[&done']`);
});

test("extractDiagramSources preserves text exactly as parsed by the browser", () => {
  const [diagram] = extractDiagramSources(`<div class="mermaid">graph TD; A --&amp;gt; B</div>`);
  assert.equal(diagram.source, "graph TD; A --&gt; B");
});

test("extractDiagramSources requires the exact mermaid class token", () => {
  const html = `
    <div class="mermaid-like">graph TD; X-->Y</div>
    <div class="not mermaid diagram">graph TD; A-->B</div>
    <div class="mermaidish">graph TD; P-->Q</div>`;
  const sources = extractDiagramSources(html);
  assert.equal(sources.length, 1);
  assert.equal(sources[0].source, "graph TD; A-->B");
});

test("extractDiagramSources ignores commented-out diagrams so indexes match the browser", () => {
  const html = `
    <!-- <div class="mermaid">graph TD; HIDDEN-->X</div> -->
    <div class="mermaid">graph TD; A-->B</div>`;
  const sources = extractDiagramSources(html);
  assert.equal(sources.length, 1);
  assert.equal(sources[0].index, 0);
  assert.equal(sources[0].source, "graph TD; A-->B");
});

test("extractDiagramSources strips stray inner markup", () => {
  const html = `<div class="mermaid">graph TD; A-->B<span></span></div>`;
  assert.equal(extractDiagramSources(html)[0].source, "graph TD; A-->B");
});

test("extractDiagramSources preserves line breaks inside Mermaid labels", () => {
  const html = `<div class="mermaid">flowchart TD
  A["OBJECTIVE:<br/>do the thing"]</div>`;
  assert.equal(
    extractDiagramSources(html)[0].source,
    `flowchart TD
  A["OBJECTIVE:<br/>do the thing"]`,
  );
});

test("extractDiagramSources handles single-quoted class attributes and empty input", () => {
  assert.equal(extractDiagramSources(`<div class='mermaid x'>graph TD; A-->B</div>`).length, 1);
  assert.deepEqual(extractDiagramSources(""), []);
  assert.deepEqual(extractDiagramSources(null), []);
});

test("extractDiagramSources follows HTML class attribute casing and quoting", () => {
  const html = `<div class=mermaid>graph TD; A-->B</div>
    <div CLASS="diagram mermaid">graph TD; B-->C</div>
    <div class=mermaid-like>graph TD; C-->D</div>`;
  const sources = extractDiagramSources(html);
  assert.deepEqual(
    sources.map(({ source }) => source),
    ["graph TD; A-->B", "graph TD; B-->C"],
  );
});

test("extractDiagramSources ignores raw-text and template markup", () => {
  const html = `<script>const example = '<div class="mermaid">graph TD; SCRIPT-->X</div>';</script>
    <template><div class="mermaid">graph TD; TEMPLATE-->X</div></template>
    <style>.example::after { content: '<div class="mermaid">'; }</style>
    <div class="mermaid">graph TD; A-->B</div>`;
  assert.deepEqual(extractDiagramSources(html), [{ index: 0, kind: "mermaid", source: "graph TD; A-->B" }]);
});

test("extractDiagramSources indexes Mermaid and diagram-design SVGs together in document order", () => {
  const html = `<body>
    <svg viewBox="0 0 10 10"><rect width="4" height="4"/></svg>
    <div class="mermaid">graph TD; A-->B</div>
    <svg data-lavish-diagram="architecture" viewBox="0 0 400 200">
      <g data-lavish-node="api"><rect x="10" y="10" width="100" height="40" stroke="#111"/><text x="60" y="34">API</text></g>
    </svg>
    <pre class="mermaid">graph LR; C-->D</pre>
  </body>`;
  const sources = extractDiagramSources(html);
  assert.deepEqual(
    sources.map(({ index, kind }) => [index, kind]),
    [
      [0, "mermaid"],
      [1, "diagram-design"],
      [2, "mermaid"],
    ],
  );
  assert.match(sources[1].source, /^<svg data-lavish-diagram="architecture"/);
  assert.deepEqual(
    sources[1].model.nodes.map(({ id, label }) => [id, label]),
    [["api", "API"]],
  );
  assert.equal(sources[0].model, undefined);
});

test("normalizeMermaidSource trims outer blank space but keeps inner structure", () => {
  assert.equal(normalizeMermaidSource("\n  flowchart TD\n    A --> B\n  "), "  flowchart TD\n    A --> B");
  assert.equal(normalizeMermaidSource(""), "");
});

test("mermaidSourceHash is stable across edge whitespace and differs across content", () => {
  const a = mermaidSourceHash("flowchart TD\n  A --> B");
  const b = mermaidSourceHash("\nflowchart TD\n  A --> B   \n");
  const c = mermaidSourceHash("flowchart TD\n  A --> C");
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^[0-9a-f]{16}$/);
});

test("decodeHtmlEntities decodes numeric references and double-encoded ampersands last", () => {
  assert.equal(decodeHtmlEntities("A&#39;s &#x2192; B"), "A's → B");
  assert.equal(decodeHtmlEntities("a &amp;&amp; b"), "a && b");
});
