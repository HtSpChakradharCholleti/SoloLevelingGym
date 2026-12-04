import React, { useEffect } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useLocalSearchParams, useRouter } from 'expo-router';

import {
  dismissNavigationAlert,
  getNavigationAlert,
} from '../src/utils/navigationAlerts';
import { BORDER_RADIUS, COLORS, FONTS, FONT_SIZES, SPACING } from '../src/theme';

export default function AlertModalRoute() {
  const router = useRouter();
  const { id } = useLocalSearchParams<{ id: string }>();
  const alert = getNavigationAlert(id);

  useEffect(() => () => {
    dismissNavigationAlert(id);
  }, [id]);

  const handleButtonPress = (button: { text: string; style?: string; onPress?: () => void }) => {
    dismissNavigationAlert(id);
    router.back();
    button.onPress?.();
  };

  if (!alert) return null;

  return (
    <View style={styles.container}>
      <View style={styles.card}>
        <MaterialCommunityIcons
          name="alert-circle-outline"
          size={SPACING.xxl}
          color={COLORS.accent}
          style={styles.icon}
        />
        <Text style={styles.title}>{alert.title}</Text>
        <Text style={styles.message}>{alert.message}</Text>
        <View style={styles.actions}>
          {alert.buttons.map((button, index) => {
            const destructive = button.style === 'destructive';
            const cancel = button.style === 'cancel';
            return (
              <Pressable
                key={`${button.text}-${index}`}
                accessibilityRole="button"
                onPress={() => handleButtonPress(button)}
                style={[
                  styles.button,
                  destructive && styles.destructiveButton,
                  cancel && styles.cancelButton,
                ]}
              >
                <Text
                  style={[
                    styles.buttonText,
                    destructive && styles.destructiveText,
                    cancel && styles.cancelText,
                  ]}
                >
                  {button.text}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    justifyContent: 'center',
    padding: SPACING.lg,
    backgroundColor: COLORS.background,
  },
  card: {
    padding: SPACING.lg,
    borderWidth: 1,
    borderColor: COLORS.surfaceBorder,
    borderRadius: BORDER_RADIUS.lg,
    backgroundColor: COLORS.surface,
  },
  icon: {
    alignSelf: 'center',
    marginBottom: SPACING.md,
  },
  title: {
    color: COLORS.textPrimary,
    fontFamily: FONTS.heading,
    fontSize: FONT_SIZES.xl,
    textAlign: 'center',
  },
  message: {
    color: COLORS.textSecondary,
    fontFamily: FONTS.body,
    fontSize: FONT_SIZES.base,
    lineHeight: FONT_SIZES.base * 1.5,
    textAlign: 'center',
    marginTop: SPACING.sm,
  },
  actions: {
    flexDirection: 'row',
    gap: SPACING.sm,
    marginTop: SPACING.lg,
  },
  button: {
    flex: 1,
    minHeight: SPACING.xxxl + SPACING.sm,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: SPACING.md,
    borderWidth: 1,
    borderColor: COLORS.accent,
    borderRadius: BORDER_RADIUS.md,
    backgroundColor: COLORS.accent,
  },
  destructiveButton: {
    borderColor: COLORS.danger,
    backgroundColor: COLORS.danger,
  },
  cancelButton: {
    borderColor: COLORS.surfaceBorder,
    backgroundColor: COLORS.surfaceLight,
  },
  buttonText: {
    color: COLORS.background,
    fontFamily: FONTS.bodySemiBold,
    fontSize: FONT_SIZES.md,
    textAlign: 'center',
  },
  destructiveText: {
    color: COLORS.textPrimary,
  },
  cancelText: {
    color: COLORS.textSecondary,
  },
});
