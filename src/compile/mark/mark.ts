import {LabelTransform, Mark as VGMark, BaseMark, Encodable, array, LabelAnchor} from 'vega';
import {isArray} from 'vega-util';
import {FieldRefOption, isFieldDef, isValueDef, vgField} from '../../channeldef.js';
import {DataSourceType} from '../../data.js';
import {Encoding, pathGroupingFields} from '../../encoding.js';
import {AREA, BAR, LINE, Mark, TRAIL, isPathMark} from '../../mark.js';
import {contains, getFirstDefined, isNullOrFalse, keys, omit, pick} from '../../util.js';
import {VG_CORNERRADIUS_CHANNELS, VgCompare, VgEncodeEntry} from '../../vega.schema.js';
import {getMarkConfig, getMarkPropOrConfig, getStyles, signalOrValueRef, sortParams} from '../common.js';
import {UnitModel} from '../unit.js';
import {arc} from './arc.js';
import {area} from './area.js';
import {bar} from './bar.js';
import {MarkCompiler} from './base.js';
import {geoshape} from './geoshape.js';
import {image} from './image.js';
import {line, trail} from './line.js';
import {circle, point, square} from './point.js';
import {rect} from './rect.js';
import {rule} from './rule.js';
import {text} from './text.js';
import {tick} from './tick.js';
import {CornerRadiusEnd, cornerRadiusEndForStackedBar} from './encode/corner-radius.js';
import {
  baseEncodeEntry as encodeBaseEncodeEntry,
  text as encodeText,
  nonPosition as encodeNonPosition,
} from './encode/index.js';
import {NormalizedUnitSpec} from '../../spec/index.js';
import * as log from '../../log/index.js';
import {LabelInheritableChannel, supportMark} from '../../channel.js';

const markCompiler: Record<Mark, MarkCompiler> = {
  arc,
  area,
  bar,
  circle,
  geoshape,
  image,
  line,
  point,
  rect,
  rule,
  square,
  text,
  tick,
  trail,
};

export interface LabelMark extends BaseMark, Encodable<VgEncodeEntry> {
  type: 'text';
  transform: [LabelTransform];
}

export function isLabelMark(mark: VGMark) {
  return mark.type === 'text' && mark.transform?.length === 1 && mark.transform[0].type === 'label';
}

export function parseMarkGroupsAndLabels(model: UnitModel): {mark: any[]; label?: LabelMark} {
  if (contains([LINE, AREA, TRAIL], model.mark)) {
    const details = pathGroupingFields(model.mark, model.encoding);
    if (details.length > 0) {
      const label = getLabelMark(model, model.getName('pathgroup'));
      return {mark: getPathGroups(model, details), label};
    }
    // otherwise use standard mark groups
  } else if (model.mark === BAR) {
    const cornerRadiusEnd = getMarkPropOrConfig('cornerRadiusEnd', model.markDef, model.config);
    const hasCornerRadius =
      cornerRadiusEnd ||
      VG_CORNERRADIUS_CHANNELS.some((prop) => getMarkPropOrConfig(prop, model.markDef, model.config));
    if (model.stack && !model.fieldDef('size') && hasCornerRadius) {
      return getGroupsForStackedBarWithCornerRadius(model, cornerRadiusEnd);
    }
  }

  const label = getLabelMark(model, model.getName('marks'));
  return {mark: getMarkGroup(model), label};
}

const FACETED_PATH_PREFIX = 'faceted_path_';

function getPathGroups(model: UnitModel, details: string[]) {
  // TODO: for non-stacked plot, map order to zindex. (Maybe rename order for layer to zindex?)

  return [
    {
      name: model.getName('pathgroup'),
      type: 'group',
      from: {
        facet: {
          name: FACETED_PATH_PREFIX + model.requestDataName(DataSourceType.Main),
          data: model.requestDataName(DataSourceType.Main),
          groupby: details,
        },
      },
      encode: {
        update: {
          width: {field: {group: 'width'}},
          height: {field: {group: 'height'}},
        },
      },
      // With subfacet for line/area group, need to use faceted data from above.
      marks: getMarkGroup(model, {fromPrefix: FACETED_PATH_PREFIX}),
    },
  ];
}

const STACK_GROUP_PREFIX = 'stack_group_';

/**
 * We need to put stacked bars into groups in order to enable cornerRadius for stacks.
 * If stack is used and the model doesn't have size encoding, we put the mark into groups,
 * and apply cornerRadius properties at the group.
 */
function getGroupsForStackedBarWithCornerRadius(model: UnitModel, cornerRadiusEnd: CornerRadiusEnd | undefined) {
  // Generate the mark
  const [{clip, ...mark}] = getMarkGroup(model, {fromPrefix: STACK_GROUP_PREFIX});

  // Get the scale for the stacked field
  const fieldScale = model.scaleName(model.stack.fieldChannel);
  const stackField = (opt: FieldRefOption = {}) => model.vgField(model.stack.fieldChannel, opt);
  // Find the min/max of the pixel value on the stacked direction
  const stackFieldGroup = (func: 'min' | 'max', expr: 'datum' | 'parent') => {
    const vgFieldMinMax = [
      stackField({prefix: 'min', suffix: 'start', expr}),
      stackField({prefix: 'max', suffix: 'start', expr}),
      stackField({prefix: 'min', suffix: 'end', expr}),
      stackField({prefix: 'max', suffix: 'end', expr}),
    ];
    return `${func}(${vgFieldMinMax.map((field) => `scale('${fieldScale}',${field})`).join(',')})`;
  };

  let groupUpdate: VgEncodeEntry;
  let innerGroupUpdate: VgEncodeEntry;

  // Build the encoding for group and an inner group
  if (model.stack.fieldChannel === 'x') {
    // Move cornerRadius, y/yc/y2/height properties to group
    // Group x/x2 should be the min/max of the marks within
    groupUpdate = {
      ...pick(mark.encode.update, ['y', 'yc', 'y2', 'height', ...VG_CORNERRADIUS_CHANNELS]),
      x: {signal: stackFieldGroup('min', 'datum')},
      x2: {signal: stackFieldGroup('max', 'datum')},
      clip: {value: true},
    };
    // Inner group should revert the x translation, and pass height through
    innerGroupUpdate = {
      x: {field: {group: 'x'}, mult: -1},
      height: {field: {group: 'height'}},
    };
    // The marks should use the same height as group, without y/yc/y2 properties (because it's already done by group)
    // This is why size encoding is not supported yet
    mark.encode.update = {
      ...omit(mark.encode.update, ['y', 'yc', 'y2']),
      height: {field: {group: 'height'}},
    };
  } else {
    groupUpdate = {
      ...pick(mark.encode.update, ['x', 'xc', 'x2', 'width']),
      y: {signal: stackFieldGroup('min', 'datum')},
      y2: {signal: stackFieldGroup('max', 'datum')},
      clip: {value: true},
    };
    innerGroupUpdate = {
      y: {field: {group: 'y'}, mult: -1},
      width: {field: {group: 'width'}},
    };
    mark.encode.update = {
      ...omit(mark.encode.update, ['x', 'xc', 'x2']),
      width: {field: {group: 'width'}},
    };
  }

  // Deal with cornerRadius properties
  for (const key of VG_CORNERRADIUS_CHANNELS) {
    const configValue = getMarkConfig(key, model.markDef, model.config);
    // Move from mark to group
    if (mark.encode.update[key]) {
      groupUpdate[key] = mark.encode.update[key];
      delete mark.encode.update[key];
    } else if (configValue) {
      groupUpdate[key] = signalOrValueRef(configValue);
    }
    // Overwrite any cornerRadius on mark set by config --- they are already moved to the group
    if (configValue) {
      mark.encode.update[key] = {value: 0};
    }
  }
  groupUpdate = {
    ...groupUpdate,
    ...cornerRadiusEndForStackedBar(model, cornerRadiusEnd, fieldScale, {
      minStart: stackField({prefix: 'min', suffix: 'start'}),
      maxStart: stackField({prefix: 'max', suffix: 'start'}),
      minEnd: stackField({prefix: 'min', suffix: 'end'}),
      maxEnd: stackField({prefix: 'max', suffix: 'end'}),
    }),
  };

  const groupby: string[] = [];

  if (model.stack.groupbyChannels?.length > 0) {
    for (const groupbyChannel of model.stack.groupbyChannels) {
      // For bin and time unit, we have to add bin/timeunit -end channels.
      const groupByField = model.fieldDef(groupbyChannel);
      const field = vgField(groupByField);
      if (field) {
        groupby.push(field);
      }

      if (groupByField?.bin || groupByField?.timeUnit) {
        groupby.push(vgField(groupByField, {binSuffix: 'end'}));
      }
    }
  }

  const strokeProperties = [
    'stroke',
    'strokeWidth',
    'strokeJoin',
    'strokeCap',
    'strokeDash',
    'strokeDashOffset',
    'strokeMiterLimit',
    'strokeOpacity',
  ] as const;

  // Generate stroke properties for the group
  groupUpdate = strokeProperties.reduce((encode, prop) => {
    if (mark.encode.update[prop]) {
      return {...encode, [prop]: mark.encode.update[prop]};
    } else {
      const configValue = getMarkConfig(prop, model.markDef, model.config);
      if (configValue !== undefined) {
        return {...encode, [prop]: signalOrValueRef(configValue)};
      } else {
        return encode;
      }
    }
  }, groupUpdate);

  // Apply strokeForeground and strokeOffset if stroke is used
  if (groupUpdate.stroke) {
    groupUpdate.strokeForeground = {value: true};
    groupUpdate.strokeOffset = {value: 0};
  }

  // The group clips to the rounded bar, cutting any label past the bar's end, and a mark
  // inside a facet group can't feed a label outside it. So labels read an invisible,
  // unclipped copy of the bars.
  const labelBars = model.encoding.label ? labelBarsFor(model) : undefined;
  const label = labelBars ? getLabelMark(model, labelBars.name) : null;

  const groups = [
    {
      type: 'group',
      // A mark clips to its parent, and the inner group has no size along the stack, so the
      // clip goes here, where the parent is the plot.
      ...(clip ? {clip} : {}),
      from: {
        facet: {
          data: model.requestDataName(DataSourceType.Main),
          name: STACK_GROUP_PREFIX + model.requestDataName(DataSourceType.Main),
          groupby,
          aggregate: {
            fields: [
              stackField({suffix: 'start'}),
              stackField({suffix: 'start'}),
              stackField({suffix: 'end'}),
              stackField({suffix: 'end'}),
            ],
            ops: ['min', 'max', 'min', 'max'],
          },
        },
      },
      encode: {
        update: groupUpdate,
      },
      marks: [
        {
          type: 'group',
          encode: {update: innerGroupUpdate},
          marks: [mark],
        },
      ],
    },
  ];

  return {mark: label ? [...groups, labelBars] : groups, label};
}

function labelBarsFor(model: UnitModel) {
  const [bars] = getMarkGroup(model);
  return {
    ...bars,
    name: model.getName('marks_label_bars'),
    // Vega hit-tests a filled mark at any opacity.
    interactive: false,
    aria: false,
    encode: {update: {...bars.encode.update, opacity: {value: 0}}},
  };
}

export function getSort(model: UnitModel): VgCompare {
  const {encoding, stack, mark, markDef, config} = model;
  const order = encoding.order;
  if (
    (!isArray(order) && isValueDef(order) && isNullOrFalse(order.value)) ||
    (!order && isNullOrFalse(getMarkPropOrConfig('order', markDef, config)))
  ) {
    return undefined;
  } else if ((isArray(order) || isFieldDef(order)) && !stack) {
    // Sort by the order field if it is specified and the field is not stacked. (For stacked field, order specify stack order.)
    return sortParams(order, {expr: 'datum'});
  } else if (isPathMark(mark)) {
    // For both line and area, we sort values based on dimension by default
    const dimensionChannel = markDef.orient === 'horizontal' ? 'y' : 'x';
    const dimensionChannelDef = encoding[dimensionChannel];
    if (isFieldDef(dimensionChannelDef)) {
      return {field: dimensionChannel};
    }
  }
  return undefined;
}

function getMarkGroup(model: UnitModel, opt: {fromPrefix: string} = {fromPrefix: ''}) {
  const {mark, markDef, encoding, config} = model;

  const clip = getFirstDefined(markDef.clip, scaleClip(model), projectionClip(model));
  const style = getStyles(markDef);
  const key = encoding.key;
  const sort = getSort(model);
  const interactive = interactiveFlag(model);

  // set pointer cursor for point selections that are not bound
  if (
    interactive &&
    Object.values(model.component.selection).some(
      (s) =>
        s.type === 'point' &&
        !s.bind &&
        // if on is a pointerover (hover) the pointer makes less sense since the mark is not clickable.
        (s as any).on !== 'pointerover',
    )
  ) {
    model.markDef.cursor ??= 'pointer';
  }

  const aria = getMarkPropOrConfig('aria', markDef, config);

  const postEncodingTransform = markCompiler[mark].postEncodingTransform
    ? markCompiler[mark].postEncodingTransform(model)
    : null;

  return [
    {
      name: model.getName('marks'),
      type: markCompiler[mark].vgMark,
      ...(clip ? {clip} : {}),
      ...(style ? {style} : {}),
      ...(key ? {key: key.field} : {}),
      ...(sort ? {sort} : {}),
      ...(interactive ? interactive : {}),
      ...(aria === false ? {aria} : {}),
      from: {data: opt.fromPrefix + model.requestDataName(DataSourceType.Main)},
      encode: {
        update: markCompiler[mark].encodeEntry(model),
      },
      ...(postEncodingTransform
        ? {
            transform: postEncodingTransform,
          }
        : {}),
    },
  ];
}

const LINE_ANCHOR_DEFAULTS = {
  horizontal: {
    anchor: {
      start: ['bottom-left', 'bottom', 'bottom-right'] as LabelAnchor[],
      end: ['top-left', 'top', 'top-right'] as LabelAnchor[],
    },
    padding: 'height * 0.2',
  },
  vertical: {
    anchor: {
      start: ['top-left', 'left', 'bottom-left'] as LabelAnchor[],
      end: ['top-right', 'right', 'bottom-right'] as LabelAnchor[],
    },
    padding: 'width * 0.2',
  },
};

function getLabelInheritableChannels(
  mark: Mark,
  encoding: Encoding<string>,
  inherit?: LabelInheritableChannel | LabelInheritableChannel[],
) {
  if (!inherit) {
    inherit = mark === 'line' || mark === 'trail' ? ['color', 'opacity'] : [];
  }

  return Object.fromEntries(
    array(inherit)
      .filter((channel) => encoding[channel])
      .map((channel) => [channel, encoding[channel]]),
  );
}

export function getLabelMark(model: UnitModel, data: string): LabelMark {
  if (!model.encoding.label) {
    return null;
  }

  const {
    mark,
    stack,
    markDef: {orient},
  } = model;

  if (!supportMark('label', mark)) {
    log.warn(log.message.incompatibleChannel('label', mark));
    return null;
  }

  const {label: _label, ...originalEncoding} = model.originalEncoding;
  const {label} = model.encoding;
  const {
    position,
    avoid,
    mark: labelMark,
    method,
    lineAnchor,
    padding,
    overlap,
    mirrorNegative,
    inherit,
    ...textEncoding
  } = label;

  const anchor = position?.map((p) => p.anchor);
  const offset = position?.map((p) => p.offset);

  const common: LabelTransform = {
    type: 'label',
    size: {signal: '[width, height]'},
    ...(padding === undefined ? {} : {padding}),
    ...(avoid === 'none' ? {avoidBaseMark: false} : {}),
    // `overlap` and `mirror` are params of the omni vega fork's label transform; upstream vega ignores them.
    ...(overlap ? {overlap} : {}),
  };

  let labelTransform: LabelTransform;
  switch (mark) {
    case 'area':
      labelTransform = {...common, method: method ?? 'reduced-search'};
      break;
    case 'bar': {
      // The label transform's tuples are text items; the data row sits behind the base mark item.
      const measure = model.vgField(orient === 'horizontal' ? 'x' : 'y', {expr: 'datum.datum.datum'});
      labelTransform = {
        ...common,
        ...(position
          ? {anchor, offset}
          : stack?.stackBy?.length > 0
            ? {anchor: ['middle'], offset: [0]}
            : {
                anchor: orient === 'horizontal' ? ['right', 'right'] : ['top', 'top'],
                offset: [2, -2],
              }),
        ...(mirrorNegative && measure ? {mirror: `${measure} < 0`} : {}),
      };
      break;
    }
    case 'line':
    case 'trail': {
      const _lineAnchor = lineAnchor ?? 'end';
      labelTransform = {
        ...common,
        lineAnchor: _lineAnchor,
        ...(position
          ? {anchor, offset}
          : {
              anchor: [...LINE_ANCHOR_DEFAULTS[orient].anchor[_lineAnchor]],
              offset: [2, 2, 2],
            }),
        ...(padding === undefined ? {padding: null} : {}),
      };
      break;
    }
    case 'rect':
      labelTransform = {...common, anchor: anchor ?? ['middle'], offset: offset ?? [0]};
      break;
    case 'circle':
    case 'point':
    case 'square':
    default:
      labelTransform = {
        ...common,
        anchor: anchor ?? ['top-right', 'top', 'top-left', 'left', 'bottom-left', 'bottom', 'bottom-right', 'middle'],
        offset: offset ?? [2, 2, 2, 2, 2, 2, 2, 2, 2],
      };
  }

  const textSpec: NormalizedUnitSpec = {
    data: null,
    mark: {type: 'text', ...(labelMark ?? {})},
    encoding: {text: textEncoding, ...getLabelInheritableChannels(mark, originalEncoding, inherit)},
  };
  const textModel = new UnitModel(textSpec, null, '', undefined, model.config);
  textModel.parse();

  const {markDef, encoding, config} = textModel;
  const clip = getFirstDefined(markDef.clip, scaleClip(model), projectionClip(model));
  const style = getStyles(markDef);
  const key = encoding.key;
  const sort = getSort(model);
  const interactive = interactiveFlag(model);
  const aria = getMarkPropOrConfig('aria', markDef, config);

  return {
    name: model.getName('marks_label'),
    type: markCompiler.text.vgMark as 'text',
    ...(clip ? {clip: true} : {}),
    ...(style ? {style} : {}),
    ...(key ? {key: key.field} : {}),
    ...(sort ? {sort} : {}),
    ...(interactive ? interactive : {}),
    ...(aria === false ? {aria} : {}),
    from: {data},
    encode: {
      update: {
        ...omit(
          encodeBaseEncodeEntry(textModel, {
            align: 'ignore',
            baseline: 'ignore',
            color: 'include',
            size: 'ignore',
            orient: 'ignore',
            theta: 'ignore',
          }),
          // Drop 'x', 'y', 'radius', 'theta' because the position will be overriden by label-transform.
          // Drop 'angle' because label-transform does not work with angled text.
          ['x', 'y', 'angle', 'radius', 'theta'],
        ),
        ...encodeText(textModel, 'text', 'datum.datum'),
        ...encodeNonPosition('size', textModel, {vgChannel: 'fontSize'}),
      },
    },
    transform: [labelTransform],
  };
}

/**
 * If scales are bound to interval selections, we want to automatically clip
 * marks to account for panning/zooming interactions. We identify bound scales
 * by the selectionExtent property, which gets added during scale parsing.
 */
function scaleClip(model: UnitModel) {
  const xScale = model.getScaleComponent('x');
  const yScale = model.getScaleComponent('y');
  return xScale?.get('selectionExtent') || yScale?.get('selectionExtent') ? true : undefined;
}

/**
 * If we use a custom projection with auto-fitting to the geodata extent,
 * we need to clip to ensure the chart size doesn't explode.
 */
function projectionClip(model: UnitModel) {
  const projection = model.component.projection;
  return projection && !projection.isFit ? true : undefined;
}

/**
 * Only output interactive flags if we have selections defined somewhere in our model hierarchy.
 */
function interactiveFlag(model: UnitModel) {
  if (!model.component.selection) return null;
  const unitCount = keys(model.component.selection).length;
  let parentCount = unitCount;
  let parent = model.parent;
  while (parent && parentCount === 0) {
    parentCount = keys(parent.component.selection).length;
    parent = parent.parent;
  }
  return parentCount
    ? {
        interactive: unitCount > 0 || model.mark === 'geoshape' || !!model.encoding.tooltip || !!model.markDef.tooltip,
      }
    : null;
}
