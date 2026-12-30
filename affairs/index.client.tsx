import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ASK_KIND, ASK_VERSION, LINE_KIND, LINE_VERSION, askSchema, lineSchema } from "./shared/card";
import { AffairAsk, AffairLine } from "./client/card";
import { PANEL_ID, installHeaders } from "./client/header";
import { Panel } from "./client/panel";
import { Decisions, DecisionsItem } from "./client/decisions";

export default function contribute(client: PluginClientContext) {
  const cleanups = [
    client.addScreen({ id: "decisions", title: "待你决定", Component: Decisions }),
    client.addSidebarHeaderItem({ id: "decisions", title: "待你决定", Component: DecisionsItem }),
    client.addTimelineRenderer({ kind: LINE_KIND, version: LINE_VERSION, schema: lineSchema, Component: AffairLine }),
    client.addTimelineRenderer({ kind: ASK_KIND, version: ASK_VERSION, schema: askSchema, Component: AffairAsk }),
    client.addWorkspacePanel({ context: "workspace", id: PANEL_ID, title: "进展", icon: "Activity", locations: ["explorer"], Component: Panel }),
    installHeaders(client),
  ];
  return () => cleanups.forEach((cleanup) => void cleanup());
}
