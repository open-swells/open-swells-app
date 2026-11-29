import { useState } from 'react';
import { FlatList, KeyboardAvoidingView, Modal, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { searchDirectory, useDirectory, type SearchResult } from '@/lib/directory';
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
  const results = searchDirectory(directory, query);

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
                  autoFocus
                  value={query}
                  onChangeText={setQuery}
                  placeholder={placeholder}
                  placeholderTextColor={colors.text3}
                  style={styles.textInput}
                  autoCorrect={false}
                  autoCapitalize="none"
                  returnKeyType="search"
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
              ListEmptyComponent={
                <Text style={styles.empty}>
                  {!directory.loaded
                    ? 'Loading locations…'
                    : query.trim().length < 2
                      ? `Type a spot, region or buoy ID (${directory.spots.length.toLocaleString()} spots, ${directory.buoys.length} buoys).`
                      : 'No matches.'}
                </Text>
              }
              renderItem={({ item }) => {
                const saved = favorites.isFavorite(item.kind, item.id);
                return (
                  <Pressable
                    onPress={() => {
                      setQuery('');
                      onPick(item);
                    }}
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
                      <Icon name="starFill" size={14} color={item.kind === 'buoy' ? colors.kindBuoy : colors.kindBeach} />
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
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.78)' },
  inputRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, paddingTop: 10 },
  input: {
    flex: 1,
    height: 42,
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
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.line,
  },
  name: { color: '#fff', fontSize: 14, fontWeight: '500' },
  meta: { flexDirection: 'row', alignItems: 'center', gap: 7, marginTop: 4 },
  detail: { flex: 1, color: colors.text2, fontSize: 11, fontFamily: fonts.mono },
  empty: { color: colors.text2, fontSize: 12, textAlign: 'center', paddingTop: 24, paddingHorizontal: 16 },
});
