// SPDX-License-Identifier: MPL-2.0
/**
 * Kernel module surface for the Web UI (`kind: ui`). Loading the module
 * registers no kernel services or listeners; servers are created explicitly.
 */
import type { ModuleDefinition } from "@roost/sdk";

export const uiWebModule: ModuleDefinition = {
  name: "ui-web",
  apply() {
    return () => {};
  },
};
