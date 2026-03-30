/**
 * Shared path resolution — single source of truth for state directory.
 * All modules import from here instead of computing paths independently.
 */

import { join } from "node:path";

const HOME = process.env.HOME ?? "/home/ubuntu";

/** State dir where registry and eval-loop share state files */
export const STATE_DIR = join(HOME, ".openclaw");

/** Extensions directory where manifests are discovered */
export const EXTENSIONS_DIR = join(HOME, ".openclaw", "extensions");
