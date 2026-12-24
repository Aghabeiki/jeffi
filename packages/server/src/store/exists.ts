import { access } from "node:fs/promises";

/** Whether something exists at `path` (a file, directory or socket), without holding the event loop for the answer. */
export const pathExists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);
