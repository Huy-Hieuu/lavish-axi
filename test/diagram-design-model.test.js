import assert from "node:assert/strict";
import test from "node:test";

import { parse } from "parse5";

import { DIAGRAM_EDIT_CONTRACT_SNIPPET } from "../src/design-reference.js";
import { extractDiagramDesignModel, isDiagramSvg, parseTransform } from "../src/diagram-design-model.js";

function firstDiagramSvg(html) {
  let found = null;
  (function visit(/** @type {any} */ node) {
    for (const child of node.childNodes || []) {
      if (found) return;
      if (isDiagramSvg(child)) found = child;
      else visit(child);
    }
  })(parse(html));
  return found;
}

function model(svgMarkup) {
  return extractDiagramDesignModel(firstDiagramSvg(`<body>${svgMarkup}</body>`));
}

// Shaped like diagram-design's architecture template: a paper-colored mask
// under each node, a stroked tinted box, a bold name, a mono sublabel, and a
// small type tag; zones are faint dashed rects with a mono label.
const ARCHITECTURE = `
<svg data-lavish-diagram="architecture" viewBox="0 0 1000 400" aria-label="Fallback label">
  <title>Content pipeline</title>
  <defs><marker id="arrow"><polygon points="0 0, 8 3, 0 6"/></marker></defs>
  <g data-lavish-zone="edge">
    <rect x="20" y="20" width="460" height="200" fill="none" stroke="#9aa0ab" stroke-dasharray="4 4"/>
    <text x="32" y="38" font-size="9">EDGE ZONE</text>
    <g data-lavish-node="cdn" data-lavish-kind="edge">
      <title>Cloudflare CDN</title>
      <rect x="60" y="80" width="128" height="64" fill="#fffbf3"/>
      <rect x="60" y="80" width="128" height="64" rx="6" fill="rgba(79,93,117,0.10)" stroke="#4f5d75"/>
      <rect x="64" y="84" width="30" height="12" fill="#4f5d75" stroke="#4f5d75"/>
      <text x="180" y="140" font-size="32" font-weight="600">01</text>
      <text x="124" y="110" font-size="12" font-weight="600">Cloudflare</text>
      <text x="124" y="126" font-size="9">cache + WAF</text>
    </g>
  </g>
  <g data-lavish-node="api" data-lavish-kind="backend" transform="translate(300 0)">
    <rect x="0" y="80" width="140" height="60" stroke="#111" style="fill:#f5f0e8"/>
    <text x="70" y="114" style="font-weight: 700">API</text>
  </g>
  <g data-lavish-node="db" data-lavish-label="Postgres">
    <circle cx="700" cy="110" r="40" stroke="#111" fill="none"/>
    <text x="700" y="114">pg</text>
  </g>
  <g data-lavish-node="gate"><polygon points="860,70 900,110 860,150 820,110" stroke="#111"/><text x="860" y="114">ok?</text></g>
  <g data-lavish-edge="cdn->api"><line x1="188" y1="112" x2="300" y2="110" stroke="#4f5d75" marker-end="url(#arrow)"/></g>
  <g data-lavish-edge="api -> db"><path d="M440 110 C 520 110, 560 110, 660 110" stroke="#4f5d75" stroke-dasharray="5,4"/><text x="550" y="100">reads</text></g>
  <g data-lavish-edge="api->db"><path d="M440 120 L 660 120" stroke="#4f5d75"/></g>
  <g data-lavish-edge="api->ghost"><line x1="0" y1="0" x2="1" y2="1"/></g>
  <g data-lavish-node="api"><rect x="10" y="300" width="80" height="40" stroke="#111"/><text x="50" y="324">API copy</text></g>
</svg>`;

test("extractDiagramDesignModel reads nodes, zones, and edges from the edit contract", () => {
  const result = model(ARCHITECTURE);
  assert.equal(result.type, "architecture");
  assert.equal(result.title, "Content pipeline");
  assert.deepEqual(result.viewBox, { x: 0, y: 0, width: 1000, height: 400 });

  assert.deepEqual(
    result.nodes.map(({ id, kind, label, shape }) => ({ id, kind, label, shape })),
    [
      { id: "cdn", kind: "edge", label: "Cloudflare", shape: "rectangle" },
      { id: "api", kind: "backend", label: "API", shape: "rectangle" },
      { id: "db", kind: "node", label: "Postgres", shape: "ellipse" },
      { id: "gate", kind: "node", label: "ok?", shape: "diamond" },
      { id: "api#2", kind: "node", label: "API copy", shape: "rectangle" },
    ],
  );
  const [cdn, api, db] = result.nodes;
  // The stroked box sets the style, not the unstroked paper mask under it.
  assert.deepEqual(
    { x: cdn.x, y: cdn.y, width: cdn.width, height: cdn.height, fill: cdn.fill, stroke: cdn.stroke },
    { x: 60, y: 80, width: 128, height: 64, fill: "rgba(79,93,117,0.10)", stroke: "#4f5d75" },
  );
  // Group transforms resolve into the <svg>'s coordinates; style beats attributes.
  assert.deepEqual([api.x, api.y, api.fill], [300, 80, "#f5f0e8"]);
  assert.deepEqual([db.x, db.y, db.width, db.height], [660, 70, 80, 80]);

  // A node nested in a zone group belongs to the node, not the zone label.
  assert.deepEqual(result.zones, [
    { id: "edge", label: "EDGE ZONE", x: 20, y: 20, width: 460, height: 200, fill: "none", stroke: "#9aa0ab" },
  ]);

  assert.deepEqual(
    result.edges.map(({ id, from, to, label, dashed }) => ({ id, from, to, label, dashed })),
    [
      { id: "cdn->api", from: "cdn", to: "api", label: "", dashed: false },
      { id: "api->db", from: "api", to: "db", label: "reads", dashed: true },
      { id: "api->db#2", from: "api", to: "db", label: "", dashed: false },
    ],
  );
  assert.deepEqual(result.skipped, { edges: 1 });
});

test("extractDiagramDesignModel falls back to aria-label and tolerates an empty diagram", () => {
  const result = model(`<svg data-lavish-diagram="" aria-label="Empty"></svg>`);
  assert.deepEqual(result, {
    type: "",
    title: "Empty",
    viewBox: null,
    nodes: [],
    edges: [],
    zones: [],
    skipped: { edges: 0 },
  });
});

test("extractDiagramDesignModel places a text-only node from its text", () => {
  const [node] = model(
    `<svg data-lavish-diagram="flow"><g data-lavish-node="a"><text x="100" y="50" font-size="10">Hello</text></g></svg>`,
  ).nodes;
  assert.equal(node.label, "Hello");
  assert.ok(node.x < 100 && node.x + node.width > 100);
  assert.ok(node.y < 50 && node.y + node.height >= 50);
});

test("parseTransform composes translate, scale, and matrix in order", () => {
  assert.deepEqual(parseTransform("translate(10 20) scale(2)"), [2, 0, 0, 2, 10, 20]);
  assert.deepEqual(parseTransform("matrix(1 0 0 1 5 6) translate(1,1)"), [1, 0, 0, 1, 6, 7]);
  assert.deepEqual(parseTransform(""), [1, 0, 0, 1, 0, 0]);
});

test("the documented edit contract example yields a complete model", () => {
  const result = model(DIAGRAM_EDIT_CONTRACT_SNIPPET);
  assert.deepEqual(
    result.nodes.map(({ id, kind, label }) => [id, kind, label]),
    [
      ["cdn", "edge", "CDN"],
      ["api", "backend", "Orders API"],
    ],
  );
  assert.deepEqual(
    result.edges.map(({ from, to, label }) => [from, to, label]),
    [["cdn", "api", "HTTPS"]],
  );
  assert.deepEqual(
    result.zones.map(({ id, label }) => [id, label]),
    [["edge", "EDGE"]],
  );
  assert.deepEqual(result.skipped, { edges: 0 });
});
