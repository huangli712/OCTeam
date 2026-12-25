/** @jsxImportSource @opentui/solid */

/**
 * TUI plugin entry (OpenCode V2 plugin API): registers the OCTeam
 * session-navigator sidebar into the host's `sidebar.content` slot
 * (teams/members/mailbox live in ./teams.ts, rendering in ./sidebar.tsx).
 * The sidebar's collapsed-state settings persist through the host storage.
 */

import { Plugin } from "@opencode/plugin/tui"

import pkg from "../../package.json" with { type: "json" }
import { SessionNavigatorSidebar, type SidebarSettings } from "./sidebar.jsx"

const id = "octeam"

export default Plugin.define({
    id,
    setup(context) {
        const [settings, updateSettings] = context.storage.store<SidebarSettings>("octeam_sidebar", {
            initial: { tasksCollapsed: true, teamsCollapsed: false },
        })
        return context.ui.slot({
            append: "sidebar.content",
            render: input => (
                <SessionNavigatorSidebar
                    context={context}
                    settings={settings}
                    updateSettings={updateSettings}
                    sessionID={() => input.sessionID}
                    version={pkg.version}
                />
            ),
        })
    },
})
