import { Image } from 'react-native';

// The logo, drawn from brand/ by scripts/brand-assets.sh. All white: every
// screen here is dark.

/** Square and wordmark, for screen headers. */
export function Logo() {
  return (
    <Image
      source={require('../../assets/logo.png')}
      style={{ width: 148, height: 24 }}
      accessibilityLabel="OpenSwells"
    />
  );
}

/** The square alone. 32 is the pixel version, made for that size. */
export function Mark({ size = 72 }: { size?: 32 | 72 }) {
  return (
    <Image
      source={size === 32 ? require('../../assets/mark-small.png') : require('../../assets/mark.png')}
      style={{ width: size, height: size }}
      accessible={false}
    />
  );
}
