// Server-side reading of diagram-design SVGs from raw artifact HTML.
//
// diagram-design (https://github.com/cathrynlavery/diagram-design, MIT) draws
// each diagram as one inline <svg> of plain shapes and text. Nothing in that
// markup says which shapes form a node or which path is an edge, so Lavish
// defines a small opt-in edit contract the author writes into the SVG:
//
//   <svg data-lavish-diagram="architecture">              the editable diagram
//     <g data-lavish-zone="content">...</g>                a zone (region)
//     <g data-lavish-node="api" data-lavish-kind="backend">...</g>
//     <g data-lavish-edge="web->api">...</g>               an edge between node ids
//
// `data-lavish-label` overrides the label read from the element's text. The
// attributes are inert markup: the artifact renders identically without Lavish.
// This module turns one such <svg> (a parse5 node) into a plain diagram model
// the whiteboard frame converts into editable Excalidraw shapes. It reads the
// file on disk, never the live DOM, like the Mermaid source extraction.

export const DIAGRAM_ATTRIBUTE = "data-lavish-diagram";
const NODE_ATTRIBUTE = "data-lavish-node";
const EDGE_ATTRIBUTE = "data-lavish-edge";
const ZONE_ATTRIBUTE = "data-lavish-zone";
const KIND_ATTRIBUTE = "data-lavish-kind";
const LABEL_ATTRIBUTE = "data-lavish-label";
const ROLE_ATTRIBUTES = [NODE_ATTRIBUTE, EDGE_ATTRIBUTE, ZONE_ATTRIBUTE];

export const MODEL_LIMITS = Object.freeze({ nodes: 300, edges: 600, zones: 60, label: 200, id: 120 });
const SHAPE_TAGS = new Set(["rect", "circle", "ellipse", "polygon", "polyline", "path", "line"]);
const IDENTITY = [1, 0, 0, 1, 0, 0];

function attr(node, name) {
  const found = Array.isArray(node?.attrs)
    ? node.attrs.find((attribute) => attribute.name.toLowerCase() === name)
    : null;
  return found ? String(found.value) : null;
}

export function isDiagramSvg(node) {
  return node?.tagName === "svg" && attr(node, DIAGRAM_ATTRIBUTE) !== null;
}

function children(node) {
  return Array.isArray(node?.childNodes) ? node.childNodes.filter((child) => child.tagName) : [];
}

function hasRole(node) {
  return ROLE_ATTRIBUTES.some((name) => attr(node, name) !== null);
}

function bounded(text, max) {
  const value = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return value.length > max ? value.slice(0, max) : value;
}

function round(value) {
  return Math.round(value * 100) / 100;
}

function numbers(value) {
  return (String(value || "").match(/-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) || []).map(Number);
}

function num(node, name, fallback = 0) {
  const value = Number.parseFloat(attr(node, name) ?? "");
  return Number.isFinite(value) ? value : fallback;
}

// a b c d e f, applied as x' = a*x + c*y + e, y' = b*x + d*y + f.
function multiply(m, n) {
  return [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}

export function parseTransform(value) {
  let matrix = IDENTITY;
  for (const [, op, args] of String(value || "").matchAll(
    /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/g,
  )) {
    const n = numbers(args);
    let next = IDENTITY;
    if (op === "matrix" && n.length === 6) next = n;
    if (op === "translate") next = [1, 0, 0, 1, n[0] || 0, n[1] || 0];
    if (op === "scale") next = [n[0] ?? 1, 0, 0, n[1] ?? n[0] ?? 1, 0, 0];
    if (op === "rotate") {
      const rad = ((n[0] || 0) * Math.PI) / 180;
      const [cx, cy] = [n[1] || 0, n[2] || 0];
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      next = multiply(multiply([1, 0, 0, 1, cx, cy], [cos, sin, -sin, cos, 0, 0]), [1, 0, 0, 1, -cx, -cy]);
    }
    if (op === "skewX") next = [1, 0, Math.tan(((n[0] || 0) * Math.PI) / 180), 1, 0, 0];
    if (op === "skewY") next = [1, Math.tan(((n[0] || 0) * Math.PI) / 180), 0, 1, 0, 0];
    matrix = multiply(matrix, next);
  }
  return matrix;
}

/**
 * @param {number[]} matrix
 * @param {number[]} point
 */
function apply(matrix, [x, y]) {
  return [matrix[0] * x + matrix[2] * y + matrix[4], matrix[1] * x + matrix[3] * y + matrix[5]];
}

// Absolute points a path passes through or is pulled toward. Control points
// slightly overestimate a curve's box, which is fine for placing a node.
function pathPoints(d) {
  const tokens = String(d || "").match(/[MmLlHhVvCcSsQqTtAaZz]|-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) || [];
  const points = [];
  const arity = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 };
  let command = "";
  let x = 0;
  let y = 0;
  let startX = 0;
  let startY = 0;
  let index = 0;
  while (index < tokens.length) {
    if (/^[a-z]$/i.test(tokens[index])) {
      command = tokens[index];
      index += 1;
      if (command.toUpperCase() === "Z") {
        x = startX;
        y = startY;
        continue;
      }
    }
    const upper = command.toUpperCase();
    const count = arity[upper];
    if (!count) break;
    const args = tokens.slice(index, index + count).map(Number);
    if (args.length < count || args.some((value) => !Number.isFinite(value))) break;
    index += count;
    const relative = command !== upper;
    const ox = relative ? x : 0;
    const oy = relative ? y : 0;
    if (upper === "H") x = args[0] + (relative ? x : 0);
    else if (upper === "V") y = args[0] + (relative ? y : 0);
    else if (upper === "A") {
      x = args[5] + ox;
      y = args[6] + oy;
    } else {
      for (let i = 0; i < count - 2; i += 2) points.push([args[i] + ox, args[i + 1] + oy]);
      x = args[count - 2] + ox;
      y = args[count - 1] + oy;
    }
    points.push([x, y]);
    if (upper === "M") {
      startX = x;
      startY = y;
      command = relative ? "l" : "L";
    }
  }
  return points;
}

function shapePoints(node) {
  switch (node.tagName) {
    case "rect": {
      const x = num(node, "x");
      const y = num(node, "y");
      const w = num(node, "width");
      const h = num(node, "height");
      return w > 0 && h > 0
        ? [
            [x, y],
            [x + w, y],
            [x, y + h],
            [x + w, y + h],
          ]
        : [];
    }
    case "circle":
    case "ellipse": {
      const cx = num(node, "cx");
      const cy = num(node, "cy");
      const rx = node.tagName === "circle" ? num(node, "r") : num(node, "rx");
      const ry = node.tagName === "circle" ? num(node, "r") : num(node, "ry");
      return rx > 0 && ry > 0
        ? [
            [cx - rx, cy - ry],
            [cx + rx, cy - ry],
            [cx - rx, cy + ry],
            [cx + rx, cy + ry],
          ]
        : [];
    }
    case "line":
      return [
        [num(node, "x1"), num(node, "y1")],
        [num(node, "x2"), num(node, "y2")],
      ];
    case "polygon":
    case "polyline": {
      const values = numbers(attr(node, "points"));
      const points = [];
      for (let i = 0; i + 1 < values.length; i += 2) points.push([values[i], values[i + 1]]);
      return points;
    }
    case "path":
      return pathPoints(attr(node, "d"));
    default:
      return [];
  }
}

function boxOf(points) {
  if (points.length === 0) return null;
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  return { x: minX, y: minY, width: Math.max(...xs) - minX, height: Math.max(...ys) - minY };
}

function textOf(node) {
  if (node.nodeName === "#text") return String(node.value || "");
  return Array.isArray(node.childNodes) ? node.childNodes.map(textOf).join(" ") : "";
}

function fontWeight(node) {
  const style = attr(node, "style") || "";
  const raw = (style.match(/font-weight\s*:\s*([\w-]+)/i) || [])[1] || attr(node, "font-weight") || "";
  if (/^bold(er)?$/i.test(raw)) return 700;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) ? value : 400;
}

function fontSize(node) {
  const style = attr(node, "style") || "";
  const raw = (style.match(/font-size\s*:\s*([\d.]+)/i) || [])[1] || attr(node, "font-size") || "";
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) ? value : 0;
}

// Collect the shapes and texts that belong to one role element, with their
// transforms resolved to the <svg>'s user space. A nested role element (a node
// drawn inside a zone group) belongs to itself, so the walk stops there.
function collectParts(root, rootMatrix) {
  const shapes = [];
  const texts = [];
  function visit(node, matrix, isRoot) {
    if (!isRoot && hasRole(node)) return;
    const own = attr(node, "transform");
    const current = own ? multiply(matrix, parseTransform(own)) : matrix;
    if (node.tagName === "text") {
      const text = bounded(textOf(node), MODEL_LIMITS.label);
      if (text) {
        const [x, y] = apply(current, [num(node, "x"), num(node, "y")]);
        texts.push({ node, text, x, y, weight: fontWeight(node), size: fontSize(node) });
      }
      return;
    }
    if (node.tagName === "title" || node.tagName === "desc" || node.tagName === "defs") return;
    if (SHAPE_TAGS.has(node.tagName)) {
      const points = shapePoints(node).map((point) => apply(current, point));
      const box = boxOf(points);
      if (box) shapes.push({ node, box, area: box.width * box.height });
    }
    for (const child of children(node)) visit(child, current, false);
  }
  visit(root, rootMatrix, true);
  return { shapes, texts };
}

function unionBox(boxes) {
  return boxOf(
    boxes.flatMap((box) => [
      [box.x, box.y],
      [box.x + box.width, box.y + box.height],
    ]),
  );
}

function paint(node, name) {
  const style = attr(node, "style") || "";
  const fromStyle = (style.match(new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]+)`, "i")) || [])[1];
  const value = (fromStyle || attr(node, name) || "").trim();
  return value.length <= 64 && !/url\(/i.test(value) ? value : "";
}

function dashed(node) {
  const value = paint(node, "stroke-dasharray");
  return Boolean(value) && value !== "none" && value !== "0";
}

function shapeKind(node) {
  if (!node) return "rectangle";
  if (node.tagName === "circle" || node.tagName === "ellipse") return "ellipse";
  if (node.tagName === "polygon" && numbers(attr(node, "points")).length === 8) return "diamond";
  return "rectangle";
}

// The visible outline: the largest stroked shape. diagram-design paints an
// unstroked paper-colored mask under each node, which must not win.
function outline(shapes) {
  const largest = (list) => list.reduce((best, item) => (!best || item.area > best.area ? item : best), null);
  const stroked = shapes.filter(({ node }) => {
    const stroke = paint(node, "stroke");
    return stroke && stroke !== "none" && stroke !== "transparent";
  });
  return largest(stroked.length > 0 ? stroked : shapes);
}

function mainLabel(element, texts) {
  const explicit = attr(element, LABEL_ATTRIBUTE);
  if (explicit !== null) return bounded(explicit, MODEL_LIMITS.label);
  // diagram-design stamps big step numbers ("01") behind node names in the
  // same weight, so a name must contain a letter to win over them.
  const worded = texts.filter((text) => /\p{L}/u.test(text.text));
  const heavy = worded.find((text) => text.weight >= 600) || texts.find((text) => text.weight >= 600);
  if (heavy) return heavy.text;
  const largest = texts.reduce((best, text) => (!best || text.size > best.size ? text : best), null);
  return largest ? largest.text : "";
}

function textBox(texts) {
  return unionBox(
    texts.map((text) => {
      const size = text.size || 12;
      const width = text.text.length * size * 0.6;
      return { x: text.x - width / 2, y: text.y - size, width, height: size * 1.3 };
    }),
  );
}

function roundedBox(box) {
  return {
    x: round(box.x),
    y: round(box.y),
    width: round(Math.max(box.width, 1)),
    height: round(Math.max(box.height, 1)),
  };
}

function uniqueId(raw, seen) {
  const base = bounded(raw, MODEL_LIMITS.id) || "item";
  let id = base;
  for (let n = 2; seen.has(id); n += 1) id = `${base}#${n}`;
  seen.add(id);
  return id;
}

/**
 * Read one `svg[data-lavish-diagram]` parse5 node into a plain diagram model.
 * @param {any} svg
 */
export function extractDiagramDesignModel(svg) {
  const nodes = [];
  const edges = [];
  const zones = [];
  const nodeIds = new Set();
  const edgeIds = new Set();
  const zoneIds = new Set();
  const pendingEdges = [];
  let skippedEdges = 0;
  const titleNode = children(svg).find((child) => child.tagName === "title");
  const title = titleNode ? bounded(textOf(titleNode), MODEL_LIMITS.label) : "";

  function visit(node, matrix) {
    const own = attr(node, "transform");
    const current = own ? multiply(matrix, parseTransform(own)) : matrix;
    const nodeId = attr(node, NODE_ATTRIBUTE);
    const edgeId = attr(node, EDGE_ATTRIBUTE);
    const zoneId = attr(node, ZONE_ATTRIBUTE);
    if (nodeId !== null && nodes.length < MODEL_LIMITS.nodes) {
      const { shapes, texts } = collectParts(node, matrix);
      const shape = outline(shapes);
      const box = shapes.length > 0 ? unionBox(shapes.map((item) => item.box)) : textBox(texts);
      if (box) {
        nodes.push({
          id: uniqueId(nodeId, nodeIds),
          kind: bounded(attr(node, KIND_ATTRIBUTE) || "node", MODEL_LIMITS.id),
          label: mainLabel(node, texts),
          shape: shapeKind(shape?.node),
          ...roundedBox(box),
          fill: shape ? paint(shape.node, "fill") : "",
          stroke: shape ? paint(shape.node, "stroke") : "",
          dashed: shape ? dashed(shape.node) : false,
        });
      }
    } else if (zoneId !== null && zones.length < MODEL_LIMITS.zones) {
      const { shapes, texts } = collectParts(node, matrix);
      const shape = outline(shapes);
      if (shape) {
        const explicit = attr(node, LABEL_ATTRIBUTE);
        zones.push({
          id: uniqueId(zoneId, zoneIds),
          label: explicit !== null ? bounded(explicit, MODEL_LIMITS.label) : texts[0]?.text || "",
          ...roundedBox(shape.box),
          fill: paint(shape.node, "fill"),
          stroke: paint(shape.node, "stroke"),
        });
      }
    } else if (edgeId !== null) {
      const { shapes, texts } = collectParts(node, matrix);
      const line = shapes.find(({ node: part }) => part.tagName !== "rect") || shapes[0];
      const explicit = attr(node, LABEL_ATTRIBUTE);
      const [from = "", to = ""] = edgeId.split("->").map((part) => part.trim());
      pendingEdges.push({
        raw: edgeId,
        from,
        to,
        label:
          explicit !== null
            ? bounded(explicit, MODEL_LIMITS.label)
            : bounded(texts.map((text) => text.text).join(" "), MODEL_LIMITS.label),
        stroke: line ? paint(line.node, "stroke") : "",
        dashed: line ? dashed(line.node) : false,
      });
    }
    // Role elements own their subtree, except a zone group, which may also
    // wrap the nodes and edges drawn inside it.
    if ((nodeId !== null || edgeId !== null) && node !== svg) return;
    for (const child of children(node)) visit(child, current);
  }

  visit(svg, IDENTITY);

  for (const edge of pendingEdges) {
    if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to) || edges.length >= MODEL_LIMITS.edges) {
      skippedEdges += 1;
      continue;
    }
    edges.push({
      id: uniqueId(edge.raw.replace(/\s+/g, ""), edgeIds),
      from: edge.from,
      to: edge.to,
      label: edge.label,
      stroke: edge.stroke,
      dashed: edge.dashed,
    });
  }

  const viewBox = numbers(attr(svg, "viewbox"));
  return {
    type: bounded(attr(svg, DIAGRAM_ATTRIBUTE), MODEL_LIMITS.id),
    title: title || bounded(attr(svg, "aria-label"), MODEL_LIMITS.label),
    viewBox: viewBox.length === 4 ? { x: viewBox[0], y: viewBox[1], width: viewBox[2], height: viewBox[3] } : null,
    nodes,
    edges,
    zones,
    skipped: { edges: skippedEdges },
  };
}
