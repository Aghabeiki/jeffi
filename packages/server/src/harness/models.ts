/**
 * The shape of a model setup (src/models/manager.ts implements it; tests and the scripted dev model pass their own).
 * With no credentials the catalog still holds the configured model, so the daemon boots; `status()` reports
 * `ready: false` and runs fail `no_model`/`model_error`.
 */
import type { Models } from "@earendil-works/pi-ai";
import type { HarnessSettings, ModelRef } from "@earendil-works/pi-durable";

export interface ModelSetup {
	models: Models;
	ref: ModelRef;
	/** Harness settings this model needs (the scripted dev model compacts early so it can be tested). */
	harnessSettings?: HarnessSettings;
	/** Resolves whether the configured model exists and has credentials. */
	status(): Promise<{ ready: boolean; reason?: string }>;
}
