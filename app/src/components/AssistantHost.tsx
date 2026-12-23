import { useAssistantUiStore } from '../stores/assistantUiStore';
import { AssistantModal } from './AssistantModal';

/**
 * App-root host for the design-assistant chat modal. Mounted once (next to the
 * Toaster / ConfirmHost / RefineThreadHost) so any screen can launch the
 * assistant via openAssistant / openAssistantForTile without prop-drilling.
 */
export function AssistantHost() {
  const openThreadId = useAssistantUiStore((s) => s.openThreadId);
  const close = useAssistantUiStore((s) => s.close);
  if (!openThreadId) return null;
  return <AssistantModal threadId={openThreadId} onClose={close} />;
}
