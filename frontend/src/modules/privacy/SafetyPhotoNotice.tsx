import { useSyncExternalStore } from 'react';
import { View, Text, Pressable, StyleSheet } from 'react-native';
import { Camera } from 'lucide-react-native';
import { colors } from '../../theme/tokens';
import { getCaptureState, subscribeCapture, stopAndRevoke } from './safetyPhotoCapture';

/** Persistent notice shown while safety photos are being captured and shared. */
export function SafetyPhotoNotice() {
  const s = useSyncExternalStore(subscribeCapture, getCaptureState, getCaptureState);
  if (!s.active) return null;
  return (
    <View style={styles.wrap} accessibilityRole="alert" testID="safety-photo-notice">
      <Camera size={18} color={colors.warningForeground} />
      <Text style={styles.text}>
        Safety photos are being captured and shared with the safety team for 15 minutes
      </Text>
      <Pressable onPress={() => void stopAndRevoke()} style={styles.btn} accessibilityRole="button">
        <Text style={styles.btnText}>Stop</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    position: 'absolute',
    left: 12,
    right: 12,
    bottom: 24,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 12,
    borderRadius: 16,
    backgroundColor: colors.warning,
    zIndex: 1000,
    elevation: 1000,
  },
  text: { flex: 1, fontSize: 13, lineHeight: 18, color: colors.warningForeground, fontWeight: '600' },
  btn: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 12, backgroundColor: colors.foreground },
  btnText: { color: colors.background, fontWeight: '700', fontSize: 13 },
});
