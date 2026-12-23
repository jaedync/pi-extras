/** The checkout's jiti transform cache for tests, one per Pi and jiti version, in `node_modules/.cache`. */
export declare const TEST_TRANSFORM_CACHE: string;
/** Makes `<tmpDir>/jiti` a link to the checkout's transform cache, so a new TMPDIR keeps a warm cache. */
export declare function linkTransformCache(tmpDir: string): void;
/** Removes the cached transforms of the files under `root`, a copy of the package that is about to go. */
export declare function dropTransforms(root: string): void;
