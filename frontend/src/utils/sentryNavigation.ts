import * as Sentry from "@sentry/react-native";

// Sentry navigation integration — created once at module level, passed to Sentry.init in App.tsx
// and registered in RootStack's NavigationContainer onReady. Lives in its own module so RootStack
// does not have to import App.tsx (which would be a circular import).
export const sentryNavIntegration = Sentry.reactNavigationIntegration();
