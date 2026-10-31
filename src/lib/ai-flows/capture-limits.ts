/**
 * Shared limits for AiFlow run captures.
 *
 * The dashboard investigate view and `get_flow_run_captures` both sign the
 * private `aiflow-screenshots` bucket. The numbers live here so the tool
 * description and the reader cannot drift, and so the tool module can quote
 * them without importing the database module (tests replace that module).
 */

/** Signed-URL lifetime, in seconds. Ten minutes. */
export const AIFLOW_CAPTURE_SIGNED_URL_TTL_S = 600;
/** Inline page source cap for `get_flow_run_captures`. */
export const AIFLOW_CAPTURE_HTML_MAX_BYTES = 200 * 1024;
/** How many html files are inlined when the caller does not pass a step. */
export const AIFLOW_CAPTURE_HTML_MAX_FILES = 4;
/** Inline screenshot cap. Larger files stay as signed URLs. */
export const AIFLOW_CAPTURE_IMAGE_MAX_BYTES = 1_500_000;
/** At most the page shot and the before-actions shot for one step. */
export const AIFLOW_CAPTURE_IMAGE_MAX_COUNT = 2;
