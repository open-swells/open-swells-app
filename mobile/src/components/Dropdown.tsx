import { useRef, useState, type ReactNode } from 'react';
import {
  Modal,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
  type HostInstance,
  type StyleProp,
  type ViewStyle,
} from 'react-native';

import { colors, floatShadow, radius } from '@/lib/theme';

// A small menu hung from its button, as the web's filter and model menus are:
// under the button, or over it when the button sits low on the screen, and
// lined up with whichever of its sides is nearer the screen's edge.

const GAP = 6;
const MARGIN = 12;

type Anchor = { x: number; y: number; width: number; height: number };

export function Dropdown({
  width,
  label,
  style,
  button,
  children,
}: {
  /** The menu's. */
  width: number;
  /** Names the button for screen readers. */
  label: string;
  style?: StyleProp<ViewStyle>;
  /** What the button shows. */
  button: ReactNode;
  children: (close: () => void) => ReactNode;
}) {
  const host = useRef<HostInstance>(null);
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const screen = useWindowDimensions();
  const close = () => setAnchor(null);
  const open = () => host.current?.measureInWindow((x, y, w, height) => setAnchor({ x, y, width: w, height }));

  const place = (a: Anchor) => {
    const onRight = a.x + a.width / 2 > screen.width / 2;
    const left = onRight ? a.x + a.width - width : a.x;
    return {
      width,
      left: Math.max(MARGIN, Math.min(left, screen.width - width - MARGIN)),
      ...(a.y > screen.height / 2 ? { bottom: screen.height - a.y + GAP } : { top: a.y + a.height + GAP }),
    };
  };

  return (
    <View ref={host} collapsable={false}>
      <Pressable
        onPress={open}
        accessibilityRole="button"
        accessibilityState={{ expanded: anchor != null }}
        accessibilityLabel={label}
        style={({ pressed }) => [style, (pressed || anchor != null) && { backgroundColor: colors.btnHover }]}>
        {button}
      </Pressable>
      <Modal visible={anchor != null} transparent animationType="fade" onRequestClose={close} statusBarTranslucent>
        <Pressable style={StyleSheet.absoluteFill} onPress={close} accessibilityLabel="Close menu" />
        {anchor ? <View style={[styles.menu, place(anchor)]}>{children(close)}</View> : null}
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  menu: {
    position: 'absolute',
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.line,
    borderRadius: radius.float,
    ...floatShadow,
  },
});
