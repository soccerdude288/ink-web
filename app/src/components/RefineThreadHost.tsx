import { useRefineUiStore } from '../stores/refineUiStore';
import { RefineThreadModal } from './RefineThreadModal';

/**
 * App-root host for the refine conversation modal. Mounted once (next to the
 * Toaster / ConfirmHost) so any tile in any screen can launch a thread via
 * openRefineForTile without prop-drilling a modal through the tree.
 */
export function RefineThreadHost() {
  const openThreadId = useRefineUiStore((s) => s.openThreadId);
  const close = useRefineUiStore((s) => s.close);
  if (!openThreadId) return null;
  return <RefineThreadModal threadId={openThreadId} onClose={close} />;
}
