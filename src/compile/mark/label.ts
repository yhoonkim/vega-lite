import type {LabelTransform} from 'vega';
import {array, isArray, isNumber, isObject, isString} from 'vega-util';
import {isCountingAggregateOp} from '../../aggregate.js';
import {isFieldDef, type LabelPosition} from '../../channeldef.js';
import {getDefaultLabelPosition, getInheritedLabelProps} from '../../label.js';
import * as log from '../../log/index.js';
import {NormalizedUnitSpec} from '../../spec/index.js';
import {VgEncodeEntry} from '../../vega.schema.js';
import {getMarkPropOrConfig, getStyles, signalOrValueRef} from '../common.js';
import {isLayerModel, isUnitModel, type Model} from '../model.js';
import {UnitModel} from '../unit.js';
import {nonPosition} from './encode/nonposition.js';
import {text} from './text.js';
import {scaleClip} from './mark.js';

const DEFAULT_OFFSET = 2;

// Aggregates that never produce a negative value.
const NON_NEGATIVE_AGGREGATES = new Set(['variance', 'variancep', 'stdev', 'stdevp']);

// Scale types whose domain never includes negative values.
const NON_NEGATIVE_SCALE_TYPES = new Set(['log', 'sqrt']);

// The label transform sets the position and alignment of each label, and text with an angle is not supported.
const IGNORED_MARK_PROPERTIES = ['align', 'baseline', 'dx', 'dy', 'angle', 'radius', 'theta'] as const;
const IGNORED_ENCODE_CHANNELS = [
  'x',
  'y',
  'xc',
  'yc',
  'x2',
  'y2',
  'width',
  'height',
  'align',
  'baseline',
  'dx',
  'dy',
  'angle',
  'radius',
  'theta',
];

// Matches a string literal, or a `datum` identifier that is not the property of a member expression.
const DATUM_REFERENCE = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|(?<![\w$.])datum(?![\w$])/g;

/**
 * Moves the references to `datum` in an expression one level down, and leaves string literals and properties alone.
 */
function rebaseExpression(expression: string): string {
  return expression.replace(DATUM_REFERENCE, (match) => (match === 'datum' ? 'datum.datum' : match));
}

/**
 * The label mark reads the items of the base mark, which keep the data row under `datum`.
 * So data field references move one level down: `datum.a` becomes `datum.datum.a`.
 * Expressions are rewritten by `rebaseExpression`, so the compiler should build field references with the prefix.
 */
export function rebaseOntoItemDatum<T>(ref: T): T {
  if (isArray(ref)) {
    return ref.map(rebaseOntoItemDatum) as T;
  }
  if (!isObject(ref)) {
    return ref;
  }
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(ref)) {
    if (key === 'field' && isString(value)) {
      result[key] = `datum.${value}`;
    } else if ((key === 'signal' || key === 'test') && isString(value)) {
      result[key] = rebaseExpression(value);
    } else if (key === 'value' || key === 'scale') {
      result[key] = value;
    } else {
      result[key] = rebaseOntoItemDatum(value);
    }
  }
  return result as T;
}

/**
 * Bars have stack properties even when one bar stands alone, so check that there is something to stack by.
 */
function isStacked(unit: UnitModel) {
  return !!unit.stack?.stackBy.length;
}

function isHorizontal(unit: UnitModel) {
  return unit.markDef.orient === 'horizontal';
}

function getDefaultPosition(unit: UnitModel, opposite = false): LabelPosition[] {
  return getDefaultLabelPosition(unit.mark, {horizontal: isHorizontal(unit), stacked: isStacked(unit), opposite});
}

/**
 * Whether the scale of the measure is known to have no negative values.
 */
function isNonNegativeScale(scale: {type?: string; domain?: unknown; domainMin?: unknown} | undefined) {
  if (!scale) {
    return false;
  }
  if (scale.type && NON_NEGATIVE_SCALE_TYPES.has(scale.type)) {
    return true;
  }
  const bounds = isArray(scale.domain) ? scale.domain : [scale.domainMin];
  const numbers = bounds.filter(isNumber);
  return numbers.length > 0 && Math.min(...numbers) >= 0;
}

/**
 * Bars that can grow down or left need a second label mark at the opposite edge, because Vega anchors are absolute.
 * The compiler cannot see the data, so it assumes that the measure can be negative unless the spec says otherwise.
 * Returns the measure field of the bars, or undefined when one label mark is enough.
 */
function getSignedMeasureField(unit: UnitModel): string | undefined {
  if (unit.mark !== 'bar' || isStacked(unit) || unit.encoding.label.position) {
    return undefined;
  }
  const channel = isHorizontal(unit) ? 'x' : 'y';
  const channelDef = unit.encoding[channel];
  if (!isFieldDef(channelDef) || unit.encoding[channel === 'x' ? 'x2' : 'y2']) {
    return undefined;
  }
  const {aggregate, scale} = channelDef;
  if (
    isCountingAggregateOp(aggregate) ||
    NON_NEGATIVE_AGGREGATES.has(aggregate as string) ||
    isNonNegativeScale(scale)
  ) {
    return undefined;
  }
  return rebaseExpression(unit.vgField(channel, {expr: 'datum'}));
}

/**
 * The fill and fill opacity of the labels that come from channels of the labeled mark.
 * A channel definition is copied with its scale and conditions. A mark definition value or config value is only used
 * without a channel definition. See `getInheritedLabelProps` for the rules that the normalizer shares.
 */
function getInheritedEncode(unit: UnitModel, markProps: LabelMarkProps): VgEncodeEntry {
  const update: VgEncodeEntry = {};
  const inherited = getInheritedLabelProps(
    unit.encoding.label.inherit,
    markProps,
    (channel) => !!unit.encoding[channel],
    (channel) => getMarkPropOrConfig(channel, unit.markDef, unit.config),
  );
  for (const {target, channel, value} of inherited) {
    if (value === undefined) {
      Object.assign(update, nonPosition(channel, unit, {vgChannel: target}));
    } else {
      update[target] = signalOrValueRef(value as number | string);
    }
  }
  return update;
}

interface LabelMarkProps {
  color?: unknown;
  fill?: unknown;
  opacity?: unknown;
  fillOpacity?: unknown;
}

function getLabelEncode(unit: UnitModel): {update: VgEncodeEntry; markDef: UnitModel['markDef']} {
  const {label} = unit.encoding;
  const {position: _position, mark: markProps = {}, padding: _padding, inherit: _inherit, ...textChannelDef} = label;

  for (const prop of IGNORED_MARK_PROPERTIES) {
    if (markProps[prop] !== undefined) {
      log.warn(log.message.labelIgnoresProperty(prop));
    }
  }

  // The labels are a text mark, so a throwaway text unit runs the encoders of the text mark (text formats, conditions,
  // and config and style defaults) instead of copying them. Its parent is the labeled unit, so that the selections of
  // the labeled unit are found. The unit never joins the model tree, so it adds no data, scales, or marks.
  const textSpec: NormalizedUnitSpec = {
    data: null,
    mark: {...markProps, type: 'text'},
    encoding: {text: textChannelDef},
  };
  const textModel = new UnitModel(textSpec, unit, '', undefined, unit.config);
  textModel.parseScale();
  textModel.parseSelections();

  const update: VgEncodeEntry = {};
  const entry: VgEncodeEntry = {...text.encodeEntry(textModel), ...getInheritedEncode(unit, markProps)};
  for (const [channel, ref] of Object.entries(entry)) {
    if (!IGNORED_ENCODE_CHANNELS.includes(channel)) {
      update[channel as keyof VgEncodeEntry] = rebaseOntoItemDatum(ref);
    }
  }

  // The transform hides labels that fit nowhere by setting `opacity`, and it does not re-run when only the encoding
  // changes (for example, on a selection). So an `opacity` rule would bring hidden labels back.
  if (update.opacity) {
    if (update.fillOpacity) {
      log.warn(log.message.labelDropsOpacity());
    } else {
      update.fillOpacity = update.opacity;
    }
    delete update.opacity;
  }
  return {update, markDef: textModel.markDef};
}

/** A text mark that labels the items of a base mark. */
export interface LabelMark {
  name: string;
  type: 'text';
  clip?: boolean;
  style?: string | string[];
  interactive: false;
  from: {data: string};
  encode: {update: VgEncodeEntry};
  transform: [LabelTransform];
}

function getLabelTransform(
  position: readonly LabelPosition[],
  padding: number | null | undefined,
  avoidMarks: string[],
): LabelTransform {
  return {
    type: 'label',
    size: {signal: '[width, height]'},
    anchor: position.map((p) => p.anchor),
    offset: position.map((p) => p.offset ?? DEFAULT_OFFSET),
    ...(padding !== undefined ? {padding} : {}),
    ...(avoidMarks.length > 0 ? {avoidMarks} : {}),
  };
}

export function getLabelMarkName(unit: UnitModel, negative = false) {
  return unit.getName(negative ? 'marks_label_negative' : 'marks_label');
}

/**
 * The text marks that label the items of a unit's base mark: one, or two for bars that can be negative.
 * The second mark avoids the first.
 */
export function getLabelMarks(unit: UnitModel, avoidMarks: string[]): LabelMark[] {
  const {update, markDef} = getLabelEncode(unit);
  const style = getStyles(markDef);
  const clip = markDef.clip ?? scaleClip(unit);
  const {position, padding} = unit.encoding.label;
  const signedField = getSignedMeasureField(unit);

  const makeMark = (negative: boolean | undefined, avoid: string[]): LabelMark => {
    const emptyWhen = negative === undefined ? undefined : `${signedField} ${negative ? '>=' : '<'} 0`;
    return {
      name: getLabelMarkName(unit, negative),
      type: 'text',
      ...(clip ? {clip: true} : {}),
      ...(style ? {style} : {}),
      interactive: false,
      from: {data: unit.getName('marks')},
      encode: {
        update: emptyWhen ? {...update, text: [{test: emptyWhen, value: ''}, ...array(update.text)]} : update,
      },
      transform: [getLabelTransform(position ?? getDefaultPosition(unit, negative), padding, avoid)],
    };
  };

  if (!signedField) {
    return [makeMark(undefined, avoidMarks)];
  }
  const positive = makeMark(false, avoidMarks);
  return [positive, makeMark(true, [...avoidMarks, positive.name])];
}

function collectUnits(model: Model, out: UnitModel[] = []): UnitModel[] {
  if (isUnitModel(model)) {
    out.push(model);
  } else if (isLayerModel(model)) {
    for (const child of model.children) {
      collectUnits(child, out);
    }
  }
  return out;
}

function getNamedMarks(unit: UnitModel): readonly {name?: string}[] {
  return array(unit.component.mark ?? []);
}

/**
 * Names of the outermost Vega marks of a unit that labels must avoid.
 */
function obstacleMarkNames(unit: UnitModel): string[] {
  if (!(unit.markDef.labelObstacle ?? unit.mark !== 'area')) {
    return [];
  }
  return getNamedMarks(unit)
    .map((m) => m.name)
    .filter((name) => name);
}

/**
 * A label reads the base mark by name, which only works when the unit compiles to a named mark in the scope of the view.
 */
function canBeLabeled(unit: UnitModel): boolean {
  const labelable = getNamedMarks(unit).some((m) => m.name === unit.getName('marks'));
  if (!labelable) {
    log.warn(log.message.labelOnUnnamedMark(unit.mark));
  }
  return labelable;
}

/**
 * For the root view of a layered (or single) view, adds the label marks of every unit with an `encoding.label` after all
 * other marks, because Vega resolves `avoidMarks` at parse time. A label avoids every other visible mark of the view and
 * the labels of earlier label channels.
 */
export function assembleLabelMarks<M extends {name?: string}>(root: Model, marks: M[]): (M | LabelMark)[] {
  const units = collectUnits(root);
  const labeledUnits = units.filter((unit) => unit.encoding.label && canBeLabeled(unit));
  if (labeledUnits.length === 0) {
    return marks;
  }

  const labelMarks: LabelMark[] = [];
  for (const unit of labeledUnits) {
    const obstacles = units.filter((other) => other !== unit).flatMap(obstacleMarkNames);
    const earlierLabelNames = labelMarks.map((m) => m.name);
    labelMarks.push(...getLabelMarks(unit, [...obstacles, ...earlierLabelNames]));
  }
  return [...marks, ...labelMarks];
}
