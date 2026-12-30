/**
 * Commit identifier embedded by the build, or `"dev"` for local runs.
 *
 * It is the public commit's first 12 characters. Backup metadata and update reminders only compare it and store it as text;
 * checking the build-time global here keeps unbuilt tests and browser development independent of runtime configuration.
 */
export const BUILD_ID: string = typeof __BUILD_ID__ === 'string' && __BUILD_ID__ ? __BUILD_ID__ : 'dev';
