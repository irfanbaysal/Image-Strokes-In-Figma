import type { ExportPlan } from './image/validation.ts';
import { OUTPUT_GAP, hexToRgb, isVectorPathData, parseHex, parseWidth, planExport, planVectorExport } from './image/validation.ts';
import type { MainToUi, OutputKind, StrokeSettings, UiToMain } from './shared/messages.ts';
import { isUiToMain } from './shared/messages.ts';

interface SourceInfo {
  id: string;
  name: string;
}

interface SourceSnapshot {
  id: string;
  width: number;
  height: number;
  fills: string;
  transform: string;
}

interface Job {
  requestId: string;
  revision: number;
  output: OutputKind;
  settings: StrokeSettings;
  plan: ExportPlan;
  snapshot: SourceSnapshot;
  rendering: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

type CreateRequest = Extract<UiToMain, { type: 'create-request' }>;
type RenderResult = Extract<UiToMain, { type: 'render-result' }>;
type VectorResult = Extract<UiToMain, { type: 'vector-result' }>;
type RenderError = Extract<UiToMain, { type: 'render-error' }>;

const JOB_TIMEOUT_MS = 30000;
const RECHECK_DELAY_MS = 150;
// Properties that decide whether the image is accepted or how its preview looks.
const WATCHED_PROPERTIES: ReadonlySet<NodeChangeProperty> = new Set<NodeChangeProperty>([
  'visible', 'opacity', 'blendMode', 'fills', 'strokes', 'width', 'height',
  'cornerRadius', 'topLeftRadius', 'topRightRadius', 'bottomLeftRadius', 'bottomRightRadius',
]);
const IDENTITY: Transform = [
  [1, 0, 0],
  [0, 1, 0],
];

let revision = 0;
let currentSource: SourceInfo | null = null;
let job: Job | null = null;
let ownOutputId: string | null = null;
let watchedPage: PageNode | null = null;
let recheckTimer: ReturnType<typeof setTimeout> | null = null;

function post(message: MainToUi): void {
  figma.ui.postMessage(message);
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error) return error;
  return 'Something went wrong.';
}

function postError(requestId: string | null, error: string): void {
  post({ type: 'create-error', requestId, error });
}

function isVisible(item: { visible?: boolean }): boolean {
  return item.visible !== false;
}

function sourceError(node: SceneNode): string | null {
  if (node.type !== 'RECTANGLE') return 'Only image rectangles are supported.';
  if (!node.visible) return 'The image is hidden.';
  if (node.opacity !== 1 || node.blendMode !== 'PASS_THROUGH' && node.blendMode !== 'NORMAL') {
    return 'Reset the image opacity and blend mode first.';
  }
  const fills = node.fills;
  if (!Array.isArray(fills)) return 'Images with extra fills are not supported.';
  const visible = fills.filter(isVisible);
  if (visible.length === 0) return 'Select one image.';
  if (visible.length !== 1) return 'Images with extra fills are not supported.';
  const fill = visible[0];
  if (fill.type !== 'IMAGE') return 'Select one image.';
  if ((fill.blendMode ?? 'NORMAL') !== 'NORMAL') return 'Images with a fill blend mode are not supported.';
  if (node.strokes.some(isVisible)) return 'Remove strokes from the image first.';
  return null;
}

function visibleFills(node: RectangleNode): Paint[] {
  return Array.isArray(node.fills) ? node.fills.filter(isVisible) : [];
}

function fillOpacity(node: RectangleNode): number {
  return visibleFills(node)[0]?.opacity ?? 1;
}

function takeSnapshot(node: RectangleNode): SourceSnapshot {
  return {
    id: node.id,
    width: node.width,
    height: node.height,
    fills: JSON.stringify(node.fills),
    transform: JSON.stringify(node.absoluteTransform),
  };
}

function sameSnapshot(a: SourceSnapshot, b: SourceSnapshot): boolean {
  return a.id === b.id && a.width === b.width && a.height === b.height && a.fills === b.fills && a.transform === b.transform;
}

async function findSource(id: string): Promise<RectangleNode | null> {
  const node = await figma.getNodeByIdAsync(id);
  if (!node || node.removed || node.type !== 'RECTANGLE') return null;
  return node;
}

function evaluateSelection(): { source: SourceInfo | null; error: string | null } {
  const selection = figma.currentPage.selection;
  if (selection.length === 0) return { source: null, error: 'Select one image.' };
  if (selection.length > 1) return { source: null, error: 'Select a single image.' };
  const node = selection[0];
  const error = sourceError(node);
  if (error !== null) return { source: null, error };
  return { source: { id: node.id, name: node.name }, error: null };
}

function isOwnOutputSelected(): boolean {
  const selection = figma.currentPage.selection;
  return ownOutputId !== null && selection.length === 1 && selection[0].id === ownOutputId;
}

async function publishPreview(id: string, mine: number): Promise<void> {
  try {
    const node = await findSource(id);
    if (!node || mine !== revision) return;
    const width = node.width;
    const height = node.height;
    const opacity = fillOpacity(node);
    const png = await exportSource(node, Math.min(2, 600 / width, 400 / height));
    if (mine !== revision) return;
    post({ type: 'selection-preview', revision: mine, png, opacity, width, height });
  } catch {
    return;
  }
}

async function publishSelection(): Promise<void> {
  revision += 1;
  const mine = revision;
  try {
    if (isOwnOutputSelected() && currentSource) {
      const stillThere = await findSource(currentSource.id);
      if (mine !== revision) return;
      if (stillThere) {
        post({ type: 'selection-state', revision: mine, source: currentSource, error: null });
        await publishPreview(currentSource.id, mine);
        return;
      }
    }
    ownOutputId = null;
    const state = evaluateSelection();
    currentSource = state.source;
    post({ type: 'selection-state', revision: mine, source: state.source, error: state.error });
    if (state.source) await publishPreview(state.source.id, mine);
  } catch (error) {
    if (mine !== revision) return;
    currentSource = null;
    post({ type: 'selection-state', revision: mine, source: null, error: errorText(error) });
  }
}

function clearJob(): void {
  if (job && job.timer !== null) clearTimeout(job.timer);
  job = null;
}

function failJob(requestId: string, error: string): void {
  if (job && job.requestId === requestId) clearJob();
  postError(requestId, error);
}

function armTimeout(requestId: string): void {
  if (!job) return;
  if (job.timer !== null) clearTimeout(job.timer);
  job.timer = setTimeout(() => {
    if (job && job.requestId === requestId) failJob(requestId, 'Creating the stroke took too long. Try again.');
  }, JOB_TIMEOUT_MS);
}

async function exportSource(source: RectangleNode, scale: number): Promise<Uint8Array> {
  const clone = source.clone();
  try {
    figma.currentPage.appendChild(clone);
    clone.relativeTransform = IDENTITY;
    // Effects would grow the PNG past the node bounds and leak into the silhouette.
    clone.effects = [];
    // A faded fill (common with glass) would drop below the 50 % alpha edge.
    clone.fills = visibleFills(source).map((fill) => ({ ...fill, opacity: 1 }));
    return await clone.exportAsync({ format: 'PNG', constraint: { type: 'SCALE', value: scale } });
  } finally {
    if (!clone.removed) clone.remove();
  }
}

async function handleCreateRequest(message: CreateRequest): Promise<void> {
  const { requestId } = message;
  if (job) {
    postError(requestId, 'Another stroke is still being created.');
    return;
  }
  if (message.selectionRevision !== revision) {
    postError(requestId, 'The selection changed. Try again.');
    return;
  }
  if (!currentSource || currentSource.id !== message.sourceNodeId) {
    postError(requestId, 'The selection changed. Try again.');
    return;
  }
  const width = parseWidth(message.settings.width);
  if (!width.ok) {
    postError(requestId, width.error);
    return;
  }
  const color = parseHex(message.settings.color);
  if (!color.ok) {
    postError(requestId, color.error);
    return;
  }
  const settings: StrokeSettings = { width: width.value, color: color.value };

  const placeholder: Job = {
    requestId,
    revision: message.selectionRevision,
    output: message.output,
    settings,
    plan: { scale: 1, padding: 0, width: 0, height: 0 },
    snapshot: { id: '', width: 0, height: 0, fills: '', transform: '' },
    rendering: false,
    timer: null,
  };
  job = placeholder;
  try {
    const source = await findSource(message.sourceNodeId);
    if (!source) throw new Error('The selected image no longer exists.');
    const error = sourceError(source);
    if (error !== null) throw new Error(error);
    const plan = message.output === 'vector'
      ? planVectorExport(source.width, source.height)
      : planExport(source.width, source.height, settings.width);
    if (!plan.ok) throw new Error(plan.error);
    placeholder.plan = plan.value;
    placeholder.snapshot = takeSnapshot(source);
    const opacity = fillOpacity(source);
    const png = await exportSource(source, plan.value.scale);
    if (job !== placeholder) return;
    if (revision !== placeholder.revision) throw new Error('The selection changed. Try again.');
    placeholder.rendering = true;
    armTimeout(requestId);
    post({ type: 'source-ready', requestId, settings, plan: plan.value, png, opacity, output: message.output });
  } catch (error) {
    if (job === placeholder) failJob(requestId, errorText(error));
  }
}

function positionOutput(output: RectangleNode, source: RectangleNode): void {
  const [[a, c], [b, d]] = source.absoluteTransform;
  output.relativeTransform = [
    [a, c, 0],
    [b, d, 0],
  ];
  const sourceBox = source.absoluteBoundingBox;
  const outputBox = output.absoluteBoundingBox;
  if (!sourceBox || !outputBox) throw new Error('Could not measure the image position.');
  const dx = sourceBox.x + sourceBox.width + OUTPUT_GAP - outputBox.x;
  const dy = sourceBox.y + sourceBox.height / 2 - (outputBox.y + outputBox.height / 2);
  output.relativeTransform = [
    [a, c, dx],
    [b, d, dy],
  ];
}

async function createOutput(source: RectangleNode, current: Job, png: Uint8Array): Promise<string> {
  const { plan } = current;
  const image = figma.createImage(png);
  const output = figma.createRectangle();
  try {
    figma.currentPage.appendChild(output);
    output.name = `${source.name} — Stroke`;
    output.resize(plan.width / plan.scale, plan.height / plan.scale);
    // Fills go last: adding glass makes Figma lower an opaque fill to 20 %.
    output.effects = source.effects;
    output.fills = [{ type: 'IMAGE', scaleMode: 'FILL', imageHash: image.hash }];
    positionOutput(output, source);
    ownOutputId = output.id;
    figma.currentPage.selection = [output];
    figma.commitUndo();
    return output.name;
  } catch (error) {
    ownOutputId = null;
    if (!output.removed) output.remove();
    throw error;
  }
}

async function handleRenderResult(message: RenderResult): Promise<void> {
  const current = job;
  if (!current || current.requestId !== message.requestId || !current.rendering) return;
  if (current.output !== 'image') {
    failJob(current.requestId, 'Unexpected result for this job.');
    return;
  }
  try {
    if (message.width !== current.plan.width || message.height !== current.plan.height) {
      throw new Error('The rendered image has an unexpected size.');
    }
    const source = await findSource(current.snapshot.id);
    if (job !== current) return;
    if (!source || revision !== current.revision || !sameSnapshot(takeSnapshot(source), current.snapshot)) {
      throw new Error('The selection changed. Try again.');
    }
    const name = await createOutput(source, current, message.png);
    clearJob();
    post({ type: 'create-success', requestId: current.requestId, name });
  } catch (error) {
    if (job === current) failJob(current.requestId, errorText(error));
  }
}

function toFigmaColor(hex: string): RGB {
  const { r, g, b } = hexToRgb(hex);
  return { r: r / 255, g: g / 255, b: b / 255 };
}

function alignVector(vector: VectorNode, source: RectangleNode, ox: number, oy: number): void {
  const [[a, c, tx], [b, d, ty]] = source.absoluteTransform;
  vector.relativeTransform = [
    [a, c, tx + a * ox + c * oy],
    [b, d, ty + b * ox + d * oy],
  ];
}

function moveGroup(group: GroupNode, source: RectangleNode): void {
  const sourceBox = source.absoluteBoundingBox;
  const groupBox = group.absoluteRenderBounds ?? group.absoluteBoundingBox;
  if (!sourceBox || !groupBox) throw new Error('Could not measure the image position.');
  const dx = sourceBox.x + sourceBox.width + OUTPUT_GAP - groupBox.x;
  const dy = sourceBox.y + sourceBox.height / 2 - (groupBox.y + groupBox.height / 2);
  group.x += dx;
  group.y += dy;
}

// Figma draws shadow spread on rectangles but not on groups, so it is dropped here.
function groupShadows(effects: ReadonlyArray<Effect>): Effect[] {
  const shadows: Effect[] = [];
  for (const effect of effects) {
    if (effect.type !== 'DROP_SHADOW') continue;
    const { spread: _spread, boundVariables, ...shadow } = effect;
    const { spread: _spreadVariable, ...variables } = boundVariables ?? {};
    shadows.push(Object.keys(variables).length > 0 ? { ...shadow, boundVariables: variables } : shadow);
  }
  return shadows;
}

function createVectorOutput(source: RectangleNode, current: Job, data: string): string {
  const created: SceneNode[] = [];
  try {
    const image = source.clone();
    created.push(image);
    figma.currentPage.appendChild(image);
    image.relativeTransform = source.absoluteTransform;
    image.name = source.name;
    image.effects = [];
    const vector = figma.createVector();
    created.push(vector);
    figma.currentPage.appendChild(vector);
    vector.vectorPaths = [{ windingRule: 'EVENODD', data }];
    const ox = vector.x;
    const oy = vector.y;
    const paint: SolidPaint = { type: 'SOLID', color: toFigmaColor(current.settings.color) };
    // The filled shape would show through a faded image, so that case gets a hollow outline.
    const solid = fillOpacity(source) === 1;
    vector.fills = solid ? [paint] : [];
    vector.strokes = [paint];
    vector.strokeWeight = current.settings.width * (solid ? 2 : 1);
    vector.strokeAlign = solid ? 'CENTER' : 'OUTSIDE';
    vector.strokeJoin = 'ROUND';
    vector.strokeCap = 'ROUND';
    vector.name = 'Stroke';
    alignVector(vector, source, ox, oy);
    const group = figma.group([vector, image], figma.currentPage);
    created.push(group);
    // A hollow outline goes on top: under the image, glass and background blur would smear it.
    group.insertChild(solid ? 0 : group.children.length, vector);
    group.name = `${source.name} — Stroke`;
    moveGroup(group, source);
    // Set after moveGroup so shadows do not widen the measured bounds. Drop shadows
    // go on the group: on the image they would fall on top of the stroke.
    image.effects = source.effects.filter((effect) => effect.type !== 'DROP_SHADOW');
    image.fills = source.fills; // Glass lowers an opaque fill to 20 % when it is added.
    group.effects = groupShadows(source.effects);
    ownOutputId = group.id;
    figma.currentPage.selection = [group];
    figma.commitUndo();
    return group.name;
  } catch (error) {
    ownOutputId = null;
    for (const node of created) {
      if (!node.removed) node.remove();
    }
    throw error;
  }
}

async function handleVectorResult(message: VectorResult): Promise<void> {
  const current = job;
  if (!current || current.requestId !== message.requestId || !current.rendering) return;
  if (current.output !== 'vector') {
    failJob(current.requestId, 'Unexpected result for this job.');
    return;
  }
  try {
    const source = await findSource(current.snapshot.id);
    if (job !== current) return;
    if (!source || revision !== current.revision || !sameSnapshot(takeSnapshot(source), current.snapshot)) {
      throw new Error('The selection changed. Try again.');
    }
    if (!isVectorPathData(message.data)) throw new Error('The vector outline is invalid.');
    const name = createVectorOutput(source, current, message.data);
    clearJob();
    post({ type: 'create-success', requestId: current.requestId, name });
  } catch (error) {
    if (job === current) failJob(current.requestId, errorText(error));
  }
}

function handleRenderError(message: RenderError): void {
  if (!job || job.requestId !== message.requestId) return;
  failJob(message.requestId, message.error || 'Rendering the stroke failed.');
}

function handleMessage(message: unknown): void {
  if (!isUiToMain(message)) return;
  switch (message.type) {
    case 'ui-ready':
      void publishSelection();
      return;
    case 'create-request':
      void handleCreateRequest(message);
      return;
    case 'render-result':
      void handleRenderResult(message);
      return;
    case 'vector-result':
      void handleVectorResult(message);
      return;
    case 'render-error':
      handleRenderError(message);
      return;
  }
}

function handleNodeChange(event: NodeChangeEvent): void {
  const selection = figma.currentPage.selection;
  if (selection.length !== 1 || isOwnOutputSelected()) return;
  const id = selection[0].id;
  const relevant = event.nodeChanges.some((change) =>
    change.type === 'PROPERTY_CHANGE' && change.id === id && change.properties.some((property) => WATCHED_PROPERTIES.has(property)));
  if (!relevant) return;
  if (recheckTimer !== null) clearTimeout(recheckTimer);
  recheckTimer = setTimeout(() => {
    recheckTimer = null;
    void publishSelection();
  }, RECHECK_DELAY_MS);
}

function watchCurrentPage(): void {
  watchedPage?.off('nodechange', handleNodeChange);
  watchedPage = figma.currentPage;
  watchedPage.on('nodechange', handleNodeChange);
}

figma.showUI(__html__, { width: 360, height: 560, themeColors: false });
figma.ui.onmessage = handleMessage;
figma.on('selectionchange', () => {
  void publishSelection();
});
figma.on('currentpagechange', watchCurrentPage);
watchCurrentPage();
