import { AppShell } from './components/AppShell';
import { AuthGate } from './components/AuthGate';
import { ErrorBoundary } from './components/ErrorBoundary';
import { useRoute } from './lib/router';
import { Measurements } from './screens/Measurements';
import { Studio } from './screens/Studio';
import { Pieces } from './screens/Pieces';
import { Discover } from './screens/Discover';
import { Sessions } from './screens/Sessions';
import { Capture } from './screens/Capture';
import { Sandbox } from './screens/Sandbox';

export default function App() {
  const route = useRoute();
  return (
    <AuthGate>
      <AppShell>
        {/* Per-route boundary: one screen throwing no longer white-screens the
            whole app, and switching screens (resetKey=route.name) clears it. */}
        <ErrorBoundary resetKey={route.name}>
          {route.name === 'measurements' && <Measurements />}
          {route.name === 'studio' && <Studio />}
          {route.name === 'pieces' && (
            <Pieces createRequested={route.create} createChat={route.chat} />
          )}
          {route.name === 'discover' && <Discover />}
          {route.name === 'sessions' && <Sessions />}
          {route.name === 'capture' && <Capture />}
          {/* Sandbox is a dev-only playground; in a prod build the route falls
              back to the default screen instead of exposing it. */}
          {route.name === 'sandbox' &&
            (import.meta.env.DEV ? <Sandbox /> : <Studio />)}
        </ErrorBoundary>
      </AppShell>
    </AuthGate>
  );
}
