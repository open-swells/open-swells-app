import { useState } from 'react';
import { FlatList, KeyboardAvoidingView, Modal, Platform, Pressable, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { savedLocations, searchDirectory, useDirectory, type SearchResult } from '@/lib/directory';
import { useFavorites } from '@/lib/favorites';
import { colors, fonts, radius } from '@/lib/theme';

import { Icon } from './Icon';
import { KindBadge } from './report';
import { Text, TextInput } from './Text';

// Search across surf spots and buoys, with saved ones first: from the map it
// shows the place there, from favorites it opens the forecast. The star on
// each row saves it without leaving the search.

export function SearchOverlay({
  visible,
  onClose,
  onPick,
  placeholder = 'Search spots and buoys',
}: {
  visible: boolean;
  onClose: () => void;
  onPick: (result: SearchResult) => void;
  placeholder?: string;
}) {
  const directory = useDirectory();
  const favorites = useFavorites();
  const [query, setQuery] = useState('');
  // Which places count as saved for ranking, as of the last keystroke: a row
  // starred just now should stay under the finger, not jump to the top.
  const [ranked, setRanked] = useState<ReadonlySet<string>>(new Set());
  const isRanked = (kind: SearchResult['kind'], id: string) => ranked.has(`${kind}:${id}`);
  const type = (text: string) => {
    setQuery(text);
    setRanked(new Set([...favorites.spots.map((id) => `spot:${id}`), ...favorites.buoys.map((id) => `buoy:${id}`)]));
  };
  const browsing = query.trim().length < 2;
  const results = browsing ? savedLocations(directory, favorites) : searchDirectory(directory, query, 40, isRanked);
  const pick = (item: SearchResult) => {
    setQuery('');
    onPick(item);
  };

  const close = () => {
    setQuery('');
    onClose();
  };

  return (
    <Modal visible={visible} animationType="fade" transparent onRequestClose={close} statusBarTranslucent>
      <View style={styles.backdrop}>
        <SafeAreaView style={{ flex: 1 }} edges={['top', 'bottom']}>
          <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
            <View style={styles.inputRow}>
              <View style={styles.input}>
                <Icon name="search" size={15} color={colors.text2} />
                <TextInput
                  accessibilityLabel={placeholder}
                  autoFocus
                  onChangeText={type}
                  placeholder={placeholder}
                  placeholderTextColor={colors.text3}
                  style={styles.textInput}
                  autoCorrect={false}
                  autoCapitalize="none"
                  returnKeyType="search"
                  onSubmitEditing={({ nativeEvent }) => {
                    const [first] = searchDirectory(directory, nativeEvent.text, 1, favorites.isFavorite);
                    if (first) pick(first);
                  }}
                  clearButtonMode="while-editing"
                />
              </View>
              <Pressable onPress={close} hitSlop={8} style={styles.cancel}>
                <Text style={styles.cancelText}>Cancel</Text>
              </Pressable>
            </View>
            <FlatList
              data={results}
              keyExtractor={(r) => `${r.kind}:${r.id}`}
              keyboardShouldPersistTaps="handled"
              style={styles.list}
              contentContainerStyle={results.length ? styles.listContent : undefined}
              ListHeaderComponent={
                browsing && results.length ? <Text style={styles.heading}>Favorites</Text> : undefined
              }
              ListEmptyComponent={
                directory.error ? (
                  <Pressable onPress={directory.reload}>
                    <Text style={styles.empty}>Locations unavailable. Tap to retry.</Text>
                  </Pressable>
                ) : (
                  <Text style={styles.empty}>
                    {!directory.loaded
                      ? 'Loading locations…'
                      : browsing
                        ? 'Enter at least two characters of a spot name, region or buoy ID.'
                        : 'No matches. Try a nearby region or buoy ID.'}
                  </Text>
                )
              }
              renderItem={({ item }) => {
                const saved = favorites.isFavorite(item.kind, item.id);
                return (
                  <Pressable
                    onPress={() => pick(item)}
                    accessibilityRole="button"
                    style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.hover }]}>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={styles.name} numberOfLines={1}>
                        {item.name}
                      </Text>
                      <View style={styles.meta}>
                        {item.kind === 'buoy' ? <KindBadge kind="buoy" /> : null}
                        <Text style={styles.detail} numberOfLines={1}>
                          {item.detail}
                        </Text>
                      </View>
                    </View>
                    <Pressable
                      onPress={() => favorites.toggle(item.kind, item.id, { confirmRemove: item.name })}
                      hitSlop={{ top: 4, bottom: 4, left: 6, right: 12 }}
                      accessibilityRole="button"
                      accessibilityState={{ selected: saved }}
                      accessibilityLabel={
                        saved ? `Remove ${item.name} from favorites` : `Add ${item.name} to favorites`
                      }
                      style={({ pressed }) => [styles.star, pressed && { backgroundColor: colors.btnHover }]}>
                      <Icon
                        name={saved ? 'starFill' : 'star'}
                        size={16}
                        color={saved ? colors.positive : colors.btnIcon}
                      />
                    </Pressable>
                  </Pressable>
                );
              }}
            />
          </KeyboardAvoidingView>
        </SafeAreaView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: colors.bg },
  inputRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, paddingTop: 10 },
  input: {
    flex: 1,
    height: 46,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    backgroundColor: colors.btn,
    borderWidth: 1,
    borderColor: colors.accentBright,
    borderRadius: radius.control,
  },
  // 16px keeps iOS from zooming, as on the web.
  textInput: { flex: 1, color: '#fff', fontSize: 16, paddingVertical: 0 },
  cancel: { paddingVertical: 8 },
  cancelText: { color: colors.text1, fontSize: 14 },
  list: { marginTop: 8, marginHorizontal: 12 },
  listContent: {
    backgroundColor: colors.panel,
    borderRadius: radius.float,
    overflow: 'hidden',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.line,
  },
  star: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.btn,
    borderRadius: radius.control,
  },
  name: { color: '#fff', fontSize: 14, fontWeight: '500' },
  meta: { flexDirection: 'row', alignItems: 'center', gap: 7, marginTop: 4 },
  detail: { flex: 1, color: colors.text2, fontSize: 11, fontFamily: fonts.mono },
  heading: { padding: 12, fontSize: 12, fontWeight: '600', color: colors.text2, backgroundColor: colors.raised },
  empty: {
    color: colors.text2,
    fontSize: 14,
    lineHeight: 21,
    textAlign: 'center',
    paddingTop: 24,
    paddingHorizontal: 16,
  },
});
