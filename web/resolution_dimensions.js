// Pure resolution math shared by the resolution-selector preview and by
// canvas editors that must follow a linked width/height input before the
// graph executes. The widget math mirrors the backend in
// nodes/parameter_nodes.py (regularResolution) and
// helpers/parameter_helpers.py select_video_resolution (videoResolution).

// Matches VIDEO_RATIO_ERROR_BAND in helpers/parameter_helpers.py.
const VIDEO_RATIO_ERROR_BAND = 0.005;

function gcd(left, right) {
  while (right) [left, right] = [right, left % right];
  return left;
}

function lcm(left, right) {
  return (left * right) / gcd(left, right);
}

export function ratioFromValue(value) {
  const match = String(value).match(/^(\d+):(\d+)/);
  return match ? [Number(match[1]), Number(match[2])] : null;
}

function compareKeys(left, right) {
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

export function regularResolution(ratioWidth, ratioHeight, megapixels, multiple, minimum) {
  const scale = Math.sqrt((megapixels * 1024 * 1024) / (ratioWidth * ratioHeight));
  let width = Math.round((ratioWidth * scale) / multiple) * multiple;
  let height = Math.round((ratioHeight * scale) / multiple) * multiple;
  if (width < minimum || height < minimum) {
    const widthStep = multiple / gcd(ratioWidth, multiple);
    const heightStep = multiple / gcd(ratioHeight, multiple);
    const ratioStep = lcm(widthStep, heightStep);
    const minimumRatio = Math.ceil(Math.max(minimum / ratioWidth, minimum / ratioHeight));
    const ratioScale = Math.ceil(minimumRatio / ratioStep) * ratioStep;
    width = ratioWidth * ratioScale;
    height = ratioHeight * ratioScale;
  }
  return [width, height];
}

// Mirrors select_video_resolution in helpers/parameter_helpers.py: round one
// side of the exact-ratio size down and up to the multiple, round its
// exact-ratio partner down and up, do the same from the other side, keep the
// exact-ratio size if there is one, else rank aspect error in 0.5% bands and
// break ties by distance from the pixel target. Returns null when the ratio
// cannot fit between the minimum and maximum (the backend raises).
// maximum defaults to ComfyUI's nodes.MAX_RESOLUTION, which the backend passes.
export function videoResolution(ratioWidth, ratioHeight, megapixels, multiple, minimum, maximum = 16384) {
  const divisor = gcd(ratioWidth, ratioHeight);
  ratioWidth /= divisor;
  ratioHeight /= divisor;
  const lowest = Math.ceil(minimum / multiple) * multiple;
  const highest = Math.floor(maximum / multiple) * multiple;
  const targetPixels = megapixels * 1024 * 1024;
  const smallestScale = lowest / Math.min(ratioWidth, ratioHeight);
  const largestScale = highest / Math.max(ratioWidth, ratioHeight);
  if (smallestScale > largestScale) return null;
  const scale = Math.min(Math.max(Math.sqrt(targetPixels / (ratioWidth * ratioHeight)), smallestScale), largestScale);
  const alignedSides = (ideal) => [...new Set([
    Math.floor(ideal / multiple) * multiple,
    Math.ceil(ideal / multiple) * multiple,
  ].map((side) => Math.min(Math.max(side, lowest), highest)))];
  const candidateKey = ([width, height]) => {
    const crossWidth = width * ratioHeight;
    const crossHeight = height * ratioWidth;
    const ratioError = Math.max(crossWidth, crossHeight) / Math.min(crossWidth, crossHeight);
    const ratioBand = Math.floor((ratioError - 1) / VIDEO_RATIO_ERROR_BAND);
    return [crossWidth !== crossHeight ? 1 : 0, ratioBand, Math.abs(width * height - targetPixels), width, height];
  };
  let best;
  let bestKey;
  const candidates = [];
  for (const width of alignedSides(ratioWidth * scale)) {
    for (const height of alignedSides((width * ratioHeight) / ratioWidth)) candidates.push([width, height]);
  }
  for (const height of alignedSides(ratioHeight * scale)) {
    for (const width of alignedSides((height * ratioWidth) / ratioHeight)) candidates.push([width, height]);
  }
  for (const candidate of candidates) {
    const key = candidateKey(candidate);
    if (!bestKey || compareKeys(key, bestKey) < 0) {
      best = candidate;
      bestKey = key;
    }
  }
  return best;
}

// Parses a leading "W×H" pair (e.g. "1920×1088 · 124 frames") as written by
// the resolution preview into [width, height]. Returns null otherwise.
export function parseResolutionPreviewDimensions(text) {
  const match = String(text ?? "").match(/^(\d+)\s*[×x]\s*(\d+)/);
  return match ? [Number(match[1]), Number(match[2])] : null;
}

// Only selectors whose backend size is a pure function of their widgets are
// computed here. UC_VideoResolutionAndLengthPicker is excluded on purpose:
// with source frames connected its backend size follows the source aspect
// ratio, so its preview text (backend-corrected after execution) is used
// via the preview fallback below instead.
const REGULAR_RESOLUTION_NODE_TYPES = new Set([
  "UC_ResolutionSelectorExtended",
  "ResolutionSelectorExtended",
]);
const VIDEO_RESOLUTION_NODE_TYPES = new Set([
  "UC_VideoResolutionSelector",
]);
// Repo pickers whose backend size can follow a connected source
// image/video aspect ratio instead of the aspect_ratio widget; the generic
// selector-trio fallback below must not compute a size for them.
const NON_REGULAR_SELECTOR_TYPES = new Set([
  "UC_VideoResolutionAndLengthPicker",
  "UC_ImageScaleAndResolutionPicker",
  "ImageScaleAndResolutionPicker",
]);
const MAX_RESOLUTION_DEPTH = 8;

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function widgetByName(node, name) {
  return node?.widgets?.find((widget) => widget.name === name) ?? null;
}

function inputSlotIndex(node, name) {
  return (node?.inputs || []).findIndex((input) => (
    input.name === name || input.name?.endsWith(`.${name}`) || input.label === name
  ));
}

function connectedOrigin(node, inputName) {
  const slot = inputSlotIndex(node, inputName);
  const linkId = slot >= 0 ? node.inputs?.[slot]?.link : null;
  const link = linkId != null ? node.graph?.links?.[linkId] : null;
  return link ? { link, node: node.graph?._nodes_by_id?.[link.origin_id] } : null;
}

function widgetInputLinked(node, widgetName) {
  return node?.inputs?.some((input) => input.widget?.name === widgetName && input.link != null) ?? false;
}

// Value of a widget on `node`, following a link on that widget upstream when
// present. Returns the raw widget value (number or combo string) or null.
function resolveWidgetValue(node, widgetName, options, depth) {
  const widget = widgetByName(node, widgetName);
  if (!widget) return null;
  if (!widgetInputLinked(node, widgetName)) return widget.value;
  const origin = connectedOrigin(node, widgetName);
  if (!origin?.node) return null;
  const resolved = resolveOriginOutput(origin, widgetName, options, depth + 1);
  if (resolved != null) return resolved;
  // String-valued primitives (e.g. a combo fed by a text primitive) carry
  // their live value in a "value" widget rather than a numeric output.
  const valueWidget = widgetByName(origin.node, "value");
  if (valueWidget && !widgetInputLinked(origin.node, "value")) return valueWidget.value;
  return null;
}

function resolveOriginOutput(origin, requestedName, options, depth) {
  const { link, node } = origin || {};
  if (!node || [2, 4].includes(node.mode) || depth > MAX_RESOLUTION_DEPTH) return null;
  const output = node.outputs?.[link?.origin_slot];
  const outputName = String(output?.name || output?.label || requestedName || "");
  const component = /height/i.test(outputName) ? 1 : 0;
  const nodeType = String(node.comfyClass || node.type || "");

  // Resolution-selector nodes compute width/height from their widgets.
  const isVideoSelector = VIDEO_RESOLUTION_NODE_TYPES.has(nodeType);
  if (isVideoSelector || REGULAR_RESOLUTION_NODE_TYPES.has(nodeType)) {
    const ratio = ratioFromValue(resolveWidgetValue(node, "aspect_ratio", options, depth));
    const megapixels = finiteNumber(resolveWidgetValue(node, "megapixels", options, depth));
    const multiple = finiteNumber(resolveWidgetValue(node, "multiple", options, depth));
    const minimum = finiteNumber(resolveWidgetValue(node, "minimum", options, depth)) || 256;
    if (ratio && megapixels > 0 && multiple > 0) {
      const pair = isVideoSelector
        ? videoResolution(ratio[0], ratio[1], megapixels, multiple, minimum)
        : regularResolution(ratio[0], ratio[1], megapixels, multiple, minimum);
      if (pair) return pair[component];
    }
  }

  // The resolution preview text already reflects backend-corrected sizes
  // after execution (and live widget math before it).
  if (/width|height/i.test(outputName)) {
    const pair = parseResolutionPreviewDimensions(node.__ucResolutionPreview);
    if (pair) return pair[component];
  }

  // Nodes whose output simply mirrors a same-named widget (e.g. a width
  // widget feeding a width output), following that widget's own link.
  for (const candidate of [...new Set([outputName, requestedName])]) {
    if (!candidate || !widgetByName(node, candidate)) continue;
    const value = finiteNumber(resolveWidgetValue(node, candidate, options, depth));
    if (value != null && value > 0) return value;
  }

  // Any other producer exposing the selector widget trio (aspect_ratio,
  // megapixels, multiple) with width/height outputs follows the same
  // regular-resolution math, whatever its node id. The two repo pickers
  // whose backend size can instead follow a connected source image/video
  // aspect ratio are excluded; for them the preview/output fallbacks apply.
  if (/width|height/i.test(outputName) && !NON_REGULAR_SELECTOR_TYPES.has(nodeType)) {
    const ratio = ratioFromValue(resolveWidgetValue(node, "aspect_ratio", options, depth));
    const megapixels = finiteNumber(resolveWidgetValue(node, "megapixels", options, depth));
    const multiple = finiteNumber(resolveWidgetValue(node, "multiple", options, depth));
    const minimum = finiteNumber(resolveWidgetValue(node, "minimum", options, depth)) || 256;
    if (ratio && megapixels > 0 && multiple > 0) {
      const pair = regularResolution(ratio[0], ratio[1], megapixels, multiple, minimum);
      if (pair) return pair[component];
    }
  }

  // Single-output primitives (an INT value widget such as StaticInt).
  if ((node.outputs?.length ?? 0) === 1) {
    const value = finiteNumber(resolveWidgetValue(node, "value", options, depth));
    if (value != null && value > 0) return value;
  }

  // Last executed output cache, when it exposes the dimension numerically.
  const cached = options?.latestOutputs?.[String(link?.origin_id)];
  if (cached) {
    for (const key of [outputName, requestedName]) {
      const value = finiteNumber(cached[key]);
      if (value != null && value > 0) return value;
    }
    if (/width|height/i.test(outputName)) {
      const pair = parseResolutionPreviewDimensions(cached.resolution?.[0] ?? cached.text?.[0]);
      if (pair) return pair[component];
    }
  }
  return null;
}

// Live value of an INT input connected to a producer whose output can be
// resolved from its widgets (see resolveOriginOutput), or null when the
// input is unlinked or the producer cannot be resolved before execution.
// `options.latestOutputs` is the optional executed-output cache keyed by
// node id, as maintained by canvas editors.
export function resolveConnectedDimension(node, inputName, options = {}) {
  const origin = connectedOrigin(node, inputName);
  if (!origin?.node) return null;
  const value = finiteNumber(resolveOriginOutput(origin, inputName, options, 0));
  return value != null && value > 0 ? value : null;
}
