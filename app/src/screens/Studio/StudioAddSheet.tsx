// Mobile host for the in-Studio ADD flow: the
// shared BottomSheet primitive (portal, backdrop, drag-dismiss, back-gesture
// sentinel, keyboard/safe-area handling) around AddPanelContent. The 3D
// canvas underneath stays mounted and un-resized; the backdrop dims it and
// blocks canvas gestures while the sheet is up. keepMounted so the hosted
// CreatePanel's drafts + chat thread survive closing mid-thought — exactly
// the Pieces host's contract.

import { BottomSheet } from '../../components/BottomSheet';
import { useStudioViewStore } from '../../stores/studioViewStore';
import { AddPanelContent } from './AddPanelContent';

export function StudioAddSheet() {
  const open = useStudioViewStore((s) => s.addOpen);
  const closeAdd = useStudioViewStore((s) => s.closeAdd);
  return (
    <BottomSheet open={open} onClose={closeAdd} label="add a piece" height="tall" keepMounted>
      <div className="flex min-h-0 flex-1 flex-col" data-testid="studio-add-sheet">
        <AddPanelContent />
      </div>
    </BottomSheet>
  );
}
