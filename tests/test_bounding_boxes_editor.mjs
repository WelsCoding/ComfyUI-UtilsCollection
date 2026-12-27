import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import {
  BBOX_DEFAULT_COLORS,
  drawNormalizedBox,
  moveNormalizedBox,
  normalizeBoxRegion,
  parseBoxEditorData,
  resizeNormalizedBox,
  serializeBoxEditorData,
} from "../web/placement_geometry.js";
import {
  parseResolutionPreviewDimensions,
  regularResolution,
  resolveConnectedDimension,
  videoResolution,
} from "../web/resolution_dimensions.js";

// The editor module imports ComfyUI's app/api, which only exist in a running
// frontend. Strip the imports and inject the real pure helpers, mirroring
// tests/test_resolution_preview.mjs, then exercise BoundingBoxesEditor
// methods on a prototype instance (no DOM construction) against a fake
// LiteGraph graph.
const scheduledFrames = [];
let BoundingBoxesEditor;

async function loadEditorClass() {
  if (BoundingBoxesEditor) return BoundingBoxesEditor;
  const source = await readFile(new URL("../web/bounding_boxes_editor.js", import.meta.url), "utf8");
  const runnable = source
    .replace(/^import[\s\S]*?;\r?$/gm, "")
    .replace("export class BoundingBoxesEditor", "class BoundingBoxesEditor")
    + "\nglobalThis.BoundingBoxesEditor = BoundingBoxesEditor;\n";
  const sandbox = {
    app: { registerExtension() {} },
    api: { queuePrompt: async () => {}, apiURL: (path) => path },
    BBOX_DEFAULT_COLORS,
    drawNormalizedBox,
    moveNormalizedBox,
    normalizeBoxRegion,
    parseBoxEditorData,
    resizeNormalizedBox,
    serializeBoxEditorData,
    resolveConnectedDimension,
    PaintColorPicker: class { isOpen() { return false; } dispose() {} },
    rgbToHex: () => "#000000",
    createStagedAction: (label) => ({ label }),
    editorWidgetHeight: () => 0,
    flexContentWidth: () => 0,
    growNodeSize: (current, required) => required,
    inlinePanelLayout: () => ({ extraWidth: 0, nodeWidth: 0, previewWidth: 0 }),
    naturalEditorWidth: () => 0,
    previewHeight: () => 0,
    visibleLayerListHeight: () => 0,
    wrapConnectionRefresh: () => {},
    updatePromptNodeInputs: (prompt) => prompt,
    requestAnimationFrame: (callback) => { scheduledFrames.push(callback); return scheduledFrames.length; },
    cancelAnimationFrame: () => {},
    document: { createElement: () => ({ style: {}, setAttribute() {}, append() {}, addEventListener() {} }) },
    window: { devicePixelRatio: 1, setInterval: () => 0, clearInterval: () => {} },
    ResizeObserver: class { observe() {} disconnect() {} },
  };
  vm.runInNewContext(runnable, sandbox);
  BoundingBoxesEditor = sandbox.BoundingBoxesEditor;
  return BoundingBoxesEditor;
}

function widget(name, value) {
  return { name, value };
}

function liteNode({ id, type, widgets = [], inputs = null, outputs = [], mode = 0, props = {} }) {
  return {
    id,
    comfyClass: type,
    type,
    mode,
    widgets,
    inputs: inputs ?? widgets.map((entry) => ({ name: entry.name, link: null, widget: entry })),
    outputs,
    ...props,
  };
}

function resolutionSelector({ ratio = "16:9 (Widescreen)", megapixels = 2, multiple = 64 } = {}) {
  return liteNode({
    id: 2,
    type: "UC_ResolutionSelectorExtended",
    widgets: [
      widget("aspect_ratio", ratio),
      widget("megapixels", megapixels),
      widget("multiple", multiple),
    ],
    outputs: [{ name: "width", type: "INT" }, { name: "height", type: "INT" }],
  });
}

function bboxNode({ widthValue = 0, heightValue = 0 } = {}) {
  const widthWidget = widget("width", widthValue);
  const heightWidget = widget("height", heightValue);
  return liteNode({
    id: 1,
    type: "UC_CreateBoundingBoxes",
    widgets: [widthWidget, heightWidget, widget("box_data", '{"version":1,"boxes":[],"last_incoming":null}')],
    inputs: [
      { name: "background", link: null },
      { name: "bboxes", link: null },
      { name: "width", link: null, widget: widthWidget },
      { name: "height", link: null, widget: heightWidget },
    ],
    outputs: [{ name: "preview" }, { name: "bboxes" }],
  });
}

function attachGraph(nodes, links) {
  const graph = {
    links: {},
    _nodes_by_id: Object.fromEntries(nodes.map((node) => [String(node.id), node])),
  };
  for (const node of nodes) node.graph = graph;
  for (const { id, origin, originSlot, target, targetSlot } of links) {
    graph.links[id] = { id, origin_id: origin.id, origin_slot: originSlot, target_id: target.id, target_slot: targetSlot, type: "INT" };
    target.inputs[targetSlot].link = id;
  }
  return graph;
}

async function makeEditor(node) {
  const EditorClass = await loadEditorClass();
  const editor = Object.create(EditorClass.prototype);
  editor.node = node;
  editor.widthWidget = node.widgets.find((entry) => entry.name === "width");
  editor.heightWidget = node.widgets.find((entry) => entry.name === "height");
  editor.backgroundImage = null;
  editor.outputDims = null;
  editor.dimsLinkSignature = null;
  editor.lastDimensionsKey = "";
  editor.backgroundSource = null;
  editor.backgroundGeneration = 0;
  editor.outputBackground = null;
  editor.disposed = false;
  editor.layoutFrame = 0;
  editor.data = { boxes: [], last_incoming: null };
  editor.selectedIndex = -1;
  // DOM-touching sync/draw helpers are irrelevant to dimension resolution.
  editor.syncBoxList = () => {};
  editor.syncToolbar = () => {};
  editor.requestDraw = () => {};
  return editor;
}

// dimensions() runs in the vm realm, so compare fields instead of using
// deepStrictEqual on the cross-realm result object.
function assertDimensions(editor, width, height) {
  const dims = editor.dimensions();
  assert.equal(dims.width, width);
  assert.equal(dims.height, height);
}

test("resolution math shared with the backend selectors", () => {
  assert.deepEqual(regularResolution(16, 9, 2, 64, 256), [1920, 1088]);
  assert.deepEqual(videoResolution(3, 4, 0.602, 32, 256), [672, 896]);
  assert.deepEqual(parseResolutionPreviewDimensions("1920×1088 · 124 frames"), [1920, 1088]);
  assert.equal(parseResolutionPreviewDimensions("1.0000 MP"), null);
});

test("canvas follows linked Resolution Selector size before execution", async () => {
  const selector = resolutionSelector();
  const target = bboxNode();
  attachGraph([selector, target], [
    { id: 10, origin: selector, originSlot: 0, target, targetSlot: 2 },
    { id: 11, origin: selector, originSlot: 1, target, targetSlot: 3 },
  ]);
  const editor = await makeEditor(target);

  // Screenshot case: 16:9, 2 MP, multiple 64 with both widgets still at 0.
  assertDimensions(editor, 1920, 1088);

  // Changing the producer's widgets updates the canvas live (via the source
  // poll calling refreshSources) and relayouts the stage aspect ratio.
  selector.widgets.find((entry) => entry.name === "megapixels").value = 1;
  assertDimensions(editor, 1344, 768);
  scheduledFrames.length = 0;
  editor.refreshSources(false);
  assert.equal(scheduledFrames.length, 1);
});

test("any producer with the selector widget trio resolves linked dimensions", async () => {
  const selector = liteNode({
    id: 6,
    type: "Resolution Selector",
    widgets: [
      widget("aspect_ratio", "16:9 (Widescreen)"),
      widget("megapixels", 2),
      widget("multiple", 64),
    ],
    outputs: [{ name: "width", type: "INT" }, { name: "height", type: "INT" }],
  });
  const target = bboxNode();
  attachGraph([selector, target], [
    { id: 10, origin: selector, originSlot: 0, target, targetSlot: 2 },
    { id: 11, origin: selector, originSlot: 1, target, targetSlot: 3 },
  ]);
  const editor = await makeEditor(target);
  assertDimensions(editor, 1920, 1088);
});

test("manually entered widget size still wins when width/height are unlinked", async () => {
  const target = bboxNode({ widthValue: 800, heightValue: 600 });
  attachGraph([target], []);
  const editor = await makeEditor(target);
  editor.outputDims = [111, 222];
  assertDimensions(editor, 800, 600);
});

test("linked primitive resolves live; unresolvable link falls back to last executed dims", async () => {
  const primitive = liteNode({
    id: 3,
    type: "UC_StaticInt",
    widgets: [widget("value", 640)],
    outputs: [{ name: "INT", type: "INT" }],
  });
  const unknown = liteNode({
    id: 4,
    type: "SomeUnknownProducer",
    outputs: [{ name: "INT", type: "INT" }],
  });
  const target = bboxNode({ widthValue: 333, heightValue: 444 });
  attachGraph([primitive, unknown, target], [
    { id: 10, origin: primitive, originSlot: 0, target, targetSlot: 2 },
    { id: 11, origin: unknown, originSlot: 0, target, targetSlot: 3 },
  ]);
  const editor = await makeEditor(target);
  editor.outputDims = [111, 222];

  // Height cannot be resolved from the unknown producer, so the stale
  // widget value (444) must not be used either; executed dims win.
  assertDimensions(editor, 640, 222);
});

test("producer preview text is a live fallback for linked dimensions", async () => {
  const producer = liteNode({
    id: 5,
    type: "SomeUnknownProducer",
    outputs: [{ name: "width", type: "INT" }, { name: "height", type: "INT" }],
    props: { __ucResolutionPreview: "1280×720 · 124 frames" },
  });
  const target = bboxNode();
  attachGraph([producer, target], [
    { id: 10, origin: producer, originSlot: 0, target, targetSlot: 2 },
    { id: 11, origin: producer, originSlot: 1, target, targetSlot: 3 },
  ]);
  const editor = await makeEditor(target);
  assertDimensions(editor, 1280, 720);
});

test("muted producers do not resolve, and background polling keeps executed dims", async () => {
  const selector = resolutionSelector();
  selector.mode = 2;
  const target = bboxNode();
  attachGraph([selector, target], [
    { id: 10, origin: selector, originSlot: 0, target, targetSlot: 2 },
  ]);
  assert.equal(resolveConnectedDimension(target, "width"), null);

  const editor = await makeEditor(target);
  editor.outputDims = [1920, 1088];
  // No background is connected; the periodic background poll must not wipe
  // the dims reported by the last execution.
  editor.resolveBackground(false);
  editor.resolveBackground(true);
  assert.deepEqual(editor.outputDims, [1920, 1088]);
});
