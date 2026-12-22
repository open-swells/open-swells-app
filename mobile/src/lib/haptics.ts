import * as Haptics from 'expo-haptics';

// Light touch feedback. Never worth an error: simulators and some Android
// phones have no haptics.

/** A step on a dial: a new day on the timeline, a row changing places. */
export const tick = () => void Haptics.selectionAsync().catch(() => {});

/** Something was saved. */
export const saved = () => void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
