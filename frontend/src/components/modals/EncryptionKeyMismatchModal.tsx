import { useAppStore } from "../../store";
import { ModalBase } from "./ModalBase";
import { Button, Icon } from "../ui";
import { useShellActions } from "../shell/useShell";

export function EncryptionKeyMismatchModal() {
  const keyMismatch = useAppStore(state => state.keyMismatch);
  const { lockSession } = useShellActions();
  return (
    <ModalBase
      open={keyMismatch}
      title="Encryption key mismatch"
      icon={<Icon name="shield" />}
      onClose={() => {}}
      disableClose
      size="md"
    >
      <div className="encryption-copy">
        <p>Ask the server operator to restore the previous <code>APP_ENC_KEY</code> and restart MoPay.</p>
      </div>
      <div className="ui-dialog-actions">
        <Button icon="logout" onClick={lockSession}>Sign out</Button>
      </div>
    </ModalBase>
  );
}
