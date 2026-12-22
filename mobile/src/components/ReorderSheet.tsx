import { useState } from 'react';
import { Modal, Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { Gesture, GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaView } from 'react-native-safe-area-context';

import type { SearchResult } from '@/lib/directory';
import { favoriteKey } from '@/lib/deviceFavorites';
import { tick } from '@/lib/haptics';
import { colors, fonts, radius } from '@/lib/theme';

import { Icon } from './Icon';
import { KindBadge } from './report';
import { Text } from './Text';

// Arrange favorites: drag a row by its handle (the web's reorder dialog).

const ROW_HEIGHT = 56;
const keyOf = (place: SearchResult) => favoriteKey(place.kind, place.id);

function move<T>(list: T[], from: number, to: number): T[] {
  const next = [...list];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

/** Mount it to open it: the draft starts from `places`. */
export function ReorderSheet({
  places,
  onClose,
  onSave,
}: {
  places: SearchResult[];
  onClose: () => void;
  onSave: (order: string[]) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState(places);
  // The row in hand: where it came from, where it would land, and how far
  // the finger has gone. The list itself changes on release: moving the
  // native view mid-drag would cancel the touch.
  const [drag, setDrag] = useState<{ from: number; to: number; dy: number } | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  async function save() {
    setSaving(true);
    setFailed(false);
    if (await onSave(draft.map(keyOf))) return onClose();
    setSaving(false);
    setFailed(true);
  }

  return (
    <Modal visible animationType="slide" onRequestClose={onClose} presentationStyle="pageSheet">
      <GestureHandlerRootView style={{ flex: 1 }}>
        <SafeAreaView style={styles.screen} edges={Platform.OS === 'ios' ? ['bottom'] : ['top', 'bottom']}>
          <View style={styles.head}>
            <Pressable onPress={onClose} hitSlop={8} style={styles.headButton} accessibilityRole="button">
              <Text style={styles.cancel}>Cancel</Text>
            </Pressable>
            <Text style={styles.title}>Reorder favorites</Text>
            <Pressable
              onPress={save}
              disabled={saving}
              hitSlop={8}
              style={styles.headButton}
              accessibilityRole="button">
              <Text style={[styles.save, saving && { color: colors.text3 }]}>{saving ? 'Saving…' : 'Save'}</Text>
            </Pressable>
          </View>
          {failed ? <Text style={styles.failed}>Could not save your order. Try again.</Text> : null}
          <ScrollView scrollEnabled={!drag} contentContainerStyle={{ paddingBottom: 24 }}>
            {draft.map((place, index) => {
              const key = keyOf(place);
              const held = drag?.from === index;
              // Rows the held one has passed step aside.
              let shift = 0;
              if (held) shift = drag.dy;
              else if (drag && index > drag.from && index <= drag.to) shift = -ROW_HEIGHT;
              else if (drag && index < drag.from && index >= drag.to) shift = ROW_HEIGHT;
              const slot = drag ? (held ? drag.to : index + Math.sign(shift)) : index;
              return (
                <View key={key} style={[styles.row, held && styles.held, { transform: [{ translateY: shift }] }]}>
                  <Text style={styles.index}>{slot + 1}</Text>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={styles.name} numberOfLines={1}>
                      {place.name}
                    </Text>
                    <View style={styles.meta}>
                      <KindBadge kind={place.kind} />
                      <Text style={styles.detail} numberOfLines={1}>
                        {place.detail}
                      </Text>
                    </View>
                  </View>
                  <Handle
                    label={`Move ${place.name}`}
                    onStep={(step) => {
                      const to = index + step;
                      if (to >= 0 && to < draft.length) setDraft(move(draft, index, to));
                    }}
                    onStart={() => {
                      tick();
                      setDrag({ from: index, to: index, dy: 0 });
                    }}
                    onMove={(dy) => {
                      const to = Math.max(0, Math.min(draft.length - 1, index + Math.round(dy / ROW_HEIGHT)));
                      if (drag && to !== drag.to) tick();
                      setDrag({ from: index, to, dy });
                    }}
                    onEnd={() => {
                      if (drag) setDraft(move(draft, drag.from, drag.to));
                      setDrag(null);
                    }}
                  />
                </View>
              );
            })}
          </ScrollView>
        </SafeAreaView>
      </GestureHandlerRootView>
    </Modal>
  );
}

type HandleProps = {
  label: string;
  onStart: () => void;
  onMove: (dy: number) => void;
  onEnd: () => void;
  onStep: (step: number) => void;
};

function Handle({ label, onStep, onStart, onMove, onEnd }: HandleProps) {
  // A native recognizer, so it wins over the list's scrolling and the
  // sheet's swipe to close.
  const pan = Gesture.Pan()
    .runOnJS(true)
    .minDistance(0)
    .onStart(onStart)
    .onUpdate((e) => onMove(e.translationY))
    .onFinalize(onEnd);
  return (
    <GestureDetector gesture={pan}>
      <View
        style={styles.handle}
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel={label}
        accessibilityActions={[
          { name: 'increment', label: 'Move up' },
          { name: 'decrement', label: 'Move down' },
        ]}
        onAccessibilityAction={(e) => onStep(e.nativeEvent.actionName === 'increment' ? -1 : 1)}>
        <Icon name="grip" size={18} color={colors.text2} />
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    height: 54,
    paddingHorizontal: 16,
    borderBottomWidth: 1,
    borderBottomColor: colors.line,
  },
  headButton: { minWidth: 64, height: 44, justifyContent: 'center' },
  title: { flex: 1, textAlign: 'center', color: '#fff', fontSize: 16, fontWeight: '600' },
  cancel: { color: colors.text1, fontSize: 15 },
  save: { color: colors.accentBright, fontSize: 15, fontWeight: '600', textAlign: 'right' },
  failed: { padding: 12, color: '#fff', backgroundColor: '#3a2024', fontSize: 13 },
  row: {
    height: ROW_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingLeft: 16,
    backgroundColor: colors.bg,
    borderBottomWidth: 1,
    borderBottomColor: colors.line,
  },
  held: { zIndex: 1, backgroundColor: colors.raised, borderRadius: radius.control, borderBottomColor: 'transparent' },
  index: { width: 22, color: colors.text3, fontSize: 12, fontFamily: fonts.mono },
  name: { color: '#fff', fontSize: 14, fontWeight: '500' },
  meta: { flexDirection: 'row', alignItems: 'center', gap: 7, marginTop: 3 },
  detail: { flex: 1, color: colors.text2, fontSize: 11, fontFamily: fonts.mono },
  handle: { width: 56, height: ROW_HEIGHT, alignItems: 'center', justifyContent: 'center' },
});
