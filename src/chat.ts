import { homedir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

// OpenCode files a plugin's storage under the plugin's id, written as the hex of its UTF-16 code units.
const STORE = `plugin:${Buffer.from("opencode.provider.claude-agent", "utf16le").swap16().toString("hex")}:`

// The account folder (as an absolute path) OpenCode starts a chat's next request on: the one that last answered the
// chat, else the one its fork source used, else the one that worked last. "" when nothing is recorded, and undefined
// when the record cannot be read.
// shortcut: OpenCode exposes this through no API, so it is read from its database; use the API once there is one.
export const chatAccount = (sessionID?: string, forkedFrom?: string): string | undefined => {
  try {
    const file = join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "opencode", "opencode.db")
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      const read = db.prepare("select value from kv where key = ?")
      for (const key of [sessionID && `accounts/${sessionID}`, forkedFrom && `accounts/${forkedFrom}`, "last-account"]) {
        const row = key ? read.get(STORE + key) : undefined
        if (row) return String(JSON.parse(String(row.value)))
      }
      return ""
    } finally {
      db.close()
    }
  } catch {
    return undefined
  }
}
