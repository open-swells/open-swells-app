import { useState } from 'react';
import {
  FlatList,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { savedLocations, searchDirectory, useDirectory, type SearchResult } from '@/lib/directory';
import { useFavorites } from '@/lib/favorites';
import { colors, fonts, radius } from '@/lib/theme';

import { Icon } from './Icon';
import { KindBadge } from './report';

// Search across surf spots and buoys, as in the web map's search box and
// the favorites page's "add location" modal.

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
  const browsing = query.trim().length < 2;
  const results = browsing ? savedLocations(directory, favorites) : searchDirectory(directory, query);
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
                  onChangeText={setQuery}
                  placeholder={placeholder}
                  placeholderTextColor={colors.text3}
                  style={styles.textInput}
                  autoCorrect={false}
                  autoCapitalize="none"
                  returnKeyType="search"
                  onSubmitEditing={({ nativeEvent }) => {
                    const [first] = searchDirectory(directory, nativeEvent.text, 1);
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
                        <KindBadge kind={item.kind} />
                        <Text style={styles.detail} numberOfLines={1}>
                          {item.detail}
                        </Text>
                      </View>
                    </View>
                    {saved ? (
                      <Icon
                        name="starFill"
                        size={14}
                        color={item.kind === 'buoy' ? colors.kindBuoy : colors.kindBeach}
                      />
                    ) : null}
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
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.accentBright,
    borderRadius: radius,
  },
  // 16px keeps iOS from zooming, as on the web.
  textInput: { flex: 1, color: '#fff', fontSize: 16, paddingVertical: 0 },
  cancel: { paddingVertical: 8 },
  cancelText: { color: colors.text1, fontSize: 14 },
  list: { marginTop: 8, marginHorizontal: 12 },
  listContent: {
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.line,
    borderRadius: radius,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 13,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.line,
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
