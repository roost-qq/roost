// SPDX-License-Identifier: MPL-2.0
/**
 * Kernel module surface for the command-line UI (`kind: ui`).
 * Command implementations are pure exports; loading the module registers no
 * kernel services or listeners.
 */
import type { ModuleDefinition } from "@roost/sdk";

export const uiCliModule: ModuleDefinition = {
  name: "ui-cli",
  apply() {
    return () => {};
  },
};
