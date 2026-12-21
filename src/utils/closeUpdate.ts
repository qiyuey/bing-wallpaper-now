import type { Update } from "@tauri-apps/plugin-updater";

/** Release the native update handle and any downloaded package bytes. */
export function closeUpdate(update: Update) {
  void update.close().catch((err) => {
    console.warn("Failed to release update resources:", err);
  });
}
