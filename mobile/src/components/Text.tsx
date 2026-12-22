import {
  StyleSheet,
  Text as NativeText,
  TextInput as NativeTextInput,
  type TextInputProps,
  type TextProps,
} from 'react-native';

import { fonts, fontFace } from '@/lib/theme';

// React Native has no app-wide default font, so every screen uses these in
// place of its own. They draw Inter (or JetBrains Mono, for fonts.mono) in
// the face that matches `fontWeight`: each weight is its own font file, and
// leaving fontWeight set as well would make the system embolden it again.
//
// Text follows the reader's system size up to a limit the dense report
// layouts can hold.
export const MAX_FONT_SCALE = 1.35;

function brandFont(style: TextProps['style']) {
  const { fontFamily, fontWeight } = StyleSheet.flatten(style) ?? {};
  return { fontFamily: fontFace(fontFamily === fonts.mono, fontWeight), fontWeight: 'normal' } as const;
}

export function Text({ style, ...props }: TextProps) {
  return <NativeText maxFontSizeMultiplier={MAX_FONT_SCALE} {...props} style={[style, brandFont(style)]} />;
}

export function TextInput({ style, ...props }: TextInputProps) {
  return <NativeTextInput maxFontSizeMultiplier={MAX_FONT_SCALE} {...props} style={[style, brandFont(style)]} />;
}
