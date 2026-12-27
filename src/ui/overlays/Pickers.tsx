import { Image, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Ban, ImageOff } from '../../icons';
import { covers } from '../../art';
import PageIcon, { icons } from '../../PageIcon';
import { useSnapshot, useUi } from '../context';
import { Tap } from '../primitives';
import { font, themed, useTheme } from '../theme';
import { Dialog } from './Dialog';

export function IconPicker({ id }: { id: string }) {
  const ui = useUi();
  const { color } = useTheme();
  const styles = useStyles();
  const current = useSnapshot((s) => s.notes[id]?.icon ?? '');
  const choose = (icon: string) => {
    ui.close();
    ui.attempt(() => ui.store.update(id, { icon }), 'Не удалось сменить иконку');
  };
  return (
    <Dialog title="Иконка" width={404}>
      <ScrollView contentContainerStyle={styles.iconGrid}>
        {icons.map((icon) => (
          <Tap
            key={icon || 'none'}
            accessibilityRole="button"
            accessibilityLabel={icon || 'Без иконки'}
            accessibilityState={{ selected: icon === current }}
            onPress={() => choose(icon)}
            style={({ hovered, pressed }) => [
              styles.iconCell,
              (hovered || pressed) && { backgroundColor: color.hoverMain },
              icon === current && styles.selectedCell,
            ]}
          >
            {icon ? <PageIcon icon={icon} size={30} /> : <Ban size={22} color={color.textFaint} strokeWidth={1.8} />}
          </Tap>
        ))}
      </ScrollView>
    </Dialog>
  );
}

const coverNames: Record<string, string> = { japan: 'Япония', forest: 'Лес', dunes: 'Дюны' };

export function CoverPicker({ id }: { id: string }) {
  const ui = useUi();
  const { color } = useTheme();
  const styles = useStyles();
  const current = useSnapshot((s) => s.notes[id]?.cover ?? '');
  const choose = (cover: string) => {
    ui.close();
    ui.attempt(() => ui.store.update(id, { cover }), 'Не удалось сменить обложку');
  };
  return (
    <Dialog title="Обложка" width={520}>
      <ScrollView contentContainerStyle={styles.coverGrid}>
        {Object.keys(covers).map((key) => (
          <Tap
            key={key}
            accessibilityRole="button"
            accessibilityLabel={`Обложка «${coverNames[key]}»`}
            accessibilityState={{ selected: key === current }}
            onPress={() => choose(key)}
            style={({ hovered }) => [styles.cover, key === current && styles.coverSelected, hovered && { opacity: 0.88 }]}
          >
            <Image source={covers[key]} style={styles.coverImage} resizeMode="cover" />
          </Tap>
        ))}
      </ScrollView>
      {!!current && (
        <Tap
          accessibilityRole="button"
          onPress={() => choose('')}
          style={({ hovered }) => [styles.remove, hovered && { backgroundColor: color.hoverMain }]}
        >
          <ImageOff size={16} color={color.textMuted} strokeWidth={1.8} />
          <Text style={styles.removeText}>Убрать обложку</Text>
        </Tap>
      )}
    </Dialog>
  );
}

const useStyles = themed(({ color }) => StyleSheet.create({
  iconGrid: { flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: 10, paddingBottom: 14, gap: 2 },
  iconCell: { width: 46, height: 46, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  selectedCell: { backgroundColor: color.selected },
  coverGrid: { flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: 16, paddingBottom: 16, gap: 10 },
  cover: { width: 150, height: 84, borderRadius: 8, overflow: 'hidden', backgroundColor: color.hoverMain, borderWidth: 2, borderColor: 'transparent' },
  coverImage: { width: '100%', height: '100%' },
  coverSelected: { borderColor: color.brand },
  remove: {
    flexDirection: 'row', alignItems: 'center', gap: 8, height: 44, paddingHorizontal: 16,
    borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.hairline,
  },
  removeText: { fontFamily: font.regular, fontSize: 14, color: color.textSoft },
}));
