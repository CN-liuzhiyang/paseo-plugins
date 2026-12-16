import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/react-native";
import { useRef } from "react";
import { approvalConversationRpc } from "../shared/rpc";
import { Button, useUi } from "./ui";

export function ApprovalButton({ runId, callId, small, wide, openConversation, onUnavailable }: {
  runId: string; callId: string; small?: boolean; wide?: boolean;
  openConversation?: (agentId: string, runId: string) => void;
  onUnavailable?(): void;
}) {
  const open = useUi().navigation?.openAgent;
  const read = useRpc(approvalConversationRpc);
  const toast = useToast();
  const opening = useRef(false);
  if (!open && !openConversation) return onUnavailable
    ? <Button label="看审批出处" small={small} wide={wide} onPress={onUnavailable} />
    : null;
  return <Button label="去批准" primary small={small} wide={wide} onPress={async () => {
    if (opening.current) return;
    opening.current = true;
    try {
      const { agentId } = await read({ runId, callId });
      if (!agentId) {
        toast.error("找不到这次运行待答复的审批卡");
        onUnavailable?.();
      }
      else if (openConversation) openConversation(agentId, runId);
      else open?.({ agentId });
    } catch {
      toast.error("暂时打不开审批会话，请刷新后重试");
    } finally {
      opening.current = false;
    }
  }} />;
}
