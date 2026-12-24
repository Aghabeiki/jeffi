/**
 * The browser end to end in the production shape (lib/browser-flow.ts): the server as a container without the Docker socket,
 * the gatekeeper container beside it (docker-compose.yml + compose.e2e.yml). global-setup builds both images.
 */
import { browserFlow } from "../lib/browser-flow.ts";

browserFlow("gatekeeper");
