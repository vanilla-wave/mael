import React, { memo, useCallback, useRef } from 'react';
import {
  Linking,
  PanResponder,
  Platform,
  Pressable,
  type PressableProps,
  StyleSheet,
  Text,
  TextInput,
  View,
  type NativeSyntheticEvent,
  type StyleProp,
  type TextInputKeyPressEventData,
  type TextInputProps,
  type TextStyle,
} from 'react-native';
import { Check, Ellipsis, GripVertical, Plus } from '../icons';
import type { Block } from '../core';
import { bareInput, editorStyles, fonts, type Metrics } from './theme';
import { useUi } from '../ui/context';
import { webLinks } from './model';

const isWeb = Platform.OS === 'web';
const autoHeight = isWeb && typeof CSS !== 'undefined' && CSS.supports('field-sizing', 'content');

export type Selection = { start: number; end: number };

/** Stable callbacks shared by every row; they read the editor's latest state through refs. */
export type RowApi = {
  register: (id: string, input: TextInput | null) => void;
  changeText: (id: string, text: string) => void;
  selectionChange: (id: string, selection: Selection) => void;
  focus: (id: string) => void;
  blur: (id: string) => void;
  keyPress: (id: string, e: NativeSyntheticEvent<TextInputKeyPressEventData>) => void;
  submit: (id: string) => void;
  toggle: (id: string) => void;
  hover: (id: string, on: boolean) => void;
  openMenu: (id: string) => void;
  addBelow: (id: string) => void;
  registerRow: (id: string, row: View | null) => void;
  dragBegin: (id: string, pageY: number) => void;
  dragMove: (id: string, dy: number) => void;
  dragEnd: (id: string, moved: boolean) => void;
};

type Props = {
  block: Block;
  number: number;
  metrics: Metrics;
  api: RowApi;
  focused: boolean;
  measure: boolean;
  selected: boolean;
  hovered: boolean;
  placeholder: string;
  /** Wide web layout: hover handles in the left gutter. */
  gutter: boolean;
  /** Touch / compact layout: a "more" button on the focused row. */
  trailing: boolean;
  dragging: boolean;
  menuOpen: boolean;
  /** Space above the row (rhythm depends on the block type and position). */
  space: number;
  overlay?: React.ReactNode;
};

function BlockRowImpl(props: Props) {
  const { colors, styles } = useStyles();
  const { block, number, metrics, api, focused, hovered, placeholder, gutter, trailing, dragging, menuOpen, space, overlay } = props;
  const { id, type } = block;
  const typo = metrics.typo[type];
  const pad = metrics.pad;

  const rowRef = useCallback((r: View | null) => api.registerRow(id, r), [api, id]);
  const mouse = isWeb
    ? ({ onMouseEnter: () => api.hover(id, true), onMouseLeave: () => api.hover(id, false) } as object)
    : null;

  const rowStyle = [
    { marginTop: space, paddingLeft: (block.indent ?? 0) * (metrics.compact ? 15 : 22) },
    gutter && { marginLeft: -metrics.gutter, paddingLeft: metrics.gutter + (block.indent ?? 0) * 22 },
    overlay ? styles.raised : null,
    props.selected && styles.selected,
    dragging && styles.dragging,
  ];

  const showHandles = gutter && (hovered || menuOpen || dragging) && !overlay;
  const handles = showHandles ? (
    <Gutter id={id} api={api} top={type === 'divider' ? 4.5 : pad + (typo.lineHeight - 24) / 2} width={metrics.gutter} />
  ) : null;

  if (type === 'divider') {
    return (
      <View style={rowStyle} {...mouse} ref={rowRef}>
        {handles}
        <Pressable
          onPress={() => api.openMenu(id)}
          accessibilityRole="button"
          accessibilityLabel="Разделитель"
          focusable={false}
          style={[styles.dividerHit, menuOpen && styles.selected]}
        >
          <View style={styles.dividerLine} />
        </Pressable>
        {overlay}
      </View>
    );
  }

  const checked = type === 'todo' && !!block.checked;
  const links = /https?:\/\//i.test(block.text) ? webLinks(block.text) : [];
  const textStyle: TextStyle[] = [
    typo,
    { color: type === 'h1' || type === 'h2' ? colors.title : colors.text },
    checked ? styles.checkedText : {},
  ];

  return (
    <View style={rowStyle} {...mouse} ref={rowRef}>
      {handles}
      <View style={[styles.inner, { paddingVertical: pad }, type === 'quote' && styles.quoteInner, menuOpen && styles.selected]}>
        {type === 'quote' ? <View style={[styles.quoteBar, { top: pad + 2, bottom: pad + 2 }]} /> : null}
        <Marker block={block} number={number} metrics={metrics} api={api} />
        <View style={styles.field}>
          <BlockInput
            id={id}
            api={api}
            value={block.text}
            measure={props.measure}
            placeholder={placeholder}
            style={textStyle}
            lineHeight={typo.lineHeight}
          />
        </View>
        {trailing && (focused || menuOpen) ? (
          <Pressable
            onPress={() => api.openMenu(id)}
            hitSlop={8}
            focusable={false}
            accessibilityRole="button"
            accessibilityLabel="Действия с блоком"
            style={({ pressed }) => [
              styles.more,
              { height: typo.lineHeight },
              (pressed || menuOpen) && { backgroundColor: colors.hover },
            ]}
          >
            <Ellipsis size={18} color={colors.icon} strokeWidth={2} />
          </Pressable>
        ) : null}
      </View>
      {links.map(url => <BlockLink key={url} url={url} />)}
      {overlay}
    </View>
  );
}

export const BlockRow = memo(BlockRowImpl);

function BlockLink({ url }: { url: string }) {
  const { styles } = useStyles();
  const { toast } = useUi();
  const open = () => {
    if (isWeb) window.open(url, '_blank', 'noopener,noreferrer');
    else Linking.openURL(url).catch(() => toast('Не удалось открыть ссылку'));
  };
  return (
    <Pressable style={styles.link} accessibilityRole="link" accessibilityLabel={'Открыть ' + url} onPress={open}>
      <Text numberOfLines={1} style={styles.linkText}>↗ {url}</Text>
    </Pressable>
  );
}

function Marker({ block, number, metrics, api }: { block: Block; number: number; metrics: Metrics; api: RowApi }) {
  const { colors, styles } = useStyles();
  const typo = metrics.typo[block.type];
  const w = metrics.markerWidth;
  switch (block.type) {
    case 'bullet': {
      const d = metrics.compact ? 5.5 : 6;
      return (
        <View style={[styles.marker, { width: w, height: typo.lineHeight }]}>
          <View style={{ width: d, height: d, borderRadius: d / 2, backgroundColor: colors.text, marginLeft: 1 }} />
        </View>
      );
    }
    case 'number':
      return (
        <Text
          selectable={false}
          style={[
            typo,
            styles.number,
            { minWidth: w, color: colors.text },
          ]}
        >
          {number}.
        </Text>
      );
    case 'todo': {
      const size = metrics.compact ? 17 : 17.5;
      const checked = !!block.checked;
      return (
        <Pressable
          onPress={() => api.toggle(block.id)}
          hitSlop={{ top: 8, bottom: 8, left: 10, right: 4 }}
          focusable={false}
          accessibilityRole="checkbox"
          aria-checked={checked}
          accessibilityLabel={checked ? 'Выполнено' : 'Не выполнено'}
          style={[styles.marker, { width: w, height: typo.lineHeight }, isWeb && ({ cursor: 'pointer' } as object)]}
        >
          {({ pressed }) => (
            <View
              style={[
                styles.box,
                { width: size, height: size },
                checked ? styles.boxChecked : styles.boxEmpty,
                pressed && { opacity: 0.7 },
              ]}
            >
              {checked ? <Check size={size - 4} color={colors.checkMark} strokeWidth={3.2} /> : null}
            </View>
          )}
        </Pressable>
      );
    }
    default:
      return null;
  }
}

type InputProps = {
  id: string;
  api: RowApi;
  value: string;
  placeholder: string;
  style: TextStyle[];
  measure: boolean;
  lineHeight: number;
};

type GrowingProps = TextInputProps & {
  inputRef?: React.Ref<TextInput>;
  measure?: boolean;
  style: StyleProp<TextStyle>;
  value: string;
};

/**
 * A borderless multiline TextInput that grows with its content. Where CSS
 * can size a textarea to its contents, keep a hidden mirror only around the
 * caret to measure visual lines. Other browsers use it for sizing too.
 */
export function GrowingInput({ inputRef, style, value, placeholder, measure = true, ...rest }: GrowingProps) {
  const { colors, styles, appearance } = useStyles();
  const common: TextInputProps = {
    value,
    placeholder,
    multiline: true,
    scrollEnabled: false,
    placeholderTextColor: colors.placeholder,
    selectionColor: Platform.OS === 'ios' ? colors.blue : colors.selection,
    cursorColor: colors.blue,
    underlineColorAndroid: 'transparent',
    disableFullscreenUI: true,
    ...rest,
  };
  if (isWeb) {
    return (
      <View>
        {(!autoHeight || measure) && (
          <Text aria-hidden selectable={false} style={[style, styles.mirror, autoHeight && styles.fill]}>
            {(value || placeholder || '') + '\u200b'}
          </Text>
        )}
        <TextInput ref={inputRef} {...common} numberOfLines={1} style={[styles.input, style, autoHeight ? styles.autoHeight : styles.fill]} />
      </View>
    );
  }
  return <TextInput ref={inputRef} {...common} keyboardAppearance={appearance} style={[styles.input, style]} />;
}

const BlockInput = memo(function BlockInput({ id, api, value, placeholder, style, measure }: InputProps) {
  return (
    <GrowingInput
      inputRef={(r: TextInput | null) => api.register(id, r)}
      value={value}
      measure={measure}
      placeholder={placeholder}
      style={style}
      onChangeText={(t) => api.changeText(id, t)}
      onSelectionChange={(e) => api.selectionChange(id, e.nativeEvent.selection)}
      onFocus={() => api.focus(id)}
      onBlur={() => api.blur(id)}
      onKeyPress={(e) => api.keyPress(id, e)}
      {...(isWeb ? null : { submitBehavior: 'submit' as const, onSubmitEditing: () => api.submit(id) })}
    />
  );
});

function Gutter({ id, api, top, width }: { id: string; api: RowApi; top: number; width: number }) {
  const { colors, styles } = useStyles();
  const moved = useRef(false);
  const responder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (event) => {
        moved.current = false;
        api.dragBegin(id, event.nativeEvent.pageY);
      },
      onPanResponderMove: (_e, g) => {
        if (!moved.current && Math.abs(g.dy) < 4) return;
        moved.current = true;
        api.dragMove(id, g.dy);
      },
      onPanResponderRelease: () => api.dragEnd(id, moved.current),
      onPanResponderTerminate: () => api.dragEnd(id, moved.current),
    }),
  ).current;

  return (
    <View style={[styles.gutter, { top, width }]}>
      <Pressable
        onPress={() => api.addBelow(id)}
        focusable={false}
        accessibilityRole="button"
        accessibilityLabel="Добавить блок ниже"
        style={
          (({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) => [
            styles.handle,
            (hovered || pressed) && { backgroundColor: pressed ? colors.pressed : colors.hover },
          ]) as PressableProps['style']
        }
      >
        <Plus size={17} color={colors.icon} strokeWidth={2} />
      </Pressable>
      <View
        {...responder.panHandlers}
        accessibilityRole="button"
        accessibilityLabel="Перетащите, чтобы переместить, или нажмите для меню"
        style={[styles.handle, styles.grip]}
      >
        <GripVertical size={17} color={colors.icon} strokeWidth={2} />
      </View>
    </View>
  );
}

const useStyles = editorStyles(colors => StyleSheet.create({
  input: bareInput(colors),
  raised: { zIndex: 20 },
  autoHeight: { fieldSizing: 'content', width: '100%', minWidth: 0 } as TextStyle,
  link: { alignSelf: 'flex-start', maxWidth: '100%', paddingVertical: 6 },
  linkText: { fontFamily: fonts.medium, fontSize: 13, color: colors.blue },
  fill: { position: 'absolute', top: 0, left: 0, width: '100%', height: '100%' },
  dragging: { opacity: 0.35 },
  inner: { flexDirection: 'row', alignItems: 'flex-start', borderRadius: 4 },
  selected: { backgroundColor: colors.selectedBlock },
  field: { flex: 1, minWidth: 0 },
  mirror: { color: 'transparent', ...(isWeb ? ({ pointerEvents: 'none', userSelect: 'none' } as object) : null) },
  checkedText: { color: colors.muted, textDecorationLine: 'line-through', textDecorationColor: colors.strike } as TextStyle,
  marker: { alignItems: 'flex-start', justifyContent: 'center' },
  number: { paddingRight: 6, fontVariant: ['tabular-nums'] },
  box: { borderRadius: 4, alignItems: 'center', justifyContent: 'center', marginLeft: 1 },
  boxEmpty: { borderWidth: 1.6, borderColor: colors.checkBorder, backgroundColor: colors.checkEmpty },
  boxChecked: { backgroundColor: colors.checkFill },
  quoteInner: { paddingLeft: 17 },
  quoteBar: { position: 'absolute', left: 1, width: 3, borderRadius: 1.5, backgroundColor: colors.quoteBar },
  dividerHit: { paddingVertical: 12, borderRadius: 4, ...(isWeb ? ({ cursor: 'default' } as object) : null) },
  dividerLine: { height: 1, backgroundColor: colors.divider },
  more: { width: 30, marginLeft: 4, alignItems: 'center', justifyContent: 'center', borderRadius: 6 },
  gutter: { position: 'absolute', left: 0, flexDirection: 'row', justifyContent: 'flex-end', paddingRight: 4, zIndex: 2 },
  handle: {
    width: 22,
    height: 24,
    borderRadius: 4,
    alignItems: 'center',
    justifyContent: 'center',
    ...(isWeb ? ({ cursor: 'pointer', userSelect: 'none' } as object) : null),
  },
  grip: isWeb ? ({ cursor: 'grab' } as object) : {},
}));
