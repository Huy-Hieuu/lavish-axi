// Structured change sets for edited diagrams.
//
// Pure helpers shared by the bundled whiteboard frame and the server, so
// nothing here touches a DOM, the filesystem, or Excalidraw itself. The frame
// converts a diagram into Excalidraw shapes, the reviewer edits them, and
// "Add changes" diffs the edited scene against the converted baseline into a
// change set: nodes and edges added, removed, renamed, reconnected, plus moves
// that change meaning. The agent receives the change set twice: as plain
// instruction lines in the prompt and as machine-readable JSON on the target.

import { LIBRARY_REF_CUSTOM_DATA_KEY } from "./whiteboard-libraries.js";

export const DIAGRAM_CUSTOM_DATA_KEY = "lavishDiagram";
export const DIAGRAM_KINDS = Object.freeze(["mermaid", "diagram-design"]);
export const CHANGE_SET_VERSION = 1;
export const CHANGE_SET_LIMITS = Object.freeze({ items: 60, text: 160, lines: 60, kinds: 12 });

// A node counts as moved only when it crossed a zone boundary or shifted this
// far relative to the rest of the diagram. Dragging everything together, or
// nudging one box a few pixels, changes nothing the agent should apply.
export const MEANINGFUL_MOVE_PX = 48;

const NODE_TYPES = new Set(["rectangle", "ellipse", "diamond"]);
const SIDES = new Set(["left of", "right of", "above", "below"]);
const SUBGRAPH_GROUP_PREFIX = "subgraph_group_";
const INK = "#1f2937";
const MUTED = "#6b7280";
const MIN_NODE_WIDTH = 60;
const MIN_NODE_HEIGHT = 32;

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function text(value) {
  const collapsed = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return collapsed.length > CHANGE_SET_LIMITS.text ? collapsed.slice(0, CHANGE_SET_LIMITS.text) : collapsed;
}

function finite(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function liveElements(elements) {
  return (Array.isArray(elements) ? elements : []).filter(
    (element) => isObject(element) && typeof element.type === "string" && !element.isDeleted,
  );
}

export function zoneElementId(id) {
  return `zone:${id}`;
}

export function nodeElementId(id) {
  return `node:${id}`;
}

export function edgeElementId(id) {
  return `edge:${id}`;
}

// Keep a color an SVG author wrote when Excalidraw's canvas can paint it as is.
// `none`, `currentColor`, CSS variables, and paint servers fall back.
function color(value, fallback) {
  const raw = String(value || "").trim();
  if (!raw || /^(none|currentcolor|inherit)$/i.test(raw) || /var\(|url\(/i.test(raw)) return fallback;
  return /^(#[0-9a-f]{3,8}|(rgb|rgba|hsl|hsla)\([^)]*\)|[a-z]+)$/i.test(raw) ? raw : fallback;
}

function center(box) {
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

// Where the ray from a box's center toward `toward` leaves the box.
function exitPoint(box, toward) {
  const c = center(box);
  const dx = toward.x - c.x;
  const dy = toward.y - c.y;
  if (dx === 0 && dy === 0) return c;
  const scale = Math.min(
    dx === 0 ? Infinity : box.width / 2 / Math.abs(dx),
    dy === 0 ? Infinity : box.height / 2 / Math.abs(dy),
  );
  return { x: c.x + dx * scale, y: c.y + dy * scale };
}

function scaledBox(item, scale) {
  return {
    x: finite(item.x) * scale,
    y: finite(item.y) * scale,
    width: Math.max(finite(item.width) * scale, 1),
    height: Math.max(finite(item.height) * scale, 1),
  };
}

function nodeBox(node, scale) {
  const box = scaledBox(node, scale);
  const width = Math.max(box.width, MIN_NODE_WIDTH);
  const height = Math.max(box.height, MIN_NODE_HEIGHT);
  return { x: box.x - (width - box.width) / 2, y: box.y - (height - box.height) / 2, width, height };
}

/**
 * Turn a diagram-design model (see diagram-design-model.js) into Excalidraw
 * element skeletons for `convertToExcalidrawElements(..., { regenerateIds: false })`.
 * Zones come first so they paint under nodes; every shape carries its diagram
 * identity in `customData.lavishDiagram` so the change set can name it later.
 * `scale` enlarges the SVG's user units: diagram-design draws small boxes with
 * small type, which read cramped next to Excalidraw's editing text sizes.
 * @param {any} model
 * @param {{ fontFamily?: number, scale?: number }} [options]
 * @returns {any[]}
 */
export function diagramModelToSkeletons(model, options = {}) {
  const { fontFamily } = options;
  const scale = Number(options.scale) > 0 ? Number(options.scale) : 1;
  const font = fontFamily === undefined ? {} : { fontFamily };
  const skeletons = [];
  const boxes = new Map();
  for (const zone of Array.isArray(model?.zones) ? model.zones : []) {
    skeletons.push({
      type: "rectangle",
      id: zoneElementId(zone.id),
      ...scaledBox(zone, scale),
      strokeColor: color(zone.stroke, MUTED),
      backgroundColor: "transparent",
      strokeStyle: "dashed",
      strokeWidth: 1,
      roughness: 0,
      roundness: { type: 3 },
      ...(zone.label
        ? { label: { text: zone.label, fontSize: 14, verticalAlign: "top", strokeColor: MUTED, ...font } }
        : {}),
      customData: { [DIAGRAM_CUSTOM_DATA_KEY]: { role: "zone", id: zone.id } },
    });
  }
  const nodeSkeletons = [];
  for (const node of Array.isArray(model?.nodes) ? model.nodes : []) {
    const box = nodeBox(node, scale);
    boxes.set(node.id, box);
    const shape = NODE_TYPES.has(node.shape) ? node.shape : "rectangle";
    nodeSkeletons.push({
      type: shape,
      id: nodeElementId(node.id),
      ...box,
      strokeColor: color(node.stroke, INK),
      backgroundColor: color(node.fill, "transparent"),
      fillStyle: "solid",
      strokeWidth: 1,
      strokeStyle: node.dashed ? "dashed" : "solid",
      roughness: 0,
      roundness: shape === "rectangle" ? { type: 3 } : null,
      // Labels stay ink-colored: a faint outline color would make them unreadable.
      label: { text: node.label || node.id, fontSize: 16, strokeColor: INK, ...font },
      customData: { [DIAGRAM_CUSTOM_DATA_KEY]: { role: "node", id: node.id, kind: node.kind || "node" } },
    });
  }
  for (const edge of Array.isArray(model?.edges) ? model.edges : []) {
    const from = boxes.get(edge.from);
    const to = boxes.get(edge.to);
    if (!from || !to) continue;
    let start;
    let points;
    if (edge.from === edge.to) {
      // A self-loop: out of the right side and back in through the top.
      const lift = from.height / 2 + 24;
      start = { x: from.x + from.width, y: from.y + from.height / 2 };
      points = [
        [0, 0],
        [32, 0],
        [32, -lift],
        [-from.width / 2, -lift],
        [-from.width / 2, -from.height / 2],
      ];
    } else {
      start = exitPoint(from, center(to));
      const end = exitPoint(to, center(from));
      points = [
        [0, 0],
        [end.x - start.x, end.y - start.y],
      ];
    }
    skeletons.push({
      type: "arrow",
      id: edgeElementId(edge.id),
      x: start.x,
      y: start.y,
      points,
      start: { id: nodeElementId(edge.from) },
      end: { id: nodeElementId(edge.to) },
      strokeColor: color(edge.stroke, MUTED),
      strokeStyle: edge.dashed ? "dashed" : "solid",
      strokeWidth: 1,
      roughness: 0,
      endArrowhead: "arrow",
      ...(edge.label ? { label: { text: edge.label, fontSize: 12, ...font } } : {}),
      customData: { [DIAGRAM_CUSTOM_DATA_KEY]: { role: "edge", id: edge.id } },
    });
  }
  // Arrows bind to nodes by id, and Excalidraw paints in array order: zones,
  // then edges, then nodes on top so arrowheads tuck under the boxes.
  return [...skeletons, ...nodeSkeletons];
}

function diagramData(element) {
  const data = element?.customData?.[DIAGRAM_CUSTOM_DATA_KEY];
  return isObject(data) ? data : null;
}

function isLibraryPart(element) {
  return typeof element?.customData?.[LIBRARY_REF_CUSTOM_DATA_KEY] === "string";
}

function isMermaidSubgraph(element) {
  return (
    element.type === "rectangle" &&
    Array.isArray(element.groupIds) &&
    element.groupIds.includes(`${SUBGRAPH_GROUP_PREFIX}${element.id}`)
  );
}

function classify(element) {
  const role = diagramData(element)?.role;
  if (isLibraryPart(element)) return "other";
  if (element.type === "text") return element.containerId ? "label" : "note";
  if (role === "zone" || isMermaidSubgraph(element)) return "zone";
  if (role === "edge" || element.type === "arrow") return "edge";
  if (role === "node" || NODE_TYPES.has(element.type)) return "node";
  if (element.type === "freedraw") return "drawing";
  return "other";
}

function boxOf(element) {
  return {
    x: finite(element.x),
    y: finite(element.y),
    width: Math.abs(finite(element.width)),
    height: Math.abs(finite(element.height)),
  };
}

// The graph a scene shows: nodes, edges, zones, and loose notes, each keyed by
// Excalidraw element id. A shape's diagram id is its `customData` id when the
// frame converted it from a diagram-design model, else its element id (Mermaid
// conversion keeps Mermaid node ids as element ids).
function sceneGraph(elements) {
  const live = liveElements(elements);
  const labels = new Map();
  for (const element of live) {
    if (element.type === "text" && element.containerId) labels.set(element.containerId, element);
  }
  const labelOf = (element) => text(labels.get(element.id)?.text ?? labels.get(element.id)?.originalText ?? "");
  const graph = {
    nodes: new Map(),
    edges: new Map(),
    zones: new Map(),
    notes: new Map(),
    drawings: new Set(),
    other: new Set(),
  };
  for (const element of live) {
    const role = classify(element);
    const data = diagramData(element);
    if (role === "node") {
      const box = boxOf(element);
      graph.nodes.set(element.id, {
        elementId: element.id,
        id: text(data?.id ?? element.id),
        kind: text(data?.kind ?? element.type),
        label: labelOf(element),
        box,
        center: center(box),
        fill: String(element.backgroundColor ?? ""),
        stroke: String(element.strokeColor ?? ""),
        groupIds: (Array.isArray(element.groupIds) ? element.groupIds : []).filter(
          (groupId) => typeof groupId === "string" && !groupId.startsWith(SUBGRAPH_GROUP_PREFIX),
        ),
      });
    } else if (role === "zone") {
      graph.zones.set(element.id, {
        elementId: element.id,
        id: text(data?.id ?? element.id),
        label: labelOf(element),
        box: boxOf(element),
      });
    } else if (role === "edge") {
      graph.edges.set(element.id, {
        elementId: element.id,
        id: text(data?.id ?? element.id),
        from: element.startBinding?.elementId ?? null,
        to: element.endBinding?.elementId ?? null,
        label: labelOf(element),
        dashed: element.strokeStyle === "dashed",
      });
    } else if (role === "note") {
      const box = boxOf(element);
      graph.notes.set(element.id, { text: text(element.text ?? element.originalText), center: center(box) });
    } else if (role === "drawing") {
      graph.drawings.add(element.id);
    } else if (role === "other") {
      graph.other.add(element.id);
    }
  }
  return graph;
}

function contains(box, point) {
  return point.x >= box.x && point.x <= box.x + box.width && point.y >= box.y && point.y <= box.y + box.height;
}

// The innermost zone holding a node's center.
function zoneOf(graph, node) {
  let best = null;
  for (const zone of graph.zones.values()) {
    if (!contains(zone.box, node.center)) continue;
    if (!best || zone.box.width * zone.box.height < best.box.width * best.box.height) best = zone;
  }
  return best;
}

function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function side(point, other) {
  const dx = point.x - other.x;
  const dy = point.y - other.y;
  if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? "right of" : "left of";
  return dy >= 0 ? "below" : "above";
}

/**
 * Diff an edited scene against the baseline the frame converted from the
 * diagram source. Returns the normalized change set shape (see
 * `normalizeDiagramChangeSet`).
 * @param {any[]} baselineElements
 * @param {any[]} editedElements
 * @param {{ kind?: string }} [options]
 */
export function buildDiagramChangeSet(baselineElements, editedElements, options = {}) {
  const before = sceneGraph(baselineElements);
  const after = sceneGraph(editedElements);
  let truncated = false;
  const push = (list, item) => {
    if (list.length < CHANGE_SET_LIMITS.items) list.push(item);
    else truncated = true;
  };
  // A node keeps its diagram id only if it existed in the source diagram; a
  // duplicate inherits the original's customData but is still a new node.
  const ref = (graph, elementId) => {
    const node = elementId ? graph.nodes.get(elementId) : null;
    if (!node) return null;
    const original = before.nodes.get(elementId);
    return { id: original ? original.id : null, label: node.label };
  };
  const zoneRef = (zone) =>
    zone ? { id: before.zones.has(zone.elementId) ? zone.id : null, label: zone.label } : null;
  const nearest = (node) => {
    let best = null;
    let bestDistance = Infinity;
    for (const other of after.nodes.values()) {
      if (other.elementId === node.elementId) continue;
      const distance = Math.hypot(other.center.x - node.center.x, other.center.y - node.center.y);
      if (distance < bestDistance) {
        best = other;
        bestDistance = distance;
      }
    }
    return best ? { ...ref(after, best.elementId), side: side(node.center, best.center) } : null;
  };

  const changes = {
    version: CHANGE_SET_VERSION,
    kind: DIAGRAM_KINDS.includes(String(options.kind)) ? String(options.kind) : "mermaid",
    nodes: { added: [], removed: [], renamed: [], moved: [], restyled: [] },
    edges: { added: [], removed: [], reconnected: [], relabeled: [] },
    zones: { added: [], removed: [], renamed: [] },
    groups: { added: [], removed: [] },
    notes: [],
    drawings: 0,
    other: 0,
    truncated: false,
  };

  const kept = [...after.nodes.values()].filter((node) => before.nodes.has(node.elementId));
  const shiftX = median(kept.map((node) => node.center.x - before.nodes.get(node.elementId).center.x));
  const shiftY = median(kept.map((node) => node.center.y - before.nodes.get(node.elementId).center.y));

  for (const node of after.nodes.values()) {
    const original = before.nodes.get(node.elementId);
    if (!original) {
      push(changes.nodes.added, {
        label: node.label,
        kind: node.kind,
        zone: zoneRef(zoneOf(after, node)),
        near: nearest(node),
      });
      continue;
    }
    if (node.label !== original.label)
      push(changes.nodes.renamed, { id: original.id, from: original.label, to: node.label });
    const zoneBefore = zoneOf(before, original);
    const zoneAfter = zoneOf(after, node);
    const crossed = (zoneBefore?.elementId ?? null) !== (zoneAfter?.elementId ?? null);
    const drift = Math.hypot(node.center.x - original.center.x - shiftX, node.center.y - original.center.y - shiftY);
    if (crossed || drift > MEANINGFUL_MOVE_PX) {
      push(changes.nodes.moved, {
        id: original.id,
        label: node.label,
        zoneFrom: zoneRef(zoneBefore),
        zoneTo: zoneRef(zoneAfter),
        near: nearest(node),
      });
    }
    if (node.fill !== original.fill || node.stroke !== original.stroke) {
      push(changes.nodes.restyled, {
        id: original.id,
        label: node.label,
        fill: text(node.fill),
        stroke: text(node.stroke),
      });
    }
  }
  for (const node of before.nodes.values()) {
    if (!after.nodes.has(node.elementId)) push(changes.nodes.removed, { id: node.id, label: node.label });
  }

  // Deleting a node in Excalidraw leaves its arrows behind, unbound. An edge
  // that lost an endpoint because that node was removed went with it.
  const lostWithNode = (endpoint) => Boolean(endpoint) && before.nodes.has(endpoint) && !after.nodes.has(endpoint);
  for (const edge of after.edges.values()) {
    const original = before.edges.get(edge.elementId);
    if (!original) {
      push(changes.edges.added, {
        from: ref(after, edge.from),
        to: ref(after, edge.to),
        label: edge.label,
        dashed: edge.dashed,
      });
      continue;
    }
    const orphaned =
      (edge.from === null && lostWithNode(original.from)) || (edge.to === null && lostWithNode(original.to));
    if (orphaned) {
      push(changes.edges.removed, {
        id: original.id,
        from: ref(before, original.from),
        to: ref(before, original.to),
        label: original.label,
      });
      continue;
    }
    if (edge.from !== original.from || edge.to !== original.to) {
      push(changes.edges.reconnected, {
        id: original.id,
        label: edge.label,
        before: { from: ref(before, original.from), to: ref(before, original.to) },
        after: { from: ref(after, edge.from), to: ref(after, edge.to) },
      });
    }
    if (edge.label !== original.label) {
      push(changes.edges.relabeled, {
        id: original.id,
        from: ref(after, edge.from),
        to: ref(after, edge.to),
        before: original.label,
        after: edge.label,
      });
    }
  }
  for (const edge of before.edges.values()) {
    if (!after.edges.has(edge.elementId)) {
      push(changes.edges.removed, {
        id: edge.id,
        from: ref(before, edge.from),
        to: ref(before, edge.to),
        label: edge.label,
      });
    }
  }

  for (const zone of after.zones.values()) {
    const original = before.zones.get(zone.elementId);
    if (!original) push(changes.zones.added, { label: zone.label });
    else if (zone.label !== original.label)
      push(changes.zones.renamed, { id: original.id, from: original.label, to: zone.label });
  }
  for (const zone of before.zones.values()) {
    if (!after.zones.has(zone.elementId)) push(changes.zones.removed, { id: zone.id, label: zone.label });
  }

  const groups = (graph) => {
    const members = new Map();
    for (const node of graph.nodes.values()) {
      for (const groupId of node.groupIds) members.set(groupId, [...(members.get(groupId) || []), node.elementId]);
    }
    return new Map([...members].filter(([, ids]) => ids.length >= 2));
  };
  const groupsBefore = groups(before);
  const groupsAfter = groups(after);
  for (const [groupId, ids] of groupsAfter) {
    if (!groupsBefore.has(groupId)) push(changes.groups.added, { members: ids.map((id) => ref(after, id)) });
  }
  for (const [groupId, ids] of groupsBefore) {
    if (!groupsAfter.has(groupId)) push(changes.groups.removed, { members: ids.map((id) => ref(before, id)) });
  }

  for (const [id, note] of after.notes) {
    if (!note.text || before.notes.get(id)?.text === note.text) continue;
    const near = nearest({ elementId: id, center: note.center });
    push(changes.notes, { text: note.text, near });
  }
  changes.drawings = [...after.drawings].filter((id) => !before.drawings.has(id)).length;
  changes.other = [...after.other].filter((id) => !before.other.has(id)).length;
  changes.truncated = truncated;
  return changes;
}

/** @param {any} changes */
export function diagramChangeCount(changes) {
  if (!isObject(changes)) return 0;
  const lists = [
    ...Object.values(changes.nodes || {}),
    ...Object.values(changes.edges || {}),
    ...Object.values(changes.zones || {}),
    ...Object.values(changes.groups || {}),
    changes.notes,
  ];
  return (
    lists.reduce((total, list) => total + (Array.isArray(list) ? list.length : 0), 0) +
    finite(changes.drawings) +
    finite(changes.other)
  );
}

function name(ref) {
  if (!ref) return "(unconnected)";
  if (ref.id && ref.label && ref.label !== ref.id) return `"${ref.label}" (${ref.id})`;
  if (ref.id) return `"${ref.id}"`;
  return `new node "${ref.label}"`;
}

function zoneName(zone) {
  return zone ? `zone "${zone.label || zone.id || "unnamed"}"` : "outside any zone";
}

function nearText(near) {
  return near ? `${near.side} ${name(near)}` : "";
}

/**
 * Plain instruction lines for the prompt, one change per line.
 * @param {any} changes
 */
export function describeDiagramChangeSet(changes) {
  if (!isObject(changes)) return [];
  const lines = [];
  const each = (list, format) => {
    for (const item of Array.isArray(list) ? list : []) lines.push(format(item));
  };
  const nodes = changes.nodes || {};
  const edges = changes.edges || {};
  const zones = changes.zones || {};
  const groups = changes.groups || {};
  const labelled = (label) => (label ? ` labelled "${label}"` : "");
  each(nodes.added, (node) => {
    const where = [node.zone ? `in ${zoneName(node.zone)}` : "", nearText(node.near)].filter(Boolean).join(", ");
    return `Add node "${node.label}"${node.kind ? ` (kind ${node.kind})` : ""}${where ? ` ${where}` : ""}`;
  });
  each(nodes.removed, (node) => `Remove node ${name(node)}`);
  each(nodes.renamed, (node) => `Rename node "${node.id}": "${node.from}" -> "${node.to}"`);
  each(nodes.moved, (node) => {
    const zoneChange =
      (node.zoneFrom?.id ?? node.zoneFrom?.label ?? null) !== (node.zoneTo?.id ?? node.zoneTo?.label ?? null);
    if (zoneChange) return `Move node ${name(node)} from ${zoneName(node.zoneFrom)} to ${zoneName(node.zoneTo)}`;
    return `Move node ${name(node)}${node.near ? ` to ${nearText(node.near)}` : ""}`;
  });
  each(
    nodes.restyled,
    (node) => `Restyle node ${name(node)} (fill ${node.fill || "none"}, stroke ${node.stroke || "none"})`,
  );
  each(zones.added, (zone) => `Add zone "${zone.label}"`);
  each(zones.removed, (zone) => `Remove ${zoneName(zone)}`);
  each(zones.renamed, (zone) => `Rename zone "${zone.id}": "${zone.from}" -> "${zone.to}"`);
  each(
    edges.added,
    (edge) => `Add edge ${name(edge.from)} -> ${name(edge.to)}${labelled(edge.label)}${edge.dashed ? " (dashed)" : ""}`,
  );
  each(edges.removed, (edge) => `Remove edge ${name(edge.from)} -> ${name(edge.to)}${labelled(edge.label)}`);
  each(
    edges.reconnected,
    (edge) =>
      `Reconnect edge "${edge.id}"${labelled(edge.label)}: ${name(edge.before?.from)} -> ${name(edge.before?.to)} becomes ${name(edge.after?.from)} -> ${name(edge.after?.to)}`,
  );
  each(
    edges.relabeled,
    (edge) => `Relabel edge ${name(edge.from)} -> ${name(edge.to)}: "${edge.before}" -> "${edge.after}"`,
  );
  each(groups.added, (group) => `Group nodes ${(group.members || []).map(name).join(", ")}`);
  each(groups.removed, (group) => `Ungroup nodes ${(group.members || []).map(name).join(", ")}`);
  each(changes.notes, (note) => `Reviewer note${note.near ? ` ${nearText(note.near)}` : ""}: "${note.text}"`);
  const drawings = finite(changes.drawings);
  const other = finite(changes.other);
  if (drawings > 0) lines.push(`Drew ${drawings} freehand mark${drawings === 1 ? "" : "s"} (see the PNG preview)`);
  if (other > 0) lines.push(`Added ${other} other shape${other === 1 ? "" : "s"} (see the PNG preview)`);
  if (lines.length === 0) return ["No structural diagram changes (layout or view only)."];
  const shown = lines.slice(0, CHANGE_SET_LIMITS.lines);
  const hidden = lines.length - shown.length;
  if (hidden > 0) shown.push(`...and ${hidden} more change${hidden === 1 ? "" : "s"} in target.changes`);
  if (changes.truncated) shown.push("More changes than the change set holds; open the scene file for the rest.");
  return shown;
}

function optionalId(value) {
  return value === null || value === undefined || value === "" ? null : text(value);
}

function normalizeRef(value) {
  return isObject(value) ? { id: optionalId(value.id), label: text(value.label) } : null;
}

function normalizeNear(value) {
  if (!isObject(value)) return null;
  return { ...normalizeRef(value), side: SIDES.has(value.side) ? value.side : "right of" };
}

function normalizeList(value, map) {
  return (Array.isArray(value) ? value : []).filter(isObject).slice(0, CHANGE_SET_LIMITS.items).map(map);
}

function count(value) {
  const number = Math.floor(finite(value));
  return Math.min(Math.max(number, 0), 100000);
}

/**
 * Bound an untrusted change set to its fixed shape. Returns null for anything
 * that is not an object. `buildDiagramChangeSet` output passes through unchanged.
 * @param {any} value
 */
export function normalizeDiagramChangeSet(value) {
  if (!isObject(value)) return null;
  const nodes = isObject(value.nodes) ? value.nodes : {};
  const edges = isObject(value.edges) ? value.edges : {};
  const zones = isObject(value.zones) ? value.zones : {};
  const groups = isObject(value.groups) ? value.groups : {};
  const members = (group) => ({ members: normalizeList(group.members, normalizeRef) });
  const endpoints = (pair) => ({ from: normalizeRef(pair?.from), to: normalizeRef(pair?.to) });
  return {
    version: CHANGE_SET_VERSION,
    kind: DIAGRAM_KINDS.includes(value.kind) ? value.kind : "mermaid",
    nodes: {
      added: normalizeList(nodes.added, (node) => ({
        label: text(node.label),
        kind: text(node.kind),
        zone: normalizeRef(node.zone),
        near: normalizeNear(node.near),
      })),
      removed: normalizeList(nodes.removed, (node) => ({ id: optionalId(node.id), label: text(node.label) })),
      renamed: normalizeList(nodes.renamed, (node) => ({
        id: optionalId(node.id),
        from: text(node.from),
        to: text(node.to),
      })),
      moved: normalizeList(nodes.moved, (node) => ({
        id: optionalId(node.id),
        label: text(node.label),
        zoneFrom: normalizeRef(node.zoneFrom),
        zoneTo: normalizeRef(node.zoneTo),
        near: normalizeNear(node.near),
      })),
      restyled: normalizeList(nodes.restyled, (node) => ({
        id: optionalId(node.id),
        label: text(node.label),
        fill: text(node.fill),
        stroke: text(node.stroke),
      })),
    },
    edges: {
      added: normalizeList(edges.added, (edge) => ({
        ...endpoints(edge),
        label: text(edge.label),
        dashed: edge.dashed === true,
      })),
      removed: normalizeList(edges.removed, (edge) => ({
        id: optionalId(edge.id),
        ...endpoints(edge),
        label: text(edge.label),
      })),
      reconnected: normalizeList(edges.reconnected, (edge) => ({
        id: optionalId(edge.id),
        label: text(edge.label),
        before: endpoints(edge.before),
        after: endpoints(edge.after),
      })),
      relabeled: normalizeList(edges.relabeled, (edge) => ({
        id: optionalId(edge.id),
        ...endpoints(edge),
        before: text(edge.before),
        after: text(edge.after),
      })),
    },
    zones: {
      added: normalizeList(zones.added, (zone) => ({ label: text(zone.label) })),
      removed: normalizeList(zones.removed, (zone) => ({ id: optionalId(zone.id), label: text(zone.label) })),
      renamed: normalizeList(zones.renamed, (zone) => ({
        id: optionalId(zone.id),
        from: text(zone.from),
        to: text(zone.to),
      })),
    },
    groups: {
      added: normalizeList(groups.added, members),
      removed: normalizeList(groups.removed, members),
    },
    notes: normalizeList(value.notes, (note) => ({ text: text(note.text), near: normalizeNear(note.near) })),
    drawings: count(value.drawings),
    other: count(value.other),
    truncated: value.truncated === true,
  };
}

/**
 * The node kinds a diagram already uses, for the "Add component" palette:
 * one entry per kind with the element to copy its look from.
 * @param {any[]} elements
 */
export function diagramNodeKinds(elements) {
  const kinds = new Map();
  for (const node of sceneGraph(elements).nodes.values()) {
    const entry = kinds.get(node.kind);
    if (entry) entry.count += 1;
    else if (kinds.size < CHANGE_SET_LIMITS.kinds)
      kinds.set(node.kind, { kind: node.kind, sampleId: node.elementId, count: 1 });
  }
  return [...kinds.values()];
}

/**
 * A skeleton for a new node that looks like `sample`, centered on `at`.
 * @param {any} sample   live Excalidraw shape element to copy the look from
 * @param {any} sampleLabel   its bound text element, if any
 * @param {{ x: number, y: number, label: string }} at
 */
export function nodeSkeletonLike(sample, sampleLabel, at) {
  const width = Math.max(Math.abs(finite(sample?.width, 160)), MIN_NODE_WIDTH);
  const height = Math.max(Math.abs(finite(sample?.height, 64)), MIN_NODE_HEIGHT);
  const data = diagramData(sample);
  return {
    type: NODE_TYPES.has(sample?.type) ? sample.type : "rectangle",
    x: finite(at.x) - width / 2,
    y: finite(at.y) - height / 2,
    width,
    height,
    strokeColor: sample?.strokeColor ?? INK,
    backgroundColor: sample?.backgroundColor ?? "transparent",
    fillStyle: sample?.fillStyle ?? "solid",
    strokeWidth: sample?.strokeWidth ?? 1,
    strokeStyle: sample?.strokeStyle ?? "solid",
    roughness: sample?.roughness ?? 0,
    roundness: sample?.roundness ?? null,
    label: {
      text: String(at.label || "New component"),
      ...(sampleLabel
        ? { fontSize: sampleLabel.fontSize, fontFamily: sampleLabel.fontFamily, strokeColor: sampleLabel.strokeColor }
        : {}),
    },
    ...(data ? { customData: { [DIAGRAM_CUSTOM_DATA_KEY]: { role: "node", kind: data.kind } } } : {}),
  };
}

/**
 * The center closest to `at` where a `size` box overlaps no node: a new
 * component lands in open space instead of on top of the shapes at the
 * viewport center. Zones, edges, and notes may sit under it.
 * @param {readonly any[]} elements
 * @param {{ x: number, y: number }} at
 * @param {{ width: number, height: number }} size
 * @returns {{ x: number, y: number }}
 */
export function freeSpotNear(elements, at, size) {
  const gap = 24;
  const obstacles = liveElements(elements)
    .filter((element) => classify(element) === "node")
    .map(boxOf);
  const free = (point) =>
    obstacles.every(
      (box) =>
        point.x + size.width / 2 + gap <= box.x ||
        point.x - size.width / 2 - gap >= box.x + box.width ||
        point.y + size.height / 2 + gap <= box.y ||
        point.y - size.height / 2 - gap >= box.y + box.height,
    );
  const stepX = size.width + gap;
  const stepY = size.height + gap;
  // Rings of grid cells around `at`, nearest first within each ring.
  for (let ring = 0; ring <= 6; ring += 1) {
    const cells = [];
    for (let dx = -ring; dx <= ring; dx += 1) {
      for (let dy = -ring; dy <= ring; dy += 1) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) === ring) cells.push({ x: at.x + dx * stepX, y: at.y + dy * stepY });
      }
    }
    cells.sort((a, b) => Math.hypot(a.x - at.x, a.y - at.y) - Math.hypot(b.x - at.x, b.y - at.y));
    const spot = cells.find(free);
    if (spot) return spot;
  }
  return { x: at.x, y: at.y };
}
