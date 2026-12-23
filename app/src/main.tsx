import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { useDesignStore } from './stores/designStore'
import { useDraftsStore } from './stores/draftsStore'
import { useSleevePlanStore } from './stores/sleevePlanStore'
import { useLibraryStore } from './stores/libraryStore'
import { useStudioViewStore } from './stores/studioViewStore'

// Expose the design store in dev so Playwright tests can read/mutate it
// directly. WebGL canvas content isn't queryable via the DOM, so the
// 3D-studio touch-drag spec verifies state-store deltas after a synthetic
// pointer drag. The drafts store rides along for the multi-draft specs
// (create/switch/migration assertions), the sleeve-plan store for the
// plan/stateSync round-trip specs, and the library store for the blockout
// spec's stand-in matching (it needs to seed real LibraryTiles without
// paying for a real generation). Production builds omit this entirely.
if (import.meta.env.DEV) {
  const w = window as unknown as {
    __designStore?: typeof useDesignStore;
    __draftsStore?: typeof useDraftsStore;
    __sleevePlanStore?: typeof useSleevePlanStore;
    __libraryStore?: typeof useLibraryStore;
    __studioViewStore?: typeof useStudioViewStore;
  };
  w.__designStore = useDesignStore;
  w.__draftsStore = useDraftsStore;
  w.__sleevePlanStore = useSleevePlanStore;
  w.__libraryStore = useLibraryStore;
  w.__studioViewStore = useStudioViewStore;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
