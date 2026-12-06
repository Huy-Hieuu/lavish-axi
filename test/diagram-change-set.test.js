import assert from "node:assert/strict";
import test from "node:test";

import {
  buildDiagramChangeSet,
  CHANGE_SET_LIMITS,
  describeDiagramChangeSet,
  diagramChangeCount,
  diagramModelToSkeletons,
  diagramNodeKinds,
  normalizeDiagramChangeSet,
  freeSpotNear,
  nodeSkeletonLike,
} from "../src/diagram-change-set.js";

// Plain stand-ins for the Excalidraw elements the frame converts from a
// diagram-design model: identity rides in customData.lavishDiagram.
function node(id, x, y, opts = {}) {
  const { kind = "service", ...rest } = opts;
  return {
    id: `node:${id}`,
    type: "rectangle",
    x,
    y,
    width: 120,
    height: 60,
    backgroundColor: "#ffffff",
    strokeColor: "#111111",
    groupIds: [],
    customData: { lavishDiagram: { role: "node", id, kind } },
    ...rest,
  };
}

function label(containerId, text) {
  return { id: `${containerId}:label`, type: "text", containerId, text, x: 0, y: 0, width: 10, height: 10 };
}

function edge(id, from, to, opts = {}) {
  return {
    id: `edge:${id}`,
    type: "arrow",
    x: 0,
    y: 0,
    width: 10,
    height: 10,
    startBinding: from ? { elementId: `node:${from}` } : null,
    endBinding: to ? { elementId: `node:${to}` } : null,
    customData: { lavishDiagram: { role: "edge", id } },
    ...opts,
  };
}

function zone(id, x, y, width, height) {
  return {
    id: `zone:${id}`,
    type: "rectangle",
    x,
    y,
    width,
    height,
    customData: { lavishDiagram: { role: "zone", id } },
  };
}

function withLabels(elements, labels) {
  return [...elements, ...Object.entries(labels).map(([id, text]) => label(id, text))];
}

// Two zones side by side; web and api in "app", db in "data".
function baseline() {
  return withLabels(
    [
      zone("app", 0, 0, 400, 300),
      zone("data", 500, 0, 400, 300),
      edge("web->api", "web", "api"),
      edge("api->db", "api", "db"),
      node("web", 40, 40, { kind: "frontend" }),
      node("api", 40, 180),
      node("db", 600, 120, { kind: "store" }),
    ],
    {
      "zone:app": "App",
      "zone:data": "Data",
      "node:web": "Web",
      "node:api": "API",
      "node:db": "Postgres",
      "edge:api->db": "reads",
    },
  );
}

function edit(elements, changes) {
  return elements.map((element) => (changes[element.id] ? { ...element, ...changes[element.id] } : element));
}

test("an untouched scene has no changes", () => {
  const changes = buildDiagramChangeSet(baseline(), baseline(), { kind: "diagram-design" });
  assert.equal(diagramChangeCount(changes), 0);
  assert.equal(changes.kind, "diagram-design");
  assert.deepEqual(describeDiagramChangeSet(changes), ["No structural diagram changes (layout or view only)."]);
});

test("moving the whole diagram or nudging a node is not a move", () => {
  const shifted = baseline().map((element) =>
    element.type === "text" ? element : { ...element, x: element.x + 300, y: element.y - 120 },
  );
  assert.equal(diagramChangeCount(buildDiagramChangeSet(baseline(), shifted)), 0);
  const nudged = edit(baseline(), { "node:api": { x: 55, y: 190 } });
  assert.equal(diagramChangeCount(buildDiagramChangeSet(baseline(), nudged)), 0);
});

test("a node dragged into another zone is a meaningful move", () => {
  const moved = edit(baseline(), { "node:api": { x: 600, y: 10 } });
  const changes = buildDiagramChangeSet(baseline(), moved, { kind: "diagram-design" });
  assert.deepEqual(changes.nodes.moved, [
    {
      id: "api",
      label: "API",
      zoneFrom: { id: "app", label: "App" },
      zoneTo: { id: "data", label: "Data" },
      near: { id: "db", label: "Postgres", side: "above" },
    },
  ]);
  assert.deepEqual(describeDiagramChangeSet(changes), ['Move node "API" (api) from zone "App" to zone "Data"']);
});

test("a large drift inside the same zone reports where the node went", () => {
  const moved = edit(baseline(), { "node:web": { x: 250, y: 180 } });
  const changes = buildDiagramChangeSet(baseline(), moved);
  assert.equal(changes.nodes.moved.length, 1);
  assert.deepEqual(changes.nodes.moved[0].near, { id: "api", label: "API", side: "right of" });
  assert.deepEqual(changes.nodes.moved[0].zoneFrom, changes.nodes.moved[0].zoneTo);
  assert.deepEqual(describeDiagramChangeSet(changes), ['Move node "Web" (web) to right of "API" (api)']);
});

test("added nodes and edges reference new nodes by label and existing nodes by id", () => {
  // A duplicate (Ctrl+D) copies the original's customData, but it is still new.
  const cache = node("api", 640, 20, { id: "dup-1" });
  const edited = [
    ...baseline(),
    cache,
    label("dup-1", "Redis"),
    edge("new-edge", null, null, {
      id: "arrow-1",
      startBinding: { elementId: "node:api" },
      endBinding: { elementId: "dup-1" },
      strokeStyle: "dashed",
      customData: undefined,
    }),
    label("arrow-1", "cache"),
  ];
  const changes = buildDiagramChangeSet(baseline(), edited, { kind: "diagram-design" });
  assert.deepEqual(changes.nodes.added, [
    {
      label: "Redis",
      kind: "service",
      zone: { id: "data", label: "Data" },
      near: { id: "db", label: "Postgres", side: "above" },
    },
  ]);
  assert.deepEqual(changes.edges.added, [
    { from: { id: "api", label: "API" }, to: { id: null, label: "Redis" }, label: "cache", dashed: true },
  ]);
  assert.deepEqual(describeDiagramChangeSet(changes), [
    'Add node "Redis" (kind service) in zone "Data", above "Postgres" (db)',
    'Add edge "API" (api) -> new node "Redis" labelled "cache" (dashed)',
  ]);
});

test("removing a node takes its now-dangling edges with it", () => {
  // Excalidraw deletes the box and its label but keeps the arrows, unbound.
  const edited = edit(baseline(), {
    "node:db": { isDeleted: true },
    "node:db:label": { isDeleted: true },
    "edge:api->db": { endBinding: null },
  });
  const changes = buildDiagramChangeSet(baseline(), edited);
  assert.deepEqual(changes.nodes.removed, [{ id: "db", label: "Postgres" }]);
  assert.deepEqual(changes.edges.removed, [
    { id: "api->db", from: { id: "api", label: "API" }, to: { id: "db", label: "Postgres" }, label: "reads" },
  ]);
  assert.deepEqual(changes.edges.reconnected, []);
});

test("renames, relabels, reconnects, and disconnects are reported against source ids", () => {
  const edited = edit(baseline(), {
    "node:api:label": { text: "API gateway" },
    "edge:api->db:label": { text: "writes" },
    "edge:web->api": { endBinding: { elementId: "node:db" } },
  });
  const changes = buildDiagramChangeSet(baseline(), edited);
  assert.deepEqual(changes.nodes.renamed, [{ id: "api", from: "API", to: "API gateway" }]);
  assert.deepEqual(changes.edges.relabeled, [
    {
      id: "api->db",
      from: { id: "api", label: "API gateway" },
      to: { id: "db", label: "Postgres" },
      before: "reads",
      after: "writes",
    },
  ]);
  assert.deepEqual(changes.edges.reconnected, [
    {
      id: "web->api",
      label: "",
      before: { from: { id: "web", label: "Web" }, to: { id: "api", label: "API" } },
      after: { from: { id: "web", label: "Web" }, to: { id: "db", label: "Postgres" } },
    },
  ]);

  const disconnected = edit(baseline(), { "edge:web->api": { endBinding: null } });
  const lines = describeDiagramChangeSet(buildDiagramChangeSet(baseline(), disconnected));
  assert.deepEqual(lines, [
    'Reconnect edge "web->api": "Web" (web) -> "API" (api) becomes "Web" (web) -> (unconnected)',
  ]);
});

test("groups, notes, drawings, and other shapes are summarized", () => {
  const edited = [
    ...edit(baseline(), { "node:web": { groupIds: ["g1"] }, "node:api": { groupIds: ["g1"] } }),
    { id: "note-1", type: "text", text: "split this service", x: 600, y: 320, width: 100, height: 20 },
    { id: "ink-1", type: "freedraw", x: 0, y: 0, width: 5, height: 5 },
    { id: "img-1", type: "image", x: 0, y: 0, width: 5, height: 5 },
  ];
  const changes = buildDiagramChangeSet(baseline(), edited);
  assert.deepEqual(changes.groups.added, [
    {
      members: [
        { id: "web", label: "Web" },
        { id: "api", label: "API" },
      ],
    },
  ]);
  assert.deepEqual(changes.notes, [
    { text: "split this service", near: { id: "db", label: "Postgres", side: "below" } },
  ]);
  assert.equal(changes.drawings, 1);
  assert.equal(changes.other, 1);
  assert.deepEqual(describeDiagramChangeSet(changes), [
    'Group nodes "Web" (web), "API" (api)',
    'Reviewer note below "Postgres" (db): "split this service"',
    "Drew 1 freehand mark (see the PNG preview)",
    "Added 1 other shape (see the PNG preview)",
  ]);
});

test("Mermaid scenes use element ids, shape types, and subgraph rectangles as zones", () => {
  const mermaid = [
    { id: "box", type: "rectangle", x: 0, y: 0, width: 300, height: 200, groupIds: ["subgraph_group_box"] },
    label("box", "Backend"),
    { id: "A", type: "rectangle", x: 20, y: 40, width: 100, height: 40, groupIds: ["subgraph_group_box"] },
    label("A", "Alpha"),
    { id: "B", type: "diamond", x: 500, y: 40, width: 100, height: 40, groupIds: [] },
    label("B", "Beta"),
    {
      id: "A_B_0",
      type: "arrow",
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      startBinding: { elementId: "A" },
      endBinding: { elementId: "B" },
    },
  ];
  const edited = edit(mermaid, { B: { x: 150, y: 120 }, "B:label": { text: "Beta v2" } });
  const changes = buildDiagramChangeSet(mermaid, edited, { kind: "mermaid" });
  assert.deepEqual(changes.nodes.renamed, [{ id: "B", from: "Beta", to: "Beta v2" }]);
  assert.deepEqual(changes.nodes.moved[0].zoneTo, { id: "box", label: "Backend" });
  assert.deepEqual(changes.groups, { added: [], removed: [] });
  assert.deepEqual(diagramNodeKinds(mermaid), [
    { kind: "rectangle", sampleId: "A", count: 1 },
    { kind: "diamond", sampleId: "B", count: 1 },
  ]);
});

test("change sets are capped and normalization keeps the built shape", () => {
  const many = [...baseline()];
  for (let i = 0; i < CHANGE_SET_LIMITS.items + 5; i += 1) {
    many.push(node(`n${i}`, 2000 + i * 200, 2000, { id: `new-${i}` }), label(`new-${i}`, `N${i}`));
  }
  const changes = buildDiagramChangeSet(baseline(), many, { kind: "diagram-design" });
  assert.equal(changes.nodes.added.length, CHANGE_SET_LIMITS.items);
  assert.equal(changes.truncated, true);
  assert.deepEqual(normalizeDiagramChangeSet(changes), changes);
  const lines = describeDiagramChangeSet(changes);
  assert.equal(lines.at(-1), "More changes than the change set holds; open the scene file for the rest.");
});

test("normalizeDiagramChangeSet bounds untrusted input to the fixed shape", () => {
  assert.equal(normalizeDiagramChangeSet(null), null);
  assert.equal(normalizeDiagramChangeSet([]), null);
  const normalized = normalizeDiagramChangeSet({
    kind: "visio",
    nodes: { added: [{ label: "x".repeat(500), near: { id: 7, label: "A", side: "inside" }, extra: true }, "junk"] },
    edges: { added: [{ from: "api", to: { id: "", label: "B" }, dashed: "yes" }] },
    drawings: -4,
    other: "3",
    truncated: "true",
  });
  assert.equal(normalized.kind, "mermaid");
  assert.deepEqual(normalized.nodes.added, [
    {
      label: "x".repeat(CHANGE_SET_LIMITS.text),
      kind: "",
      zone: null,
      near: { id: "7", label: "A", side: "right of" },
    },
  ]);
  assert.deepEqual(normalized.edges.added, [{ from: null, to: { id: null, label: "B" }, label: "", dashed: false }]);
  assert.deepEqual([normalized.drawings, normalized.other, normalized.truncated], [0, 3, false]);
  assert.deepEqual(normalized.groups, { added: [], removed: [] });
});

test("diagramModelToSkeletons paints zones, then edges, then nodes with diagram identity", () => {
  const skeletons = diagramModelToSkeletons(
    {
      zones: [{ id: "app", label: "App", x: 0, y: 0, width: 600, height: 300, stroke: "var(--muted)" }],
      nodes: [
        {
          id: "a",
          kind: "service",
          label: "A",
          shape: "rectangle",
          x: 20,
          y: 100,
          width: 100,
          height: 60,
          fill: "#fff",
          stroke: "#111",
        },
        {
          id: "b",
          kind: "store",
          label: "",
          shape: "ellipse",
          x: 400,
          y: 120,
          width: 20,
          height: 20,
          fill: "none",
          stroke: "",
        },
      ],
      edges: [
        { id: "a->b", from: "a", to: "b", label: "reads", dashed: true },
        { id: "a->ghost", from: "a", to: "ghost", label: "" },
      ],
    },
    { fontFamily: 2 },
  );
  assert.deepEqual(
    skeletons.map((skeleton) => [skeleton.type, skeleton.id, skeleton.customData.lavishDiagram.role]),
    [
      ["rectangle", "zone:app", "zone"],
      ["arrow", "edge:a->b", "edge"],
      ["rectangle", "node:a", "node"],
      ["ellipse", "node:b", "node"],
    ],
  );
  const [zoneSkeleton, arrow, a, b] = skeletons;
  assert.equal(zoneSkeleton.strokeColor, "#6b7280");
  assert.deepEqual(
    [arrow.start, arrow.end, arrow.strokeStyle, arrow.label.text],
    [{ id: "node:a" }, { id: "node:b" }, "dashed", "reads"],
  );
  // The arrow leaves A's right edge and stops at B's left edge.
  assert.deepEqual([arrow.x, arrow.y], [120, 130]);
  assert.deepEqual(arrow.points[1], [b.x - 120, 0]);
  assert.deepEqual(
    [a.backgroundColor, a.strokeColor, a.label],
    ["#fff", "#111", { text: "A", fontSize: 16, strokeColor: "#1f2937", fontFamily: 2 }],
  );
  // Tiny nodes grow around their center; an empty label falls back to the id.
  assert.deepEqual(
    [b.width, b.height, b.x, b.y, b.backgroundColor, b.label.text],
    [60, 32, 380, 114, "transparent", "b"],
  );
  // `scale` enlarges the SVG's user units before the minimum-size rule.
  const [scaled] = diagramModelToSkeletons(
    { nodes: [{ id: "a", x: 10, y: 20, width: 100, height: 60 }] },
    { scale: 1.5 },
  );
  assert.deepEqual([scaled.x, scaled.y, scaled.width, scaled.height], [15, 30, 150, 90]);
});

test("nodeSkeletonLike copies the look and kind of a sample node", () => {
  const sample = node("db", 0, 0, { kind: "store", roundness: { type: 3 } });
  const skeleton = nodeSkeletonLike(
    sample,
    { fontSize: 14, fontFamily: 2, strokeColor: "#222" },
    { x: 100, y: 100, label: "Cache" },
  );
  assert.deepEqual(skeleton, {
    type: "rectangle",
    x: 40,
    y: 70,
    width: 120,
    height: 60,
    strokeColor: "#111111",
    backgroundColor: "#ffffff",
    fillStyle: "solid",
    strokeWidth: 1,
    strokeStyle: "solid",
    roughness: 0,
    roundness: { type: 3 },
    label: { text: "Cache", fontSize: 14, fontFamily: 2, strokeColor: "#222" },
    customData: { lavishDiagram: { role: "node", kind: "store" } },
  });
});

test("freeSpotNear moves a new component off existing nodes but not off zones", () => {
  const size = { width: 100, height: 60 };
  const zoneShape = {
    id: "zone",
    type: "rectangle",
    x: -500,
    y: -500,
    width: 1000,
    height: 1000,
    customData: { lavishDiagram: { role: "zone", id: "z" } },
  };
  // Open space inside a zone keeps the requested center.
  assert.deepEqual(freeSpotNear([zoneShape], { x: 0, y: 0 }, size), { x: 0, y: 0 });
  // A node at the center pushes the component one grid step away, clear of it.
  const blocker = node("a", -60, -40, { width: 120, height: 80 });
  const spot = freeSpotNear([zoneShape, blocker], { x: 0, y: 0 }, size);
  assert.notDeepEqual(spot, { x: 0, y: 0 });
  assert.ok(Math.abs(spot.x) >= 60 + 50 || Math.abs(spot.y) >= 40 + 30, JSON.stringify(spot));
  // A deleted node is not an obstacle.
  assert.deepEqual(freeSpotNear([{ ...blocker, isDeleted: true }], { x: 0, y: 0 }, size), { x: 0, y: 0 });
});
