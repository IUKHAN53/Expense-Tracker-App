import React from 'react';
import { ActivityIndicator, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { NavigationContainer, DefaultTheme } from '@react-navigation/native';
import { useFonts } from 'expo-font';
import { Geist_400Regular, Geist_500Medium, Geist_600SemiBold, Geist_800ExtraBold } from '@expo-google-fonts/geist';
import { GeistMono_400Regular, GeistMono_500Medium } from '@expo-google-fonts/geist-mono';
import { AppProvider } from './src/context/AppContext';
import { ProProvider } from './src/context/ProContext';
import RootNavigator from './src/navigation/RootNavigator';
import { ErrorBoundary } from './src/components/ErrorBoundary';
import { ToastProvider } from './src/components/Toast';
import { colors } from './src/theme';
import { parseAddLink } from './src/integrations/haSummary';

const navTheme = {
  ...DefaultTheme,
  colors: { ...DefaultTheme.colors, background: colors.bg },
};

// kharcha://add?item=…&amount=… opens a prefilled "New expense" over Home. Nothing is saved
// until the user taps Save. Only the sanitised `prefill` param reaches the screen, so a link can
// never pass `entry`/`copyOf` (edit) params.
let linkSeq = 0;
const linking = {
  prefixes: ['kharcha://'],
  config: { screens: { Home: '', AddEntry: 'add' } },
  getStateFromPath(path) {
    const [route, query = ''] = path.replace(/^\/+/, '').split('?');
    if (route.replace(/\/+$/, '') !== 'add') return undefined;
    linkSeq += 1;
    return {
      routes: [
        { name: 'Home' },
        { name: 'AddEntry', params: { prefill: { ...parseAddLink(query), id: `link-${Date.now()}-${linkSeq}` } } },
      ],
    };
  },
};

export default function App() {
  const [fontsLoaded] = useFonts({
    Geist: Geist_400Regular,
    'Geist-Medium': Geist_500Medium,
    'Geist-SemiBold': Geist_600SemiBold,
    'Geist-ExtraBold': Geist_800ExtraBold,
    GeistMono: GeistMono_400Regular,
    'GeistMono-Medium': GeistMono_500Medium,
  });

  if (!fontsLoaded) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.bg, alignItems: 'center', justifyContent: 'center' }}>
        <ActivityIndicator size="large" color={colors.ink} />
      </View>
    );
  }

  return (
    <SafeAreaProvider>
      <ErrorBoundary>
        <AppProvider>
          <ProProvider>
          <ToastProvider>
            <NavigationContainer theme={navTheme} linking={linking}>
              <RootNavigator />
            </NavigationContainer>
            <StatusBar style="dark" />
          </ToastProvider>
          </ProProvider>
        </AppProvider>
      </ErrorBoundary>
    </SafeAreaProvider>
  );
}
